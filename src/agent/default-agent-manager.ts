import { contextSnapshot } from './session-protocol.ts';
import {
  prepareBranch,
  SessionTreeError,
  type BranchBinding,
} from './session-tree.ts';
import { randomUUID } from 'node:crypto';
import type {
  AgentManager,
  CreateSessionOptions,
  FollowUpExecutionSnapshot,
  FollowUpScheduler,
  SessionAgent,
  SessionExecution,
  SessionSubmitOptions,
  SessionSummary,
} from '../harness/contracts/agent/index.ts';
import type { AgentLoop } from '../harness/contracts/agent-loop/index.ts';
import type { ExecutionEngine } from '../harness/contracts/execution/index.ts';
import type { ToolResultData } from '../harness/contracts/tool/index.ts';
import { createLogger, type Logger } from '../runtime/logging/index.ts';
import type {
  MessageProjectionItem,
  PersistenceBridge,
  SessionProjection,
} from '../runtime/persistence/index.ts';
import {
  isCommitUncertain,
  isDurableCommittedFailure,
} from '../runtime/persistence/index.ts';
import { DefaultSessionAgent } from './default-session-agent.ts';
import { projectInbox } from './inbox/inbox-projection.ts';
import { validId } from './session-config.ts';
import type {
  SteerStepController,
  SteerTargetCoordinator,
  SteerTargetState,
} from './inbox/inbox-types.ts';

export interface DefaultAgentManagerOptions {
  eventBufferCapacity?: number;
  sessionIdFactory?: () => string;
  executionIdFactory?: () => string;
  logger?: Logger;
  persistence?: PersistenceBridge;
  executionPreparation?: ExecutionPreparationProvider;
}

export interface ExecutionPreparationProvider {
  /** Tools hidden from individual requests until the user selects a capability. */
  readonly conditionalToolNames?: readonly string[];
  prepare(input: {
    readonly sessionId: string;
    readonly executionId: string;
    readonly workspaceId?: string;
    readonly input: string;
    readonly explicitActivationId?: string;
    readonly maxInputTokens: number;
    readonly safetyMarginTokens: number;
  }): Promise<{
    readonly boundSkillIds?: readonly string[];
    release(): void | Promise<void>;
  }>;
}

export interface RestoreSessionInput {
  projection: SessionProjection;
  messages: readonly MessageProjectionItem[];
}

export class DefaultAgentManager
  implements AgentManager, FollowUpScheduler, SteerTargetCoordinator
{
  private readonly engine: ExecutionEngine;
  private readonly defaultLoop: AgentLoop;
  private readonly sessions = new Map<string, DefaultSessionAgent>();
  private readonly sessionIds = new Set<string>();
  private readonly executionIds = new Set<string>();
  private readonly capacity: number;
  private readonly sessionIdFactory: () => string;
  private readonly executionIdFactory: () => string;
  private readonly logger: Logger | undefined;
  private readonly persistence: PersistenceBridge | undefined;
  private readonly executionPreparation:
    ExecutionPreparationProvider | undefined;
  private steerController: SteerStepController | undefined;

  constructor(
    engine: ExecutionEngine,
    defaultLoop: AgentLoop,
    options: DefaultAgentManagerOptions = {},
  ) {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    )
      throw new Error('Invalid Agent Manager configuration.');
    const capacity =
      options.eventBufferCapacity === undefined
        ? 512
        : options.eventBufferCapacity;
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      (options.sessionIdFactory !== undefined &&
        typeof options.sessionIdFactory !== 'function') ||
      (options.executionIdFactory !== undefined &&
        typeof options.executionIdFactory !== 'function')
    )
      throw new Error('Invalid Agent Manager configuration.');
    this.engine = engine;
    this.defaultLoop = defaultLoop;
    this.capacity = capacity;
    this.sessionIdFactory = options.sessionIdFactory ?? randomUUID;
    this.executionIdFactory = options.executionIdFactory ?? randomUUID;
    this.persistence = options.persistence;
    for (const executionId of options.persistence?.projections.executions.keys() ??
      []) {
      this.executionIds.add(executionId);
    }
    this.executionPreparation = options.executionPreparation;
    try {
      this.logger =
        options.logger === undefined
          ? createLogger({ module: 'agent.session' })
          : options.logger.child('agent.session');
    } catch {
      this.logger = undefined;
    }
  }
  private nextId(factory: () => string, issued: Set<string>): string {
    try {
      const id: unknown = factory();
      if (!validId(id) || issued.has(id)) throw new Error();
      issued.add(id);
      return id;
    } catch {
      throw new Error('Agent ID generation failed or returned a duplicate.');
    }
  }

  private buildSession(
    id: string,
    options: CreateSessionOptions,
    restored: boolean,
  ): DefaultSessionAgent {
    const { loop: suppliedLoop, context, config, workspaceId } = options;
    const loop = suppliedLoop === undefined ? this.defaultLoop : suppliedLoop;
    if (
      (typeof loop !== 'object' && typeof loop !== 'function') ||
      loop === null ||
      typeof loop.run !== 'function'
    )
      throw new Error('Invalid session loop.');
    if (workspaceId !== undefined && typeof workspaceId !== 'string') {
      throw new Error('Invalid workspace id.');
    }
    const session = new DefaultSessionAgent(id, this.engine, loop, {
      context: context === undefined ? { messages: [] } : context,
      config: config === undefined ? {} : config,
      eventBufferCapacity: this.capacity,
      executionId: () =>
        this.nextId(this.executionIdFactory, this.executionIds),
      ...(this.logger === undefined ? {} : { logger: this.logger }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(this.persistence === undefined
        ? {}
        : { persistence: this.persistence }),
      ...(this.executionPreparation === undefined
        ? {}
        : { executionPreparation: this.executionPreparation }),
      ...(restored ? { restored: true } : {}),
    });
    this.sessions.set(id, session);
    if (this.steerController !== undefined) {
      session.setSteerController(this.steerController);
    }
    return session;
  }

  attachSteerController(controller: SteerStepController): void {
    this.steerController = controller;
    for (const session of this.sessions.values()) {
      session.setSteerController(controller);
    }
  }

  getSteerTargetState(
    sessionId: string,
    executionId: string,
  ): SteerTargetState {
    const projection =
      this.persistence?.projections.executions.get(executionId);
    if (!projection || projection.sessionId !== sessionId) return 'NOT_FOUND';
    if (
      projection.status === 'COMPLETED' ||
      projection.status === 'FAILED' ||
      projection.status === 'CANCELLED' ||
      projection.status === 'INTERRUPTED'
    ) {
      return 'TERMINAL';
    }
    return (
      this.sessions.get(sessionId)?.getSteerTargetState(executionId) ??
      'NOT_FOUND'
    );
  }

  canAcceptSteer(sessionId: string, executionId: string): boolean {
    if (this.getSteerTargetState(sessionId, executionId) === 'TERMINAL') {
      return false;
    }
    return this.sessions.get(sessionId)?.canAcceptSteer(executionId) === true;
  }

  createSession(options: CreateSessionOptions = {}): SessionAgent {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    )
      throw new Error('Invalid session options.');
    const id = this.nextId(this.sessionIdFactory, this.sessionIds);
    return this.buildSession(id, options, false);
  }

  async branchSession(
    sourceId: string,
    executionId: string,
    validate: (binding: BranchBinding) => Promise<void>,
    bindCommitted?: (sessionId: string) => void,
  ): Promise<SessionAgent> {
    const store = this.persistence;
    if (!store) throw new SessionTreeError('PERSISTENCE_REQUIRED');
    return store.withSessionLifecycle(sourceId, async () => {
      const parent = this.sessions.get(sourceId);
      if (!parent) throw new SessionTreeError('SESSION_UNAVAILABLE');
      if (!parent.canBranchWith(this.defaultLoop))
        throw new SessionTreeError('BINDING_UNAVAILABLE');
      const drafts = await prepareBranch(
        store,
        sourceId,
        executionId,
        validate,
        parent.loopIdentity(),
        this.executionPreparation?.conditionalToolNames,
      );
      const id = this.nextId(this.sessionIdFactory, this.sessionIds);
      if (store.projections.sessions.has(id))
        throw new SessionTreeError('SESSION_UNAVAILABLE');
      // Reserve the ID only. No Session or scheduler entry exists before COMMITTED.
      await store.requireSessionEvents(id, drafts);
      const projection = store.projections.sessions.get(id);
      if (!projection?.origin || !projection.initialContext)
        throw new SessionTreeError('BRANCH_COMMIT_FAILED');
      // Publish the workspace reference and the live session in one synchronous turn.
      bindCommitted?.(id);
      return this.loadSession({ projection, messages: [] });
    });
  }

  /**
   * Rebuild a live Session from committed projections after cold start.
   * Does not re-emit session/created; unfinished executions stay interrupted.
   */
  restoreSession(input: RestoreSessionInput): SessionAgent {
    const { projection } = input;
    if (
      !validId(projection.sessionId) ||
      this.sessionIds.has(projection.sessionId) ||
      projection.removed
    ) {
      throw new Error('Invalid or duplicate restored session id.');
    }
    this.sessionIds.add(projection.sessionId);
    return this.loadSession(input);
  }

  private loadSession({
    projection,
    messages,
  }: RestoreSessionInput): SessionAgent {
    // MessageProjectionItem is a reduced view. Prefer the original full
    // snapshot (including system roles and rich tool inputs) on every restore.
    const restoredContext = projection.messagesAuthoritative
      ? contextSnapshot({
          messages:
            projection.committedMessages ?? mapRestoredMessages(messages),
          ...(projection.committedContextData === undefined
            ? {}
            : { data: projection.committedContextData }),
        })
      : contextSnapshot({
          ...projection.initialContext,
          messages: [
            ...(projection.initialContext?.messages ?? []),
            ...mapRestoredMessages(messages),
          ],
        });
    return this.buildSession(
      projection.sessionId,
      {
        context: restoredContext,
        config: {
          ...(projection.model === undefined
            ? {}
            : {
                model: {
                  name: projection.model,
                  ...(projection.modelParameters === undefined
                    ? {}
                    : { parameters: projection.modelParameters }),
                },
              }),
          ...(projection.allowedNames === undefined
            ? {}
            : { tools: { allowedNames: projection.allowedNames } }),
          ...(projection.extensions === undefined
            ? {}
            : { extensions: projection.extensions }),
        },
        ...(projection.workspaceId === undefined
          ? {}
          : { workspaceId: projection.workspaceId }),
      },
      true,
    );
  }

  getSession(sessionId: string): SessionAgent | undefined {
    return this.sessions.get(sessionId);
  }

  captureFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): FollowUpExecutionSnapshot {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session was not found.');
    return session.captureFollowUp(input, options);
  }

  allocateFollowUpExecutionId(): string {
    return this.nextId(this.executionIdFactory, this.executionIds);
  }

  enqueueFollowUpExecution(input: {
    readonly sessionId: string;
    readonly executionId: string;
    readonly sourceInboxItemId: string;
    readonly snapshot: FollowUpExecutionSnapshot;
  }): SessionExecution {
    const session = this.sessions.get(input.sessionId);
    if (!session || !this.executionIds.has(input.executionId)) {
      throw new Error('Invalid prepared Follow-up execution.');
    }
    return session.enqueueFollowUpExecution({
      executionId: input.executionId,
      sourceInboxItemId: input.sourceInboxItemId,
      snapshot: input.snapshot,
    });
  }

  cancelFollowUpExecution(sessionId: string, executionId: string): boolean {
    return this.sessions.get(sessionId)?.cancel(executionId) ?? false;
  }
  listSessions(): SessionSummary[] {
    return [...this.sessions.values()].map((session) => session.summary());
  }
  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const summary = session.summary();
    // Preserve the established non-blocking "busy means false" behavior even
    // while terminal persistence holds the lifecycle arbiter used by Steer.
    // The locked path below still performs the authoritative idle recheck.
    if (summary.runningExecutionId !== undefined || summary.queuedCount > 0) {
      return false;
    }
    if (this.persistence) {
      return this.persistence.withSessionLifecycle(sessionId, () =>
        this.deleteSessionLocked(sessionId),
      );
    }
    return this.deleteSessionLocked(sessionId);
  }

  private async deleteSessionLocked(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (this.persistence) {
      // A child write freezes the child scope, not the parent. A stale or
      // unsettled Journal must never allow deletion of its source.
      try {
        await this.persistence.verifyRecoveryJournal();
      } catch {
        return false;
      }
      for (const child of this.persistence.projections.sessions.values()) {
        if (!child.removed && child.origin?.parentSessionId === sessionId)
          return false;
      }
    }
    if (this.hasOutstandingInbox(sessionId)) return false;
    if (!session || !session.closeIfIdle()) return false;
    if (this.persistence) {
      try {
        await this.persistence.requireSessionEvents(sessionId, [
          { type: 'session/deleted', payload: {} },
        ]);
      } catch (error) {
        if (isDurableCommittedFailure(error)) {
          // Durable delete committed; drop memory even if projection refresh failed.
        } else if (isCommitUncertain(error)) {
          // May already be durable after roll-forward — do not revive as "not deleted".
          throw error;
        } else {
          session.reviveAfterFailedDelete();
          return false;
        }
      }
    }
    this.sessions.delete(sessionId);
    return true;
  }

  private hasOutstandingInbox(sessionId: string): boolean {
    if (!this.persistence) return false;
    const records =
      this.persistence.projections.inboxRecordsBySession.get(sessionId) ?? [];
    return [...projectInbox(records).values()].some(
      (item) => item.status !== 'CONSUMED' && item.status !== 'CANCELLED',
    );
  }
}

type MessageLike = {
  role?: unknown;
  content?: unknown;
  toolCallId?: unknown;
  toolCalls?: unknown;
  isError?: unknown;
  data?: unknown;
};

function mapRestoredMessages(messages: readonly MessageLike[]) {
  return messages.map((message) => {
    if (message.role === 'user') {
      return {
        role: 'user' as const,
        content: typeof message.content === 'string' ? message.content : '',
      };
    }
    if (message.role === 'assistant') {
      return {
        role: 'assistant' as const,
        content:
          message.content === undefined
            ? null
            : (message.content as string | null),
        ...(message.toolCalls === undefined
          ? {}
          : { toolCalls: message.toolCalls as never }),
      };
    }
    return {
      role: 'tool' as const,
      content: typeof message.content === 'string' ? message.content : '',
      toolCallId:
        typeof message.toolCallId === 'string' ? message.toolCallId : '',
      ...(message.isError === undefined
        ? {}
        : { isError: Boolean(message.isError) }),
      ...(message.data === undefined
        ? {}
        : { data: structuredClone(message.data) as ToolResultData }),
    };
  });
}
