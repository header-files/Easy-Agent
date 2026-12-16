import { createHash, randomUUID } from 'node:crypto';
import type {
  ToolHandler,
  ToolExecutionContext,
  ToolSpec,
} from '../../harness/contracts/tool/index.ts';
import type { PersistenceBridge } from '../persistence/index.ts';
import {
  invocationObserver,
  type ToolInvocationOutcome,
} from '../tool/tool-invocation.ts';
import type {
  DefaultToolRegistration,
  DefaultToolRegistry,
  ToolResultCommitContext,
  ToolResultCommitHook,
} from '../tool/default-tool-registry.ts';
import type { ToolApprovalPolicy, ToolRuntimeMeta } from '../tool/tool-meta.ts';
import { compileToolSchema, copyToolSpec } from '../tool/tool-validator.ts';
import type { WorkspaceAccessCoordinator } from '../workspace/index.ts';
import {
  assertMcpServerId,
  type McpApprovalConfig,
  type McpServerConfig,
  type McpWorkspaceAccess,
} from './config.ts';
import type {
  McpClientManager,
  McpGenerationLease,
  McpToolDirectorySnapshot,
} from './client-manager.ts';
import { McpConnectionError } from './errors.ts';
import { ownValue } from './dictionary.ts';
import { type McpToolCallInput, type McpToolCallResult } from './tool-call.ts';
import {
  materializeMcpToolResult,
  type McpArtifactWriter,
} from './result-materializer.ts';

const MAX_REGISTERED_NAME_LENGTH = 64;
const DIRECT_TOOL_NAME = /^[A-Za-z0-9_-]+$/;
const DIGEST_LENGTH = 12;

export type McpToolAdapterErrorCode =
  | 'invalid_identity'
  | 'name_collision'
  | 'invalid_schema'
  | 'invalid_approval_policy'
  | 'workspace_security_unavailable'
  | 'already_published';

export class McpToolAdapterError extends Error {
  readonly code: McpToolAdapterErrorCode;

  constructor(code: McpToolAdapterErrorCode) {
    const messages: Record<McpToolAdapterErrorCode, string> = {
      invalid_identity: 'MCP tool identity is invalid.',
      name_collision: 'MCP tool registered-name collision detected.',
      invalid_schema: 'MCP tool schema is invalid or unsupported.',
      invalid_approval_policy: 'MCP tool approval policy is invalid.',
      workspace_security_unavailable:
        'Workspace-bound MCP write tools require persistence and coordination.',
      already_published: 'MCP tool directory was already published.',
    };
    super(messages[code]);
    this.name = 'McpToolAdapterError';
    this.code = code;
  }
}

export class McpToolReportedError extends Error {
  constructor() {
    super('MCP server reported a tool error.');
    this.name = 'McpToolReportedError';
  }
}

export interface McpToolIdentity {
  readonly registeredName: string;
  readonly serverId: string;
  readonly originalName: string;
  readonly directoryRevision: number;
  readonly generationId: string;
  readonly toolRevision: string;
}

export interface McpToolCaller {
  callTool(
    serverId: string,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult>;
  callGenerationTool?(
    generationId: string,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult>;
  acquireGeneration?(generationId: string): McpGenerationLease;
  setDirectoryPublisher?(
    publisher: (directory: McpToolDirectorySnapshot) => void,
  ): () => void;
}

export interface McpToolAdapterOptions {
  /** Per registered-name exception. Omitted tools remain approval=always. */
  readonly approval?: Readonly<Record<string, ToolApprovalPolicy>>;
  readonly defaultApproval?: ToolApprovalPolicy;
  /** Trusted, normalized server configuration keyed by server ID. */
  readonly serverConfigs?: Readonly<Record<string, McpServerConfig>>;
  /** Durable dynamic source used by formal management operations. */
  readonly configurationProvider?: (serverId: string) =>
    | {
        readonly config: McpServerConfig;
        readonly approval: McpApprovalConfig;
        readonly authorizationId?: string | undefined;
      }
    | undefined;
  readonly persistence?: PersistenceBridge;
  readonly coordinator?: WorkspaceAccessCoordinator;
  readonly artifactStore?: McpArtifactWriter;
}

export interface McpWorkspaceActivity {
  readonly activityId: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly toolCallId: string;
  readonly serverId: string;
  readonly originalToolName: string;
  readonly generationId: string;
  readonly access: 'write';
}

/** Package-level test bindings; production uses SHA-256. */
export interface McpToolAdapterBindings {
  readonly nameDigest?: NameDigest;
}

interface Candidate {
  readonly identity: McpToolIdentity;
  readonly spec: ToolSpec;
  readonly handler: ToolHandler;
  readonly runtimeMeta: ToolRuntimeMeta;
  readonly lifecycle: DefaultToolRegistration['lifecycle'];
  readonly resultCommit: DefaultToolRegistration['resultCommit'];
}

interface PendingMcpWrite {
  readonly activity: McpWorkspaceActivity;
  state: 'pending' | 'unsafe';
}

type NameDigest = (identity: string) => string;

function stableDigest(identity: string): string {
  return createHash('sha256')
    .update(identity)
    .digest('hex')
    .slice(0, DIGEST_LENGTH);
}

function normalizedSlug(originalName: string): string {
  const slug = originalName
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug.length === 0 ? 'tool' : slug;
}

/** Package-level test seam allows deterministic verification of digest collisions. */
export function createMcpRegisteredNameWithDigest(
  serverId: string,
  originalName: string,
  digest: NameDigest,
): string {
  try {
    assertMcpServerId(serverId);
  } catch {
    throw new McpToolAdapterError('invalid_identity');
  }
  if (
    originalName.trim().length === 0 ||
    originalName.includes('\0') ||
    typeof digest !== 'function'
  ) {
    throw new McpToolAdapterError('invalid_identity');
  }
  const prefix = `mcp__${serverId}__`;
  const direct = `${prefix}${originalName}`;
  if (
    DIRECT_TOOL_NAME.test(originalName) &&
    direct.length <= MAX_REGISTERED_NAME_LENGTH
  ) {
    return direct;
  }

  const hash = digest(`${serverId}\0${originalName}`);
  if (!/^[a-f0-9]{12}$/.test(hash)) {
    throw new McpToolAdapterError('invalid_identity');
  }
  const suffix = `__${hash}`;
  const available = MAX_REGISTERED_NAME_LENGTH - prefix.length - suffix.length;
  if (available < 1) throw new McpToolAdapterError('invalid_identity');
  return `${prefix}${normalizedSlug(originalName).slice(0, available)}${suffix}`;
}

export function createMcpRegisteredName(
  serverId: string,
  originalName: string,
): string {
  return createMcpRegisteredNameWithDigest(
    serverId,
    originalName,
    stableDigest,
  );
}

function toolDescription(
  originalName: string,
  title: string | undefined,
  description: string | undefined,
): string {
  if (description !== undefined) return description;
  if (title !== undefined) return title;
  return `MCP tool ${originalName}`;
}

function approvalFor(
  name: string,
  policies: Readonly<Record<string, ToolApprovalPolicy>>,
  fallback: ToolApprovalPolicy,
): ToolApprovalPolicy {
  const policy: unknown = ownValue(policies, name) ?? fallback;
  if (policy !== 'always' && policy !== 'never') {
    throw new McpToolAdapterError('invalid_approval_policy');
  }
  return policy;
}

/** Atomically projects each immutable MCP generation into the generic registry. */
export class McpToolAdapter {
  private readonly caller: McpToolCaller;
  private readonly approval: Readonly<Record<string, ToolApprovalPolicy>>;
  private readonly defaultApproval: ToolApprovalPolicy;
  private readonly serverConfigs: Readonly<Record<string, McpServerConfig>>;
  private readonly configurationProvider: McpToolAdapterOptions['configurationProvider'];
  private readonly persistence: PersistenceBridge | undefined;
  private readonly coordinator: WorkspaceAccessCoordinator | undefined;
  private readonly artifactStore: McpArtifactWriter | undefined;
  private readonly nameDigest: NameDigest;
  private readonly identities = new Map<string, McpToolIdentity>();
  private readonly owner = Symbol('mcp-tool-adapter');
  private readonly approvalBinding = new Map<
    string,
    {
      authorizationId: string;
      contractKey: string;
      revoked: boolean;
    }
  >();
  private readonly pendingWrites = new Map<string, PendingMcpWrite>();

  constructor(
    caller: McpClientManager | McpToolCaller,
    options: McpToolAdapterOptions = {},
    bindings: McpToolAdapterBindings = {},
  ) {
    this.caller = caller;
    this.approval = options.approval ?? Object.freeze({});
    this.defaultApproval = options.defaultApproval ?? 'always';
    if (this.defaultApproval !== 'always' && this.defaultApproval !== 'never') {
      throw new McpToolAdapterError('invalid_approval_policy');
    }
    this.serverConfigs = options.serverConfigs ?? Object.freeze({});
    this.configurationProvider = options.configurationProvider;
    this.persistence = options.persistence;
    this.coordinator = options.coordinator;
    this.artifactStore = options.artifactStore;
    this.nameDigest = bindings.nameDigest ?? stableDigest;
  }

  private async call(
    identity: McpToolIdentity,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult> {
    return this.caller.callGenerationTool
      ? this.caller.callGenerationTool(identity.generationId, input)
      : this.caller.callTool(identity.serverId, input);
  }

  private async recordInvocation(
    context: ToolExecutionContext,
    phase: 'dispatching' | 'finished',
    outcome: ToolInvocationOutcome,
  ): Promise<void> {
    const observer = invocationObserver(context);
    if (observer) return observer(phase, outcome);
    if (!this.persistence || context.sessionId === undefined) return;
    await this.persistence.requireSessionEvents(context.sessionId, [
      {
        type: 'tool/invocation',
        ...(context.executionId === undefined
          ? {}
          : { executionId: context.executionId }),
        payload: { toolCallId: context.toolCallId, phase, outcome },
      },
    ]);
  }

  private async invoke(
    identity: McpToolIdentity,
    context: ToolExecutionContext,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult> {
    if (context.signal.aborted)
      throw new McpConnectionError('connection_cancelled');
    // Commit before crossing the external-call boundary. A crash after this
    // record is conservatively unknown, even if the wire send has not begun.
    await this.recordInvocation(context, 'dispatching', 'outcome_unknown');
    if (context.signal.aborted) {
      await this.recordInvocation(context, 'finished', 'not_invoked');
      throw new McpConnectionError('connection_cancelled');
    }
    try {
      return await this.call(identity, input);
    } catch (error) {
      const outcome =
        error instanceof McpConnectionError && error.code === 'tool_unavailable'
          ? 'not_invoked'
          : error instanceof McpConnectionError &&
              error.code === 'tool_contract_changed'
            ? 'confirmed'
            : 'outcome_unknown';
      await this.recordInvocation(context, 'finished', outcome);
      throw error;
    }
  }

  private async markUnsafe(activity: McpWorkspaceActivity): Promise<void> {
    this.coordinator?.markUnsafe(activity.workspaceId);
    if (!this.persistence) return;
    try {
      await this.persistence.requireWorkspaceRecords([
        {
          type: 'workspace/unsafe',
          payload: {
            workspaceId: activity.workspaceId,
            activityId: activity.activityId,
          },
        },
      ]);
    } catch {
      // Process-local UNSAFE remains authoritative until restart; an open
      // committed/uncertain intent also re-establishes UNSAFE on cold start.
    }
  }

  private async settle(activity: McpWorkspaceActivity): Promise<void> {
    if (!this.persistence) {
      throw new McpToolAdapterError('workspace_security_unavailable');
    }
    await this.persistence.requireWorkspaceRecords([
      {
        type: 'workspace/mcp_call_settled',
        payload: {
          activityId: activity.activityId,
          workspaceId: activity.workspaceId,
        },
      },
    ]);
  }

  private activityKey(
    identity: McpToolIdentity,
    context: ToolResultCommitContext,
  ): string {
    return `${identity.generationId}\0${context.executionId ?? 'unknown'}\0${context.toolCallId}`;
  }

  private settledRecord(activity: McpWorkspaceActivity) {
    return {
      type: 'workspace/mcp_call_settled',
      payload: {
        activityId: activity.activityId,
        workspaceId: activity.workspaceId,
      },
    } as const;
  }

  private finishPending(key: string, pending: PendingMcpWrite): void {
    this.coordinator?.endMcpActivity(
      pending.activity.workspaceId,
      pending.activity.activityId,
    );
    this.pendingWrites.delete(key);
  }

  private async failPending(
    key: string,
    pending: PendingMcpWrite,
    keepLive = false,
  ): Promise<void> {
    pending.state = 'unsafe';
    await this.markUnsafe(pending.activity);
    if (!keepLive) this.finishPending(key, pending);
  }

  private resultCommitFor(identity: McpToolIdentity): ToolResultCommitHook {
    return Object.freeze({
      workspaceRecords: (context: ToolResultCommitContext) => {
        const pending = this.pendingWrites.get(
          this.activityKey(identity, context),
        );
        return pending?.state === 'pending'
          ? [this.settledRecord(pending.activity)]
          : [];
      },
      committed: (context: ToolResultCommitContext) => {
        const key = this.activityKey(identity, context);
        const pending = this.pendingWrites.get(key);
        if (pending) this.finishPending(key, pending);
      },
      commitFailed: async (context: ToolResultCommitContext) => {
        const key = this.activityKey(identity, context);
        const pending = this.pendingWrites.get(key);
        if (pending) await this.failPending(key, pending);
      },
      abandoned: async (context: ToolResultCommitContext) => {
        const key = this.activityKey(identity, context);
        const pending = this.pendingWrites.get(key);
        if (pending) await this.failPending(key, pending, true);
      },
    });
  }

  private async callWorkspaceWrite(
    identity: McpToolIdentity,
    context: ToolExecutionContext,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult> {
    if (!this.persistence || !this.coordinator || !context.workspaceId) {
      throw new McpToolAdapterError('workspace_security_unavailable');
    }
    const activity: McpWorkspaceActivity = Object.freeze({
      activityId: randomUUID(),
      workspaceId: context.workspaceId,
      executionId: context.executionId ?? 'unknown',
      toolCallId: context.toolCallId,
      serverId: identity.serverId,
      originalToolName: identity.originalName,
      generationId: identity.generationId,
      access: 'write',
    });
    this.coordinator.beginMcpActivity(
      activity.workspaceId,
      activity.activityId,
    );
    try {
      await this.persistence.requireWorkspaceRecords([
        { type: 'workspace/mcp_call_intent', payload: activity },
      ]);
    } catch (error) {
      this.coordinator.endMcpActivity(
        activity.workspaceId,
        activity.activityId,
      );
      await this.markUnsafe(activity);
      throw error;
    }
    const key = this.activityKey(identity, context);
    if (this.pendingWrites.has(key)) {
      await this.markUnsafe(activity);
      this.coordinator.endMcpActivity(
        activity.workspaceId,
        activity.activityId,
      );
      throw new McpToolAdapterError('invalid_identity');
    }
    const pending: PendingMcpWrite = { activity, state: 'pending' };
    this.pendingWrites.set(key, pending);
    try {
      if (context.signal.aborted) {
        await this.settle(activity);
        this.finishPending(key, pending);
        throw new McpConnectionError('connection_cancelled');
      }
      let outcome: McpToolCallResult;
      try {
        outcome = await this.invoke(identity, context, input);
      } catch (error) {
        if (pending.state === 'unsafe') {
          this.finishPending(key, pending);
          throw error;
        }
        const safePreflightFailure =
          error instanceof McpConnectionError &&
          (error.code === 'tool_unavailable' ||
            error.code === 'tool_contract_changed');
        if (safePreflightFailure) {
          // GuardedToolExecutor commits this settled record with tool/result.
        } else {
          await this.failPending(key, pending);
        }
        throw error;
      }
      // A response racing an abort cannot prove whether the caller observed the
      // definitive outcome. Preserve the Workspace instead of treating it safe.
      if (context.signal.aborted) {
        await this.failPending(key, pending);
        throw new McpConnectionError('connection_cancelled');
      }
      if (pending.state === 'unsafe') {
        this.finishPending(key, pending);
        throw new McpConnectionError('connection_cancelled');
      }
      return outcome;
    } catch (error) {
      // Safe preflight failures intentionally remain pending until their error
      // ToolResult and mcp_call_settled are committed by the executor.
      const safePreflightFailure =
        error instanceof McpConnectionError &&
        (error.code === 'tool_unavailable' ||
          error.code === 'tool_contract_changed');
      if (!safePreflightFailure && this.pendingWrites.get(key) === pending) {
        await this.failPending(key, pending);
      }
      throw error;
    }
  }

  registerDirectory(
    directory: McpToolDirectorySnapshot,
    registry: DefaultToolRegistry,
  ): readonly McpToolIdentity[] {
    const existingNames = registry.list().map((tool) => tool.name);
    // The namespace belongs exclusively to this adapter; identities must never
    // depend on guessing whether a pre-existing mcp__ name is genuine.
    if (
      this.identities.size === 0 &&
      existingNames.some((name) => name.startsWith('mcp__'))
    ) {
      throw new McpToolAdapterError('name_collision');
    }
    const occupied = new Set(
      existingNames.filter((name) => !this.identities.has(name)),
    );
    const candidates: Candidate[] = [];
    const approvalBindings = new Map(this.approvalBinding);

    for (const server of Object.values(directory.servers).sort((left, right) =>
      left.serverId.localeCompare(right.serverId),
    )) {
      const dynamic = this.configurationProvider?.(server.serverId);
      if (this.configurationProvider !== undefined && dynamic === undefined) {
        throw new McpToolAdapterError('invalid_identity');
      }
      const serverConfig =
        dynamic?.config ?? ownValue(this.serverConfigs, server.serverId);
      const approvalPolicies = dynamic?.approval.tools ?? this.approval;
      const defaultApproval = dynamic?.approval.default ?? this.defaultApproval;
      for (const definition of [...server.tools].sort((left, right) =>
        left.name.localeCompare(right.name),
      )) {
        const registeredName = createMcpRegisteredNameWithDigest(
          server.serverId,
          definition.name,
          this.nameDigest,
        );
        if (occupied.has(registeredName)) {
          throw new McpToolAdapterError('name_collision');
        }
        occupied.add(registeredName);
        const revision = server.toolRevisions[definition.name];
        if (
          server.generationId.length === 0 ||
          revision === undefined ||
          revision.length === 0
        ) {
          throw new McpToolAdapterError('invalid_identity');
        }
        const identity: McpToolIdentity = Object.freeze({
          registeredName,
          serverId: server.serverId,
          originalName: definition.name,
          directoryRevision: directory.revision,
          generationId: server.generationId,
          toolRevision: revision,
        });
        let spec: ToolSpec;
        try {
          spec = copyToolSpec({
            name: registeredName,
            description: toolDescription(
              definition.name,
              definition.title,
              definition.description,
            ),
            parameters: definition.inputSchema,
          });
          compileToolSchema(spec.parameters);
        } catch {
          throw new McpToolAdapterError('invalid_schema');
        }
        const configuredApproval = approvalFor(
          registeredName,
          approvalPolicies,
          defaultApproval,
        );
        // A new connection does not change trust. Explicit durable updates can
        // reauthorize a changed contract; discovery alone cannot do so.
        const authorizationId =
          dynamic?.authorizationId ??
          JSON.stringify([approvalPolicies, defaultApproval]);
        const contractKey = JSON.stringify([
          revision,
          serverConfig === undefined
            ? null
            : { ...serverConfig, enabled: undefined },
        ]);
        const previous = approvalBindings.get(registeredName);
        if (configuredApproval === 'always') {
          approvalBindings.delete(registeredName);
        } else if (
          previous === undefined ||
          previous.authorizationId !== authorizationId
        ) {
          approvalBindings.set(registeredName, {
            authorizationId,
            contractKey,
            revoked: false,
          });
        } else if (previous.contractKey !== contractKey) {
          approvalBindings.set(registeredName, { ...previous, revoked: true });
        }
        const approval =
          configuredApproval === 'never' &&
          approvalBindings.get(registeredName)?.revoked === false
            ? 'never'
            : 'always';
        const workspace = serverConfig?.workspace;
        const workspaceAccess: McpWorkspaceAccess | 'none' =
          workspace === undefined
            ? 'none'
            : (ownValue(workspace.toolAccess, definition.name) ??
              workspace.defaultAccess);
        if (
          workspaceAccess === 'write' &&
          (this.persistence === undefined || this.coordinator === undefined)
        ) {
          throw new McpToolAdapterError('workspace_security_unavailable');
        }
        const runtimeMeta: ToolRuntimeMeta = Object.freeze({
          approval,
          invocationTracking: 'handler',
          workspaceAccess,
          ...(workspace === undefined
            ? {}
            : { fixedWorkspaceId: workspace.id }),
        });
        const handler: ToolHandler = async (args, context) => {
          let outcome: McpToolCallResult;
          try {
            const input = {
              name: definition.name,
              arguments: args,
              signal: context.signal,
            };
            outcome =
              workspaceAccess === 'write'
                ? await this.callWorkspaceWrite(identity, context, input)
                : await this.invoke(identity, context, input);
          } catch (error) {
            if (
              error instanceof McpConnectionError &&
              (error.code === 'tool_unavailable' ||
                error.code === 'tool_contract_changed')
            ) {
              return {
                content: error.message,
                error: { code: error.code, message: error.message },
              };
            }
            throw error;
          }
          try {
            const materialized = await materializeMcpToolResult(outcome, {
              ...(this.artifactStore === undefined
                ? {}
                : { artifactStore: this.artifactStore }),
            });
            if (context.signal.aborted)
              throw new McpConnectionError('connection_cancelled');
            return materialized;
          } catch (error) {
            if (workspaceAccess === 'write') {
              const key = this.activityKey(identity, context);
              const pending = this.pendingWrites.get(key);
              if (pending) await this.failPending(key, pending);
            }
            await this.recordInvocation(context, 'finished', 'outcome_unknown');
            throw error;
          }
        };
        const lifecycle = this.caller.acquireGeneration
          ? {
              key: identity.generationId,
              acquire: () =>
                this.caller.acquireGeneration?.(
                  identity.generationId,
                ) as McpGenerationLease,
            }
          : undefined;
        candidates.push({
          identity,
          spec,
          handler,
          runtimeMeta,
          lifecycle,
          resultCommit:
            workspaceAccess === 'write'
              ? this.resultCommitFor(identity)
              : undefined,
        });
      }
    }

    if (
      Object.entries(this.approval).some(
        ([, policy]) => policy !== 'always' && policy !== 'never',
      )
    ) {
      throw new McpToolAdapterError('invalid_approval_policy');
    }

    registry.replaceOwned(
      this.owner,
      candidates.map((candidate) => ({
        spec: candidate.spec,
        handler: candidate.handler,
        runtimeMeta: candidate.runtimeMeta,
        lifecycle: candidate.lifecycle,
        resultCommit: candidate.resultCommit,
        provenance: {
          source: 'mcp',
          sourceId: candidate.identity.serverId,
          originalName: candidate.identity.originalName,
          generationId: candidate.identity.generationId,
          toolRevision: candidate.identity.toolRevision,
        },
      })),
    );
    this.approvalBinding.clear();
    for (const [name, binding] of approvalBindings)
      this.approvalBinding.set(name, binding);
    this.identities.clear();
    for (const candidate of candidates) {
      this.identities.set(
        candidate.identity.registeredName,
        candidate.identity,
      );
    }
    return Object.freeze(candidates.map((candidate) => candidate.identity));
  }

  attach(registry: DefaultToolRegistry): () => void {
    if (this.caller.setDirectoryPublisher === undefined) {
      throw new Error('MCP caller does not support directory publication.');
    }
    const detach = this.caller.setDirectoryPublisher((directory) => {
      this.registerDirectory(directory, registry);
    });
    return () => {
      detach();
      registry.replaceOwned(this.owner, []);
      this.identities.clear();
    };
  }

  resolve(registeredName: string): McpToolIdentity | undefined {
    return this.identities.get(registeredName);
  }
}
