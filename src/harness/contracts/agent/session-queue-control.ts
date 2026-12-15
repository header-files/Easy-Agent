export type SessionScheduledExecutionState =
  'QUEUED' | 'RUNNING' | 'RECOVERING';

export interface SessionScheduledExecution {
  readonly executionId: string;
  readonly state: SessionScheduledExecutionState;
  readonly submittedAt: string;
  readonly startedAt?: string;
  readonly sourceInboxItemId?: string;
}

/** Read-only view of the existing per-Session scheduler. */
export interface SessionSchedulerSnapshot {
  readonly runningExecution?: SessionScheduledExecution;
  readonly queuedExecutions: readonly SessionScheduledExecution[];
}

export type SessionExecutionCancelStatus =
  | 'CANCELLED'
  | 'CANCELLED_IN_MEMORY'
  | 'CANCEL_REQUESTED'
  | 'NOT_FOUND'
  | 'TRANSITIONING_RETRY';

/**
 * Optional default-Agent capability used by Phase 3.2 queue control.
 * It exposes the existing FIFO; it is not another scheduler or queue.
 */
export interface SessionQueueController {
  getQueueSnapshot(): SessionSchedulerSnapshot;
  cancelExecution(executionId: string): Promise<SessionExecutionCancelStatus>;
}

export function hasSessionQueueController(
  value: unknown,
): value is SessionQueueController {
  if (typeof value !== 'object' || value === null) return false;
  return ['getQueueSnapshot', 'cancelExecution'].every(
    (name) => typeof Reflect.get(value, name) === 'function',
  );
}
