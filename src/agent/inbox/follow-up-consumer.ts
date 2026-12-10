import { randomUUID } from 'node:crypto';
import type {
  FollowUpScheduler,
  SessionExecution,
  SessionSubmitOptions,
} from '../../harness/contracts/agent/index.ts';
import { createLogger, type Logger } from '../../runtime/logging/index.ts';
import type { InboxService } from './inbox-service.ts';
import type {
  ClaimedInboxItem,
  FollowUpReceipt,
  InboxCancelDecision,
  InboxItemProjection,
  AcceptedSteer,
  SteerReceipt,
  SteerStepController,
} from './inbox-types.ts';

export interface FollowUpConsumerOptions {
  ownerId?: string;
  leaseDurationMs?: number;
  retryDelayMs?: number;
  now?: () => number;
  logger?: Logger;
}

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Per-Session drains may run concurrently; each drain feeds the existing Session FIFO. */
export class FollowUpConsumer implements SteerStepController {
  private readonly inbox: InboxService;
  private readonly scheduler: FollowUpScheduler;
  private readonly ownerId: string;
  private readonly leaseDurationMs: number;
  private readonly retryDelayMs: number;
  private readonly now: () => number;
  private readonly logger: Logger | undefined;
  private readonly drains = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly executions = new Map<SessionExecution, string>();
  private closed = false;

  constructor(
    inbox: InboxService,
    scheduler: FollowUpScheduler,
    options: FollowUpConsumerOptions = {},
  ) {
    const ownerId = options.ownerId ?? randomUUID();
    const leaseDurationMs = options.leaseDurationMs ?? 30_000;
    const retryDelayMs = options.retryDelayMs ?? 1_000;
    if (
      !ownerId.trim() ||
      !positive(leaseDurationMs) ||
      !positive(retryDelayMs)
    ) {
      throw new Error('Invalid Follow-up consumer configuration.');
    }
    this.inbox = inbox;
    this.scheduler = scheduler;
    this.ownerId = ownerId;
    this.leaseDurationMs = leaseDurationMs;
    this.retryDelayMs = retryDelayMs;
    this.now = options.now ?? Date.now;
    try {
      this.logger =
        options.logger?.child('agent.inbox') ??
        createLogger({ module: 'agent.inbox' });
    } catch {
      this.logger = undefined;
    }
  }

  start(): void {
    for (const sessionId of this.inbox.outstandingSessionIds()) {
      this.kick(sessionId);
    }
  }

  async submitFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): Promise<FollowUpReceipt> {
    if (this.closed) throw new Error('Follow-up consumer is closed.');
    const receipt = await this.inbox.submitFollowUp(sessionId, input, options);
    this.kick(sessionId);
    return receipt;
  }

  async submitSteer(
    sessionId: string,
    targetExecutionId: string,
    content: string,
  ): Promise<SteerReceipt> {
    if (this.closed) throw new Error('Follow-up consumer is closed.');
    try {
      const receipt = await this.inbox.submitSteer(
        sessionId,
        targetExecutionId,
        content,
      );
      if (receipt.status === 'REROUTED') this.kick(sessionId);
      return receipt;
    } catch (error) {
      // CREATED may already be durable while reroute failed; schedule reconcile.
      this.kick(sessionId);
      throw error;
    }
  }

  acceptAtStepBoundary(
    sessionId: string,
    executionId: string,
  ): Promise<readonly AcceptedSteer[]> {
    return this.inbox.acceptAtStepBoundary(sessionId, executionId);
  }

  async onExecutionTerminal(
    sessionId: string,
    executionId: string,
  ): Promise<void> {
    try {
      await this.inbox.reconcileTerminalTarget(sessionId, executionId);
    } finally {
      // A transient reconciliation failure must enter the ordinary drain retry
      // path rather than leave a committed terminal target's Steers pending
      // until the next process restart.
      this.kick(sessionId);
    }
  }

  async flushConsumption(): Promise<void> {
    while (this.drains.size > 0) {
      await Promise.allSettled([...this.drains.values()]);
    }
  }

  hasOutstanding(sessionId: string): boolean {
    return this.inbox.hasOutstanding(sessionId);
  }

  listInbox(sessionId: string): readonly InboxItemProjection[] {
    return this.inbox.list(sessionId);
  }

  getInboxItem(
    sessionId: string,
    inboxItemId: string,
  ): InboxItemProjection | undefined {
    return this.inbox
      .list(sessionId)
      .find((item) => item.inboxItemId === inboxItemId);
  }

  cancelInboxItem(
    sessionId: string,
    inboxItemId: string,
    reason?: string,
  ): Promise<InboxCancelDecision> {
    return this.inbox.cancelItem(sessionId, inboxItemId, reason);
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.drains.values()]);
    const active = [...this.executions.entries()];
    for (const [execution, sessionId] of active) {
      try {
        this.scheduler.cancelFollowUpExecution(
          sessionId,
          execution.executionId,
        );
      } catch {
        this.diagnostic();
      }
    }
    await Promise.allSettled(active.map(([execution]) => execution.result));
    this.inbox.close();
  }

  private kick(sessionId: string): void {
    if (this.closed || this.drains.has(sessionId)) return;
    const timer = this.timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(sessionId);
    }
    const drain = Promise.resolve()
      .then(() => this.drainSession(sessionId))
      .catch(() => {
        this.diagnostic();
        this.schedule(sessionId, this.now() + this.retryDelayMs);
      })
      .finally(() => {
        this.drains.delete(sessionId);
        if (!this.closed) this.scheduleNext(sessionId);
      });
    this.drains.set(sessionId, drain);
  }

  private async drainSession(sessionId: string): Promise<void> {
    await this.inbox.reconcileTerminalSteers(sessionId);
    while (!this.closed) {
      const claim = await this.inbox.claimNext(
        sessionId,
        this.ownerId,
        this.leaseDurationMs,
      );
      if (!claim) return;
      if (this.closed) {
        await this.release(claim);
        return;
      }
      try {
        const consumed = await this.inbox.consumeClaim(
          sessionId,
          claim.inboxItemId,
          claim.lease.leaseId,
          this.ownerId,
        );
        if (consumed.execution) this.track(consumed.execution, sessionId);
      } catch (error) {
        await this.release(claim);
        throw error;
      }
    }
  }

  private async release(claim: ClaimedInboxItem): Promise<void> {
    try {
      await this.inbox.releaseClaim(
        claim.sessionId,
        claim.inboxItemId,
        claim.lease.leaseId,
        this.ownerId,
      );
    } catch {
      this.diagnostic();
    }
  }

  private track(execution: SessionExecution, sessionId: string): void {
    this.executions.set(execution, sessionId);
    void execution.result.then(
      () => this.executions.delete(execution),
      () => this.executions.delete(execution),
    );
  }

  private scheduleNext(sessionId: string): void {
    if (this.closed || this.drains.has(sessionId)) return;
    let at: number | undefined;
    try {
      at = this.inbox.nextClaimableAt(sessionId, this.now());
    } catch {
      this.diagnostic();
      at = this.now() + this.retryDelayMs;
    }
    if (at === undefined) return;
    this.schedule(sessionId, at);
  }

  private schedule(sessionId: string, at: number): void {
    if (this.closed || this.timers.has(sessionId)) return;
    const delay = Math.max(0, at - this.now());
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.kick(sessionId);
    }, delay);
    timer.unref?.();
    this.timers.set(sessionId, timer);
  }

  private diagnostic(): void {
    try {
      const result: unknown = this.logger?.warn('Inbox consumer failed.', {
        code: 'inbox_consumer_failed',
      });
      if (result !== undefined) void Promise.resolve(result).catch(() => {});
    } catch {
      /* Best effort. */
    }
  }
}
