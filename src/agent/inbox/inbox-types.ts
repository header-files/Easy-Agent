import type { FollowUpExecutionSnapshot } from '../../harness/contracts/agent/index.ts';

export type InboxItemType = 'FOLLOW_UP';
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
  readonly createdAt: string;
  readonly createdSequence: number;
}

export interface InboxItemProjection extends InboxItem {
  readonly status: InboxItemStatus;
  readonly lease?: InboxLease;
  readonly executionId?: string;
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
  | { readonly status: 'CONSUMED'; readonly executionId: string };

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
