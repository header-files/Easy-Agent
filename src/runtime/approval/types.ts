export type ApprovalStatus =
  'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED';

export interface ApprovalRequest {
  readonly shell?: string;
  readonly bindingHash?: string;
  readonly sessionId?: string;
  readonly attemptId?: string;
  readonly expiresAt?: string;
  readonly supersedesApprovalId?: string;
  readonly actionable?: boolean;
  readonly reason?: string;
  readonly cwd?: string;
  readonly id: string;
  readonly executionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly argumentsHash: string;
  readonly workspaceId?: string;
  readonly status: ApprovalStatus;
  readonly createdAt: string;
}

export type ApprovalDecision = 'approve' | 'reject';

/** Only the display snapshot is stored here. Replay reads the original model response. */
export interface DurableApproval extends ApprovalRequest {
  readonly sessionId: string;
  readonly invocationId: string;
  readonly attemptId: string;
  readonly bindingHash: string;
  readonly expiresAt: string;
  readonly cwd?: string;
  readonly supersedesApprovalId?: string;
}
