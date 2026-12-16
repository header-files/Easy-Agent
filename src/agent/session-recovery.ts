import { resolution, closingApprovals } from '../runtime/approval/durable.ts';
import { randomUUID } from 'node:crypto';
import type { SessionExecution } from '../harness/contracts/agent/index.ts';
import type { AgentLoopContext } from '../harness/contracts/agent-loop/index.ts';
import type { ResumePoint } from '../execution/recovery/analyze.ts';
import {
  analyze,
  eligibility,
  planRecovery,
} from '../execution/recovery/analyze.ts';
import type {
  ExecutionProjection,
  PersistenceBridge,
  RecoveryRecord,
  RecoveryState,
  SessionEventDraft,
} from '../runtime/persistence/index.ts';

export interface RecoveryOutcome {
  readonly recovery: RecoveryRecord;
  readonly execution?: SessionExecution;
}

export type RecoveryStart =
  | {
      readonly status: 'CREATED';
      readonly recoveryId: string;
      readonly completion: Promise<RecoveryOutcome>;
    }
  | {
      readonly status:
        | 'NOT_FOUND'
        | 'ALREADY_TERMINAL'
        | 'SESSION_BUSY'
        | 'RECOVERY_ALREADY_ACTIVE'
        | 'PERSISTENCE_REQUIRED';
    };

interface SessionSlot {
  busy(): boolean;
  release(): void;
  prepare(
    execution: ExecutionProjection,
    cursor: ResumePoint,
    context: AgentLoopContext['context'],
  ): Promise<
    { attach(): SessionExecution; release(): Promise<void> } | undefined
  >;
  terminal(executionId: string): void;
}

function fact(
  executionId: string,
  recoveryId: string,
  state: RecoveryState,
  detail: Record<string, string> = {},
): SessionEventDraft {
  return {
    executionId,
    type: 'recovery/' + state.toLowerCase(),
    payload: { recoveryId, ...detail },
  };
}

/** One reservation on the existing scheduler, spanning all durable Recovery phases. */
export class SessionRecovery {
  private readonly sessionId: string;
  private readonly persistence: PersistenceBridge;
  private readonly slot: SessionSlot;
  private current: { executionId: string; recoveryId: string } | undefined;

  constructor(
    sessionId: string,
    persistence: PersistenceBridge,
    slot: SessionSlot,
  ) {
    this.sessionId = sessionId;
    this.persistence = persistence;
    this.slot = slot;
  }

  get executionId() {
    return this.current?.executionId;
  }

  async start(
    executionId: string,
    workspaceUnsafe: () => boolean,
    hasModel: (name: string) => boolean,
  ): Promise<RecoveryStart> {
    const store = this.persistence;
    const sessionId = this.sessionId;
    return store.withSessionLifecycle(sessionId, async () => {
      if (this.current?.executionId === executionId)
        return { status: 'RECOVERY_ALREADY_ACTIVE' };
      await store.verifyRecoveryJournal();
      const execution = store.projections.executions.get(executionId);
      const status = eligibility(execution, sessionId);
      if (status || !execution) return { status: status ?? 'NOT_FOUND' };
      if (this.current || this.slot.busy()) return { status: 'SESSION_BUSY' };
      const recoveryId = randomUUID();
      this.current = { executionId, recoveryId };
      try {
        const drafts: SessionEventDraft[] = [];
        if (execution.needsInterruptPersist)
          drafts.push({
            executionId,
            type: 'execution/interrupted_detected',
            payload: { executionId },
          });
        if (execution.activeRecoveryId)
          drafts.push(
            fact(executionId, execution.activeRecoveryId, 'FAILED', {
              reason: 'RECOVERY_INTERRUPTED',
            }),
          );
        drafts.push(fact(executionId, recoveryId, 'CREATED'));
        await store.requireSessionEvents(sessionId, drafts);
        const completion = this.run(
          executionId,
          recoveryId,
          workspaceUnsafe,
          hasModel,
        );
        // A caller may choose to poll getRecovery instead of observing the handle.
        void completion.catch(() => {});
        return { status: 'CREATED', recoveryId, completion };
      } catch (error) {
        this.release(recoveryId);
        throw error;
      }
    });
  }

  private release(recoveryId: string) {
    if (this.current?.recoveryId !== recoveryId) return;
    this.current = undefined;
    this.slot.release();
  }

  async cancel(executionId: string, recoveryId?: string) {
    return this.persistence.withSessionLifecycle(this.sessionId, async () => {
      await this.persistence.verifyRecoveryJournal();
      const execution =
        this.persistence.projections.executions.get(executionId);
      if (
        !execution ||
        execution.sessionId !== this.sessionId ||
        execution.status !== 'RECOVERING'
      )
        return false;
      if (recoveryId !== undefined && execution.activeRecoveryId !== recoveryId)
        return false;
      await this.cancelLocked(execution, recoveryId === undefined);
      return true;
    });
  }

  private async cancelLocked(execution: ExecutionProjection, whole: boolean) {
    const { executionId, activeRecoveryId } = execution;
    const drafts: SessionEventDraft[] = [];
    if (activeRecoveryId)
      drafts.push(fact(executionId, activeRecoveryId, 'CANCELLED'));
    if (whole)
      drafts.push(
        ...closingApprovals(this.persistence.projections, executionId),
      );
    if (whole)
      drafts.push({
        executionId,
        type: 'execution/cancelled',
        payload: { executionId, reason: 'cancelled_during_recovery' },
      });
    await this.persistence.requireSessionEvents(this.sessionId, drafts);
    if (activeRecoveryId) this.release(activeRecoveryId);
    if (whole) this.slot.terminal(executionId);
  }

  private async run(
    executionId: string,
    recoveryId: string,
    workspaceUnsafe: () => boolean,
    hasModel: (name: string) => boolean,
  ): Promise<RecoveryOutcome> {
    const store = this.persistence;
    const sessionId = this.sessionId;
    const outcome = (): RecoveryOutcome => ({
      recovery: structuredClone(store.projections.recoveries.get(recoveryId)!),
    });
    const write = (state: RecoveryState, detail?: Record<string, string>) =>
      store.requireSessionEvents(sessionId, [
        fact(executionId, recoveryId, state, detail),
      ]);
    const block = async (reason: string) => {
      await write('BLOCKED', { reason });
      return outcome();
    };
    try {
      // Release the lifecycle gate between transitions for Cancel and Inbox arbitration.
      for (const stage of [
        'ANALYZING',
        'PLANNING',
        'EXECUTING',
        'COMPLETED',
      ] as const) {
        const result = await store.withSessionLifecycle(sessionId, async () => {
          // A concurrent cancel may have committed despite a failed refresh.
          await store.verifyRecoveryJournal();
          const execution = store.projections.executions.get(executionId)!;
          if (execution.activeRecoveryId !== recoveryId) return outcome();
          if (stage === 'ANALYZING') {
            await write(stage);
            return;
          }
          const reason = analyze(store.projections, execution);
          if (reason === 'CANCEL_REQUESTED') {
            await this.cancelLocked(execution, true);
            return outcome();
          }
          if (reason) return block(reason);
          if (workspaceUnsafe()) return block('WORKSPACE_UNSAFE');
          if (stage === 'PLANNING') {
            await write(stage);
            return;
          }
          let plan = planRecovery(
            store.projections,
            execution,
            !!execution.model && hasModel(execution.model),
          );
          if (typeof plan !== 'string' && plan.denied) {
            await store.requireSessionEvents(sessionId, [
              ...(plan.record.status === 'PENDING'
                ? [resolution(plan.record, 'EXPIRED')]
                : []),
              plan.denied,
            ]);
            plan = planRecovery(
              store.projections,
              store.projections.executions.get(executionId)!,
              !!execution.model && hasModel(execution.model),
            );
          }
          if (typeof plan === 'string') return block(plan);
          if (plan.denied) return block('INCOMPLETE_FACTS');
          if (stage === 'EXECUTING') {
            await write(stage, { resumePoint: plan.resumePoint });
            return;
          }
          const mounted = await this.slot.prepare(
            execution,
            plan.cursor,
            plan.context,
          );
          if (!mounted) return block('UNVERIFIED_BINDING');
          try {
            await write('COMPLETED');
            return { ...outcome(), execution: mounted.attach() };
          } catch (error) {
            await mounted.release();
            throw error;
          }
        });
        if (result) return result;
      }
      throw new Error('Invalid recovery transition.');
    } catch (error) {
      // Never dispatch after an uncertain write, including a failed projection refresh.
      return await store.withSessionLifecycle(sessionId, async () => {
        await store.verifyRecoveryJournal();
        const record = outcome().recovery;
        if (record.state === 'COMPLETED') throw error;
        if (
          store.projections.executions.get(executionId)?.activeRecoveryId ===
          recoveryId
        )
          await write('FAILED', { reason: 'RECOVERY_FAILED' });
        return outcome();
      });
    } finally {
      this.release(recoveryId);
    }
  }
}
