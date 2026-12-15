import type { AgentLoopContext } from '../agent-loop/index.ts';
import type { AgentManager } from './agent-manager.ts';
import type { SessionExecution } from './session-execution.ts';
import type { SessionSubmitOptions } from './session-options.ts';

/** Submission facts frozen when a Follow-up enters the durable Inbox. */
export interface FollowUpExecutionSnapshot {
  /** Strategy identity captured before Inbox persistence. Absent in legacy facts. */
  readonly loop?: 'default' | 'custom';
  readonly input: string;
  readonly config: AgentLoopContext['config'];
  readonly explicitActivationId?: string;
}

/**
 * Agent-side bridge from durable Inbox consumption into the existing Session FIFO.
 * It is not a second scheduler: implementations enqueue into the normal Session pump.
 */
export interface FollowUpScheduler {
  captureFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): FollowUpExecutionSnapshot;
  allocateFollowUpExecutionId(): string;
  enqueueFollowUpExecution(input: {
    readonly sessionId: string;
    readonly executionId: string;
    readonly sourceInboxItemId: string;
    readonly snapshot: FollowUpExecutionSnapshot;
  }): SessionExecution;
  cancelFollowUpExecution(sessionId: string, executionId: string): boolean;
}

export function hasFollowUpScheduler(
  value: unknown,
): value is AgentManager & FollowUpScheduler {
  if (typeof value !== 'object' || value === null) return false;
  return [
    'getSession',
    'captureFollowUp',
    'allocateFollowUpExecutionId',
    'enqueueFollowUpExecution',
    'cancelFollowUpExecution',
  ].every((name) => typeof Reflect.get(value, name) === 'function');
}
