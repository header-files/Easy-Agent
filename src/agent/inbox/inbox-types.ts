import type { FollowUpExecutionSnapshot } from '../../harness/contracts/agent/index.ts';

export type InboxItemType = 'FOLLOW_UP' | 'STEER';
export type InboxItemStatus = 'PENDING' | 'CLAIMED' | 'CONSUMED' | 'CANCELLED';

export interface InboxLease {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly expiresAt: string;
}

export interface InboxItem {
  readonly inboxItemId: string;
  readonly sessionId: string;
  readonly type: InboxItemType;
  readonly content: string;
  readonly execution: FollowUpExecutionSnapshot;
  readonly targetExecutionId?: string;
  readonly sourceSteerInboxItemId?: string;
  readonly createdAt: string;
  readonly createdSequence: number;
}

export interface InboxItemProjection extends InboxItem {
  readonly status: InboxItemStatus;
  readonly lease?: InboxLease;
  readonly executionId?: string;
  readonly steerResult?:
    | {
        readonly status: 'ACCEPTED';
        readonly targetExecutionId: string;
      }
    | {
        readonly status: 'REROUTED';
        readonly targetExecutionId: string;
        readonly derivedFollowUpInboxItemId: string;
      };
  readonly cancelledAt?: string;
  readonly cancellationReason?: string;
}

export interface ClaimedInboxItem extends InboxItemProjection {
  readonly status: 'CLAIMED';
  readonly lease: InboxLease;
}

export interface FollowUpReceipt {
  readonly sessionId: string;
  readonly inboxItemId: string;
}

export interface SteerReceipt {
  readonly sessionId: string;
  readonly inboxItemId: string;
  readonly targetExecutionId: string;
  readonly status: 'PENDING' | 'REROUTED';
  readonly derivedFollowUpInboxItemId?: string;
}

export interface AcceptedSteer {
  readonly inboxItemId: string;
  readonly content: string;
}

export type SteerTargetState =
  'ACTIVE' | 'QUEUED' | 'TERMINAL' | 'UNSUPPORTED' | 'NOT_FOUND';

export interface SteerTargetCoordinator {
  getSteerTargetState(sessionId: string, executionId: string): SteerTargetState;
  /** False once cancel is requested or the target can no longer form a next Step. */
  canAcceptSteer(sessionId: string, executionId: string): boolean;
}

export interface SteerStepController {
  acceptAtStepBoundary(
    sessionId: string,
    executionId: string,
  ): Promise<readonly AcceptedSteer[]>;
  onExecutionTerminal(sessionId: string, executionId: string): Promise<void>;
}

export interface ConsumedFollowUp {
  readonly sessionId: string;
  readonly inboxItemId: string;
  readonly executionId: string;
}

export type InboxCancelDecision =
  | { readonly status: 'CANCELLED' }
  | { readonly status: 'ALREADY_CANCELLED' }
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'TRANSITIONING_RETRY' }
  | { readonly status: 'CONSUMED_FOLLOW_UP'; readonly executionId: string }
  | { readonly status: 'ALREADY_PROCESSED_STEER' };

export class InboxError extends Error {
  readonly code:
    | 'invalid_input'
    | 'not_found'
    | 'claim_conflict'
    | 'persistence_failed'
    | 'corrupt_projection'
    | 'closed';

  constructor(code: InboxError['code']) {
    super(`Inbox operation failed (${code}).`);
    this.name = 'InboxError';
    this.code = code;
  }
}
