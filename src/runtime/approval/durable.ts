import {
  PersistenceError,
  type PersistenceBridge,
  type ProjectionState,
  type SessionEventDraft,
} from '../persistence/index.ts';
import { displayArguments } from './display.ts';
import { ApprovalError } from './errors.ts';
import type {
  ApprovalRequest,
  DurableApproval,
  ApprovalStatus,
} from './types.ts';

export type FinalStatus = Exclude<ApprovalStatus, 'PENDING'>;
export interface ApprovalBinding {
  store: PersistenceBridge;
  sessionId: string;
  invocationId: string;
  bindingHash: string;
  valid: () => boolean;
  reissue?: { previous: DurableApproval; call: SessionEventDraft };
}

export function expired(request: ApprovalRequest) {
  const now = Date.now();
  return (
    !Number.isFinite(now) ||
    now < Date.parse(request.createdAt) ||
    (request.expiresAt !== undefined && !(now < Date.parse(request.expiresAt)))
  );
}

export function resolution(
  request: DurableApproval,
  status: FinalStatus,
): SessionEventDraft {
  return {
    type: 'approval/resolved',
    executionId: request.executionId,
    payload: {
      approvalVersion: 1,
      approvalId: request.id,
      invocationId: request.invocationId,
      toolCallId: request.toolCallId,
      status,
    },
  };
}

export function active(state: ProjectionState, request: DurableApproval) {
  const call = state.toolCalls.findLast((c) => c.eventId === request.attemptId);
  return (
    validExecution(state, request) &&
    !!call &&
    !call.resultEventId &&
    call.invocationPhase === 'prepared' &&
    call.invocationId === request.invocationId &&
    call.sessionId === request.sessionId &&
    call.executionId === request.executionId &&
    call.name === request.toolName &&
    call.toolCallId === request.toolCallId
  );
}

export function validExecution(
  state: ProjectionState,
  request: DurableApproval,
) {
  const execution = state.executions.get(request.executionId);
  const session = state.sessions.get(request.sessionId);
  // Standalone Runtime calls have Session events but no Engine projection.
  // Managed calls must still own the running attempt and frozen selection.
  return (
    !!session &&
    !session.removed &&
    session.workspaceId === request.workspaceId &&
    (!request.workspaceId ||
      state.workspaces.get(request.workspaceId)?.rootPath === request.cwd) &&
    (!execution ||
      (execution.sessionId === request.sessionId &&
        !execution.cancelRequested &&
        execution.status === 'STARTED' &&
        execution.attempts.at(-1)?.attemptId === request.attemptId &&
        (execution.allowedNames === undefined ||
          execution.allowedNames.includes(request.toolName))))
  );
}

export async function requestDurable(
  binding: ApprovalBinding,
  request: ApprovalRequest,
) {
  const { store, sessionId, invocationId, bindingHash, reissue } = binding;
  const {
    executionId,
    toolCallId,
    toolName,
    argumentsHash,
    createdAt,
    expiresAt,
    workspaceId,
  } = request;
  return store.withSessionLifecycle(sessionId, async () => {
    const state = store.projections;
    const execution = state.executions.get(executionId);
    if (
      execution &&
      (execution.cancelRequested ||
        execution.status !== 'STARTED' ||
        execution.sessionId !== sessionId ||
        state.sessions.get(sessionId)?.workspaceId !== workspaceId)
    )
      throw new ApprovalError('cancelled');
    const cwd = workspaceId
      ? state.workspaces.get(workspaceId)?.rootPath
      : undefined;
    const drafts: SessionEventDraft[] = [];
    if (reissue) {
      const previous = state.approvalById.get(reissue.previous.id);
      if (
        !previous ||
        !state.toolCalls.some(
          (call) =>
            call.eventId === previous.attemptId &&
            !call.resultEventId &&
            call.invocationPhase === 'prepared' &&
            call.invocationOutcome === 'not_invoked',
        ) ||
        execution?.attempts.at(-1)?.attemptId !== previous.attemptId ||
        previous.sessionId !== sessionId ||
        previous.executionId !== executionId ||
        previous.toolCallId !== toolCallId ||
        previous.toolName !== toolName ||
        previous.workspaceId !== workspaceId ||
        previous.cwd !== cwd ||
        previous.argumentsHash !== argumentsHash ||
        previous.bindingHash !== bindingHash ||
        !['PENDING', 'APPROVED'].includes(previous.status)
      )
        throw new PersistenceError('conflict');
      if (previous.status === 'PENDING') {
        drafts.push({
          ...resolution(previous, 'CANCELLED'),
          beforePrepare: () => !expired(previous),
        });
      }
      drafts.push(reissue.call);
    }
    if (
      [...state.approvalById.values()].some(
        (a) => a.invocationId === invocationId,
      )
    )
      throw new PersistenceError('conflict');
    drafts.push({
      type: 'approval/requested',
      executionId,
      payload: {
        approvalVersion: 1,
        policy: 'always',
        approvalId: request.id,
        invocationId,
        toolCallId,
        toolName,
        ...(request.shell ? { shell: request.shell } : {}),
        argumentsHash,
        bindingHash,
        createdAt,
        expiresAt,
        display: displayArguments(request),
        ...(workspaceId ? { workspaceId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(reissue ? { supersedesApprovalId: reissue.previous.id } : {}),
      },
    });
    try {
      await store.requireSessionEvents(sessionId, drafts);
    } catch (error) {
      if (error instanceof PersistenceError && error.durableCommitted) {
        // Preserve the commit failure even when immediate verification also fails.
        // The bridge keeps the Session gated until a later verified replay.
        await store.verifyRecoveryJournal().catch(() => {});
        throw error;
      }
      if (
        error instanceof PersistenceError &&
        error.code === 'conflict' &&
        reissue?.previous.status === 'PENDING' &&
        expired(reissue.previous)
      ) {
        await store.requireSessionEvents(sessionId, [
          resolution(reissue.previous, 'EXPIRED'),
        ]);
        throw new ApprovalError('expired');
      }
      throw error;
    }
    const record = state.approvalById.get(request.id);
    if (!record) throw new PersistenceError('invalid_record');
    return record;
  });
}

export async function resolveDurable(
  binding: ApprovalBinding,
  request: ApprovalRequest,
  wanted: FinalStatus,
  signal?: AbortSignal,
) {
  const { store, sessionId } = binding;
  return store.withSessionLifecycle(sessionId, async () => {
    const state = store.projections;
    // Cancel and terminal writers may have committed even when their refresh failed.
    if (signal?.aborted) await store.verifyRecoveryJournal();
    const record = state.approvalById.get(request.id);
    if (!record || record.sessionId !== sessionId)
      throw new PersistenceError('invalid_record');
    if (record.status !== 'PENDING') return record;
    const choose = (): FinalStatus => {
      if (
        signal?.aborted ||
        !active(state, record) ||
        !binding.valid() ||
        request.argumentsHash !== record.argumentsHash ||
        record.bindingHash !== binding.bindingHash
      )
        return 'CANCELLED';
      if (expired(record)) return 'EXPIRED';
      return wanted;
    };
    let status = choose();
    try {
      await store.requireSessionEvents(sessionId, [
        {
          ...resolution(record, status),
          beforePrepare: () => choose() === status,
        },
      ]);
    } catch (error) {
      if (error instanceof PersistenceError && error.durableCommitted) {
        // Preserve the commit failure even when immediate verification also fails.
        // The bridge keeps the Session gated until a later verified replay.
        await store.verifyRecoveryJournal().catch(() => {});
        throw error;
      }
      if (!(error instanceof PersistenceError && error.code === 'conflict'))
        throw error;
      status = choose();
      if (status !== 'EXPIRED' && status !== 'CANCELLED') throw error;
      await store.requireSessionEvents(sessionId, [resolution(record, status)]);
    }
    return state.approvalById.get(record.id)!;
  });
}

export function closingApprovals(state: ProjectionState, executionId: string) {
  return [...state.approvalById.values()]
    .filter((r) => r.executionId === executionId && r.status === 'PENDING')
    .map((r) => resolution(r, 'CANCELLED'));
}
