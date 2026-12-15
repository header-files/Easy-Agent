import { randomUUID } from 'node:crypto';
import type {
  FollowUpScheduler,
  SessionExecution,
  SessionSubmitOptions,
} from '../../harness/contracts/agent/index.ts';
import {
  isDurableCommittedFailure,
  type PersistenceBridge,
} from '../../runtime/persistence/index.ts';
import { effectiveInboxStatus, projectInbox } from './inbox-projection.ts';
import {
  InboxError,
  type ClaimedInboxItem,
  type ConsumedFollowUp,
  type FollowUpReceipt,
  type InboxCancelDecision,
  type InboxItemProjection,
  type AcceptedSteer,
  type SteerReceipt,
  type SteerTargetCoordinator,
} from './inbox-types.ts';

export interface InboxServiceOptions {
  inboxItemIdFactory?: () => string;
  leaseIdFactory?: () => string;
  now?: () => number;
  steerTargets?: SteerTargetCoordinator;
  steerOwnerId?: string;
  steerLeaseDurationMs?: number;
}

export interface InboxConsumeResult extends ConsumedFollowUp {
  /** Absent for an idempotent repeat after the durable Execution already exists. */
  readonly execution?: SessionExecution;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function duration(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new InboxError('invalid_input');
  }
}

/** Durable Inbox lifecycle; scheduling is delegated to the existing Session FIFO. */
export class InboxService {
  private readonly persistence: PersistenceBridge;
  private readonly scheduler: FollowUpScheduler;
  private readonly inboxItemIdFactory: () => string;
  private readonly leaseIdFactory: () => string;
  private readonly now: () => number;
  private readonly steerTargets: SteerTargetCoordinator | undefined;
  private readonly steerOwnerId: string;
  private readonly steerLeaseDurationMs: number;
  private readonly sessionTails = new Map<string, Promise<void>>();
  private closed = false;

  constructor(
    persistence: PersistenceBridge,
    scheduler: FollowUpScheduler,
    options: InboxServiceOptions = {},
  ) {
    this.persistence = persistence;
    this.scheduler = scheduler;
    this.inboxItemIdFactory = options.inboxItemIdFactory ?? randomUUID;
    this.leaseIdFactory = options.leaseIdFactory ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.steerTargets = options.steerTargets;
    this.steerOwnerId = options.steerOwnerId ?? `steer-${randomUUID()}`;
    this.steerLeaseDurationMs = options.steerLeaseDurationMs ?? 30_000;
    if (
      !validId(this.steerOwnerId) ||
      !Number.isSafeInteger(this.steerLeaseDurationMs) ||
      this.steerLeaseDurationMs < 1
    ) {
      throw new InboxError('invalid_input');
    }
    this.assertConsistentProjection();
  }

  close(): void {
    this.closed = true;
  }

  async submitFollowUp(
    sessionId: string,
    input: string,
    options?: SessionSubmitOptions,
  ): Promise<FollowUpReceipt> {
    this.open();
    if (!validId(sessionId) || typeof input !== 'string' || !input.trim()) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const session = this.persistence.projections.sessions.get(sessionId);
      if (!session || session.removed) throw new InboxError('not_found');
      let execution;
      try {
        execution = this.scheduler.captureFollowUp(sessionId, input, options);
      } catch {
        throw new InboxError('invalid_input');
      }
      const inboxItemId = this.nextId(this.inboxItemIdFactory);
      for (const records of this.persistence.projections.inboxRecordsBySession.values()) {
        if (projectInbox(records).has(inboxItemId)) {
          throw new InboxError('invalid_input');
        }
      }
      await this.persist(() =>
        this.persistence.requireInboxRecords(sessionId, [
          {
            inboxItemId,
            type: 'CREATED',
            payload: {
              type: 'FOLLOW_UP',
              content: input,
              config: execution.config,
              loop: execution.loop ?? 'custom',
              ...(execution.explicitActivationId === undefined
                ? {}
                : { explicitActivationId: execution.explicitActivationId }),
            },
          },
        ]),
      );
      return Object.freeze({ sessionId, inboxItemId });
    });
  }

  async submitSteer(
    sessionId: string,
    targetExecutionId: string,
    content: string,
  ): Promise<SteerReceipt> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(targetExecutionId) ||
      typeof content !== 'string' ||
      !content.trim() ||
      this.steerTargets === undefined
    ) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const session = this.persistence.projections.sessions.get(sessionId);
      const target =
        this.persistence.projections.executions.get(targetExecutionId);
      if (
        !session ||
        session.removed ||
        !target ||
        target.sessionId !== sessionId
      ) {
        throw new InboxError('not_found');
      }
      const targetState = this.steerTargets!.getSteerTargetState(
        sessionId,
        targetExecutionId,
      );
      if (
        targetState === 'QUEUED' ||
        targetState === 'UNSUPPORTED' ||
        (target.status === 'STARTED' && targetState !== 'ACTIVE')
      ) {
        throw new InboxError('invalid_input');
      }
      if (targetState === 'NOT_FOUND' && !this.terminal(target.status)) {
        throw new InboxError('not_found');
      }

      let execution;
      try {
        execution = this.scheduler.captureFollowUp(sessionId, content);
      } catch {
        throw new InboxError('invalid_input');
      }
      const inboxItemId = this.nextId(this.inboxItemIdFactory);
      await this.persist(() =>
        this.persistence.requireSessionEventsAndInbox(
          sessionId,
          [
            {
              type: 'user/control',
              executionId: targetExecutionId,
              payload: {
                inboxItemId,
                targetExecutionId,
                content,
              },
            },
          ],
          [
            {
              inboxItemId,
              type: 'CREATED',
              payload: {
                type: 'STEER',
                targetExecutionId,
                content,
                config: execution.config,
                loop: execution.loop ?? 'custom',
                ...(execution.explicitActivationId === undefined
                  ? {}
                  : { explicitActivationId: execution.explicitActivationId }),
              },
            },
          ],
        ),
      );

      let item = this.project(sessionId).get(inboxItemId);
      if (!item || item.type !== 'STEER') {
        throw new InboxError('corrupt_projection');
      }
      if (this.terminal(target.status)) {
        item = await this.rerouteSteerLocked(item);
      }
      const reroutedResult =
        item.steerResult?.status === 'REROUTED' ? item.steerResult : undefined;
      return Object.freeze({
        sessionId,
        inboxItemId,
        targetExecutionId,
        status:
          reroutedResult === undefined
            ? ('PENDING' as const)
            : ('REROUTED' as const),
        ...(reroutedResult === undefined
          ? {}
          : {
              derivedFollowUpInboxItemId:
                reroutedResult.derivedFollowUpInboxItemId,
            }),
      });
    });
  }

  list(sessionId: string, now = this.now()): readonly InboxItemProjection[] {
    if (!validId(sessionId) || !Number.isFinite(now)) {
      throw new InboxError('invalid_input');
    }
    return Object.freeze(
      [...this.project(sessionId).values()]
        .sort((a, b) => a.createdSequence - b.createdSequence)
        .map((item) => this.effective(item, now)),
    );
  }

  hasOutstanding(sessionId: string): boolean {
    return this.list(sessionId).some(
      (item) => item.status !== 'CONSUMED' && item.status !== 'CANCELLED',
    );
  }

  outstandingSessionIds(): readonly string[] {
    const ids: string[] = [];
    for (const sessionId of this.persistence.projections.inboxRecordsBySession.keys()) {
      if (this.hasOutstanding(sessionId)) ids.push(sessionId);
    }
    return Object.freeze(ids);
  }

  nextClaimableAt(sessionId: string, now = this.now()): number | undefined {
    const items = [...this.project(sessionId).values()].sort(
      (a, b) => a.createdSequence - b.createdSequence,
    );
    const first = items.find(
      (item) =>
        item.type === 'FOLLOW_UP' &&
        item.status !== 'CONSUMED' &&
        item.status !== 'CANCELLED',
    );
    const followUpAt =
      first === undefined
        ? undefined
        : effectiveInboxStatus(first, now) === 'PENDING' ||
            first.lease === undefined
          ? now
          : Date.parse(first.lease.expiresAt);
    // Terminal Steers are drained by Consumer reconcile, including PENDING and
    // same-owner CLAIMED items left after a failed reroute attempt.
    const terminalSteerAt = items.reduce<number | undefined>(
      (earliest, item) => {
        if (
          item.type !== 'STEER' ||
          item.status === 'CONSUMED' ||
          item.status === 'CANCELLED' ||
          item.targetExecutionId === undefined ||
          !this.terminal(
            this.persistence.projections.executions.get(item.targetExecutionId)
              ?.status ?? '',
          )
        ) {
          return earliest;
        }
        const status = effectiveInboxStatus(item, now);
        const claimableAt =
          status === 'PENDING' || item.lease === undefined
            ? now
            : item.lease.ownerId === this.steerOwnerId
              ? now
              : Date.parse(item.lease.expiresAt);
        return earliest === undefined
          ? claimableAt
          : Math.min(earliest, claimableAt);
      },
      undefined,
    );
    if (followUpAt === undefined) return terminalSteerAt;
    if (terminalSteerAt === undefined) return followUpAt;
    return Math.min(followUpAt, terminalSteerAt);
  }

  async claimNext(
    sessionId: string,
    ownerId: string,
    leaseDurationMs: number,
  ): Promise<ClaimedInboxItem | undefined> {
    this.open();
    if (!validId(sessionId) || !validId(ownerId)) {
      throw new InboxError('invalid_input');
    }
    duration(leaseDurationMs);
    return this.withSession(sessionId, async () => {
      const now = this.now();
      const first = [...this.project(sessionId).values()]
        .sort((a, b) => a.createdSequence - b.createdSequence)
        .find(
          (item) =>
            item.type === 'FOLLOW_UP' &&
            item.status !== 'CONSUMED' &&
            item.status !== 'CANCELLED',
        );
      if (!first) return undefined;
      if (effectiveInboxStatus(first, now) === 'CLAIMED') return undefined;
      const nextLease = Object.freeze({
        leaseId: this.nextId(this.leaseIdFactory),
        ownerId,
        expiresAt: new Date(now + leaseDurationMs).toISOString(),
      });
      await this.persist(() =>
        this.persistence.requireInboxRecords(sessionId, [
          {
            inboxItemId: first.inboxItemId,
            type: 'CLAIMED',
            payload: nextLease,
          },
        ]),
      );
      const claimed = this.project(sessionId).get(first.inboxItemId);
      if (
        !claimed ||
        claimed.status !== 'CLAIMED' ||
        !claimed.lease ||
        claimed.lease.leaseId !== nextLease.leaseId ||
        claimed.lease.ownerId !== nextLease.ownerId
      ) {
        throw new InboxError('claim_conflict');
      }
      return claimed as ClaimedInboxItem;
    });
  }

  async renewClaim(
    sessionId: string,
    inboxItemId: string,
    leaseId: string,
    ownerId: string,
    leaseDurationMs: number,
  ): Promise<ClaimedInboxItem> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(inboxItemId) ||
      !validId(leaseId) ||
      !validId(ownerId)
    ) {
      throw new InboxError('invalid_input');
    }
    duration(leaseDurationMs);
    return this.withSession(sessionId, async () => {
      const item = this.requireActiveClaim(
        sessionId,
        inboxItemId,
        leaseId,
        ownerId,
      );
      const expiresAt = new Date(
        Math.max(
          this.now() + leaseDurationMs,
          Date.parse(item.lease.expiresAt) + 1,
        ),
      ).toISOString();
      await this.persist(() =>
        this.persistence.requireInboxRecords(sessionId, [
          {
            inboxItemId,
            type: 'LEASE_RENEWED',
            payload: { leaseId, ownerId, expiresAt },
          },
        ]),
      );
      const renewed = this.project(sessionId).get(inboxItemId);
      if (!renewed || renewed.status !== 'CLAIMED' || !renewed.lease) {
        throw new InboxError('corrupt_projection');
      }
      return renewed as ClaimedInboxItem;
    });
  }

  async releaseClaim(
    sessionId: string,
    inboxItemId: string,
    leaseId: string,
    ownerId: string,
  ): Promise<boolean> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(inboxItemId) ||
      !validId(leaseId) ||
      !validId(ownerId)
    ) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const item = this.project(sessionId).get(inboxItemId);
      if (
        !item ||
        item.status !== 'CLAIMED' ||
        !item.lease ||
        item.lease.leaseId !== leaseId ||
        item.lease.ownerId !== ownerId ||
        effectiveInboxStatus(item, this.now()) !== 'CLAIMED'
      ) {
        return false;
      }
      await this.persist(() =>
        this.persistence.requireInboxRecords(sessionId, [
          {
            inboxItemId,
            type: 'RELEASED',
            payload: { leaseId, ownerId },
          },
        ]),
      );
      return true;
    });
  }

  async consumeClaim(
    sessionId: string,
    inboxItemId: string,
    leaseId: string,
    ownerId: string,
  ): Promise<InboxConsumeResult> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(inboxItemId) ||
      !validId(leaseId) ||
      !validId(ownerId)
    ) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const current = this.project(sessionId).get(inboxItemId);
      if (current?.status === 'CONSUMED' && current.executionId) {
        return Object.freeze({
          sessionId,
          inboxItemId,
          executionId: current.executionId,
        });
      }
      const item = this.requireActiveClaim(
        sessionId,
        inboxItemId,
        leaseId,
        ownerId,
      );
      if (item.type !== 'FOLLOW_UP') throw new InboxError('claim_conflict');
      if (this.persistence.projections.executionByInboxItem.has(inboxItemId)) {
        throw new InboxError('corrupt_projection');
      }

      // Generated immediately before PREPARED is constructed; the frozen ID is
      // part of both execution/created metadata and Inbox CONSUMED Operations.
      let executionId: string;
      try {
        executionId = this.scheduler.allocateFollowUpExecutionId();
      } catch {
        throw new InboxError('invalid_input');
      }
      const config = item.execution.config;
      try {
        await this.persist(() =>
          this.persistence.requireSessionEventsAndInbox(
            sessionId,
            [
              {
                type: 'user/message',
                payload: { content: item.content },
                executionId,
              },
              {
                type: 'execution/created',
                executionId,
                payload: {
                  executionId,
                  input: item.content,
                  sourceInboxItemId: inboxItemId,
                  loop: item.execution.loop ?? 'custom',
                  ...(config.model === undefined
                    ? {}
                    : {
                        model: config.model.name,
                        ...(config.model.parameters === undefined
                          ? {}
                          : { modelParameters: config.model.parameters }),
                      }),
                  ...(config.tools?.allowedNames === undefined
                    ? {}
                    : { allowedNames: config.tools.allowedNames }),
                  ...(config.extensions === undefined
                    ? {}
                    : { extensions: config.extensions }),
                  ...(item.execution.explicitActivationId === undefined
                    ? {}
                    : {
                        explicitActivationId:
                          item.execution.explicitActivationId,
                      }),
                },
              },
            ],
            [
              {
                inboxItemId,
                type: 'CONSUMED',
                payload: { leaseId, ownerId, executionId },
              },
            ],
          ),
        );
      } catch (error) {
        try {
          await this.persistence.refreshProjections();
        } catch {
          throw error;
        }
        const raced = this.project(sessionId).get(inboxItemId);
        if (
          raced?.status === 'CONSUMED' &&
          raced.executionId &&
          this.persistence.projections.executionByInboxItem.get(inboxItemId) ===
            raced.executionId
        ) {
          return Object.freeze({
            sessionId,
            inboxItemId,
            executionId: raced.executionId,
          });
        }
        throw error;
      }

      let execution: SessionExecution;
      try {
        execution = this.scheduler.enqueueFollowUpExecution({
          sessionId,
          executionId,
          sourceInboxItemId: inboxItemId,
          snapshot: item.execution,
        });
      } catch {
        // Durable creation remains authoritative. Phase 3.4, not Inbox replay,
        // will decide whether an interrupted created Execution can resume.
        throw new InboxError('persistence_failed');
      }
      return Object.freeze({
        sessionId,
        inboxItemId,
        executionId,
        execution,
      });
    });
  }

  async acceptAtStepBoundary(
    sessionId: string,
    targetExecutionId: string,
  ): Promise<readonly AcceptedSteer[]> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(targetExecutionId) ||
      this.steerTargets === undefined
    ) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const accepted: AcceptedSteer[] = [];
      while (this.canAcceptSteer(sessionId, targetExecutionId)) {
        const pending = [...this.project(sessionId).values()]
          .sort((a, b) => a.createdSequence - b.createdSequence)
          .find(
            (item) =>
              item.type === 'STEER' &&
              item.targetExecutionId === targetExecutionId &&
              item.status !== 'CONSUMED' &&
              item.status !== 'CANCELLED',
          );
        if (!pending) break;
        const claimed = await this.claimSteerLocked(pending);
        if (!claimed || !this.canAcceptSteer(sessionId, targetExecutionId)) {
          break;
        }
        try {
          await this.persist(() =>
            this.persistence.requireSessionEventsAndInbox(
              sessionId,
              [
                {
                  type: 'steer/accepted',
                  executionId: targetExecutionId,
                  payload: {
                    inboxItemId: claimed.inboxItemId,
                    targetExecutionId,
                    content: claimed.content,
                  },
                },
              ],
              [
                {
                  inboxItemId: claimed.inboxItemId,
                  type: 'CONSUMED',
                  payload: {
                    leaseId: claimed.lease.leaseId,
                    ownerId: claimed.lease.ownerId,
                    outcome: 'ACCEPTED',
                    targetExecutionId,
                  },
                },
              ],
              {
                precondition: () =>
                  this.canAcceptSteer(sessionId, targetExecutionId),
              },
            ),
          );
        } catch (error) {
          // Cancel won before PREPARED: leave Claimed/Pending for terminal reroute.
          if (!this.canAcceptSteer(sessionId, targetExecutionId)) break;
          throw error;
        }
        const result = this.project(sessionId).get(claimed.inboxItemId);
        if (
          result?.status !== 'CONSUMED' ||
          result.steerResult?.status !== 'ACCEPTED'
        ) {
          throw new InboxError('corrupt_projection');
        }
        accepted.push(
          Object.freeze({
            inboxItemId: claimed.inboxItemId,
            content: claimed.content,
          }),
        );
      }
      return Object.freeze(accepted);
    });
  }

  private canAcceptSteer(
    sessionId: string,
    targetExecutionId: string,
  ): boolean {
    return this.steerTargets!.canAcceptSteer(sessionId, targetExecutionId);
  }

  async reconcileTerminalTarget(
    sessionId: string,
    targetExecutionId: string,
  ): Promise<void> {
    this.open();
    if (!validId(sessionId) || !validId(targetExecutionId)) {
      throw new InboxError('invalid_input');
    }
    await this.withSession(sessionId, async () => {
      const target =
        this.persistence.projections.executions.get(targetExecutionId);
      if (
        !target ||
        target.sessionId !== sessionId ||
        !this.terminal(target.status)
      ) {
        return;
      }
      for (;;) {
        const item = [...this.project(sessionId).values()]
          .sort((a, b) => a.createdSequence - b.createdSequence)
          .find(
            (candidate) =>
              candidate.type === 'STEER' &&
              candidate.targetExecutionId === targetExecutionId &&
              candidate.status !== 'CONSUMED' &&
              candidate.status !== 'CANCELLED',
          );
        if (!item) return;
        const rerouted = await this.rerouteSteerLocked(item);
        if (rerouted.status !== 'CONSUMED') return;
      }
    });
  }

  async reconcileTerminalSteers(sessionId: string): Promise<void> {
    const targets = new Set(
      this.list(sessionId)
        .filter(
          (item) =>
            item.type === 'STEER' &&
            item.status !== 'CONSUMED' &&
            item.status !== 'CANCELLED' &&
            item.targetExecutionId !== undefined,
        )
        .map((item) => item.targetExecutionId!),
    );
    for (const targetExecutionId of targets) {
      await this.reconcileTerminalTarget(sessionId, targetExecutionId);
    }
  }

  async cancelItem(
    sessionId: string,
    inboxItemId: string,
    reason?: string,
  ): Promise<InboxCancelDecision> {
    this.open();
    if (
      !validId(sessionId) ||
      !validId(inboxItemId) ||
      (reason !== undefined && (typeof reason !== 'string' || !reason.trim()))
    ) {
      throw new InboxError('invalid_input');
    }
    return this.withSession(sessionId, async () => {
      const item = this.project(sessionId).get(inboxItemId);
      if (!item || item.sessionId !== sessionId) {
        return Object.freeze({ status: 'NOT_FOUND' as const });
      }
      if (item.status === 'CANCELLED') {
        return Object.freeze({ status: 'ALREADY_CANCELLED' as const });
      }
      if (item.status === 'CONSUMED') {
        if (item.type === 'STEER') {
          return Object.freeze({
            status: 'ALREADY_PROCESSED_STEER' as const,
          });
        }
        if (!item.executionId) throw new InboxError('corrupt_projection');
        return Object.freeze({
          status: 'CONSUMED_FOLLOW_UP' as const,
          executionId: item.executionId,
        });
      }
      try {
        await this.persist(() =>
          this.persistence.requireInboxRecords(sessionId, [
            {
              inboxItemId,
              type: 'CANCELLED',
              payload: reason === undefined ? {} : { reason },
            },
          ]),
        );
      } catch (error) {
        if (
          error instanceof InboxError &&
          error.code === 'persistence_failed'
        ) {
          return Object.freeze({ status: 'TRANSITIONING_RETRY' as const });
        }
        throw error;
      }
      return Object.freeze({ status: 'CANCELLED' as const });
    });
  }

  assertConsistentProjection(): void {
    const items = new Map<string, InboxItemProjection>();
    for (const records of this.persistence.projections.inboxRecordsBySession.values()) {
      for (const [id, item] of projectInbox(records)) {
        if (items.has(id)) throw new InboxError('corrupt_projection');
        items.set(id, item);
      }
    }
    for (const [inboxItemId, executionId] of this.persistence.projections
      .executionByInboxItem) {
      const item = items.get(inboxItemId);
      const execution =
        this.persistence.projections.executions.get(executionId);
      if (
        !item ||
        item.status !== 'CONSUMED' ||
        item.executionId !== executionId ||
        execution?.sessionId !== item.sessionId ||
        execution.sourceInboxItemId !== inboxItemId
      ) {
        throw new InboxError('corrupt_projection');
      }
    }
    for (const item of items.values()) {
      if (item.status !== 'CONSUMED') continue;
      if (item.type === 'FOLLOW_UP') {
        if (
          !item.executionId ||
          this.persistence.projections.executionByInboxItem.get(
            item.inboxItemId,
          ) !== item.executionId
        ) {
          throw new InboxError('corrupt_projection');
        }
      } else {
        const result = this.persistence.projections.steerResultsByInboxItem.get(
          item.inboxItemId,
        );
        const itemResult = item.steerResult;
        if (
          !itemResult ||
          !result ||
          result.status !== itemResult.status ||
          result.targetExecutionId !== item.targetExecutionId ||
          (result.status === 'REROUTED' &&
            result.derivedFollowUpInboxItemId !==
              (itemResult.status === 'REROUTED'
                ? itemResult.derivedFollowUpInboxItemId
                : undefined))
        ) {
          throw new InboxError('corrupt_projection');
        }
      }
    }
  }

  private async claimSteerLocked(
    item: InboxItemProjection,
  ): Promise<ClaimedInboxItem | undefined> {
    if (item.type !== 'STEER') return undefined;
    if (
      item.status === 'CLAIMED' &&
      item.lease !== undefined &&
      effectiveInboxStatus(item, this.now()) === 'CLAIMED'
    ) {
      return item.lease.ownerId === this.steerOwnerId
        ? (item as ClaimedInboxItem)
        : undefined;
    }
    const lease = Object.freeze({
      leaseId: this.nextId(this.leaseIdFactory),
      ownerId: this.steerOwnerId,
      expiresAt: new Date(this.now() + this.steerLeaseDurationMs).toISOString(),
    });
    await this.persist(() =>
      this.persistence.requireInboxRecords(item.sessionId, [
        {
          inboxItemId: item.inboxItemId,
          type: 'CLAIMED',
          payload: lease,
        },
      ]),
    );
    const claimed = this.project(item.sessionId).get(item.inboxItemId);
    if (!claimed || claimed.status !== 'CLAIMED' || !claimed.lease) {
      throw new InboxError('corrupt_projection');
    }
    return claimed as ClaimedInboxItem;
  }

  private async rerouteSteerLocked(
    item: InboxItemProjection,
  ): Promise<InboxItemProjection> {
    if (item.type !== 'STEER' || !item.targetExecutionId) {
      throw new InboxError('corrupt_projection');
    }
    const targetExecutionId = item.targetExecutionId;
    if (item.status === 'CONSUMED' || item.status === 'CANCELLED') return item;
    const claimed = await this.claimSteerLocked(item);
    if (!claimed) return item;
    const derivedFollowUpInboxItemId = this.nextId(this.inboxItemIdFactory);
    await this.persist(() =>
      this.persistence.requireSessionEventsAndInbox(
        item.sessionId,
        [
          {
            type: 'steer/rerouted',
            executionId: targetExecutionId,
            payload: {
              inboxItemId: item.inboxItemId,
              targetExecutionId,
              derivedFollowUpInboxItemId,
            },
          },
        ],
        [
          {
            inboxItemId: item.inboxItemId,
            type: 'CONSUMED',
            payload: {
              leaseId: claimed.lease.leaseId,
              ownerId: claimed.lease.ownerId,
              outcome: 'REROUTED',
              targetExecutionId,
              derivedFollowUpInboxItemId,
            },
          },
          {
            inboxItemId: derivedFollowUpInboxItemId,
            type: 'CREATED',
            payload: {
              type: 'FOLLOW_UP',
              content: item.content,
              config: item.execution.config,
              loop: item.execution.loop ?? 'custom',
              sourceSteerInboxItemId: item.inboxItemId,
              ...(item.execution.explicitActivationId === undefined
                ? {}
                : {
                    explicitActivationId: item.execution.explicitActivationId,
                  }),
            },
          },
        ],
      ),
    );
    const rerouted = this.project(item.sessionId).get(item.inboxItemId);
    if (
      !rerouted ||
      rerouted.status !== 'CONSUMED' ||
      rerouted.steerResult?.status !== 'REROUTED'
    ) {
      throw new InboxError('corrupt_projection');
    }
    return rerouted;
  }

  private terminal(status: string): boolean {
    return (
      status === 'COMPLETED' ||
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'INTERRUPTED'
    );
  }

  private requireActiveClaim(
    sessionId: string,
    inboxItemId: string,
    leaseId: string,
    ownerId: string,
  ): ClaimedInboxItem {
    const item = this.project(sessionId).get(inboxItemId);
    if (
      !item ||
      item.status !== 'CLAIMED' ||
      !item.lease ||
      item.lease.leaseId !== leaseId ||
      item.lease.ownerId !== ownerId ||
      effectiveInboxStatus(item, this.now()) !== 'CLAIMED'
    ) {
      throw new InboxError('claim_conflict');
    }
    return item as ClaimedInboxItem;
  }

  private effective(
    item: InboxItemProjection,
    now: number,
  ): InboxItemProjection {
    if (effectiveInboxStatus(item, now) !== 'PENDING') {
      return structuredClone(item);
    }
    if (item.status !== 'CLAIMED') return structuredClone(item);
    const pending = structuredClone({ ...item, status: 'PENDING' as const });
    delete pending.lease;
    return pending;
  }

  private project(sessionId: string): Map<string, InboxItemProjection> {
    return projectInbox(
      this.persistence.projections.inboxRecordsBySession.get(sessionId) ?? [],
    );
  }

  private nextId(factory: () => string): string {
    let value: unknown;
    try {
      value = factory();
    } catch {
      throw new InboxError('invalid_input');
    }
    if (!validId(value)) throw new InboxError('invalid_input');
    return value;
  }

  private async persist(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!isDurableCommittedFailure(error)) {
        throw new InboxError('persistence_failed');
      }
      try {
        await this.persistence.refreshProjections();
      } catch {
        throw new InboxError('persistence_failed');
      }
    }
    this.assertConsistentProjection();
  }

  private open(): void {
    if (this.closed) throw new InboxError('closed');
  }

  private withSession<T>(
    sessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    const run = () => this.persistence.withSessionLifecycle(sessionId, work);
    const result = previous.then(run, run);
    this.sessionTails.set(
      sessionId,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }
}
