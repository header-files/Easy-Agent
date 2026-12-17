import { interruptAttempts } from './recovery-projection.ts';
import { PersistenceError } from './errors.ts';
import type { ArtifactReference } from '../../harness/contracts/artifact/index.ts';
import { normalizeToolResultData } from '../tool/tool-result-data.ts';
import { ArtifactStore, ArtifactStoreError } from '../artifact/index.ts';
import { ensureDir, type DurableFsHooks } from './durable-fs.ts';
import { indexJournal, TransactionJournal } from './journal.ts';
import {
  SessionLifecycleCoordinator,
  WorkspaceLifecycleCoordinator,
} from './lifecycle-coordinator.ts';
import {
  parseMcpRecord,
  parseInboxRecord,
  parseSessionEvent,
  parseSkillRecord,
  parseWorkspaceRecord,
} from './operation-writer.ts';
import { readJsonlFile } from './jsonl-store.ts';
import {
  resolveLayout,
  sessionEventsPath,
  sessionInboxPath,
  type PersistenceLayout,
} from './paths.ts';
import {
  replayIndexedProjections,
  type ReplayProjectionsOptions,
  type ProjectionState,
} from './projections.ts';
import { rollForwardWithIndex } from './recovery.ts';
import { SessionWriteCoordinator } from './session-write-coordinator.ts';
import { acquireWriteLock, type WriteLock } from './write-lock.ts';
import type {
  SessionEventDraft,
  InboxRecordDraft,
  WorkspaceRecordDraft,
  McpRecordDraft,
  SkillRecordDraft,
} from './session-write-coordinator.ts';
import type { CommitOutcome } from './session-write-coordinator.ts';

export interface PersistenceRuntime {
  readonly layout: PersistenceLayout;
  readonly coordinator: PersistenceCoordinatorView;
  readonly lifecycle: WorkspaceLifecycleCoordinator;
  readonly sessionLifecycle: SessionLifecycleCoordinator;
  readonly artifacts: ArtifactStore;
  readonly projections: ProjectionState;
  commitSessionEvents(
    sessionId: string,
    drafts: readonly SessionEventDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  commitInboxRecords(
    sessionId: string,
    drafts: readonly InboxRecordDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  commitSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    hooks?: DurableFsHooks,
    options?: { readonly precondition?: () => boolean },
  ): Promise<CommitOutcome>;
  commitWorkspaceRecords(
    drafts: readonly WorkspaceRecordDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  commitMcpRecords(
    drafts: readonly McpRecordDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  commitSkillRecords(
    drafts: readonly SkillRecordDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  commitSessionAndWorkspace(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    workspaceDrafts: readonly WorkspaceRecordDraft[],
    hooks?: DurableFsHooks,
  ): Promise<CommitOutcome>;
  refreshProjections(
    requireSettledJournal?: boolean,
    anchor?: ReplayProjectionsOptions['anchor'],
  ): Promise<ProjectionState>;
  listArtifactOrphans(): Promise<readonly ArtifactReference[]>;
  dispose(): Promise<void>;
}

/** Read-only coordinator state; all writes must pass through the Runtime gate. */
export interface PersistenceCoordinatorView {
  isScopeFrozen(scope: string): boolean;
  isJournalFrozen(): boolean;
  isCommitted(transactionId: string): boolean;
}

/**
 * Commits may overlap across independent Session logs, but a Projection replay
 * must see quiescent files. Pending replays take priority so a continuous write
 * stream cannot starve refresh and, critically, cannot make tail repair truncate
 * a record that is still being appended.
 */
class CommitReplayGate {
  private activeCommits = 0;
  private replayActive = false;
  private waitingReplays = 0;
  private admitted = 0;
  private closing = false;
  private readonly commitWaiters: Array<() => void> = [];
  private readonly replayWaiters: Array<() => void> = [];
  private readonly drainWaiters: Array<() => void> = [];

  async withCommit<T>(work: () => Promise<T>): Promise<T> {
    this.admit();
    try {
      await this.acquireCommit();
      try {
        return await work();
      } finally {
        this.activeCommits -= 1;
        this.wake();
      }
    } finally {
      this.completeAdmission();
    }
  }

  async withReplay<T>(work: () => Promise<T>): Promise<T> {
    this.admit();
    try {
      this.waitingReplays += 1;
      while (this.replayActive || this.activeCommits > 0) {
        await new Promise<void>((resolve) => this.replayWaiters.push(resolve));
      }
      this.waitingReplays -= 1;
      this.replayActive = true;
      try {
        return await work();
      } finally {
        this.replayActive = false;
        this.wake();
      }
    } finally {
      this.completeAdmission();
    }
  }

  async closeAndDrain(): Promise<void> {
    this.closing = true;
    if (this.admitted === 0) return;
    await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private admit(): void {
    if (this.closing) {
      throw new PersistenceError(
        'unavailable',
        'Persistence runtime is shutting down.',
      );
    }
    this.admitted += 1;
  }

  private completeAdmission(): void {
    this.admitted -= 1;
    if (this.closing && this.admitted === 0) {
      const waiters = this.drainWaiters.splice(0);
      for (const resume of waiters) resume();
    }
  }

  private async acquireCommit(): Promise<void> {
    while (this.replayActive || this.waitingReplays > 0) {
      await new Promise<void>((resolve) => this.commitWaiters.push(resolve));
    }
    this.activeCommits += 1;
  }

  private wake(): void {
    if (this.replayActive) return;
    if (this.activeCommits === 0 && this.replayWaiters.length > 0) {
      this.replayWaiters.shift()!();
      return;
    }
    if (this.waitingReplays > 0) return;
    const commits = this.commitWaiters.splice(0);
    for (const resume of commits) resume();
  }
}

/**
 * Open data directory: exclusive lock → ensure layout → roll forward → replay.
 * Fail closed on corrupt stores.
 */
export async function openPersistenceRuntime(
  dataRoot: string,
): Promise<PersistenceRuntime> {
  const layout = resolveLayout(dataRoot);
  await ensureDir(layout.root);
  await ensureDir(layout.journalDir);
  await ensureDir(layout.sessionsDir);
  await ensureDir(layout.workspacesDir);
  await ensureDir(layout.mcpDir);
  await ensureDir(layout.skillsDir);
  await ensureDir(layout.skillGenerationsDir);
  await ensureDir(layout.artifactsDir);

  let lock: WriteLock;
  try {
    lock = await acquireWriteLock(layout);
  } catch (error) {
    if (error instanceof PersistenceError) throw error;
    throw new PersistenceError('lock_failed');
  }

  try {
    const journal = new TransactionJournal(layout);
    const { result: recovery, prepared: initialOperations } =
      await rollForwardWithIndex(layout, journal);
    const coordinator = new SessionWriteCoordinator(layout, journal);
    for (const id of recovery.committedTransactionIds) {
      coordinator.markCommitted(id);
    }
    await seedSequences(layout, coordinator, recovery.committedTransactionIds);
    const artifacts = new ArtifactStore(layout.artifactsDir);
    await artifacts.initialize();
    const projections = await replayIndexedProjections(
      layout,
      recovery.committedTransactionIds,
      initialOperations,
      { interruptUnfinished: true },
    );
    await verifyProjectionArtifacts(artifacts, projections);
    // Cold-start interrupt upgrades must survive later refreshProjections
    // (e.g. Bootstrap registering a default Workspace) until interrupted_detected
    // is durably committed and visible in replay.
    const coldInterruptPending = new Set<string>();
    for (const execution of projections.executions.values()) {
      if (execution.needsInterruptPersist) {
        coldInterruptPending.add(execution.executionId);
      }
    }
    const lifecycle = new WorkspaceLifecycleCoordinator();
    const sessionLifecycle = new SessionLifecycleCoordinator();
    const ioGate = new CommitReplayGate();
    const coordinatorView: PersistenceCoordinatorView = Object.freeze({
      isScopeFrozen: coordinator.isScopeFrozen.bind(coordinator),
      isJournalFrozen: coordinator.isJournalFrozen.bind(coordinator),
      isCommitted: coordinator.isCommitted.bind(coordinator),
    });
    let disposing: Promise<void> | undefined;

    const applyProjectionState = (next: ProjectionState): void => {
      projections.sessions.clear();
      for (const [k, v] of next.sessions) projections.sessions.set(k, v);
      projections.recoveries.clear();
      for (const [id, value] of next.recoveries)
        projections.recoveries.set(id, value);
      projections.executions.clear();
      for (const [k, v] of next.executions) projections.executions.set(k, v);
      projections.executionByInboxItem.clear();
      for (const [k, v] of next.executionByInboxItem) {
        projections.executionByInboxItem.set(k, v);
      }
      projections.steerResultsByInboxItem.clear();
      for (const [k, v] of next.steerResultsByInboxItem) {
        projections.steerResultsByInboxItem.set(k, v);
      }
      projections.inboxRecordsBySession.clear();
      for (const [k, v] of next.inboxRecordsBySession) {
        projections.inboxRecordsBySession.set(k, v);
      }
      projections.messagesBySession.clear();
      for (const [k, v] of next.messagesBySession)
        projections.messagesBySession.set(k, v);
      projections.workspaces.clear();
      for (const [k, v] of next.workspaces) projections.workspaces.set(k, v);
      projections.workspaceSessionRefs.clear();
      for (const [k, v] of next.workspaceSessionRefs)
        projections.workspaceSessionRefs.set(k, v);
      projections.mcpServers.clear();
      for (const [k, v] of next.mcpServers) projections.mcpServers.set(k, v);
      projections.workspaceMcpRefs.clear();
      for (const [k, v] of next.workspaceMcpRefs)
        projections.workspaceMcpRefs.set(k, v);
      projections.mcpRegistryInitialized = next.mcpRegistryInitialized;
      if (next.mcpApproval === undefined) delete projections.mcpApproval;
      else projections.mcpApproval = next.mcpApproval;
      projections.toolResults.clear();
      for (const [k, v] of next.toolResults) projections.toolResults.set(k, v);
      projections.toolCalls.splice(
        0,
        projections.toolCalls.length,
        ...next.toolCalls,
      );
      projections.approvalById.clear();
      for (const [id, value] of next.approvalById)
        projections.approvalById.set(id, value);
      projections.approvals.splice(
        0,
        projections.approvals.length,
        ...next.approvals,
      );
      projections.artifactReferences.clear();
      for (const [k, v] of next.artifactReferences)
        projections.artifactReferences.set(k, v);
      projections.skills.clear();
      for (const [k, v] of next.skills) projections.skills.set(k, v);
      projections.workspaceSkillRefs.clear();
      for (const [k, v] of next.workspaceSkillRefs)
        projections.workspaceSkillRefs.set(k, v);
      projections.sessionSkillSelections.clear();
      for (const [k, v] of next.sessionSkillSelections)
        projections.sessionSkillSelections.set(k, v);
      projections.skillActivations.splice(
        0,
        projections.skillActivations.length,
        ...next.skillActivations,
      );
    };

    const reapplyColdInterrupts = (state: ProjectionState): void => {
      for (const executionId of [...coldInterruptPending]) {
        const execution = state.executions.get(executionId);
        if (!execution) {
          coldInterruptPending.delete(executionId);
          continue;
        }
        if (
          execution.status === 'RECOVERING' ||
          execution.status === 'COMPLETED' ||
          execution.status === 'FAILED' ||
          execution.status === 'CANCELLED'
        ) {
          coldInterruptPending.delete(executionId);
          continue;
        }
        if (
          execution.status === 'INTERRUPTED' &&
          execution.interrupted === true &&
          execution.needsInterruptPersist !== true
        ) {
          // Durable interrupted_detected already replayed.
          coldInterruptPending.delete(executionId);
          continue;
        }
        interruptAttempts(execution);
        execution.status = 'INTERRUPTED';
        execution.interrupted = true;
        execution.needsInterruptPersist = true;
      }
    };

    return {
      layout,
      coordinator: coordinatorView,
      lifecycle,
      sessionLifecycle,
      artifacts,
      projections,
      commitSessionEvents: (sessionId, drafts, hooks) =>
        ioGate.withCommit(() =>
          coordinator.commitSessionEvents(sessionId, drafts, hooks),
        ),
      commitInboxRecords: (sessionId, drafts, hooks) =>
        ioGate.withCommit(() =>
          coordinator.commitInboxRecords(sessionId, drafts, hooks),
        ),
      commitSessionEventsAndInbox: (
        sessionId,
        sessionDrafts,
        inboxDrafts,
        hooks,
        options,
      ) =>
        ioGate.withCommit(() =>
          coordinator.commitSessionEventsAndInbox(
            sessionId,
            sessionDrafts,
            inboxDrafts,
            hooks,
            options,
          ),
        ),
      commitWorkspaceRecords: (drafts, hooks) =>
        ioGate.withCommit(() =>
          coordinator.commitWorkspaceRecords(drafts, hooks),
        ),
      commitMcpRecords: (drafts, hooks) =>
        ioGate.withCommit(() => coordinator.commitMcpRecords(drafts, hooks)),
      commitSkillRecords: (drafts, hooks) =>
        ioGate.withCommit(() => coordinator.commitSkillRecords(drafts, hooks)),
      commitSessionAndWorkspace: (
        sessionId,
        sessionDrafts,
        workspaceDrafts,
        hooks,
      ) =>
        ioGate.withCommit(() =>
          coordinator.commitSessionAndWorkspace(
            sessionId,
            sessionDrafts,
            workspaceDrafts,
            hooks,
          ),
        ),
      async refreshProjections(requireSettledJournal = false, anchor) {
        return ioGate.withReplay(async () => {
          const latest = await journal.readAll();
          const { prepared, committed } = indexJournal(latest.records);
          // Every replay verifies the committed operations. Only lifecycle
          // checks also require all PREPARED transactions to be settled.
          if (
            requireSettledJournal &&
            (coordinator.isJournalFrozen() || prepared.size !== committed.size)
          )
            throw new PersistenceError('commit_uncertain');
          if (!coordinator.hasSameCommits(committed))
            throw new PersistenceError(
              coordinator.isJournalFrozen()
                ? 'commit_uncertain'
                : 'corrupt_store',
            );
          const next = await replayIndexedProjections(
            layout,
            committed,
            prepared,
            anchor ? { anchor } : {},
          );
          await verifyProjectionArtifacts(artifacts, next);
          reapplyColdInterrupts(next);
          applyProjectionState(next);
          return projections;
        });
      },
      async listArtifactOrphans() {
        return ioGate.withReplay(async () => {
          const referenced = new Set(projections.artifactReferences.keys());
          const latest = await journal.readAll();
          for (const record of latest.records) {
            if (record.state !== 'PREPARED') continue;
            for (const operation of record.operations) {
              if (
                operation.target !== 'session_events' ||
                operation.record.type !== 'tool/result'
              ) {
                continue;
              }
              const payload = operation.record.payload;
              if (
                typeof payload !== 'object' ||
                payload === null ||
                Array.isArray(payload) ||
                !('data' in payload) ||
                payload.data === undefined
              ) {
                continue;
              }
              let data;
              try {
                data = normalizeToolResultData(payload.data);
              } catch {
                throw new PersistenceError('corrupt_store');
              }
              for (const block of data.content) {
                const artifact =
                  block.type === 'artifact'
                    ? block.artifact
                    : block.type === 'embedded_resource'
                      ? block.artifact
                      : undefined;
                if (artifact) referenced.add(artifact.id);
              }
            }
          }
          return artifacts.listOrphans(referenced);
        });
      },
      dispose() {
        disposing ??= (async () => {
          await ioGate.closeAndDrain();
          await lock.release();
        })();
        return disposing;
      },
    };
  } catch (error) {
    await lock.release();
    throw error;
  }
}

async function verifyProjectionArtifacts(
  artifacts: ArtifactStore,
  projections: ProjectionState,
): Promise<void> {
  try {
    for (const reference of projections.artifactReferences.values()) {
      await artifacts.verify(reference);
    }
  } catch (error) {
    if (error instanceof ArtifactStoreError) {
      throw new PersistenceError(
        'corrupt_store',
        'A committed tool result references a missing or corrupt Artifact.',
      );
    }
    throw error;
  }
}

async function seedSequences(
  layout: PersistenceLayout,
  coordinator: SessionWriteCoordinator,
  committed: ReadonlySet<string>,
): Promise<void> {
  const registry = await readJsonlFile(
    layout.workspaceRegistryFile,
    parseWorkspaceRecord,
  );
  let maxWorkspace = 0;
  for (const record of registry.records) {
    if (committed.has(record.transactionId) && record.sequence > maxWorkspace) {
      maxWorkspace = record.sequence;
    }
  }
  coordinator.seedWorkspaceSequence(maxWorkspace);

  const mcpRegistry = await readJsonlFile(
    layout.mcpRegistryFile,
    parseMcpRecord,
  );
  let maxMcp = 0;
  for (const record of mcpRegistry.records) {
    if (committed.has(record.transactionId) && record.sequence > maxMcp) {
      maxMcp = record.sequence;
    }
  }
  coordinator.seedMcpSequence(maxMcp);

  const skillRegistry = await readJsonlFile(
    layout.skillRegistryFile,
    parseSkillRecord,
  );
  let maxSkill = 0;
  for (const record of skillRegistry.records) {
    if (committed.has(record.transactionId) && record.sequence > maxSkill) {
      maxSkill = record.sequence;
    }
  }
  coordinator.seedSkillSequence(maxSkill);

  let sessions: string[];
  try {
    const { readdir } = await import('node:fs/promises');
    sessions = await readdir(layout.sessionsDir);
  } catch {
    return;
  }
  for (const sessionId of sessions) {
    const { records } = await readJsonlFile(
      sessionEventsPath(layout, sessionId),
      parseSessionEvent,
    );
    let max = 0;
    for (const event of records) {
      if (committed.has(event.transactionId) && event.sequence > max) {
        max = event.sequence;
      }
    }
    coordinator.seedSessionSequence(sessionId, max);

    const inbox = await readJsonlFile(
      sessionInboxPath(layout, sessionId),
      parseInboxRecord,
    );
    let maxInbox = 0;
    for (const record of inbox.records) {
      if (committed.has(record.transactionId) && record.sequence > maxInbox) {
        maxInbox = record.sequence;
      }
      if (committed.has(record.transactionId) && record.type === 'CREATED') {
        coordinator.seedInboxItemId(record.inboxItemId);
      }
      if (committed.has(record.transactionId) && record.type === 'CONSUMED') {
        const payload = record.payload;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          Array.isArray(payload)
        ) {
          throw new PersistenceError('corrupt_store');
        }
        const value = payload as Record<string, unknown>;
        const outcomeKey =
          typeof value.executionId === 'string'
            ? `execution:${value.executionId}`
            : value.outcome === 'ACCEPTED' &&
                typeof value.targetExecutionId === 'string'
              ? `accepted:${value.targetExecutionId}`
              : value.outcome === 'REROUTED' &&
                  typeof value.derivedFollowUpInboxItemId === 'string'
                ? `rerouted:${value.derivedFollowUpInboxItemId}`
                : undefined;
        if (outcomeKey === undefined)
          throw new PersistenceError('corrupt_store');
        coordinator.seedInboxConsumption(record.inboxItemId, outcomeKey);
      }
    }
    coordinator.seedInboxSequence(sessionId, maxInbox);
  }
}
