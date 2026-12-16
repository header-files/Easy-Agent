import { matchesArguments } from '../approval/arguments.ts';
import { PersistenceError } from './errors.ts';
import type { ExecutionProjection, ProjectionState } from './projections.ts';
import type { SessionEventEnvelope } from './types.ts';

export type RecoveryState =
  | 'CREATED'
  | 'ANALYZING'
  | 'PLANNING'
  | 'EXECUTING'
  | 'BLOCKED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface RecoveryRecord {
  readonly recoveryId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly state: RecoveryState;
  readonly reason?: string;
  readonly resumePoint?: string;
}

export interface AttemptProjection {
  readonly attemptId: string;
  readonly kind: 'MODEL' | 'TOOL';
  readonly modelCallIndex: number;
  readonly toolCallId?: string;
  status: 'RUNNING' | 'UNKNOWN' | 'SUCCESS' | 'FAILURE';
}

const transitions: Record<RecoveryState, RecoveryState[]> = {
  CREATED: ['ANALYZING', 'FAILED', 'CANCELLED'],
  ANALYZING: ['PLANNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PLANNING: ['EXECUTING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  EXECUTING: ['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  BLOCKED: [],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

function invalid(): never {
  throw new PersistenceError('invalid_record');
}

export function interruptAttempts(execution: ExecutionProjection) {
  for (const attempt of execution.attempts)
    if (attempt.status === 'RUNNING') attempt.status = 'UNKNOWN';
}

export function projectRecoveryFact(
  state: ProjectionState,
  execution: ExecutionProjection,
  event: SessionEventEnvelope,
  payload: Record<string, unknown>,
) {
  if (event.sessionId !== execution.sessionId) invalid();
  const type = event.type;
  if (type.startsWith('recovery/')) {
    const recoveryId = payload.recoveryId;
    if (typeof recoveryId !== 'string' || !recoveryId) invalid();
    const next = type.slice('recovery/'.length).toUpperCase() as RecoveryState;
    const previous = state.recoveries.get(recoveryId);
    if (next === 'CREATED') {
      if (
        previous ||
        execution.activeRecoveryId ||
        !['INTERRUPTED', 'RECOVERING'].includes(execution.status)
      )
        invalid();
      execution.recoveryIds.push(recoveryId);
      execution.activeRecoveryId = recoveryId;
      execution.status = 'RECOVERING';
      delete execution.endedAt;
      delete execution.interrupted;
    } else if (
      !previous ||
      execution.activeRecoveryId !== recoveryId ||
      previous.executionId !== execution.executionId ||
      !transitions[previous.state].includes(next)
    )
      invalid();
    if (!transitions[next].length) delete execution.activeRecoveryId;
    if (next === 'COMPLETED') {
      if (execution.cancelRequested) invalid();
      execution.status = 'STARTED';
      execution.startedAt ??= event.timestamp;
    }
    state.recoveries.set(recoveryId, {
      sessionId: event.sessionId,
      executionId: execution.executionId,
      recoveryId,
      createdAt: previous?.createdAt ?? event.timestamp,
      updatedAt: event.timestamp,
      state: next,
      ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}),
      ...(typeof payload.resumePoint === 'string'
        ? { resumePoint: payload.resumePoint }
        : previous?.resumePoint
          ? { resumePoint: previous.resumePoint }
          : {}),
    });
    return;
  }
  if (type === 'execution/cancel_requested') execution.cancelRequested = true;
  if (type === 'execution/started') execution.baseSequence = event.sequence;
  if (type === 'execution/interrupted_detected') interruptAttempts(execution);
  if (type === 'llm/request' || type === 'tool/call') {
    const kind = type === 'llm/request' ? 'MODEL' : 'TOOL';
    const last = execution.attempts.at(-1);
    if (last?.status === 'RUNNING') last.status = 'UNKNOWN';
    execution.attempts.push({
      kind,
      attemptId: event.id,
      status: 'RUNNING',
      modelCallIndex:
        kind === 'MODEL'
          ? Number(payload.modelCallIndex)
          : (last?.modelCallIndex ?? 0),
      ...(typeof payload.toolCallId === 'string'
        ? { toolCallId: payload.toolCallId }
        : {}),
    });
  }
  if (
    type === 'llm/response' ||
    type === 'tool/result' ||
    type === 'llm/failed'
  ) {
    const last = execution.attempts.at(-1);
    if (
      last?.status === 'RUNNING' &&
      (last.kind === 'TOOL'
        ? type === 'tool/result' && last.toolCallId === payload.toolCallId
        : type !== 'tool/result')
    ) {
      last.status =
        type === 'llm/failed' || payload.status === 'error'
          ? 'FAILURE'
          : 'SUCCESS';
    }
  }
  // Only keep replay inputs. Never keep request messages, token deltas or raw tool/call arguments.
  if (
    [
      'execution/created',
      'execution/started',
      'llm/request',
      'llm/response',
      'llm/failed',
      'tool/call',
      'tool/result',
      'tool/invocation',
      'approval/requested',
      'approval/resolved',
      'steer/accepted',
    ].includes(type)
  ) {
    const fact =
      type === 'llm/request'
        ? {
            modelCallIndex: payload.modelCallIndex,
            model: payload.model,
            parameters: payload.parameters,
            toolCount: Array.isArray(payload.tools)
              ? payload.tools.length
              : undefined,
            toolContracts: payload.toolContracts,
          }
        : type === 'tool/call'
          ? {
              toolCallId: payload.toolCallId,
              name: payload.name,
              invocationId: payload.invocationId,
              approvalVersion: payload.approvalVersion,
              bindingHash: payload.bindingHash,
              argumentsHash: payload.argumentsHash,
              argumentsVerified:
                payload.approvalVersion === 1 &&
                matchesArguments(payload.argumentsJson, payload.argumentsHash),
              recoverySafety: payload.recoverySafety,
              invocationPhase: payload.invocationPhase,
              invocationOutcome: payload.invocationOutcome,
              binding: payload.binding,
            }
          : payload;
    execution.facts.push({ type, id: event.id, payload: fact });
  }
}
