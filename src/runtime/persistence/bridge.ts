import type { ContextBase } from './session-tree.ts';
import { isDurableCommittedFailure, PersistenceError } from './errors.ts';
import type { DurableFsHooks } from './durable-fs.ts';
import type { PersistenceRuntime } from './persistence-runtime.ts';
import type {
  SessionEventDraft,
  InboxRecordDraft,
  WorkspaceRecordDraft,
  McpRecordDraft,
  SkillRecordDraft,
} from './session-write-coordinator.ts';

/**
 * Fail-closed helper used by Agent / Tool / Workspace call sites.
 * Throws PersistenceError when a required commit does not succeed.
 * When Journal COMMITTED but projection refresh fails, throws with
 * `durableCommitted: true` so callers do not roll back durable truth.
 */
export class PersistenceBridge {
  private readonly runtime: PersistenceRuntime;
  /** Test injection: fail the next N projection refreshes after a successful commit. */
  private refreshFailuresRemaining = 0;
  /** Test injection: fail Journal COMMITTED sync on the next N commits. */
  private committedSyncFailuresRemaining = 0;

  constructor(runtime: PersistenceRuntime) {
    this.runtime = runtime;
  }

  get projections() {
    return this.runtime.projections;
  }

  get lifecycle() {
    return this.runtime.lifecycle;
  }

  /** Serialize a complete Session read/validate/write lifecycle operation. */
  withSessionLifecycle<T>(
    sessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.runtime.sessionLifecycle.withExclusive(sessionId, async () => {
      await this.runtime.sessionLifecycle.verifyApprovals(sessionId, () =>
        this.verifyRecoveryJournal(),
      );
      return work();
    });
  }

  get artifacts() {
    return this.runtime.artifacts;
  }

  get layout() {
    return this.runtime.layout;
  }

  /** @internal Test-only: next `count` refreshes after commit throw. */
  failNextProjectionRefresh(count = 1): void {
    this.refreshFailuresRemaining = Math.max(0, count);
  }

  /**
   * @internal Test-only: next `count` commits fail while syncing COMMITTED
   * (PREPARED + Operations may already be durable → commit_uncertain).
   */
  failNextCommittedSync(count = 1): void {
    this.committedSyncFailuresRemaining = Math.max(0, count);
  }

  async requireSessionEvents(
    sessionId: string,
    drafts: readonly SessionEventDraft[],
  ): Promise<string> {
    const approvalWrite = drafts.some(
      (d) => d.type === 'approval/requested' || d.type === 'approval/resolved',
    );
    if (
      approvalWrite &&
      this.runtime.sessionLifecycle.requiresApprovalVerification(sessionId)
    )
      throw new PersistenceError('projection_refresh_failed');
    const outcome = await this.runtime.commitSessionEvents(
      sessionId,
      drafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') {
      throw outcome.error;
    }
    try {
      await this.refreshAfterCommit(outcome.transactionId);
    } catch (error) {
      if (approvalWrite)
        this.runtime.sessionLifecycle.invalidateApprovals(sessionId);
      throw error;
    }
    return outcome.transactionId;
  }

  async requireInboxRecords(
    sessionId: string,
    drafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    const outcome = await this.runtime.commitInboxRecords(
      sessionId,
      drafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') throw outcome.error;
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  async requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    options?: { readonly precondition?: () => boolean },
  ): Promise<string> {
    const outcome = await this.runtime.commitSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
      this.takeCommitHooks(),
      options,
    );
    if (outcome.status !== 'committed') throw outcome.error;
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  async requireWorkspaceRecords(
    drafts: readonly WorkspaceRecordDraft[],
  ): Promise<string> {
    const outcome = await this.runtime.commitWorkspaceRecords(
      drafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') {
      throw outcome.error;
    }
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  async requireMcpRecords(drafts: readonly McpRecordDraft[]): Promise<string> {
    const outcome = await this.runtime.commitMcpRecords(
      drafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') throw outcome.error;
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  async requireSkillRecords(
    drafts: readonly SkillRecordDraft[],
  ): Promise<string> {
    const outcome = await this.runtime.commitSkillRecords(
      drafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') throw outcome.error;
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  async requireSessionAndWorkspace(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    workspaceDrafts: readonly WorkspaceRecordDraft[],
  ): Promise<string> {
    const outcome = await this.runtime.commitSessionAndWorkspace(
      sessionId,
      sessionDrafts,
      workspaceDrafts,
      this.takeCommitHooks(),
    );
    if (outcome.status !== 'committed') throw outcome.error;
    await this.refreshAfterCommit(outcome.transactionId);
    return outcome.transactionId;
  }

  /** Non-destructive orphan audit; committed/roll-forward references are retained. */
  async listArtifactOrphans() {
    return this.runtime.listArtifactOrphans();
  }

  /**
   * Rebuild all in-memory projections from durable facts.
   * Callers that observed a durable-committed refresh failure use this as the
   * only recovery gate before making stale projection state visible again.
   */
  async refreshProjections(): Promise<void> {
    if (this.refreshFailuresRemaining > 0) {
      this.refreshFailuresRemaining -= 1;
      throw new PersistenceError(
        'projection_refresh_failed',
        'Injected projection refresh failure.',
      );
    }
    await this.runtime.refreshProjections();
  }

  async readBranchBase(executionId: string): Promise<ContextBase | undefined> {
    let context: ContextBase | undefined;
    await this.runtime.refreshProjections(true, {
      executionId,
      capture: (base) => {
        context = base;
      },
    });
    return context;
  }

  async verifyRecoveryJournal(): Promise<void> {
    await this.runtime.refreshProjections(true);
  }

  private takeCommitHooks(): DurableFsHooks | undefined {
    if (this.committedSyncFailuresRemaining <= 0) return undefined;
    this.committedSyncFailuresRemaining -= 1;
    return { failBeforeSyncIfLineIncludes: '"state":"COMMITTED"' };
  }

  private async refreshAfterCommit(transactionId: string): Promise<void> {
    try {
      await this.refreshProjections();
    } catch (error) {
      if (isDurableCommittedFailure(error)) throw error;
      throw new PersistenceError(
        'projection_refresh_failed',
        error instanceof Error
          ? error.message
          : 'Projection refresh failed after durable commit.',
        { durableCommitted: true, transactionId },
      );
    }
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose();
  }
}

export function isPersistenceFailure(error: unknown): boolean {
  return error instanceof PersistenceError;
}
