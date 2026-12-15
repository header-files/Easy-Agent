import type { RecoveryState } from './recovery-projection.ts';
/** Schema version for journal / event / registry records. */
export const PERSISTENCE_SCHEMA_VERSION = 1;

export type TransactionState = 'PREPARED' | 'COMMITTED';

export type PersistTargetKind =
  | 'session_events'
  | 'session_inbox'
  | 'workspace_registry'
  | 'mcp_registry'
  | 'skill_registry';

export interface SessionEventEnvelope {
  id: string;
  sessionId: string;
  executionId?: string;
  sequence: number;
  transactionId: string;
  type: string;
  payload: unknown;
  timestamp: string;
  schemaVersion: number;
}

export interface WorkspaceRegistryRecord {
  id: string;
  sequence: number;
  transactionId: string;
  type: string;
  payload: unknown;
  timestamp: string;
  schemaVersion: number;
}

/** Session-scoped append-only Inbox fact. Business projection lives in Agent. */
export interface InboxRecordEnvelope {
  id: string;
  sessionId: string;
  inboxItemId: string;
  sequence: number;
  transactionId: string;
  type: InboxRecordType;
  payload: unknown;
  timestamp: string;
  schemaVersion: number;
}

/** MCP Registry uses the same immutable JSONL envelope as Workspace Registry. */
export type McpRegistryRecord = WorkspaceRegistryRecord;
/** Skill Registry uses the same immutable JSONL envelope. */
export type SkillRegistryRecord = WorkspaceRegistryRecord;

export interface PersistOperation {
  operationId: string;
  target: PersistTargetKind;
  /** Session id when target is session_events. */
  sessionId?: string;
  /** Frozen record content; must be fully recoverable without process memory. */
  record:
    | SessionEventEnvelope
    | InboxRecordEnvelope
    | WorkspaceRegistryRecord
    | McpRegistryRecord
    | SkillRegistryRecord;
}

export interface PreparedTransaction {
  transactionId: string;
  state: 'PREPARED';
  schemaVersion: number;
  operations: readonly PersistOperation[];
  createdAt: string;
}

export interface CommittedMarker {
  transactionId: string;
  state: 'COMMITTED';
  schemaVersion: number;
  committedAt: string;
}

export type JournalRecord = PreparedTransaction | CommittedMarker;

export type InboxRecordType =
  | 'CREATED'
  | 'CLAIMED'
  | 'LEASE_RENEWED'
  | 'RELEASED'
  | 'CONSUMED'
  | 'CANCELLED';

export type SessionEventType =
  | 'session/created'
  | 'session/model_changed'
  | 'session/deleted'
  | 'execution/created'
  | 'execution/started'
  | 'execution/completed'
  | 'execution/failed'
  | 'execution/cancelled'
  | 'execution/interrupted_detected'
  | 'execution/cancel_requested'
  | 'llm/failed'
  | `recovery/${Lowercase<RecoveryState>}`
  | 'user/message'
  | 'user/control'
  | 'steer/accepted'
  | 'steer/rerouted'
  | 'llm/request'
  | 'llm/response'
  | 'tool/call'
  | 'tool/invocation'
  | 'tool/result'
  | 'approval/requested'
  | 'approval/resolved'
  | 'context/summary_committed'
  | 'skill/selection_changed'
  | 'skill/activated';

export type WorkspaceRegistryEventType =
  | 'workspace/registered'
  | 'workspace/removed'
  | 'workspace/terminal_intent'
  | 'workspace/terminal_settled'
  | 'workspace/mcp_call_intent'
  | 'workspace/mcp_call_settled'
  | 'workspace/skill_stage_intent'
  | 'workspace/skill_stage_settled'
  | 'workspace/unsafe'
  | 'workspace/recovered';

export type McpRegistryEventType =
  | 'mcp/registry_initialized'
  | 'mcp/server_registered'
  | 'mcp/server_updated'
  | 'mcp/server_enabled'
  | 'mcp/server_disabled'
  | 'mcp/server_removed';

export type SkillRegistryEventType =
  | 'skill/registered'
  | 'skill/generation_published'
  | 'skill/generation_trusted'
  | 'skill/enabled'
  | 'skill/disabled'
  | 'skill/refreshed'
  | 'skill/removed';
