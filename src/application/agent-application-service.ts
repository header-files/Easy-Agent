import type { RecoveryStart } from '../agent/index.ts';
import type {
  SessionBranchOrigin,
  RecoveryRecord,
  AttemptProjection,
} from '../runtime/persistence/index.ts';
import type {
  CreateSessionOptions,
  SessionExecution,
  SessionSubmitOptions,
  SessionSummary,
} from '../harness/contracts/agent/index.ts';
import type { ModelDescriptor } from '../harness/contracts/model/index.ts';
import type { ArtifactReference } from '../harness/contracts/artifact/index.ts';
import type {
  McpApprovalConfig,
  McpServerConfig,
  McpServerConnectionState,
  McpSafeErrorSnapshot,
} from '../runtime/mcp/index.ts';
import type {
  ApprovalDecision,
  ApprovalRequest,
} from '../runtime/approval/index.ts';
import type { Workspace, WorkspaceStatus } from '../runtime/workspace/index.ts';
import type {
  SkillDiagnostic,
  SkillManifest,
  SkillScope,
  SkillSourceState,
} from '../runtime/skill/index.ts';
import type { FollowUpReceipt, SteerReceipt } from '../agent/index.ts';

export interface SessionInfo {
  readonly sessionId: string;
}

/** Safe view of a committed/restored Execution for CLI and Application queries. */
export interface ExecutionInfo {
  readonly executionId: string;
  readonly sessionId: string;
  readonly status: string;
  readonly input?: string;
  readonly model?: string;
  readonly sourceInboxItemId?: string;
  readonly interrupted?: boolean;
  readonly attempts?: readonly AttemptProjection[];
  readonly recoveryIds?: readonly string[];
  /** Present for completed executions when a durable result was recorded. */
  readonly result?: unknown;
  /** Present for failed executions when a durable error was recorded. */
  readonly error?: unknown;
}

export interface QueueExecutionInfo {
  readonly executionId: string;
  readonly sessionId: string;
  readonly state: 'QUEUED' | 'RUNNING' | 'RECOVERING';
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly sourceInboxItemId?: string;
}

export interface QueueFollowUpInfo {
  readonly inboxItemId: string;
  readonly sessionId: string;
  readonly status: 'PENDING' | 'CLAIMED';
  readonly createdAt: string;
  readonly leaseId?: string;
  readonly leaseOwnerId?: string;
  readonly leaseExpiresAt?: string;
}

export interface QueueTransitioningInfo {
  readonly inboxItemId: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly executionStatus: 'CREATED' | 'STARTED';
  readonly createdAt: string;
}

export interface SteerInfo {
  readonly inboxItemId: string;
  readonly sessionId: string;
  readonly targetExecutionId: string;
  readonly status: 'PENDING' | 'CLAIMED' | 'CONSUMED' | 'CANCELLED';
  readonly createdAt: string;
  readonly outcome?: 'ACCEPTED' | 'REROUTED';
  readonly derivedFollowUpInboxItemId?: string;
}

/** Composite read model; lists retain their authoritative local order. */
export interface SessionQueueView {
  readonly sessionId: string;
  readonly consistency: 'WEAK';
  readonly runningExecution?: QueueExecutionInfo;
  readonly queuedExecutions: readonly QueueExecutionInfo[];
  readonly pendingFollowUps: readonly QueueFollowUpInfo[];
  readonly claimedFollowUps: readonly QueueFollowUpInfo[];
  readonly transitioningItems: readonly QueueTransitioningInfo[];
  readonly steers?: readonly SteerInfo[];
}

export type QueueCancelStatus =
  | 'CANCELLED'
  | 'CANCELLED_IN_MEMORY'
  | 'CANCEL_REQUESTED'
  | 'ALREADY_CANCELLED'
  | 'ALREADY_TERMINAL'
  | 'ALREADY_PROCESSED'
  | 'NOT_FOUND'
  | 'TRANSITIONING_RETRY';

export interface QueueCancelResult {
  readonly target: 'INBOX' | 'EXECUTION';
  readonly status: QueueCancelStatus;
  readonly inboxItemId?: string;
  readonly executionId?: string;
}

/** Credential-free MCP server view for management surfaces. */
export interface McpServerInfo {
  readonly serverId: string;
  readonly transport: McpServerConfig['transport'];
  readonly protocolMode: McpServerConfig['protocol']['mode'];
  readonly enabled: boolean;
  readonly state: McpServerConnectionState;
  readonly negotiatedProtocolVersion?: string;
  readonly protocolEra?: 'legacy' | 'modern';
  readonly lastError?: McpSafeErrorSnapshot;
  readonly reconnectAttempt: number;
  readonly nextReconnectAt?: number;
  readonly toolCount: number;
  readonly currentGenerationId?: string;
  readonly drainingGenerationCount: number;
  readonly workspaceId?: string;
}

/** SDK-independent MCP tool diagnostics; schemas are trusted discovery output. */
export interface McpToolInfo {
  readonly registeredName: string;
  readonly serverId: string;
  readonly originalName: string;
  readonly available: boolean;
  readonly title?: string;
  readonly description?: string;
  readonly approval: 'always' | 'never';
  /** Durable policy; approval above is the effective policy of the current binding. */
  readonly configuredApproval?: 'always' | 'never';
  readonly workspaceAccess: 'none' | 'read' | 'write';
  readonly workspaceId?: string;
  readonly generationId?: string;
  readonly toolRevision?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly unavailableReason?: string;
}

/** Safe durable call history. Arguments, result content and credentials are omitted. */
export interface McpToolCallTrace {
  readonly timestamp: string;
  readonly sessionId: string;
  readonly executionId?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly resultStatus?: 'success' | 'error';
  readonly errorCode?: string;
  readonly uncertain: boolean;
  readonly invocationPhase?: 'prepared' | 'dispatching' | 'finished';
  readonly outcome?:
    'not_invoked' | 'confirmed' | 'outcome_unknown' | 'unclassified';
  readonly approvalHistory: readonly string[];
  readonly artifactReferences: readonly ArtifactReference[];
  readonly serverId?: string;
  readonly originalName?: string;
  readonly generationId?: string;
  readonly toolRevision?: string;
}

export interface McpServerRegistrationInput {
  readonly config: McpServerConfig;
  readonly approval?: McpApprovalConfig;
}

export interface DiscoveredSkillInfo {
  readonly discoveryId: string;
  readonly scope: SkillScope;
  readonly workspaceId?: string;
  readonly sourcePath: string;
  readonly manifest?: SkillManifest;
  readonly candidateDigest?: string;
  readonly files?: readonly SkillResourceInfo[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

/** One discovery snapshot, including failures that belong to a root rather than a candidate. */
export interface SkillDiscoveryInfo {
  readonly skills: readonly DiscoveredSkillInfo[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface SkillResourceInfo {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly mediaType: string;
}

export interface SkillInfo {
  readonly registrationId: string;
  readonly scope: SkillScope;
  readonly workspaceId?: string;
  readonly sourcePath: string;
  readonly manifest: SkillManifest;
  readonly generationId: string;
  readonly manifestDigest: string;
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly sourceState: SkillSourceState;
  readonly resources: readonly string[];
  readonly files: readonly SkillResourceInfo[];
}

export interface RegisterSkillInput {
  readonly discoveryId: string;
  readonly confirmedDigest: string;
}

export interface RefreshSkillInput {
  readonly registrationId: string;
  readonly confirmedDigest: string;
}

/** Transport-neutral application entry; queue, context and execution stay in Agent. */
export interface AgentApplicationService {
  createSession(options?: CreateSessionOptions): Promise<SessionInfo>;
  listModels(): readonly ModelDescriptor[];
  getSessionModel(sessionId: string): string;
  setSessionModel(sessionId: string, modelId: string): Promise<void>;
  listSessions(): SessionSummary[];
  deleteSession(sessionId: string): Promise<boolean>;
  /** Historical / restored Executions for a Session (Projection when Persistence is on). */
  listSessionExecutions(sessionId: string): readonly ExecutionInfo[];
  getExecution(
    sessionId: string,
    executionId: string,
  ): ExecutionInfo | undefined;
  submit(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): SessionExecution;
  cancel(sessionId: string, executionId: string): boolean;

  registerWorkspace(
    name: string,
    existingDirectory: string,
  ): Promise<Workspace>;
  createWorkspace(name: string, newDirectory: string): Promise<Workspace>;
  listWorkspaces(): readonly Workspace[];
  getWorkspaceStatus(workspaceId: string): WorkspaceStatus;
  recoverWorkspace(workspaceId: string): Promise<void>;
  removeWorkspace(workspaceId: string): Promise<boolean>;
  getSessionWorkspaceId(sessionId: string): string | undefined;
  getTerminalShell(): string;

  listPendingApprovals(
    sessionId?: string,
    executionId?: string,
  ): readonly ApprovalRequest[];
  getApproval(sessionId: string, id: string): ApprovalRequest | undefined;
  decideApproval(
    ...args:
      | [sessionId: string, id: string, decision: ApprovalDecision]
      | [id: string, decision: ApprovalDecision]
  ): Promise<ApprovalRequest>;
  subscribeApprovals(listener: (request: ApprovalRequest) => void): () => void;
}

/** Optional management extension; existing application implementations remain valid. */
export interface McpManagementApplicationService extends AgentApplicationService {
  listMcpServers(): readonly McpServerInfo[];
  getMcpServer(serverId: string): McpServerInfo | undefined;
  registerMcpServer(
    serverId: string,
    input: McpServerRegistrationInput,
  ): Promise<McpServerInfo>;
  updateMcpServer(
    serverId: string,
    input: McpServerRegistrationInput,
  ): Promise<McpServerInfo>;
  enableMcpServer(serverId: string): Promise<McpServerInfo>;
  disableMcpServer(serverId: string): Promise<McpServerInfo>;
  removeMcpServer(serverId: string): Promise<boolean>;
  reconnectMcpServer(serverId: string): Promise<McpServerInfo>;
  refreshMcpServerTools(serverId: string): Promise<McpServerInfo>;
  listMcpTools(serverId?: string): readonly McpToolInfo[];
  getMcpTool(registeredName: string): McpToolInfo | undefined;
  listMcpToolCallTraces(sessionId?: string): readonly McpToolCallTrace[];
}

export interface SkillManagementApplicationService extends AgentApplicationService {
  discoverSkills(query?: {
    readonly scope?: SkillScope;
    readonly workspaceId?: string;
  }): Promise<SkillDiscoveryInfo>;
  listSkills(query?: {
    readonly workspaceId?: string;
  }): Promise<readonly SkillInfo[]>;
  getSkill(registrationId: string): Promise<SkillInfo | undefined>;
  registerSkill(input: RegisterSkillInput): Promise<SkillInfo>;
  enableSkill(registrationId: string): Promise<SkillInfo>;
  disableSkill(registrationId: string): Promise<SkillInfo>;
  refreshSkill(input: RefreshSkillInput): Promise<SkillInfo>;
  removeSkill(registrationId: string): Promise<boolean>;
  setSessionSkills(
    sessionId: string,
    registrationIds: readonly string[],
  ): Promise<void>;
  getSessionSkills(sessionId: string): readonly string[];
  submitWithSkill(
    sessionId: string,
    registrationId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): SessionExecution;
}

/** Optional durable Inbox / Follow-up extension. */
export interface FollowUpApplicationService extends AgentApplicationService {
  submitFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): Promise<FollowUpReceipt>;
}

/** Optional Phase 3.3 Steer submission and durable status query. */
export interface SteerApplicationService extends AgentApplicationService {
  submitSteer(
    sessionId: string,
    targetExecutionId: string,
    content: string,
  ): Promise<SteerReceipt>;
  getSteer(sessionId: string, inboxItemId: string): SteerInfo | undefined;
}

/** Optional Phase 3.2 queue query and explicit-target cancellation extension. */
export interface QueueControlApplicationService extends AgentApplicationService {
  getSessionQueue(sessionId: string): SessionQueueView;
  cancelInboxItem(
    sessionId: string,
    inboxItemId: string,
    reason?: string,
  ): Promise<QueueCancelResult>;
  cancelExecution(
    sessionId: string,
    executionId: string,
  ): Promise<QueueCancelResult>;
}

export function hasMcpManagement(
  service: AgentApplicationService,
): service is McpManagementApplicationService {
  return [
    'listMcpServers',
    'getMcpServer',
    'registerMcpServer',
    'updateMcpServer',
    'enableMcpServer',
    'disableMcpServer',
    'removeMcpServer',
    'reconnectMcpServer',
    'refreshMcpServerTools',
    'listMcpTools',
    'getMcpTool',
    'listMcpToolCallTraces',
  ].every((name) => typeof Reflect.get(service, name) === 'function');
}

export function hasSkillManagement(
  service: AgentApplicationService,
): service is SkillManagementApplicationService {
  return [
    'discoverSkills',
    'listSkills',
    'getSkill',
    'registerSkill',
    'enableSkill',
    'disableSkill',
    'refreshSkill',
    'removeSkill',
    'setSessionSkills',
    'getSessionSkills',
    'submitWithSkill',
  ].every((name) => typeof Reflect.get(service, name) === 'function');
}

export function hasFollowUp(
  service: AgentApplicationService,
): service is FollowUpApplicationService {
  return typeof Reflect.get(service, 'submitFollowUp') === 'function';
}

export function hasSteer(
  service: AgentApplicationService,
): service is SteerApplicationService {
  return ['submitSteer', 'getSteer'].every(
    (name) => typeof Reflect.get(service, name) === 'function',
  );
}

export function hasQueueControl(
  service: AgentApplicationService,
): service is QueueControlApplicationService {
  return ['getSessionQueue', 'cancelInboxItem', 'cancelExecution'].every(
    (name) => typeof Reflect.get(service, name) === 'function',
  );
}

export type AgentApplicationErrorCode =
  | 'invalid_input'
  | 'session_not_found'
  | 'mcp_server_not_found'
  | 'skill_not_found'
  | 'operation_failed'
  | 'application_disposed';

const messages: Record<AgentApplicationErrorCode, string> = {
  invalid_input: 'Application input or session options are invalid.',
  session_not_found: 'Session was not found.',
  mcp_server_not_found: 'MCP server was not found.',
  skill_not_found: 'Skill registration was not found.',
  operation_failed: 'Application operation failed.',
  application_disposed: 'Application is shutting down or has been disposed.',
};

/** Fixed public descriptions never include raw configuration or external errors. */
export class AgentApplicationError extends Error {
  readonly code: AgentApplicationErrorCode;

  constructor(code: AgentApplicationErrorCode) {
    super(messages[code]);
    this.name = 'AgentApplicationError';
    this.code = code;
  }
}

export interface RecoveryApplicationService extends AgentApplicationService {
  recoverExecution(
    sessionId: string,
    executionId: string,
  ): Promise<RecoveryStart>;
  getRecovery(recoveryId: string): RecoveryRecord | undefined;
  cancelRecovery(recoveryId: string): Promise<boolean>;
}

export function hasRecovery(
  service: AgentApplicationService,
): service is RecoveryApplicationService {
  return ['recoverExecution', 'getRecovery', 'cancelRecovery'].every(
    (name) => typeof Reflect.get(service, name) === 'function',
  );
}

export interface SessionTreeNode extends SessionInfo {
  readonly origin?: SessionBranchOrigin;
}
export interface SessionHistoryEntry {
  readonly originSessionId: string;
  readonly executionId: string;
  readonly status: string;
  readonly inherited: boolean;
  readonly contextCommitted: boolean;
}
export interface SessionTreeApplicationService extends AgentApplicationService {
  branchSession(
    sourceSessionId: string,
    anchorExecutionId: string,
  ): Promise<SessionInfo>;
  getSessionLineage(sessionId: string): readonly SessionTreeNode[];
  listSessionBranches(sessionId: string): readonly SessionTreeNode[];
  getSessionHistory(sessionId: string): readonly SessionHistoryEntry[];
}
export function hasSessionTree(
  service: AgentApplicationService,
): service is SessionTreeApplicationService {
  return [
    'branchSession',
    'getSessionLineage',
    'listSessionBranches',
    'getSessionHistory',
  ].every((key) => typeof Reflect.get(service, key) === 'function');
}
