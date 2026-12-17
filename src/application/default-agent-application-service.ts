import { publicApproval } from '../runtime/approval/display.ts';
import path from 'node:path';
import { ownValue } from '../runtime/mcp/dictionary.ts';
import {
  hasSessionQueueController,
  type AgentManager,
  type CreateSessionOptions,
  type SessionAgent,
  type SessionExecution,
  type SessionSubmitOptions,
  type SessionSummary,
  type SessionScheduledExecution,
} from '../harness/contracts/agent/index.ts';
import {
  DefaultSessionAgent,
  DefaultAgentManager,
  sessionHistory,
  SessionTreeError,
  type RecoveryStart,
  type FollowUpConsumer,
} from '../agent/index.ts';
import type { AgentLoopContext } from '../harness/contracts/agent-loop/index.ts';
import type {
  ModelCatalog,
  ModelDescriptor,
} from '../harness/contracts/model/index.ts';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalService,
} from '../runtime/approval/index.ts';
import {
  createMcpRegisteredName,
  McpConfigurationError,
  McpRegistryError,
  parseMcpConfig,
  parseStoredMcpApprovalConfig,
  type McpClientManager,
  type McpRegistry,
  type McpRegisteredServer,
  type McpServerSnapshot,
  type McpToolDefinition,
} from '../runtime/mcp/index.ts';
import {
  isCommitUncertain,
  isDurableCommittedFailure,
  type ExecutionProjection,
  sessionLineage,
  type SessionProjection,
  type PersistenceBridge,
} from '../runtime/persistence/index.ts';
import type {
  Workspace,
  WorkspaceAccessCoordinator,
  WorkspaceManager,
  WorkspaceStatus,
} from '../runtime/workspace/index.ts';
import {
  DEFAULT_SKILL_DISCOVERY_LIMITS,
  discoverSkills as discoverSkillSources,
  SkillRegistryError,
  type DiscoveredSkill,
  type SkillDiscoveryRoot,
  type SkillRegistry,
} from '../runtime/skill/index.ts';
import {
  AgentApplicationError,
  type McpManagementApplicationService,
  type FollowUpApplicationService,
  type QueueControlApplicationService,
  type SteerApplicationService,
  type SkillManagementApplicationService,
  type SkillDiscoveryInfo,
  type SkillInfo,
  type RegisterSkillInput,
  type RefreshSkillInput,
  type ExecutionInfo,
  type QueueCancelResult,
  type QueueExecutionInfo,
  type QueueFollowUpInfo,
  type QueueTransitioningInfo,
  type SessionQueueView,
  type SteerInfo,
  type McpServerInfo,
  type McpServerRegistrationInput,
  type McpToolCallTrace,
  type McpToolInfo,
  type SessionInfo,
  type SessionTreeApplicationService,
} from './agent-application-service.ts';

export interface DefaultAgentApplicationServiceOptions {
  modelCatalog: ModelCatalog;
  matchesTool?: (name: string, contract?: string) => boolean;
  /** Bootstrap-owned defaults; do not mutate them during the service lifetime. */
  defaultSessionOptions?: CreateSessionOptions;
  workspaces?: WorkspaceManager;
  coordinator?: WorkspaceAccessCoordinator;
  approval?: ApprovalService;
  terminalShell?: string;
  defaultWorkspaceId?: string;
  persistence?: PersistenceBridge;
  mcpRegistry?: McpRegistry;
  mcpManager?: McpClientManager;
  /** Effective approval of the currently published binding, supplied by Composition. */
  mcpToolApproval?: (registeredName: string) => 'always' | 'never' | undefined;
  skillRegistry?: SkillRegistry;
  skillDiscoveryRoots?: readonly SkillDiscoveryRoot[];
  followUp?: FollowUpConsumer;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new AgentApplicationError('invalid_input');
}

function validId(value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) invalid();
}

function validateConfig(value: unknown, partial: boolean): void {
  if (value === undefined) return;
  if (!record(value)) invalid();
  const { model, tools, extensions } = value;
  if (model !== undefined) {
    if (!record(model)) invalid();
    if (
      (!partial && typeof model.name !== 'string') ||
      (model.name !== undefined && typeof model.name !== 'string') ||
      (model.parameters !== undefined && !record(model.parameters))
    )
      invalid();
  }
  if (tools !== undefined) {
    if (!record(tools)) invalid();
    if (
      tools.allowedNames !== undefined &&
      (!Array.isArray(tools.allowedNames) ||
        !tools.allowedNames.every((name: unknown) => typeof name === 'string'))
    )
      invalid();
  }
  if (extensions !== undefined && !record(extensions)) invalid();
}

function validateCreate(value: CreateSessionOptions | undefined): void {
  try {
    if (value === undefined) return;
    if (!record(value)) invalid();
    if (
      value.loop !== undefined &&
      ((typeof value.loop !== 'object' && typeof value.loop !== 'function') ||
        value.loop === null ||
        !('run' in value.loop) ||
        typeof value.loop.run !== 'function')
    )
      invalid();
    if (
      value.context !== undefined &&
      (!record(value.context) || !Array.isArray(value.context.messages))
    )
      invalid();
    validateConfig(value.config, false);
  } catch {
    invalid();
  }
}

/** Namespace values are whole overrides; unknown parameter/accessor values stay opaque. */
function mergeFields(
  defaults: Readonly<Record<string, unknown>> = {},
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(defaults),
      ...Object.getOwnPropertyDescriptors(overrides),
    },
  );
}

function mergeConfig(
  defaults: AgentLoopContext['config'] | undefined,
  overrides: AgentLoopContext['config'] | undefined,
): AgentLoopContext['config'] {
  const model = overrides?.model ?? defaults?.model;
  const baseParameters = defaults?.model?.parameters;
  const parameters = overrides?.model?.parameters;
  const tools =
    overrides?.tools?.allowedNames === undefined
      ? defaults?.tools
      : overrides.tools;
  return {
    ...(model === undefined
      ? {}
      : {
          model: {
            name: model.name,
            ...(baseParameters === undefined && parameters === undefined
              ? {}
              : { parameters: mergeFields(baseParameters, parameters) }),
          },
        }),
    ...(tools === undefined ? {} : { tools }),
    ...(defaults?.extensions === undefined &&
    overrides?.extensions === undefined
      ? {}
      : {
          extensions: mergeFields(defaults?.extensions, overrides?.extensions),
        }),
  };
}

/** Thin delegation only: it owns no sessions, execution state, history or queue. */
export class DefaultAgentApplicationService
  implements
    McpManagementApplicationService,
    SkillManagementApplicationService,
    FollowUpApplicationService,
    QueueControlApplicationService,
    SteerApplicationService,
    SessionTreeApplicationService
{
  private readonly manager: AgentManager;
  private readonly models: ModelCatalog;
  private readonly matchesTool: DefaultAgentApplicationServiceOptions['matchesTool'];
  private readonly defaults: CreateSessionOptions;
  private readonly workspaces: WorkspaceManager | undefined;
  private readonly coordinator: WorkspaceAccessCoordinator | undefined;
  private readonly approval: ApprovalService | undefined;
  private readonly terminalShell: string;
  private readonly defaultWorkspaceId: string | undefined;
  private readonly persistence: PersistenceBridge | undefined;
  private readonly mcpRegistry: McpRegistry | undefined;
  private readonly mcpManager: McpClientManager | undefined;
  private readonly mcpToolApproval: DefaultAgentApplicationServiceOptions['mcpToolApproval'];
  private readonly skillRegistry: SkillRegistry | undefined;
  private readonly skillDiscoveryRoots: readonly SkillDiscoveryRoot[];
  private readonly followUp: FollowUpConsumer | undefined;

  constructor(
    manager: AgentManager,
    options: DefaultAgentApplicationServiceOptions,
  ) {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    )
      invalid();
    validateCreate(options.defaultSessionOptions);
    if (
      !record(options.modelCatalog) ||
      typeof options.modelCatalog.has !== 'function' ||
      typeof options.modelCatalog.list !== 'function'
    )
      invalid();
    const defaultModel = options.defaultSessionOptions?.config?.model?.name;
    if (defaultModel !== undefined && !options.modelCatalog.has(defaultModel))
      invalid();
    this.manager = manager;
    this.models = options.modelCatalog;
    this.defaults = options.defaultSessionOptions ?? {};
    this.workspaces = options.workspaces;
    this.coordinator = options.coordinator;
    this.approval = options.approval;
    this.terminalShell = options.terminalShell ?? '';
    this.defaultWorkspaceId = options.defaultWorkspaceId;
    this.persistence = options.persistence;
    if (
      (options.mcpRegistry === undefined) !==
      (options.mcpManager === undefined)
    ) {
      invalid();
    }
    this.mcpRegistry = options.mcpRegistry;
    this.mcpManager = options.mcpManager;
    this.matchesTool = options.matchesTool;
    this.mcpToolApproval = options.mcpToolApproval;
    this.skillRegistry = options.skillRegistry;
    this.skillDiscoveryRoots = Object.freeze([
      ...(options.skillDiscoveryRoots ?? []),
    ]);
    this.followUp = options.followUp;
  }

  async createSession(options?: CreateSessionOptions): Promise<SessionInfo> {
    validateCreate(options);
    const modelId =
      options?.config?.model?.name ?? this.defaults.config?.model?.name;
    if (modelId !== undefined && !this.models.has(modelId)) invalid();
    const workspaceId =
      options?.workspaceId ??
      this.defaults.workspaceId ??
      this.defaultWorkspaceId;
    const assertWorkspaceUsable = (id: string): void => {
      if (!this.workspaces?.get(id)) invalid();
      const projection = this.persistence?.projections.workspaces.get(id);
      if (projection?.removed) invalid();
    };
    if (workspaceId !== undefined) assertWorkspaceUsable(workspaceId);
    const create = async (): Promise<SessionInfo> => {
      // Re-validate under the lifecycle lock: delete may have completed while waiting.
      if (workspaceId !== undefined) assertWorkspaceUsable(workspaceId);
      const session = this.manager.createSession({
        ...this.defaults,
        ...options,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        config: mergeConfig(this.defaults.config, options?.config),
      });
      if (
        this.persistence &&
        'ensureCreated' in session &&
        typeof (session as { ensureCreated?: () => Promise<void> })
          .ensureCreated === 'function'
      ) {
        await (
          session as { ensureCreated: () => Promise<void> }
        ).ensureCreated();
      }
      if (workspaceId !== undefined) {
        // Workspace may have been removed if lock was not held; re-check before bind.
        assertWorkspaceUsable(workspaceId);
        this.workspaces?.bindSession(workspaceId, session.sessionId);
      }
      return Object.freeze({ sessionId: session.sessionId });
    };
    try {
      if (this.persistence && workspaceId !== undefined) {
        return await this.persistence.lifecycle.withShared(workspaceId, create);
      }
      return await create();
    } catch (error) {
      if (error instanceof AgentApplicationError) throw error;
      throw new AgentApplicationError('operation_failed');
    }
  }

  async branchSession(
    sourceId: string,
    executionId: string,
  ): Promise<SessionInfo> {
    validId(executionId);
    const parent = this.session(sourceId);
    const manager = this.manager;
    if (!this.persistence) throw new SessionTreeError('PERSISTENCE_REQUIRED');
    if (!(manager instanceof DefaultAgentManager))
      throw new SessionTreeError('BINDING_UNAVAILABLE');
    const workspaceId = parent.getWorkspaceId?.();
    const create = async () => {
      const child = await manager.branchSession(
        sourceId,
        executionId,
        async (binding) => {
          const matches = this.matchesTool;
          if (
            binding.workspaceId !== workspaceId ||
            (workspaceId && !this.workspaces?.get(workspaceId)) ||
            (binding.model !== undefined && !this.models.has(binding.model)) ||
            (matches &&
              binding.allowedNames?.some(
                (name) =>
                  !matches(
                    name,
                    binding.requestTools?.find((tool) => tool.name === name)
                      ?.contract,
                  ),
              ))
          ) {
            throw new SessionTreeError('BINDING_UNAVAILABLE');
          }
          if (binding.skillIds.length) {
            try {
              await this.validateSkills(
                this.skills(),
                workspaceId,
                binding.skillIds,
              );
            } catch {
              throw new SessionTreeError('BINDING_UNAVAILABLE');
            }
          }
        },
        (id) => {
          if (
            workspaceId !== undefined &&
            !this.workspaces?.bindSession(workspaceId, id)
          )
            throw new SessionTreeError('BRANCH_COMMIT_FAILED');
        },
      );
      return Object.freeze({ sessionId: child.sessionId });
    };
    try {
      return await (workspaceId === undefined
        ? create()
        : this.persistence.lifecycle.withShared(workspaceId, create));
    } catch (error) {
      if (error instanceof SessionTreeError) throw error;
      throw new SessionTreeError('BRANCH_COMMIT_FAILED');
    }
  }

  private treeSession(id: string) {
    this.session(id);
    if (!this.persistence) throw new SessionTreeError('PERSISTENCE_REQUIRED');
    const state = this.persistence.projections;
    const session = state.sessions.get(id);
    if (!session || session.removed)
      throw new SessionTreeError('SESSION_UNAVAILABLE');
    return { session, state };
  }

  getSessionLineage(id: string) {
    const { state } = this.treeSession(id);
    return Object.freeze(sessionLineage(state, id).map(treeNode));
  }

  listSessionBranches(id: string) {
    const { state } = this.treeSession(id);
    return Object.freeze(
      [...state.sessions.values()]
        .filter(
          (child) =>
            !child.removed &&
            child.origin?.parentSessionId === id &&
            this.manager.getSession(child.sessionId),
        )
        .map(treeNode),
    );
  }

  getSessionHistory(id: string) {
    const { session, state } = this.treeSession(id);
    return sessionHistory(state, session);
  }

  listModels(): readonly ModelDescriptor[] {
    try {
      return this.models.list();
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getSessionModel(sessionId: string): string {
    try {
      const model = this.session(sessionId).getModel();
      if (model === undefined) throw new Error();
      return model;
    } catch (error) {
      if (error instanceof AgentApplicationError) throw error;
      throw new AgentApplicationError('operation_failed');
    }
  }

  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    if (
      typeof modelId !== 'string' ||
      !modelId.trim() ||
      !this.models.has(modelId)
    )
      invalid();
    const session = this.session(sessionId);
    try {
      await session.setModel(modelId);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  listSessions(): SessionSummary[] {
    try {
      return this.manager.listSessions();
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const session = this.session(sessionId);
    if (this.followUp?.hasOutstanding(sessionId)) return false;
    const workspaceId = session.getWorkspaceId?.();
    try {
      const removed = await this.manager.deleteSession(sessionId);
      if (removed && workspaceId !== undefined) {
        this.workspaces?.unbindSession(workspaceId, sessionId);
      }
      return removed;
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  listSessionExecutions(sessionId: string): readonly ExecutionInfo[] {
    this.session(sessionId);
    if (!this.persistence) return Object.freeze([]);
    try {
      return Object.freeze(
        [...this.persistence.projections.executions.values()]
          .filter((item) => item.sessionId === sessionId)
          .map((item) => toExecutionInfo(item)),
      );
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getExecution(
    sessionId: string,
    executionId: string,
  ): ExecutionInfo | undefined {
    validId(executionId);
    this.session(sessionId);
    if (!this.persistence) return undefined;
    try {
      const execution =
        this.persistence.projections.executions.get(executionId);
      if (!execution || execution.sessionId !== sessionId) return undefined;
      return toExecutionInfo(execution);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getSessionQueue(sessionId: string): SessionQueueView {
    const session = this.session(sessionId);
    if (!hasSessionQueueController(session)) {
      throw new AgentApplicationError('operation_failed');
    }
    try {
      const scheduler = session.getQueueSnapshot();
      const scheduledIds = new Set<string>();
      const scheduledSources = new Set<string>();
      const toQueueExecution = (
        item: SessionScheduledExecution,
      ): QueueExecutionInfo => {
        scheduledIds.add(item.executionId);
        if (item.sourceInboxItemId)
          scheduledSources.add(item.sourceInboxItemId);
        const durable = this.persistence?.projections.executions.get(
          item.executionId,
        );
        return Object.freeze({
          executionId: item.executionId,
          sessionId,
          state: item.state,
          createdAt: durable?.createdAt ?? item.submittedAt,
          ...(durable?.startedAt === undefined && item.startedAt === undefined
            ? {}
            : { startedAt: durable?.startedAt ?? item.startedAt }),
          ...(item.sourceInboxItemId === undefined
            ? {}
            : { sourceInboxItemId: item.sourceInboxItemId }),
        });
      };
      const runningExecution =
        scheduler.runningExecution === undefined
          ? undefined
          : toQueueExecution(scheduler.runningExecution);
      const queuedExecutions = scheduler.queuedExecutions.map(toQueueExecution);

      const pendingFollowUps: QueueFollowUpInfo[] = [];
      const claimedFollowUps: QueueFollowUpInfo[] = [];
      const steers: SteerInfo[] = [];
      for (const item of this.followUp?.listInbox(sessionId) ?? []) {
        if (item.type === 'STEER') {
          if (!item.targetExecutionId) continue;
          steers.push(
            Object.freeze({
              inboxItemId: item.inboxItemId,
              sessionId,
              targetExecutionId: item.targetExecutionId,
              status: item.status,
              createdAt: item.createdAt,
              ...(item.steerResult === undefined
                ? {}
                : {
                    outcome: item.steerResult.status,
                    ...(item.steerResult.status === 'REROUTED'
                      ? {
                          derivedFollowUpInboxItemId:
                            item.steerResult.derivedFollowUpInboxItemId,
                        }
                      : {}),
                  }),
            }),
          );
          continue;
        }
        if (item.status !== 'PENDING' && item.status !== 'CLAIMED') continue;
        if (
          scheduledSources.has(item.inboxItemId) ||
          this.persistence?.projections.executionByInboxItem.has(
            item.inboxItemId,
          )
        ) {
          continue;
        }
        const view: QueueFollowUpInfo = Object.freeze({
          inboxItemId: item.inboxItemId,
          sessionId,
          status: item.status,
          createdAt: item.createdAt,
          ...(item.lease === undefined
            ? {}
            : {
                leaseId: item.lease.leaseId,
                leaseOwnerId: item.lease.ownerId,
                leaseExpiresAt: item.lease.expiresAt,
              }),
        });
        (item.status === 'PENDING' ? pendingFollowUps : claimedFollowUps).push(
          view,
        );
      }

      const transitioningItems: QueueTransitioningInfo[] = [];
      for (const execution of this.persistence?.projections.executions.values() ??
        []) {
        if (
          execution.sessionId !== sessionId ||
          execution.sourceInboxItemId === undefined ||
          scheduledIds.has(execution.executionId) ||
          (execution.status !== 'CREATED' && execution.status !== 'STARTED')
        ) {
          continue;
        }
        transitioningItems.push(
          Object.freeze({
            inboxItemId: execution.sourceInboxItemId,
            executionId: execution.executionId,
            sessionId,
            executionStatus: execution.status,
            createdAt: execution.createdAt,
          }),
        );
      }
      return Object.freeze({
        sessionId,
        consistency: 'WEAK',
        ...(runningExecution === undefined ? {} : { runningExecution }),
        queuedExecutions: Object.freeze(queuedExecutions),
        pendingFollowUps: Object.freeze(pendingFollowUps),
        claimedFollowUps: Object.freeze(claimedFollowUps),
        transitioningItems: Object.freeze(transitioningItems),
        steers: Object.freeze(steers),
      });
    } catch (error) {
      if (error instanceof AgentApplicationError) throw error;
      throw new AgentApplicationError('operation_failed');
    }
  }

  async cancelInboxItem(
    sessionId: string,
    inboxItemId: string,
    reason?: string,
  ): Promise<QueueCancelResult> {
    validId(inboxItemId);
    if (reason !== undefined && (typeof reason !== 'string' || !reason.trim()))
      invalid();
    this.session(sessionId);
    if (!this.followUp) {
      return Object.freeze({
        target: 'INBOX',
        status: 'NOT_FOUND',
        inboxItemId,
      });
    }
    try {
      const decision = await this.followUp.cancelInboxItem(
        sessionId,
        inboxItemId,
        reason,
      );
      if (decision.status === 'CONSUMED_FOLLOW_UP') {
        const forwarded = await this.cancelExecution(
          sessionId,
          decision.executionId,
        );
        return Object.freeze({
          target: 'INBOX',
          status: forwarded.status,
          inboxItemId,
          executionId: decision.executionId,
        });
      }
      if (decision.status === 'ALREADY_PROCESSED_STEER') {
        return Object.freeze({
          target: 'INBOX',
          status: 'ALREADY_PROCESSED',
          inboxItemId,
        });
      }
      return Object.freeze({
        target: 'INBOX',
        status: decision.status,
        inboxItemId,
      });
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async recoverExecution(
    sessionId: string,
    executionId: string,
  ): Promise<RecoveryStart> {
    validId(sessionId);
    validId(executionId);
    if (!this.persistence) return { status: 'PERSISTENCE_REQUIRED' };
    const session = this.manager.getSession(sessionId);
    if (!session) return { status: 'NOT_FOUND' };
    if (!(session instanceof DefaultSessionAgent) || !session.recovery)
      throw new AgentApplicationError('operation_failed');
    try {
      const workspace = session.getWorkspaceId();
      const start = await session.recovery.start(
        executionId,
        () =>
          workspace !== undefined &&
          this.coordinator?.safety(workspace) === 'UNSAFE',
        (name) => this.models.has(name),
      );
      if (start.status !== 'CREATED') return start;
      const completion = start.completion.catch(() => {
        throw new AgentApplicationError('operation_failed');
      });
      void completion.catch(() => {});
      return Object.freeze({ ...start, completion });
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getRecovery(recoveryId: string) {
    validId(recoveryId);
    return structuredClone(
      this.persistence?.projections.recoveries.get(recoveryId),
    );
  }

  async cancelRecovery(recoveryId: string) {
    const record = this.getRecovery(recoveryId);
    if (!record) return false;
    const session = this.manager.getSession(record.sessionId);
    if (!(session instanceof DefaultSessionAgent) || !session.recovery)
      return false;
    try {
      return await session.recovery.cancel(record.executionId, recoveryId);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async cancelExecution(
    sessionId: string,
    executionId: string,
  ): Promise<QueueCancelResult> {
    validId(executionId);
    const session = this.session(sessionId);
    if (!hasSessionQueueController(session)) {
      throw new AgentApplicationError('operation_failed');
    }
    try {
      const status = await session.cancelExecution(executionId);
      if (status !== 'NOT_FOUND') {
        return Object.freeze({
          target: 'EXECUTION',
          status,
          executionId,
        });
      }
      const durable = this.persistence?.projections.executions.get(executionId);
      const terminalStatus =
        !durable || durable.sessionId !== sessionId
          ? 'NOT_FOUND'
          : durable.status === 'CANCELLED'
            ? 'ALREADY_CANCELLED'
            : durable.status === 'COMPLETED' ||
                durable.status === 'FAILED' ||
                durable.status === 'INTERRUPTED'
              ? 'ALREADY_TERMINAL'
              : 'TRANSITIONING_RETRY';
      return Object.freeze({
        target: 'EXECUTION',
        status: terminalStatus,
        executionId,
      });
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  submit(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): SessionExecution {
    if (typeof input !== 'string' || input.trim().length === 0) invalid();
    const modelId = options?.config?.model?.name;
    try {
      if (options !== undefined && !record(options)) invalid();
      validateConfig(options?.config, true);
    } catch {
      invalid();
    }
    if (modelId !== undefined && !this.models.has(modelId)) invalid();
    const session = this.session(sessionId);
    try {
      return session.submit(input, options);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async submitFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ) {
    if (typeof input !== 'string' || input.trim().length === 0) invalid();
    const modelId = options?.config?.model?.name;
    try {
      if (options !== undefined && !record(options)) invalid();
      validateConfig(options?.config, true);
    } catch {
      invalid();
    }
    if (modelId !== undefined && !this.models.has(modelId)) invalid();
    this.session(sessionId);
    if (!this.followUp) throw new AgentApplicationError('operation_failed');
    try {
      return await this.followUp.submitFollowUp(sessionId, input, options);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async submitSteer(
    sessionId: string,
    targetExecutionId: string,
    content: string,
  ) {
    validId(targetExecutionId);
    if (typeof content !== 'string' || content.trim().length === 0) invalid();
    this.session(sessionId);
    if (!this.followUp) throw new AgentApplicationError('operation_failed');
    try {
      return await this.followUp.submitSteer(
        sessionId,
        targetExecutionId,
        content,
      );
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getSteer(sessionId: string, inboxItemId: string) {
    validId(inboxItemId);
    this.session(sessionId);
    const item = this.followUp?.getInboxItem(sessionId, inboxItemId);
    if (!item || item.type !== 'STEER' || !item.targetExecutionId) {
      return undefined;
    }
    return Object.freeze({
      inboxItemId,
      sessionId,
      targetExecutionId: item.targetExecutionId,
      status: item.status,
      createdAt: item.createdAt,
      ...(item.steerResult === undefined
        ? {}
        : {
            outcome: item.steerResult.status,
            ...(item.steerResult.status === 'REROUTED'
              ? {
                  derivedFollowUpInboxItemId:
                    item.steerResult.derivedFollowUpInboxItemId,
                }
              : {}),
          }),
    });
  }

  cancel(sessionId: string, executionId: string): boolean {
    validId(executionId);
    const session = this.session(sessionId);
    try {
      return session.cancel(executionId);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async registerWorkspace(
    name: string,
    existingDirectory: string,
  ): Promise<Workspace> {
    if (!this.workspaces) throw new AgentApplicationError('operation_failed');
    let workspace: Workspace | undefined;
    try {
      workspace = await this.workspaces.register(name, existingDirectory);
      await this.persistWorkspaceRegistered(workspace);
      return workspace;
    } catch (error) {
      return this.finishWorkspacePersist(workspace, error);
    }
  }

  async createWorkspace(
    name: string,
    newDirectory: string,
  ): Promise<Workspace> {
    if (!this.workspaces) throw new AgentApplicationError('operation_failed');
    let workspace: Workspace | undefined;
    try {
      workspace = await this.workspaces.create(name, newDirectory);
      await this.persistWorkspaceRegistered(workspace);
      return workspace;
    } catch (error) {
      return this.finishWorkspacePersist(workspace, error);
    }
  }

  private finishWorkspacePersist(
    workspace: Workspace | undefined,
    error: unknown,
  ): Workspace {
    if (workspace && isDurableCommittedFailure(error)) {
      // Registry COMMITTED; keep memory visible to match durable truth.
      return workspace;
    }
    if (workspace && isCommitUncertain(error)) {
      // Ops may already be on disk; do not roll back as "registration absent".
      throw new AgentApplicationError('operation_failed');
    }
    if (workspace) this.rollbackWorkspace(workspace.id);
    throw new AgentApplicationError('operation_failed');
  }

  private rollbackWorkspace(workspaceId: string): void {
    try {
      this.workspaces?.remove(workspaceId);
    } catch {
      /* Best effort: keep fail-closed API result. */
    }
  }

  private async persistWorkspaceRegistered(
    workspace: Workspace,
  ): Promise<void> {
    if (!this.persistence) return;
    await this.persistence.requireWorkspaceRecords([
      {
        type: 'workspace/registered',
        payload: {
          workspaceId: workspace.id,
          name: workspace.name,
          rootPath: workspace.rootPath,
        },
      },
    ]);
  }

  listWorkspaces(): readonly Workspace[] {
    if (!this.workspaces) throw new AgentApplicationError('operation_failed');
    try {
      return this.workspaces.list();
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  getWorkspaceStatus(workspaceId: string): WorkspaceStatus {
    validId(workspaceId);
    if (!this.workspaces) throw new AgentApplicationError('operation_failed');
    try {
      return this.workspaces.status(workspaceId);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
  }

  async recoverWorkspace(workspaceId: string): Promise<void> {
    validId(workspaceId);
    if (!this.coordinator || !this.workspaces?.get(workspaceId)) {
      throw new AgentApplicationError('operation_failed');
    }
    // Never let manual recovery cover an activity still running in this process.
    if (
      this.coordinator.hasActiveAccess(workspaceId) ||
      this.coordinator.listLiveTerminalActivities(workspaceId).length > 0 ||
      this.coordinator.listLiveMcpActivities(workspaceId).length > 0
    ) {
      throw new AgentApplicationError('operation_failed');
    }
    if (this.persistence) {
      try {
        const projection =
          this.persistence.projections.workspaces.get(workspaceId);
        const covered = projection ? [...projection.openIntents] : [];
        await this.persistence.requireWorkspaceRecords([
          {
            type: 'workspace/recovered',
            payload: {
              workspaceId,
              coveredActivityIds: covered,
            },
          },
        ]);
      } catch (error) {
        if (!isDurableCommittedFailure(error)) {
          throw new AgentApplicationError('operation_failed');
        }
        // Durable truth is NORMAL even if the in-memory Projection refresh failed.
      }
    }
    this.coordinator.recover(workspaceId);
  }

  async removeWorkspace(workspaceId: string): Promise<boolean> {
    validId(workspaceId);
    if (!this.workspaces) throw new AgentApplicationError('operation_failed');
    try {
      if (this.persistence) {
        const hasDurableRefs = (): boolean =>
          (this.persistence!.projections.workspaceSessionRefs.get(workspaceId)
            ?.size ?? 0) > 0 ||
          (this.persistence!.projections.workspaceMcpRefs.get(workspaceId)
            ?.size ?? 0) > 0 ||
          (this.persistence!.projections.workspaceSkillRefs.get(workspaceId)
            ?.size ?? 0) > 0;
        // Active MCP Generations hold a long shared lifecycle lease. Reject
        // known durable references before waiting for exclusive acquisition;
        // then re-check under the lock to close the create/register race.
        if (hasDurableRefs()) {
          throw new AgentApplicationError('operation_failed');
        }
        return await this.persistence.lifecycle.withExclusive(
          workspaceId,
          async () => {
            if (hasDurableRefs()) {
              throw new AgentApplicationError('operation_failed');
            }
            try {
              await this.persistence!.requireWorkspaceRecords([
                {
                  type: 'workspace/removed',
                  payload: { workspaceId },
                },
              ]);
            } catch (error) {
              if (!isDurableCommittedFailure(error)) throw error;
              // Match memory to the already-COMMITTED removal even when replay failed.
            }
            return this.workspaces!.remove(workspaceId);
          },
        );
      }
      return this.workspaces.remove(workspaceId);
    } catch (error) {
      if (error instanceof AgentApplicationError) throw error;
      throw new AgentApplicationError('operation_failed');
    }
  }

  getSessionWorkspaceId(sessionId: string): string | undefined {
    return this.session(sessionId).getWorkspaceId?.();
  }

  getTerminalShell(): string {
    return this.terminalShell;
  }

  async discoverSkills(
    query: {
      readonly scope?: 'global' | 'workspace';
      readonly workspaceId?: string;
    } = {},
  ): Promise<SkillDiscoveryInfo> {
    const registry = this.skills();
    if (
      query.scope !== undefined &&
      query.scope !== 'global' &&
      query.scope !== 'workspace'
    ) {
      invalid();
    }
    const roots = this.currentSkillDiscoveryRoots().filter(
      (root) =>
        (query.scope === undefined || root.scope === query.scope) &&
        (query.workspaceId === undefined ||
          root.workspaceId === query.workspaceId),
    );
    try {
      const result = await discoverSkillSources(roots);
      const skills = Object.freeze(
        await Promise.all(
          result.skills.map(async (item) => {
            let candidateDigest: string | undefined;
            let files:
              | readonly {
                  readonly path: string;
                  readonly size: number;
                  readonly sha256: string;
                  readonly mediaType: string;
                }[]
              | undefined;
            const diagnostics = [...item.diagnostics];
            if (
              item.skill &&
              !item.diagnostics.some(
                (diagnostic) => diagnostic.severity === 'error',
              )
            ) {
              try {
                const inspected = await registry.generations.inspectSource(
                  item.sourcePath,
                );
                candidateDigest = inspected.digest;
                files = Object.freeze(
                  inspected.files.map((file) => Object.freeze({ ...file })),
                );
              } catch {
                diagnostics.push(
                  Object.freeze({
                    code: 'source_snapshot_failed' as const,
                    severity: 'error' as const,
                    message:
                      'Skill source could not be inspected as a complete immutable candidate.',
                    path: item.sourcePath,
                  }),
                );
              }
            }
            return Object.freeze({
              discoveryId: item.discoveryId,
              scope: item.scope,
              ...(item.workspaceId === undefined
                ? {}
                : { workspaceId: item.workspaceId }),
              sourcePath: item.sourcePath,
              ...(item.skill === undefined
                ? {}
                : { manifest: item.skill.manifest }),
              ...(candidateDigest === undefined ? {} : { candidateDigest }),
              ...(files === undefined ? {} : { files }),
              diagnostics: Object.freeze(diagnostics),
            });
          }),
        ),
      );
      return Object.freeze({
        skills,
        diagnostics: Object.freeze(
          result.diagnostics.map((diagnostic) =>
            Object.freeze({ ...diagnostic }),
          ),
        ),
      });
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  async listSkills(
    query: {
      readonly workspaceId?: string;
    } = {},
  ): Promise<readonly SkillInfo[]> {
    const registry = this.skills();
    try {
      const values = registry
        .list()
        .filter(
          (item) =>
            query.workspaceId === undefined ||
            item.scope === 'global' ||
            item.workspaceId === query.workspaceId,
        );
      return Object.freeze(
        await Promise.all(
          values.map((item) => this.skillInfo(item.registrationId)),
        ),
      );
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  async getSkill(registrationId: string): Promise<SkillInfo | undefined> {
    validId(registrationId);
    try {
      const registry = this.skills();
      if (!registry.get(registrationId)) return undefined;
      return await this.skillInfo(registrationId);
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  async registerSkill(input: RegisterSkillInput): Promise<SkillInfo> {
    if (!record(input)) invalid();
    validId(input.discoveryId);
    validId(input.confirmedDigest);
    const registry = this.skills();
    try {
      const candidate = await this.rediscoverSkill(input.discoveryId);
      if (!candidate) throw new SkillRegistryError('not_found');
      const item = await registry.register(candidate, input.confirmedDigest);
      return await this.skillInfo(item.registrationId);
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  async enableSkill(registrationId: string): Promise<SkillInfo> {
    return this.changeSkill(registrationId, true);
  }

  async disableSkill(registrationId: string): Promise<SkillInfo> {
    return this.changeSkill(registrationId, false);
  }

  async refreshSkill(input: RefreshSkillInput): Promise<SkillInfo> {
    if (!record(input)) invalid();
    validId(input.registrationId);
    validId(input.confirmedDigest);
    try {
      await this.skills().refresh(input.registrationId, input.confirmedDigest);
      return await this.skillInfo(input.registrationId);
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  async removeSkill(registrationId: string): Promise<boolean> {
    validId(registrationId);
    try {
      await this.skills().remove(registrationId);
      return true;
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  private async validateSkills(
    registry: SkillRegistry,
    workspaceId: string | undefined,
    registrationIds: readonly string[],
  ) {
    for (const id of registrationIds) {
      validId(id);
      const item = registry.get(id);
      if (
        !item ||
        !item.enabled ||
        !item.trusted ||
        (item.scope === 'workspace' && item.workspaceId !== workspaceId)
      ) {
        throw new AgentApplicationError('invalid_input');
      }
      const sourceState = await registry.sourceState(id);
      if (
        sourceState === 'SOURCE_MISSING' ||
        sourceState === 'SOURCE_INVALID'
      ) {
        throw new AgentApplicationError('invalid_input');
      }
    }
  }

  async setSessionSkills(
    sessionId: string,
    registrationIds: readonly string[],
  ): Promise<void> {
    const session = this.session(sessionId);
    const registry = this.skills();
    if (
      !Array.isArray(registrationIds) ||
      new Set(registrationIds).size !== registrationIds.length
    ) {
      invalid();
    }
    try {
      await this.validateSkills(
        registry,
        session.getWorkspaceId?.(),
        registrationIds,
      );
    } catch (error) {
      throw this.mapSkillError(error);
    }
    if (!this.persistence) throw new AgentApplicationError('operation_failed');
    try {
      await this.persistence.requireSessionEvents(sessionId, [
        {
          type: 'skill/selection_changed',
          payload: { skillIds: [...registrationIds] },
        },
      ]);
    } catch (error) {
      if (isDurableCommittedFailure(error)) {
        try {
          await registry.recoverCommittedProjection();
          return;
        } catch {
          throw new AgentApplicationError('operation_failed');
        }
      }
      throw new AgentApplicationError('operation_failed');
    }
  }

  getSessionSkills(sessionId: string): readonly string[] {
    this.session(sessionId);
    return Object.freeze([
      ...(this.persistence?.projections.sessionSkillSelections.get(sessionId) ??
        []),
    ]);
  }

  submitWithSkill(
    sessionId: string,
    registrationId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): SessionExecution {
    if (!this.getSessionSkills(sessionId).includes(registrationId)) {
      throw new AgentApplicationError('invalid_input');
    }
    return this.submit(sessionId, input, {
      ...options,
      activateSkillId: registrationId,
    });
  }

  private skills(): SkillRegistry {
    if (!this.skillRegistry || !this.persistence) {
      throw new AgentApplicationError('operation_failed');
    }
    return this.skillRegistry;
  }

  private currentSkillDiscoveryRoots(): readonly SkillDiscoveryRoot[] {
    const roots = [...this.skillDiscoveryRoots];
    for (const workspace of this.workspaces?.list() ?? []) {
      roots.push({
        scope: 'workspace',
        workspaceId: workspace.id,
        rootPath: path.join(workspace.rootPath, '.agents', 'skills'),
      });
    }
    const unique = new Map<string, SkillDiscoveryRoot>();
    for (const root of roots) {
      const key = `${root.scope}\0${root.workspaceId ?? ''}\0${path.resolve(root.rootPath)}`;
      unique.set(key, root);
    }
    return Object.freeze(
      [...unique.values()].map((root) => Object.freeze({ ...root })),
    );
  }

  private async rediscoverSkill(
    discoveryId: string,
  ): Promise<DiscoveredSkill | undefined> {
    const roots = this.currentSkillDiscoveryRoots();
    const batchSize = DEFAULT_SKILL_DISCOVERY_LIMITS.maxRoots;
    for (let offset = 0; offset < roots.length; offset += batchSize) {
      const discovered = await discoverSkillSources(
        roots.slice(offset, offset + batchSize),
      );
      const candidate = discovered.skills.find(
        (item) => item.discoveryId === discoveryId,
      );
      if (candidate) return candidate;
    }
    return undefined;
  }

  private async skillInfo(registrationId: string): Promise<SkillInfo> {
    const registry = this.skills();
    const item = registry.get(registrationId);
    if (!item) throw new SkillRegistryError('not_found');
    const generation = await registry.generations.get(item.generationId);
    return Object.freeze({
      ...item,
      sourceState: await registry.sourceState(registrationId),
      resources: Object.freeze(
        generation.manifest.files
          .map((file) => file.path)
          .filter((file) => file !== 'SKILL.md'),
      ),
      files: Object.freeze(
        generation.manifest.files.map((file) => Object.freeze({ ...file })),
      ),
    });
  }

  private async changeSkill(
    registrationId: string,
    enabled: boolean,
  ): Promise<SkillInfo> {
    validId(registrationId);
    try {
      if (enabled) await this.skills().enable(registrationId);
      else await this.skills().disable(registrationId);
      return await this.skillInfo(registrationId);
    } catch (error) {
      throw this.mapSkillError(error);
    }
  }

  private mapSkillError(error: unknown): AgentApplicationError {
    if (error instanceof AgentApplicationError) return error;
    if (error instanceof SkillRegistryError && error.code === 'not_found') {
      return new AgentApplicationError('skill_not_found');
    }
    return new AgentApplicationError('operation_failed');
  }

  listPendingApprovals(
    sessionId?: string,
    executionId?: string,
  ): readonly ApprovalRequest[] {
    if (!this.approval) throw new AgentApplicationError('operation_failed');
    if (sessionId !== undefined) validId(sessionId);
    if (executionId !== undefined) validId(executionId);
    return this.approval.listPending(sessionId, executionId);
  }

  getApproval(sessionId: string, id: string) {
    validId(sessionId);
    validId(id);
    return this.approval?.get(id, sessionId);
  }

  async decideApproval(
    ...args: [string, string, ApprovalDecision] | [string, ApprovalDecision]
  ): Promise<ApprovalRequest> {
    const [sessionId, id, decision] =
      args.length === 3 ? args : ([undefined, ...args] as const);
    if (sessionId !== undefined) validId(sessionId);
    validId(id);
    if (!this.approval) throw new AgentApplicationError('operation_failed');
    return this.approval.decide(id, decision, sessionId);
  }

  subscribeApprovals(listener: (request: ApprovalRequest) => void): () => void {
    if (!this.approval) throw new AgentApplicationError('operation_failed');
    return this.approval.subscribe((request) =>
      listener(publicApproval(request)),
    );
  }

  listMcpServers(): readonly McpServerInfo[] {
    const { registry, manager } = this.mcp();
    try {
      return Object.freeze(
        registry
          .list()
          .map((item) =>
            this.mcpServerInfo(item, manager.getServer(item.serverId)),
          ),
      );
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  getMcpServer(serverId: string): McpServerInfo | undefined {
    validId(serverId);
    const { registry, manager } = this.mcp();
    try {
      const item = registry.get(serverId);
      return item === undefined
        ? undefined
        : this.mcpServerInfo(item, manager.getServer(serverId));
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  async registerMcpServer(
    serverId: string,
    input: McpServerRegistrationInput,
  ): Promise<McpServerInfo> {
    const { registry } = this.mcp();
    const parsed = this.parseMcpRegistration(serverId, input);
    try {
      const approval =
        parsed.approval ??
        parseStoredMcpApprovalConfig(
          this.persistence?.projections.mcpApproval ?? {
            default: 'always',
            tools: {},
          },
        );
      await registry.register(serverId, parsed.config, approval);
      return this.requiredMcpServer(serverId);
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  async updateMcpServer(
    serverId: string,
    input: McpServerRegistrationInput,
  ): Promise<McpServerInfo> {
    const { registry } = this.mcp();
    const parsed = this.parseMcpRegistration(serverId, input);
    try {
      const current = registry.get(serverId);
      if (!current) throw new McpRegistryError('not_found');
      await registry.update(
        serverId,
        parsed.config,
        parsed.approval ?? current.approval,
        parsed.approval !== undefined,
      );
      return this.requiredMcpServer(serverId);
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  async enableMcpServer(serverId: string): Promise<McpServerInfo> {
    return this.changeMcpServer(serverId, 'enable');
  }

  async disableMcpServer(serverId: string): Promise<McpServerInfo> {
    return this.changeMcpServer(serverId, 'disable');
  }

  async removeMcpServer(serverId: string): Promise<boolean> {
    validId(serverId);
    const { registry } = this.mcp();
    try {
      if (!registry.get(serverId)) {
        throw new McpRegistryError('not_found');
      }
      await registry.remove(serverId);
      return true;
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  async reconnectMcpServer(serverId: string): Promise<McpServerInfo> {
    validId(serverId);
    const { manager } = this.mcp();
    try {
      if (!this.mcpRegistry?.get(serverId)) {
        throw new McpRegistryError('not_found');
      }
      await manager.reconnect(serverId);
      return this.requiredMcpServer(serverId);
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  async refreshMcpServerTools(serverId: string): Promise<McpServerInfo> {
    validId(serverId);
    const { manager } = this.mcp();
    try {
      if (!this.mcpRegistry?.get(serverId)) {
        throw new McpRegistryError('not_found');
      }
      await manager.refreshTools(serverId);
      return this.requiredMcpServer(serverId);
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  listMcpTools(serverId?: string): readonly McpToolInfo[] {
    if (serverId !== undefined) validId(serverId);
    const { registry, manager } = this.mcp();
    try {
      const directory = manager.getDirectory();
      const tools: McpToolInfo[] = [];
      for (const registration of registry.list()) {
        if (serverId !== undefined && registration.serverId !== serverId) {
          continue;
        }
        const snapshot = manager.getServer(registration.serverId);
        const published = directory.servers[registration.serverId];
        const definitions = published?.tools ?? snapshot?.lastKnownTools ?? [];
        for (const definition of definitions) {
          const registeredName = createMcpRegisteredName(
            registration.serverId,
            definition.name,
          );
          const available =
            published?.tools.some((item) => item.name === definition.name) ===
            true;
          tools.push(
            this.mcpToolInfo(
              registration,
              snapshot,
              definition,
              registeredName,
              available,
              published?.generationId,
              published?.toolRevisions[definition.name],
            ),
          );
        }
      }
      return Object.freeze(
        tools.sort((left, right) =>
          left.registeredName.localeCompare(right.registeredName),
        ),
      );
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  getMcpTool(registeredName: string): McpToolInfo | undefined {
    validId(registeredName);
    return this.listMcpTools().find(
      (item) => item.registeredName === registeredName,
    );
  }

  listMcpToolCallTraces(sessionId?: string): readonly McpToolCallTrace[] {
    if (sessionId !== undefined) {
      validId(sessionId);
      this.session(sessionId);
    }
    if (!this.persistence) return Object.freeze([]);
    try {
      const results = this.persistence.projections.toolResults;
      const approvals = new Map<string, string[]>();
      for (const item of this.persistence.projections.approvals) {
        if (!item.callEventId) continue;
        const list = approvals.get(item.callEventId) ?? [];
        list.push(
          item.type === 'requested'
            ? 'requested'
            : `resolved:${item.status ?? 'unknown'}`,
        );
        approvals.set(item.callEventId, list);
      }
      return Object.freeze(
        this.persistence.projections.toolCalls
          .filter(
            (item) =>
              item.name.startsWith('mcp__') &&
              (sessionId === undefined || item.sessionId === sessionId),
          )
          .map((item): McpToolCallTrace => {
            const result = item.resultEventId
              ? results.get(item.resultEventId)
              : undefined;
            const artifacts =
              result?.data?.content.flatMap((block) =>
                block.type === 'artifact'
                  ? [block.artifact]
                  : block.type === 'embedded_resource' && block.artifact
                    ? [block.artifact]
                    : [],
              ) ?? [];
            const error = record(result?.error) ? result.error : undefined;
            return Object.freeze({
              timestamp: item.timestamp,
              sessionId: item.sessionId,
              ...(item.executionId === undefined
                ? {}
                : { executionId: item.executionId }),
              toolCallId: item.toolCallId,
              toolName: item.name,
              ...(item.binding?.source !== 'mcp'
                ? {}
                : {
                    serverId: item.binding.sourceId,
                    originalName: item.binding.originalName,
                    generationId: item.binding.generationId,
                    toolRevision: item.binding.toolRevision,
                  }),
              ...(result === undefined ? {} : { resultStatus: result.status }),
              ...(typeof error?.code === 'string'
                ? { errorCode: error.code }
                : {}),
              uncertain:
                item.invocationOutcome === undefined ||
                item.invocationOutcome === 'outcome_unknown',
              outcome: item.invocationOutcome ?? 'unclassified',
              ...(item.invocationPhase === undefined
                ? {}
                : { invocationPhase: item.invocationPhase }),
              approvalHistory: Object.freeze([
                ...(approvals.get(item.eventId) ?? []),
              ]),
              artifactReferences: Object.freeze(
                artifacts.map((artifact) => structuredClone(artifact)),
              ),
            });
          })
          .sort((left, right) => left.timestamp.localeCompare(right.timestamp)),
      );
    } catch (error) {
      if (error instanceof AgentApplicationError) throw error;
      throw new AgentApplicationError('operation_failed');
    }
  }

  private mcp(): { registry: McpRegistry; manager: McpClientManager } {
    if (!this.mcpRegistry || !this.mcpManager) {
      throw new AgentApplicationError('operation_failed');
    }
    return { registry: this.mcpRegistry, manager: this.mcpManager };
  }

  private parseMcpRegistration(
    serverId: string,
    input: McpServerRegistrationInput,
  ): McpServerRegistrationInput {
    validId(serverId);
    try {
      if (!record(input) || !('config' in input)) invalid();
      const parsed = parseMcpConfig({
        servers: { [serverId]: input.config },
        ...(input.approval === undefined ? {} : { approval: input.approval }),
      });
      return {
        config: parsed.servers[serverId]!,
        ...(input.approval === undefined ? {} : { approval: parsed.approval }),
      };
    } catch {
      invalid();
    }
  }

  private async changeMcpServer(
    serverId: string,
    action: 'enable' | 'disable',
  ): Promise<McpServerInfo> {
    validId(serverId);
    const { registry } = this.mcp();
    try {
      await registry[action](serverId);
      return this.requiredMcpServer(serverId);
    } catch (error) {
      throw this.mapMcpError(error);
    }
  }

  private requiredMcpServer(serverId: string): McpServerInfo {
    const item = this.getMcpServer(serverId);
    if (!item) throw new AgentApplicationError('mcp_server_not_found');
    return item;
  }

  private mcpServerInfo(
    registration: McpRegisteredServer,
    snapshot: McpServerSnapshot | undefined,
  ): McpServerInfo {
    return Object.freeze({
      serverId: registration.serverId,
      transport: registration.config.transport,
      protocolMode: registration.config.protocol.mode,
      enabled: registration.config.enabled,
      state: snapshot?.state ?? 'CLOSED',
      ...(snapshot?.negotiatedProtocolVersion === undefined
        ? {}
        : { negotiatedProtocolVersion: snapshot.negotiatedProtocolVersion }),
      ...(snapshot?.protocolEra === undefined
        ? {}
        : { protocolEra: snapshot.protocolEra }),
      ...(snapshot?.lastError === undefined
        ? {}
        : { lastError: structuredClone(snapshot.lastError) }),
      reconnectAttempt: snapshot?.reconnectAttempt ?? 0,
      ...(snapshot?.nextReconnectAt === undefined
        ? {}
        : { nextReconnectAt: snapshot.nextReconnectAt }),
      toolCount: snapshot?.lastKnownTools.length ?? 0,
      ...(snapshot?.currentGenerationId === undefined
        ? {}
        : { currentGenerationId: snapshot.currentGenerationId }),
      drainingGenerationCount: snapshot?.drainingGenerationCount ?? 0,
      ...(registration.config.workspace === undefined
        ? {}
        : { workspaceId: registration.config.workspace.id }),
    });
  }

  private mcpToolInfo(
    registration: McpRegisteredServer,
    snapshot: McpServerSnapshot | undefined,
    definition: McpToolDefinition,
    registeredName: string,
    available: boolean,
    generationId: string | undefined,
    toolRevision: string | undefined,
  ): McpToolInfo {
    const workspace = registration.config.workspace;
    const workspaceAccess =
      workspace === undefined
        ? 'none'
        : (ownValue(workspace.toolAccess, definition.name) ??
          workspace.defaultAccess);
    const configuredApproval =
      ownValue(registration.approval.tools, registeredName) ??
      registration.approval.default;
    const approval = available
      ? (this.mcpToolApproval?.(registeredName) ?? 'always')
      : 'always';
    return Object.freeze({
      registeredName,
      serverId: registration.serverId,
      originalName: definition.name,
      available,
      ...(definition.title === undefined ? {} : { title: definition.title }),
      ...(definition.description === undefined
        ? {}
        : { description: definition.description }),
      approval,
      configuredApproval,
      workspaceAccess,
      ...(workspace === undefined ? {} : { workspaceId: workspace.id }),
      ...(generationId === undefined ? {} : { generationId }),
      ...(toolRevision === undefined ? {} : { toolRevision }),
      inputSchema: structuredClone(definition.inputSchema),
      ...(definition.outputSchema === undefined
        ? {}
        : { outputSchema: structuredClone(definition.outputSchema) }),
      ...(!available
        ? {
            unavailableReason:
              snapshot?.lastError?.code ?? snapshot?.state ?? 'CLOSED',
          }
        : {}),
    });
  }

  private mapMcpError(error: unknown): AgentApplicationError {
    if (error instanceof AgentApplicationError) return error;
    if (error instanceof McpConfigurationError) {
      return new AgentApplicationError('invalid_input');
    }
    if (error instanceof McpRegistryError) {
      if (error.code === 'not_found') {
        return new AgentApplicationError('mcp_server_not_found');
      }
      if (
        error.code === 'already_exists' ||
        error.code === 'invalid_workspace'
      ) {
        return new AgentApplicationError('invalid_input');
      }
    }
    return new AgentApplicationError('operation_failed');
  }

  private session(sessionId: string): SessionAgent {
    validId(sessionId);
    let session: SessionAgent | undefined;
    try {
      session = this.manager.getSession(sessionId);
    } catch {
      throw new AgentApplicationError('operation_failed');
    }
    if (!session) throw new AgentApplicationError('session_not_found');
    return session;
  }
}

function toExecutionInfo(item: ExecutionProjection): ExecutionInfo {
  const recoveryIds = [...item.recoveryIds];
  return Object.freeze({
    executionId: item.executionId,
    sessionId: item.sessionId,
    status: item.status,
    ...(item.attempts.length
      ? { attempts: structuredClone(item.attempts) }
      : {}),
    ...(recoveryIds.length ? { recoveryIds } : {}),
    ...(item.input === undefined ? {} : { input: item.input }),
    ...(item.model === undefined ? {} : { model: item.model }),
    ...(item.sourceInboxItemId === undefined
      ? {}
      : { sourceInboxItemId: item.sourceInboxItemId }),
    ...(item.interrupted === undefined
      ? {}
      : { interrupted: item.interrupted }),
    ...(item.result === undefined ? {} : { result: item.result }),
    ...(item.error === undefined ? {} : { error: item.error }),
  });
}

function treeNode(session: SessionProjection) {
  return Object.freeze({
    sessionId: session.sessionId,
    ...(session.origin ? { origin: Object.freeze({ ...session.origin }) } : {}),
  });
}
