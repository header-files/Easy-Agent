import {
  parseOrigin,
  resolveBranchBases,
  type ContextBase,
  type SessionBranchOrigin,
} from './session-tree.ts';
import { redactCommandForDisplay } from '../approval/display.ts';
import type { DurableApproval } from '../approval/types.ts';
import {
  projectRecoveryFact,
  interruptAttempts,
  type RecoveryRecord,
  type AttemptProjection,
} from './recovery-projection.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArtifactReference } from '../../harness/contracts/artifact/index.ts';
import type { ToolResultData } from '../../harness/contracts/tool/index.ts';
import type { SkillManifest, SkillScope } from '../skill/types.ts';
import { normalizeToolResultData } from '../tool/tool-result-data.ts';
import type {
  ToolInvocationOutcome,
  ToolInvocationPhase,
} from '../tool/tool-invocation.ts';
import {
  copyBindingProvenance,
  type ToolBindingProvenance,
} from '../tool/default-tool-registry.ts';
import { PersistenceError } from './errors.ts';
import { indexJournal, TransactionJournal } from './journal.ts';
import { readJsonlFile } from './jsonl-store.ts';
import {
  parseMcpRecord,
  parseInboxRecord,
  parseSessionEvent,
  sameRecord,
  parseSkillRecord,
  parseWorkspaceRecord,
} from './operation-writer.ts';
import type { PersistenceLayout } from './paths.ts';
import type {
  McpRegistryRecord,
  PersistOperation,
  PreparedTransaction,
  PersistTargetKind,
  InboxRecordEnvelope,
  SessionEventEnvelope,
  SkillRegistryRecord,
  WorkspaceRegistryRecord,
} from './types.ts';

export type ExecutionTerminalStatus =
  'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';

export interface SessionProjection {
  origin?: SessionBranchOrigin;
  sessionId: string;
  model?: string;
  modelParameters?: Record<string, unknown>;
  allowedNames?: string[];
  extensions?: Record<string, unknown>;
  /** Initial committed context from session/created (before Execution history). */
  initialContext?: {
    messages: unknown[];
    data?: Record<string, unknown>;
  };
  workspaceId?: string;
  createdAt?: string;
  /** True after committed session/deleted; skipped on cold-start restore. */
  removed?: boolean;
  /** Last context-changing completion in Session sequence order. */
  contextSequence?: number;
  /**
   * True when Message Projection was replaced by an authoritative
   * execution/completed `context` snapshot (Phase 1 updatedContext semantics).
   */
  messagesAuthoritative?: boolean;
  /** Complete authoritative messages including system roles and artifact inputs. */
  committedMessages?: unknown[];
  /**
   * Context.data from the last authoritative execution/completed snapshot.
   * Absent when that snapshot omitted data (full-replace semantics).
   */
  committedContextData?: Record<string, unknown>;
}

export interface ExecutionProjection {
  /** Last actual request catalog, after selection and Execution scope. */
  requestTools?: readonly { name: string; contract?: string }[];
  startedSkillIds?: readonly string[];
  /** Committed source order, including legacy deltas that cannot stand alone as anchors. */
  historySequence?: number;
  sessionModelAtCreation?: string;
  loopKind?: 'custom' | 'default';
  contextCommit?: {
    readonly id: string;
    readonly transactionId: string;
    readonly sequence: number;
    readonly skillIds: readonly string[];
  };
  modelParameters?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  executionId: string;
  sessionId: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  input?: string;
  model?: string;
  allowedNames?: string[];
  /** Durable idempotency key for a Follow-up-created Execution. */
  sourceInboxItemId?: string;
  status: ExecutionTerminalStatus | 'CREATED' | 'STARTED' | 'RECOVERING';
  activeRecoveryId?: string;
  recoveryIds: string[];
  cancelRequested?: boolean;
  baseSequence: number;
  attempts: AttemptProjection[];
  facts: { type: string; id: string; payload: Record<string, unknown> }[];
  result?: unknown;
  error?: unknown;
  interrupted?: boolean;
  /** Set when cold-start upgraded CREATED/STARTED → INTERRUPTED (needs durable fact). */
  needsInterruptPersist?: boolean;
}

export interface SteerResultProjection {
  readonly inboxItemId: string;
  readonly sessionId: string;
  readonly targetExecutionId: string;
  readonly status: 'ACCEPTED' | 'REROUTED';
  readonly eventId: string;
  readonly timestamp: string;
  readonly derivedFollowUpInboxItemId?: string;
}

export interface MessageProjectionItem {
  role: 'user' | 'assistant' | 'tool';
  content?: string;
  toolCallId?: string;
  toolCalls?: unknown;
  isError?: boolean;
  data?: ToolResultData;
  executionId: string;
}

export interface WorkspaceProjection {
  workspaceId: string;
  name?: string;
  rootPath?: string;
  removed: boolean;
  safety: 'NORMAL' | 'UNSAFE';
  openIntents: Set<string>;
  /** No explicit unsafe marker. Only a live lock owner can account for these intents. */
  unsafeFromOpenIntentsOnly?: true;
  recoveredThrough?: string[];
}

export interface McpServerProjection {
  serverId: string;
  config: Record<string, unknown>;
  approval: Record<string, unknown>;
  /** ID of the last explicit registration/update, stable across enable/reconnect. */
  authorizationId: string;
  removed: boolean;
}

export interface SkillRegistrationProjection {
  registrationId: string;
  scope: SkillScope;
  workspaceId?: string;
  sourcePath: string;
  manifest: SkillManifest;
  generationId: string;
  manifestDigest: string;
  enabled: boolean;
  trusted: boolean;
  removed: boolean;
}

export interface SkillActivationProjection {
  eventId: string;
  sessionId: string;
  executionId: string;
  registrationId: string;
  generationId: string;
  source: 'model' | 'user';
  timestamp: string;
}

export interface ToolResultProjection {
  eventId: string;
  sessionId: string;
  executionId?: string;
  toolCallId: string;
  name: string;
  status: 'success' | 'error';
  content: string;
  data?: ToolResultData;
  error?: unknown;
}

export interface ToolCallProjection {
  invocationId?: string;
  resultEventId?: string;
  eventId: string;
  sessionId: string;
  executionId?: string;
  timestamp: string;
  toolCallId: string;
  name: string;
  binding?: ToolBindingProvenance;
  invocationPhase?: ToolInvocationPhase;
  invocationOutcome?: ToolInvocationOutcome;
}

export interface ApprovalProjection {
  callEventId?: string;
  eventId: string;
  sessionId: string;
  executionId?: string;
  timestamp: string;
  toolCallId: string;
  type: 'requested' | 'resolved';
  approvalId?: string;
  status?: string;
}

export interface ProjectionState {
  approvalById: Map<string, DurableApproval>;
  sessions: Map<string, SessionProjection>;
  recoveries: Map<string, RecoveryRecord>;
  executions: Map<string, ExecutionProjection>;
  /** One committed Execution per source Inbox Item. */
  executionByInboxItem: Map<string, string>;
  /** Committed steer/accepted or steer/rerouted result, keyed by source Steer. */
  steerResultsByInboxItem: Map<string, SteerResultProjection>;
  /** Committed raw facts; Agent owns the Inbox business-state reducer. */
  inboxRecordsBySession: Map<string, readonly InboxRecordEnvelope[]>;
  /** Messages eligible for model context: only COMPLETED executions. */
  messagesBySession: Map<string, MessageProjectionItem[]>;
  workspaces: Map<string, WorkspaceProjection>;
  /** Derived from committed session facts. */
  workspaceSessionRefs: Map<string, Set<string>>;
  /** Durable MCP configuration facts; never contains Client/connection state. */
  mcpServers: Map<string, McpServerProjection>;
  workspaceMcpRefs: Map<string, Set<string>>;
  mcpRegistryInitialized: boolean;
  mcpApproval?: Record<string, unknown>;
  /** Complete committed tool result facts, keyed by durable Event ID. */
  toolResults: Map<string, ToolResultProjection>;
  /** Safe call facts only; argumentsJson is deliberately not projected. */
  toolCalls: ToolCallProjection[];
  approvals: ApprovalProjection[];
  /** Artifact references reachable from committed tool result facts. */
  artifactReferences: Map<string, ArtifactReference>;
  skills: Map<string, SkillRegistrationProjection>;
  workspaceSkillRefs: Map<string, Set<string>>;
  sessionSkillSelections: Map<string, readonly string[]>;
  skillActivations: SkillActivationProjection[];
}

export interface ReplayProjectionsOptions {
  /**
   * Cold-start recovery only: upgrade unfinished CREATED/STARTED → INTERRUPTED.
   * Must stay false for in-process refreshProjections so live executions remain accurate.
   */
  interruptUnfinished?: boolean;
  /** Read one full commit without retaining all historical contexts after replay. */
  anchor?: { executionId: string; capture: (base: ContextBase) => void };
}

type CheckRecord = (
  target: PersistTargetKind,
  record: PersistOperation['record'],
  sessionId?: string,
) => void;

// Match in both directions in one pass over each log. Looking up only the
// records that survived on disk would miss an entirely lost child Session.
function replayVerifier(
  committed: ReadonlySet<string>,
  prepared: ReadonlyMap<string, PreparedTransaction>,
) {
  const expected = new Map<string, PersistOperation>();
  const key = (record: PersistOperation['record']) =>
    JSON.stringify([record.transactionId, record.id]);
  // A normal refresh may coexist with an unresolved PREPARED in another scope.
  for (const transactionId of committed) {
    const tx = prepared.get(transactionId);
    if (!tx || tx.transactionId !== transactionId)
      throw new PersistenceError('corrupt_store');
    for (const op of tx.operations) {
      const id = key(op.record);
      if (op.record.transactionId !== tx.transactionId || expected.has(id))
        throw new PersistenceError('corrupt_store');
      expected.set(id, op);
    }
  }
  const check: CheckRecord = (target, record, sessionId) => {
    const id = key(record);
    const operation = expected.get(id);
    if (
      operation?.target !== target ||
      operation.sessionId !== sessionId ||
      !sameRecord(operation.record, record)
    )
      throw new PersistenceError('corrupt_store');
    expected.delete(id);
  };
  return {
    check,
    finish() {
      if (expected.size) throw new PersistenceError('corrupt_store');
    },
  };
}

/** A committed ID alone never authorizes a record outside its fixed operations. */
export async function replayProjections(
  layout: PersistenceLayout,
  committedTransactionIds: ReadonlySet<string>,
  options: ReplayProjectionsOptions = {},
): Promise<ProjectionState> {
  const journal = indexJournal(
    (await new TransactionJournal(layout).readAll()).records,
  );
  for (const id of committedTransactionIds) {
    if (!journal.committed.has(id)) throw new PersistenceError('corrupt_store');
  }
  return replayIndexedProjections(
    layout,
    committedTransactionIds,
    journal.prepared,
    options,
  );
}

/** Runtime-only entry point with the index from the same exclusive replay window. */
export async function replayIndexedProjections(
  layout: PersistenceLayout,
  committedTransactionIds: ReadonlySet<string>,
  prepared: ReadonlyMap<string, PreparedTransaction>,
  options: ReplayProjectionsOptions = {},
): Promise<ProjectionState> {
  const state: ProjectionState = {
    sessions: new Map(),
    recoveries: new Map(),
    executions: new Map(),
    executionByInboxItem: new Map(),
    steerResultsByInboxItem: new Map(),
    inboxRecordsBySession: new Map(),
    messagesBySession: new Map(),
    workspaces: new Map(),
    workspaceSessionRefs: new Map(),
    mcpServers: new Map(),
    workspaceMcpRefs: new Map(),
    mcpRegistryInitialized: false,
    toolResults: new Map(),
    toolCalls: [],
    approvalById: new Map(),
    approvals: [],
    artifactReferences: new Map(),
    skills: new Map(),
    workspaceSkillRefs: new Map(),
    sessionSkillSelections: new Map(),
    skillActivations: [],
  };

  const verifier = replayVerifier(committedTransactionIds, prepared);
  await replayWorkspaceRegistry(
    layout,
    committedTransactionIds,
    state,
    verifier.check,
  );
  await replaySkillRegistry(
    layout,
    committedTransactionIds,
    state,
    verifier.check,
  );
  const bases = new Map<string, ContextBase>();
  await replayAllSessions(
    layout,
    committedTransactionIds,
    state,
    bases,
    verifier.check,
  );
  await replayMcpRegistry(
    layout,
    committedTransactionIds,
    state,
    verifier.check,
  );
  verifier.finish();
  resolveBranchBases(state, bases);
  if (options.anchor) {
    const base = bases.get(options.anchor.executionId);
    if (base) options.anchor.capture(structuredClone(base));
  }
  deriveWorkspaceRefs(state);
  if (options.interruptUnfinished === true) {
    markInterruptedExecutions(state);
  }
  applyWorkspaceSafety(state);
  assertProjectionReferences(state);
  return state;
}

/**
 * Fail closed when a live Session references a missing/removed Workspace
 * (or one without a recoverable root path). Must not open writable mode.
 */
export function assertProjectionReferences(state: ProjectionState): void {
  for (const session of state.sessions.values()) {
    if (session.removed || session.workspaceId === undefined) continue;
    const workspace = state.workspaces.get(session.workspaceId);
    if (!workspace || workspace.removed) {
      throw new PersistenceError(
        'corrupt_store',
        `Session ${session.sessionId} references missing workspace ${session.workspaceId}.`,
      );
    }
    if (
      typeof workspace.rootPath !== 'string' ||
      workspace.rootPath.length === 0
    ) {
      throw new PersistenceError(
        'corrupt_store',
        `Session ${session.sessionId} references workspace ${session.workspaceId} without a recoverable root path.`,
      );
    }
  }
  for (const sessionId of state.inboxRecordsBySession.keys()) {
    if (!state.sessions.has(sessionId)) {
      throw new PersistenceError(
        'corrupt_store',
        `Inbox references missing session ${sessionId}.`,
      );
    }
  }
  for (const server of state.mcpServers.values()) {
    if (server.removed) continue;
    const workspaceId = mcpWorkspaceId(server.config);
    if (workspaceId === undefined) continue;
    const workspace = state.workspaces.get(workspaceId);
    if (!workspace || workspace.removed || !workspace.rootPath) {
      throw new PersistenceError(
        'corrupt_store',
        `MCP Server ${server.serverId} references missing workspace ${workspaceId}.`,
      );
    }
  }
  for (const skill of state.skills.values()) {
    if (skill.removed || skill.scope !== 'workspace' || !skill.workspaceId)
      continue;
    const workspace = state.workspaces.get(skill.workspaceId);
    if (!workspace || workspace.removed || !workspace.rootPath) {
      throw new PersistenceError(
        'corrupt_store',
        `Skill ${skill.registrationId} references missing workspace ${skill.workspaceId}.`,
      );
    }
  }
}

async function replaySkillRegistry(
  layout: PersistenceLayout,
  committed: ReadonlySet<string>,
  state: ProjectionState,
  check: CheckRecord,
): Promise<void> {
  const { records } = await readJsonlFile(
    layout.skillRegistryFile,
    parseSkillRecord,
  );
  for (const record of records
    .filter((item) => committed.has(item.transactionId))
    .sort((a, b) => a.sequence - b.sequence)) {
    check('skill_registry', record);
    applySkillRecord(state, record);
  }
}

function skillManifest(value: unknown): SkillManifest {
  const data = asRecord(value);
  const name = optionalString(data.name);
  const description = optionalString(data.description);
  if (!name || !description) throw new PersistenceError('invalid_record');
  const metadata = asOptionalRecord(data.metadata);
  if (
    metadata &&
    Object.values(metadata).some((item) => typeof item !== 'string')
  ) {
    throw new PersistenceError('invalid_record');
  }
  return structuredClone(data) as unknown as SkillManifest;
}

function applySkillRecord(
  state: ProjectionState,
  record: SkillRegistryRecord,
): void {
  const payload = asRecord(record.payload);
  const registrationId = optionalString(payload.registrationId);
  if (!registrationId) throw new PersistenceError('invalid_record');
  const current = state.skills.get(registrationId);
  if (record.type === 'skill/registered') {
    if (current && !current.removed) throw new PersistenceError('conflict');
    const scope = payload.scope;
    const sourcePath = optionalString(payload.sourcePath);
    const generationId = optionalString(payload.generationId);
    const manifestDigest = optionalString(payload.manifestDigest);
    const workspaceId = optionalString(payload.workspaceId);
    if (
      (scope !== 'global' && scope !== 'workspace') ||
      !sourcePath ||
      !generationId ||
      !manifestDigest ||
      (scope === 'workspace' && !workspaceId) ||
      (scope === 'global' && workspaceId !== undefined)
    ) {
      throw new PersistenceError('invalid_record');
    }
    state.skills.set(registrationId, {
      registrationId,
      scope,
      sourcePath,
      manifest: skillManifest(payload.manifest),
      generationId,
      manifestDigest,
      enabled: false,
      trusted: false,
      removed: false,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
    return;
  }
  if (!current || current.removed) throw new PersistenceError('conflict');
  if (
    record.type === 'skill/generation_published' ||
    record.type === 'skill/refreshed'
  ) {
    const generationId = optionalString(payload.generationId);
    const manifestDigest = optionalString(payload.manifestDigest);
    if (!generationId || !manifestDigest)
      throw new PersistenceError('invalid_record');
    current.generationId = generationId;
    current.manifestDigest = manifestDigest;
    current.manifest = skillManifest(payload.manifest);
    current.trusted = false;
    return;
  }
  if (record.type === 'skill/generation_trusted') {
    if (
      payload.generationId !== current.generationId ||
      payload.manifestDigest !== current.manifestDigest
    ) {
      throw new PersistenceError('conflict');
    }
    current.trusted = true;
    return;
  }
  if (record.type === 'skill/enabled' || record.type === 'skill/disabled') {
    current.enabled = record.type === 'skill/enabled';
    return;
  }
  if (record.type === 'skill/removed') {
    current.removed = true;
    current.enabled = false;
    return;
  }
  throw new PersistenceError('invalid_record');
}

async function replayMcpRegistry(
  layout: PersistenceLayout,
  committed: ReadonlySet<string>,
  state: ProjectionState,
  check: CheckRecord,
): Promise<void> {
  const { records } = await readJsonlFile(
    layout.mcpRegistryFile,
    parseMcpRecord,
  );
  for (const record of records
    .filter((item) => committed.has(item.transactionId))
    .sort((a, b) => a.sequence - b.sequence)) {
    check('mcp_registry', record);
    applyMcpRecord(state, record);
  }
}

function applyMcpRecord(
  state: ProjectionState,
  record: McpRegistryRecord,
): void {
  if (record.type === 'mcp/registry_initialized') {
    if (state.mcpRegistryInitialized) {
      throw new PersistenceError('conflict');
    }
    const payload = asRecord(record.payload);
    const approval = asOptionalRecord(payload.approval);
    if (!approval) throw new PersistenceError('invalid_record');
    state.mcpRegistryInitialized = true;
    state.mcpApproval = structuredClone(approval);
    return;
  }
  if (!state.mcpRegistryInitialized) {
    throw new PersistenceError('corrupt_store');
  }
  const payload = asRecord(record.payload);
  const serverId = optionalString(payload.serverId);
  if (!serverId) throw new PersistenceError('invalid_record');
  const current = state.mcpServers.get(serverId);
  if (record.type === 'mcp/server_registered') {
    if (current && !current.removed) throw new PersistenceError('conflict');
    const config = asOptionalRecord(payload.config);
    const approval = asOptionalRecord(payload.approval);
    if (!config || !approval) throw new PersistenceError('invalid_record');
    state.mcpServers.set(serverId, {
      serverId,
      config: structuredClone(config),
      approval: structuredClone(approval),
      authorizationId: record.id,
      removed: false,
    });
    return;
  }
  if (!current || current.removed) throw new PersistenceError('conflict');
  if (record.type === 'mcp/server_updated') {
    const config = asOptionalRecord(payload.config);
    const approval = asOptionalRecord(payload.approval);
    if (!config || !approval) throw new PersistenceError('invalid_record');
    current.config = structuredClone(config);
    current.approval = structuredClone(approval);
    if (payload.reauthorizeApproval !== false)
      current.authorizationId = record.id;
    return;
  }
  if (
    record.type === 'mcp/server_enabled' ||
    record.type === 'mcp/server_disabled'
  ) {
    current.config.enabled = record.type === 'mcp/server_enabled';
    return;
  }
  if (record.type === 'mcp/server_removed') {
    current.removed = true;
    return;
  }
  throw new PersistenceError('invalid_record');
}

async function replayWorkspaceRegistry(
  layout: PersistenceLayout,
  committed: ReadonlySet<string>,
  state: ProjectionState,
  check: CheckRecord,
): Promise<void> {
  const { records } = await readJsonlFile(
    layout.workspaceRegistryFile,
    parseWorkspaceRecord,
  );
  const ordered = records
    .filter((item) => committed.has(item.transactionId))
    .sort((a, b) => a.sequence - b.sequence);
  for (const record of ordered) {
    check('workspace_registry', record);
    applyWorkspaceRecord(state, record);
  }
}

async function replayAllSessions(
  layout: PersistenceLayout,
  committed: ReadonlySet<string>,
  state: ProjectionState,
  bases: Map<string, ContextBase>,
  check: CheckRecord,
): Promise<void> {
  let sessionDirs: string[];
  try {
    sessionDirs = await fs.readdir(layout.sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PersistenceError('io_failed');
  }
  for (const sessionId of sessionDirs) {
    const eventsPath = path.join(layout.sessionsDir, sessionId, 'events.jsonl');
    const { records } = await readJsonlFile(eventsPath, parseSessionEvent);
    const ordered = records
      .filter((item) => committed.has(item.transactionId))
      .sort((a, b) => a.sequence - b.sequence);
    // Detect sequence gaps / conflicts.
    let expected = 1;
    for (const event of ordered) {
      check('session_events', event, sessionId);
      if (event.sessionId !== sessionId)
        throw new PersistenceError('corrupt_store');
      if (event.sequence < expected) {
        throw new PersistenceError(
          'conflict',
          `Session ${sessionId} sequence regression at ${event.sequence}.`,
        );
      }
      // Gaps are allowed only if uncommitted events were filtered; sequences
      // among committed events must be strictly increasing without reuse.
      if (event.sequence === expected - 1) {
        throw new PersistenceError('conflict');
      }
      applySessionEvent(state, event, bases);
      expected = event.sequence + 1;
    }

    const inboxPath = path.join(layout.sessionsDir, sessionId, 'inbox.jsonl');
    const inbox = await readJsonlFile(inboxPath, parseInboxRecord);
    const inboxOrdered = inbox.records
      .filter((item) => committed.has(item.transactionId))
      .sort((a, b) => a.sequence - b.sequence);
    let lastInboxSequence = 0;
    for (const record of inboxOrdered) {
      check('session_inbox', record, sessionId);
      if (
        record.sessionId !== sessionId ||
        record.sequence <= lastInboxSequence
      ) {
        throw new PersistenceError('conflict');
      }
      lastInboxSequence = record.sequence;
    }
    if (inboxOrdered.length > 0) {
      state.inboxRecordsBySession.set(
        sessionId,
        Object.freeze(inboxOrdered.map((item) => structuredClone(item))),
      );
    }
  }
}

function applyWorkspaceRecord(
  state: ProjectionState,
  record: WorkspaceRegistryRecord,
): void {
  const payload = asRecord(record.payload);
  if (record.type === 'workspace/registered') {
    const workspaceId = String(payload.workspaceId ?? '');
    if (!workspaceId) throw new PersistenceError('invalid_record');
    const name = optionalString(payload.name);
    const rootPath = optionalString(payload.rootPath);
    state.workspaces.set(workspaceId, {
      workspaceId,
      removed: false,
      safety: 'NORMAL',
      openIntents: new Set(),
      ...(name === undefined ? {} : { name }),
      ...(rootPath === undefined ? {} : { rootPath }),
    });
    return;
  }
  const workspaceId = String(payload.workspaceId ?? '');
  const current = state.workspaces.get(workspaceId);
  if (!current && record.type !== 'workspace/registered') return;
  if (!current) return;
  if (record.type === 'workspace/removed') {
    current.removed = true;
    return;
  }
  if (
    record.type === 'workspace/terminal_intent' ||
    record.type === 'workspace/mcp_call_intent' ||
    record.type === 'workspace/skill_stage_intent'
  ) {
    const activityId = String(payload.activityId ?? '');
    if (activityId) current.openIntents.add(activityId);
    return;
  }
  if (
    record.type === 'workspace/terminal_settled' ||
    record.type === 'workspace/mcp_call_settled' ||
    record.type === 'workspace/skill_stage_settled'
  ) {
    const activityId = String(payload.activityId ?? '');
    if (activityId) current.openIntents.delete(activityId);
    return;
  }
  if (record.type === 'workspace/unsafe') {
    current.safety = 'UNSAFE';
    return;
  }
  if (record.type === 'workspace/recovered') {
    const covered = Array.isArray(payload.coveredActivityIds)
      ? payload.coveredActivityIds.map(String)
      : [];
    for (const id of covered) current.openIntents.delete(id);
    current.recoveredThrough = covered;
    if (current.openIntents.size === 0) current.safety = 'NORMAL';
    else current.safety = 'UNSAFE';
  }
}

// Provider call IDs are reusable. New facts carry a per-invocation key.
// For legacy serial facts use the nearest preceding call, never a closed one.
function relatedCall(
  state: ProjectionState,
  event: SessionEventEnvelope,
  payload: Record<string, unknown>,
) {
  const call = state.toolCalls.findLast(
    (item) =>
      item.sessionId === event.sessionId &&
      item.executionId === event.executionId &&
      item.toolCallId === payload.toolCallId &&
      item.invocationId === payload.invocationId,
  );
  if (!call || call.resultEventId) return undefined;
  if (event.type === 'tool/result' && payload.name !== call.name)
    return undefined;
  if (payload.toolName !== undefined && payload.toolName !== call.name)
    return undefined;
  return call;
}

function applySessionEvent(
  state: ProjectionState,
  event: SessionEventEnvelope,
  bases: Map<string, ContextBase>,
): void {
  const payload = asRecord(event.payload);
  if (event.type === 'session/created') {
    const model = optionalString(payload.model);
    const allowedNames = optionalStringArray(payload.allowedNames);
    const workspaceId = optionalString(payload.workspaceId);
    const modelParameters = asOptionalRecord(payload.modelParameters);
    const extensions = asOptionalRecord(payload.extensions);
    const initialContext = asInitialContext(payload.context);
    if (state.sessions.has(event.sessionId))
      throw new PersistenceError('conflict');
    state.sessions.set(event.sessionId, {
      ...(payload.origin === undefined
        ? {}
        : { origin: parseOrigin(payload.origin, event.timestamp) }),
      sessionId: event.sessionId,
      createdAt: event.timestamp,
      removed: false,
      ...(model === undefined ? {} : { model }),
      ...(modelParameters === undefined ? {} : { modelParameters }),
      ...(allowedNames === undefined ? {} : { allowedNames }),
      ...(extensions === undefined ? {} : { extensions }),
      ...(initialContext === undefined ? {} : { initialContext }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
    return;
  }
  const session = state.sessions.get(event.sessionId);
  if (event.type === 'session/deleted' && session) {
    session.removed = true;
    return;
  }
  if (event.type === 'session/model_changed' && session) {
    const model = optionalString(payload.model);
    if (model !== undefined) session.model = model;
    return;
  }
  if (event.type === 'skill/selection_changed' && session) {
    const skillIds = optionalStringArray(payload.skillIds);
    if (!skillIds || new Set(skillIds).size !== skillIds.length) {
      throw new PersistenceError('invalid_record');
    }
    state.sessionSkillSelections.set(event.sessionId, Object.freeze(skillIds));
    return;
  }
  if (event.type === 'skill/activated') {
    const executionId =
      event.executionId ?? optionalString(payload.executionId);
    const registrationId = optionalString(payload.registrationId);
    const generationId = optionalString(payload.generationId);
    const source = payload.source;
    if (
      !executionId ||
      !registrationId ||
      !generationId ||
      (source !== 'model' && source !== 'user')
    ) {
      throw new PersistenceError('invalid_record');
    }
    if (
      !state.skillActivations.some(
        (item) =>
          item.executionId === executionId &&
          item.registrationId === registrationId &&
          item.generationId === generationId,
      )
    ) {
      state.skillActivations.push({
        eventId: event.id,
        sessionId: event.sessionId,
        executionId,
        registrationId,
        generationId,
        source,
        timestamp: event.timestamp,
      });
    }
    return;
  }
  if (event.type === 'execution/created') {
    const executionId = event.executionId ?? String(payload.executionId ?? '');
    if (!executionId) throw new PersistenceError('invalid_record');
    const input = optionalString(payload.input);
    const model = optionalString(payload.model);
    const allowedNames = optionalStringArray(payload.allowedNames);
    const sourceInboxItemId = optionalString(payload.sourceInboxItemId);
    if (
      payload.sourceInboxItemId !== undefined &&
      sourceInboxItemId === undefined
    ) {
      throw new PersistenceError('invalid_record');
    }
    if (state.executions.has(executionId)) {
      throw new PersistenceError('conflict');
    }
    if (sourceInboxItemId !== undefined) {
      const existing = state.executionByInboxItem.get(sourceInboxItemId);
      if (existing !== undefined && existing !== executionId) {
        throw new PersistenceError('conflict');
      }
      state.executionByInboxItem.set(sourceInboxItemId, executionId);
    }
    const modelParameters = asOptionalRecord(payload.modelParameters);
    const extensions = asOptionalRecord(payload.extensions);
    state.executions.set(executionId, {
      ...(payload.loop === 'custom' || payload.loop === 'default'
        ? { loopKind: payload.loop }
        : {}),
      ...(session?.model && !model
        ? { sessionModelAtCreation: session.model }
        : {}),
      ...(modelParameters ? { modelParameters } : {}),
      ...(extensions ? { extensions } : {}),
      executionId,
      sessionId: event.sessionId,
      createdAt: event.timestamp,
      status: 'CREATED',
      baseSequence: event.sequence,
      recoveryIds: [],
      attempts: [],
      facts: [],
      ...(input === undefined ? {} : { input }),
      ...(model === undefined ? {} : { model }),
      ...(allowedNames === undefined ? {} : { allowedNames }),
      ...(sourceInboxItemId === undefined ? {} : { sourceInboxItemId }),
    });
    projectRecoveryFact(
      state,
      state.executions.get(executionId)!,
      event,
      payload,
    );
    return;
  }
  const factExecutionId =
    event.executionId ??
    (event.type === 'steer/accepted'
      ? optionalString(payload.targetExecutionId)
      : undefined);
  const targetExecution = factExecutionId
    ? state.executions.get(factExecutionId)
    : undefined;
  if (targetExecution)
    projectRecoveryFact(state, targetExecution, event, payload);
  else if (event.type.startsWith('recovery/'))
    throw new PersistenceError('invalid_record');
  if (event.type === 'steer/accepted' || event.type === 'steer/rerouted') {
    const inboxItemId = optionalString(payload.inboxItemId);
    const targetExecutionId = optionalString(payload.targetExecutionId);
    const derivedFollowUpInboxItemId = optionalString(
      payload.derivedFollowUpInboxItemId,
    );
    if (
      !inboxItemId ||
      !targetExecutionId ||
      (event.executionId !== undefined &&
        event.executionId !== targetExecutionId) ||
      (event.type === 'steer/accepted' &&
        derivedFollowUpInboxItemId !== undefined) ||
      (event.type === 'steer/rerouted' && !derivedFollowUpInboxItemId) ||
      state.steerResultsByInboxItem.has(inboxItemId)
    ) {
      throw new PersistenceError('invalid_record');
    }
    const target = state.executions.get(targetExecutionId);
    if (!target || target.sessionId !== event.sessionId) {
      throw new PersistenceError('invalid_record');
    }
    state.steerResultsByInboxItem.set(inboxItemId, {
      inboxItemId,
      sessionId: event.sessionId,
      targetExecutionId,
      status: event.type === 'steer/accepted' ? 'ACCEPTED' : 'REROUTED',
      eventId: event.id,
      timestamp: event.timestamp,
      ...(derivedFollowUpInboxItemId === undefined
        ? {}
        : { derivedFollowUpInboxItemId }),
    });
    return;
  }
  if (event.type === 'tool/result') {
    const call = relatedCall(state, event, payload);
    // Interrupted attempts normally stay UNKNOWN. A matching denial plus
    // the committed no-dispatch result now proves a definitive failure.
    const attempt = targetExecution?.attempts.at(-1);
    if (
      call?.invocationPhase === 'prepared' &&
      call.invocationOutcome === 'not_invoked' &&
      attempt?.status === 'UNKNOWN' &&
      attempt.attemptId === call.eventId &&
      payload.status === 'error' &&
      payload.invocationOutcome === 'not_invoked'
    ) {
      const approvalId = state.approvals.findLast(
        (a) => a.callEventId === call.eventId && a.type === 'resolved',
      )?.approvalId;
      const approval = approvalId
        ? state.approvalById.get(approvalId)
        : undefined;
      if (
        approval?.attemptId === attempt.attemptId &&
        (approval.status === 'EXPIRED' || approval.status === 'REJECTED')
      )
        attempt.status = 'FAILURE';
    }
    if (
      call &&
      ['not_invoked', 'confirmed', 'outcome_unknown'].includes(
        String(payload.invocationOutcome),
      )
    ) {
      call.invocationOutcome =
        payload.invocationOutcome as ToolInvocationOutcome;
      call.invocationPhase = 'finished';
    }
    const toolCallId = optionalString(payload.toolCallId);
    const name = optionalString(payload.name);
    const content = optionalString(payload.content);
    const status = payload.status;
    if (
      !toolCallId ||
      !name ||
      content === undefined ||
      (status !== 'success' && status !== 'error')
    ) {
      throw new PersistenceError('invalid_record');
    }
    let data: ToolResultData | undefined;
    try {
      data =
        payload.data === undefined
          ? undefined
          : normalizeToolResultData(payload.data);
    } catch {
      throw new PersistenceError('invalid_record');
    }
    if (data) collectArtifactReferences(state, data);
    if (call) call.resultEventId = event.id;
    state.toolResults.set(event.id, {
      eventId: event.id,
      sessionId: event.sessionId,
      ...(event.executionId === undefined
        ? {}
        : { executionId: event.executionId }),
      toolCallId,
      name,
      status,
      content,
      ...(data === undefined ? {} : { data }),
      ...(payload.error === undefined
        ? {}
        : { error: structuredClone(payload.error) }),
    });
    return;
  }
  if (event.type === 'tool/call') {
    const toolCallId = optionalString(payload.toolCallId);
    const name = optionalString(payload.name);
    if (!toolCallId || !name) throw new PersistenceError('invalid_record');
    state.toolCalls.push({
      ...(typeof payload.invocationId === 'string'
        ? { invocationId: payload.invocationId }
        : {}),
      eventId: event.id,
      sessionId: event.sessionId,
      ...(event.executionId === undefined
        ? {}
        : { executionId: event.executionId }),
      timestamp: event.timestamp,
      toolCallId,
      name,
      ...(payload.invocationPhase === 'prepared' &&
      payload.invocationOutcome === 'not_invoked'
        ? { invocationPhase: 'prepared', invocationOutcome: 'not_invoked' }
        : {}),
      ...(payload.binding === undefined
        ? {}
        : {
            binding: copyBindingProvenance(
              payload.binding as ToolBindingProvenance,
            ),
          }),
    });
    return;
  }
  if (event.type === 'tool/invocation') {
    const call = relatedCall(state, event, payload);
    const phase = payload.phase;
    const outcome = payload.outcome;
    if (
      !call ||
      (phase !== 'dispatching' && phase !== 'finished') ||
      (outcome !== 'not_invoked' &&
        outcome !== 'confirmed' &&
        outcome !== 'outcome_unknown')
    )
      throw new PersistenceError('invalid_record');
    call.invocationPhase = phase;
    call.invocationOutcome = outcome;
    return;
  }
  if (
    event.type === 'approval/requested' ||
    event.type === 'approval/resolved'
  ) {
    const toolCallId = optionalString(payload.toolCallId);
    if (!toolCallId) throw new PersistenceError('invalid_record');
    const approvalId = optionalString(payload.approvalId);
    const status = optionalString(payload.status);
    const call = relatedCall(state, event, payload);
    if (payload.approvalVersion === 1) {
      if (!approvalId || !call || !event.executionId || !call.invocationId)
        throw new PersistenceError('invalid_record');
      const prior = state.approvalById.get(approvalId);
      if (event.type === 'approval/requested') {
        const {
          argumentsHash,
          bindingHash,
          createdAt,
          expiresAt,
          cwd,
          supersedesApprovalId,
        } = payload;
        const display = asOptionalRecord(payload.display);
        if (
          prior ||
          payload.policy !== 'always' ||
          !display ||
          typeof argumentsHash !== 'string' ||
          typeof bindingHash !== 'string' ||
          typeof createdAt !== 'string' ||
          typeof expiresAt !== 'string' ||
          !(Date.parse(createdAt) < Date.parse(expiresAt)) ||
          call.invocationPhase !== 'prepared' ||
          state.approvals.some((a) => a.callEventId === call.eventId)
        )
          throw new PersistenceError('invalid_record');
        if (call.name === 'terminal' && typeof display.command === 'string')
          display.command = redactCommandForDisplay(display.command).text;
        if (Array.isArray(display.includePaths))
          Object.freeze(display.includePaths);
        state.approvalById.set(
          approvalId,
          Object.freeze({
            id: approvalId,
            sessionId: event.sessionId,
            executionId: event.executionId,
            attemptId: call.eventId,
            invocationId: call.invocationId,
            toolCallId,
            toolName: call.name,
            status: 'PENDING',
            arguments: Object.freeze(display),
            argumentsHash,
            bindingHash,
            createdAt,
            expiresAt,
            ...(typeof payload.workspaceId === 'string'
              ? { workspaceId: payload.workspaceId }
              : {}),
            ...(typeof payload.shell === 'string'
              ? { shell: payload.shell }
              : {}),
            ...(typeof cwd === 'string' ? { cwd } : {}),
            ...(typeof supersedesApprovalId === 'string'
              ? { supersedesApprovalId }
              : {}),
          }),
        );
      } else {
        if (
          !prior ||
          prior.attemptId !== call.eventId ||
          prior.status !== 'PENDING' ||
          (status !== 'APPROVED' &&
            status !== 'REJECTED' &&
            status !== 'CANCELLED' &&
            status !== 'EXPIRED')
        )
          throw new PersistenceError('invalid_record');
        state.approvalById.set(approvalId, Object.freeze({ ...prior, status }));
      }
    }
    state.approvals.push({
      ...(call ? { callEventId: call.eventId } : {}),
      eventId: event.id,
      sessionId: event.sessionId,
      ...(event.executionId === undefined
        ? {}
        : { executionId: event.executionId }),
      timestamp: event.timestamp,
      toolCallId,
      type: event.type === 'approval/requested' ? 'requested' : 'resolved',
      ...(approvalId === undefined ? {} : { approvalId }),
      ...(status === undefined ? {} : { status }),
    });
    return;
  }
  if (!event.executionId) return;
  const execution = state.executions.get(event.executionId);
  if (!execution) return;
  if (event.type === 'llm/request' && Array.isArray(payload.tools)) {
    const contracts = Array.isArray(payload.toolContracts)
      ? payload.toolContracts
      : [];
    execution.requestTools = payload.tools.flatMap((tool: unknown, index) => {
      const name = optionalString(asRecord(tool).name);
      const contract = optionalString(contracts[index]);
      return name ? [{ name, ...(contract ? { contract } : {}) }] : [];
    });
  }
  if (event.type === 'execution/started') {
    execution.startedSkillIds =
      state.sessionSkillSelections.get(event.sessionId) ?? [];
    execution.status = 'STARTED';
    execution.startedAt = event.timestamp;
    return;
  }
  if (
    ['execution/completed', 'execution/failed', 'execution/cancelled'].includes(
      event.type,
    )
  ) {
    interruptAttempts(execution);
    execution.facts = [];
  }
  if (event.type === 'execution/completed') {
    if (
      execution.status === 'COMPLETED' ||
      execution.status === 'FAILED' ||
      execution.status === 'CANCELLED'
    )
      throw new PersistenceError('conflict');
    const context = asInitialContext(payload.context);
    if (
      session &&
      !session.removed &&
      context &&
      !execution.activeRecoveryId &&
      (asRecord(payload.context).data === undefined ||
        context.data !== undefined)
    ) {
      const boundSkillIds = optionalStringArray(payload.boundSkillIds);
      if (
        payload.boundSkillIds !== undefined &&
        (!Array.isArray(payload.boundSkillIds) ||
          !boundSkillIds ||
          boundSkillIds.length !== payload.boundSkillIds.length ||
          new Set(boundSkillIds).size !== boundSkillIds.length ||
          boundSkillIds.some((id) => !id))
      )
        throw new PersistenceError('invalid_record');
      execution.contextCommit = {
        id: event.id,
        transactionId: event.transactionId,
        sequence: event.sequence,
        skillIds:
          boundSkillIds ??
          execution.startedSkillIds ??
          state.sessionSkillSelections.get(event.sessionId) ??
          [],
      };
      bases.set(execution.executionId, context);
    }
    if (
      execution.contextCommit ||
      (Array.isArray(payload.messages) && payload.messages.length > 0)
    )
      execution.historySequence = event.sequence;
    execution.status = 'COMPLETED';
    execution.endedAt = event.timestamp;
    execution.result = payload.result;
    if (
      session &&
      (Array.isArray(asOptionalRecord(payload.context)?.messages) ||
        Array.isArray(payload.messages))
    )
      session.contextSequence = event.sequence;
    applyCompletedMessages(state, event, payload);
    return;
  }
  if (event.type === 'execution/failed') {
    execution.status = 'FAILED';
    execution.endedAt = event.timestamp;
    execution.error = payload.error;
    return;
  }
  if (event.type === 'execution/cancelled') {
    execution.status = 'CANCELLED';
    execution.endedAt = event.timestamp;
    return;
  }
  if (event.type === 'execution/interrupted_detected') {
    execution.status = 'INTERRUPTED';
    execution.interrupted = true;
    execution.endedAt = event.timestamp;
    return;
  }
  if (event.type === 'user/message') {
    // Stored for audit; model history built from completed execution bundle.
    return;
  }
}

function collectArtifactReferences(
  state: ProjectionState,
  data: ToolResultData,
): void {
  for (const block of data.content) {
    const reference =
      block.type === 'artifact'
        ? block.artifact
        : block.type === 'embedded_resource'
          ? block.artifact
          : undefined;
    if (!reference) continue;
    const existing = state.artifactReferences.get(reference.id);
    if (
      existing &&
      (existing.sha256 !== reference.sha256 || existing.size !== reference.size)
    ) {
      throw new PersistenceError('corrupt_store');
    }
    if (!existing) {
      state.artifactReferences.set(reference.id, structuredClone(reference));
    }
  }
}

function applyCompletedMessages(
  state: ProjectionState,
  event: SessionEventEnvelope,
  payload: Record<string, unknown>,
): void {
  const context = asOptionalRecord(payload.context);
  // Authoritative full snapshot replaces prior Message Projection entirely.
  if (context && Array.isArray(context.messages)) {
    const list: MessageProjectionItem[] = [];
    for (const raw of context.messages) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        continue;
      const message = raw as Record<string, unknown>;
      const role = message.role;
      if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
      let data: ToolResultData | undefined;
      try {
        data =
          role !== 'tool' || message.data === undefined
            ? undefined
            : normalizeToolResultData(message.data);
      } catch {
        throw new PersistenceError('invalid_record');
      }
      if (data) collectArtifactReferences(state, data);
      list.push({
        role,
        ...(message.content === undefined
          ? {}
          : { content: message.content as string }),
        ...(message.toolCallId === undefined
          ? {}
          : { toolCallId: String(message.toolCallId) }),
        ...(message.toolCalls === undefined
          ? {}
          : { toolCalls: message.toolCalls }),
        ...(message.isError === undefined
          ? {}
          : { isError: Boolean(message.isError) }),
        ...(data === undefined ? {} : { data }),
        executionId: event.executionId!,
      });
    }
    state.messagesBySession.set(event.sessionId, list);
    const session = state.sessions.get(event.sessionId);
    if (session) {
      session.messagesAuthoritative = true;
      session.committedMessages = [...context.messages];
      // Full-replace: omit data when the snapshot has none.
      const data = asOptionalRecord(context.data);
      if (data === undefined) {
        delete session.committedContextData;
      } else {
        session.committedContextData = structuredClone(data);
      }
    }
    return;
  }
  // Legacy append-only deltas (pre-authoritative context payload).
  const list = state.messagesBySession.get(event.sessionId) ?? [];
  const messages = Array.isArray(payload.messages)
    ? (payload.messages as MessageProjectionItem[])
    : [];
  for (const message of messages) {
    list.push({ ...message, executionId: event.executionId! });
  }
  state.messagesBySession.set(event.sessionId, list);
  const session = state.sessions.get(event.sessionId);
  if (session?.committedMessages) session.committedMessages.push(...messages);
}

function markInterruptedExecutions(state: ProjectionState): void {
  for (const execution of state.executions.values()) {
    if (execution.status === 'CREATED' || execution.status === 'STARTED') {
      execution.status = 'INTERRUPTED';
      execution.interrupted = true;
      interruptAttempts(execution);
      execution.needsInterruptPersist = true;
    }
  }
}

function applyWorkspaceSafety(state: ProjectionState): void {
  for (const workspace of state.workspaces.values()) {
    if (workspace.removed) continue;
    if (workspace.openIntents.size > 0 && workspace.safety === 'NORMAL') {
      workspace.unsafeFromOpenIntentsOnly = true;
      workspace.safety = 'UNSAFE';
    }
  }
}

function deriveWorkspaceRefs(state: ProjectionState): void {
  state.workspaceSessionRefs.clear();
  for (const session of state.sessions.values()) {
    if (session.removed || !session.workspaceId) continue;
    const set =
      state.workspaceSessionRefs.get(session.workspaceId) ?? new Set();
    set.add(session.sessionId);
    state.workspaceSessionRefs.set(session.workspaceId, set);
  }
  state.workspaceMcpRefs.clear();
  for (const server of state.mcpServers.values()) {
    if (server.removed) continue;
    const workspaceId = mcpWorkspaceId(server.config);
    if (!workspaceId) continue;
    const set = state.workspaceMcpRefs.get(workspaceId) ?? new Set<string>();
    set.add(server.serverId);
    state.workspaceMcpRefs.set(workspaceId, set);
  }
  state.workspaceSkillRefs.clear();
  for (const skill of state.skills.values()) {
    if (skill.removed || skill.scope !== 'workspace' || !skill.workspaceId)
      continue;
    const set = state.workspaceSkillRefs.get(skill.workspaceId) ?? new Set();
    set.add(skill.registrationId);
    state.workspaceSkillRefs.set(skill.workspaceId, set);
  }
}

function mcpWorkspaceId(config: Record<string, unknown>): string | undefined {
  const workspace = asOptionalRecord(config.workspace);
  return workspace === undefined ? undefined : optionalString(workspace.id);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asInitialContext(
  value: unknown,
): { messages: unknown[]; data?: Record<string, unknown> } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as { messages?: unknown; data?: unknown };
  const messages = record.messages;
  if (!Array.isArray(messages)) return undefined;
  const data = asOptionalRecord(record.data);
  return {
    messages: [...messages],
    ...(data === undefined ? {} : { data: structuredClone(data) }),
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}
