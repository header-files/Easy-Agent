import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AgentApplicationError,
  DefaultAgentApplicationService,
  DefaultAgentManager,
  DefaultExecutionEngine,
  FollowUpConsumer,
  InboxError,
  InboxService,
  createLogger,
  projectInbox,
  type AgentLoop,
  type AgentLoopContext,
  type FollowUpScheduler,
} from '../src/index.ts';
import type { DefaultSessionAgent } from '../src/agent/default-session-agent.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  type InboxRecordDraft,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';

const logger = createLogger({ destination: { write() {} } });
const modelCatalog = { has: () => true, list: () => [] };

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ea-p32-'));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for state.');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function completingLoop(seen: string[] = []): AgentLoop {
  return {
    async *run(context) {
      seen.push(context.input.content);
      yield { type: 'loop_start' };
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
}

async function createHarness(root: string, loop: AgentLoop = completingLoop()) {
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  const manager = new DefaultAgentManager(
    new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
    loop,
    { logger, persistence },
  );
  const session = manager.createSession() as DefaultSessionAgent;
  await session.ensureCreated();
  const inbox = new InboxService(persistence, manager);
  return { runtime, persistence, manager, session, inbox };
}

function restoreManager(
  persistence: PersistenceBridge,
  loop = completingLoop(),
) {
  const manager = new DefaultAgentManager(
    new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
    loop,
    { logger, persistence },
  );
  for (const projection of persistence.projections.sessions.values()) {
    if (projection.removed) continue;
    manager.restoreSession({
      projection,
      messages:
        persistence.projections.messagesBySession.get(projection.sessionId) ??
        [],
    });
  }
  return manager;
}

class BeforePreparedGate extends PersistenceBridge {
  readonly entered = deferred();
  readonly release = deferred();
  block = false;

  override async requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    if (this.block) {
      this.block = false;
      this.entered.resolve();
      await this.release.promise;
    }
    return super.requireSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
    );
  }
}

class CancelCommitGate extends PersistenceBridge {
  readonly entered = deferred();
  readonly release = deferred();
  block = false;

  override async requireInboxRecords(
    sessionId: string,
    drafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    if (this.block && drafts.some((draft) => draft.type === 'CANCELLED')) {
      this.block = false;
      this.entered.resolve();
      await this.release.promise;
    }
    return super.requireInboxRecords(sessionId, drafts);
  }
}

class ExecutionCancelCommitGate extends PersistenceBridge {
  readonly entered = deferred();
  readonly release = deferred();
  cancelWrites = 0;
  block = false;

  override async requireSessionEvents(
    sessionId: string,
    drafts: readonly SessionEventDraft[],
  ): Promise<string> {
    if (drafts.some((draft) => draft.type === 'execution/cancelled')) {
      this.cancelWrites += 1;
      if (this.block) {
        this.block = false;
        this.entered.resolve();
        await this.release.promise;
      }
    }
    return super.requireSessionEvents(sessionId, drafts);
  }
}

test('Pending/Claimed Inbox 取消持久化 CANCELLED，重复取消幂等且重启不复活', async () => {
  const root = await tempRoot();
  let sessionId: string;
  let pendingId: string;
  let claimedId: string;
  try {
    const first = await createHarness(root);
    sessionId = first.session.sessionId;
    pendingId = (await first.inbox.submitFollowUp(sessionId, 'pending'))
      .inboxItemId;
    assert.deepEqual(await first.inbox.cancelItem(sessionId, pendingId), {
      status: 'CANCELLED',
    });
    assert.deepEqual(await first.inbox.cancelItem(sessionId, pendingId), {
      status: 'ALREADY_CANCELLED',
    });

    claimedId = (await first.inbox.submitFollowUp(sessionId, 'claimed'))
      .inboxItemId;
    const claim = await first.inbox.claimNext(sessionId, 'owner', 30_000);
    assert.equal(claim?.inboxItemId, claimedId);
    assert.deepEqual(await first.inbox.cancelItem(sessionId, claimedId), {
      status: 'CANCELLED',
    });
    await assert.rejects(
      () =>
        first.inbox.consumeClaim(
          sessionId,
          claimedId,
          claim!.lease.leaseId,
          'owner',
        ),
      (error: unknown) =>
        error instanceof InboxError && error.code === 'claim_conflict',
    );
    assert.equal(
      await first.inbox.claimNext(sessionId, 'other', 100),
      undefined,
    );
    assert.equal(
      first.persistence.projections.executionByInboxItem.has(claimedId),
      false,
    );
    const committed =
      first.persistence.projections.inboxRecordsBySession.get(sessionId) ?? [];
    const last = committed.at(-1)!;
    assert.throws(
      () =>
        projectInbox([
          ...committed,
          {
            ...last,
            id: 'illegal-reclaim',
            sequence: last.sequence + 1,
            transactionId: 'illegal-reclaim-transaction',
            type: 'CLAIMED',
            payload: {
              leaseId: 'illegal-lease',
              ownerId: 'illegal-owner',
              expiresAt: new Date(Date.now() + 1_000).toISOString(),
            },
          },
        ]),
      (error: unknown) =>
        error instanceof InboxError && error.code === 'corrupt_projection',
    );
    await first.runtime.dispose();

    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const manager = restoreManager(persistence);
    const restored = new InboxService(persistence, manager);
    try {
      const statuses = new Map(
        restored.list(sessionId).map((item) => [item.inboxItemId, item.status]),
      );
      assert.equal(statuses.get(pendingId), 'CANCELLED');
      assert.equal(statuses.get(claimedId), 'CANCELLED');
      assert.equal(
        await restored.claimNext(sessionId, 'restart', 100),
        undefined,
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cancel 与 Consume 在状态校验后、PREPARED 前共用 Session 临界区，Consume 先赢时只转取消唯一 Execution', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new BeforePreparedGate(runtime);
    const loop: AgentLoop = {
      async *run(context) {
        yield { type: 'loop_start' };
        await new Promise<void>((resolve) => {
          if (context.control.signal.aborted) resolve();
          else
            context.control.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        context.control.signal.throwIfAborted();
      },
    };
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager);
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    const service = new DefaultAgentApplicationService(manager, {
      modelCatalog,
      persistence,
      followUp: consumer,
    });
    try {
      const receipt = await inbox.submitFollowUp(session.sessionId, 'race');
      const claim = await inbox.claimNext(session.sessionId, 'owner', 30_000);
      persistence.block = true;
      const consuming = inbox.consumeClaim(
        session.sessionId,
        receipt.inboxItemId,
        claim!.lease.leaseId,
        'owner',
      );
      await persistence.entered.promise;
      let cancelSettled = false;
      const cancelling = service
        .cancelInboxItem(session.sessionId, receipt.inboxItemId)
        .finally(() => {
          cancelSettled = true;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(cancelSettled, false);

      persistence.release.resolve();
      const consumed = await consuming;
      const cancelled = await cancelling;
      assert.ok(
        cancelled.status === 'CANCELLED' ||
          cancelled.status === 'CANCEL_REQUESTED',
      );
      assert.equal(cancelled.executionId, consumed.executionId);
      assert.equal(inbox.list(session.sessionId)[0]?.status, 'CONSUMED');
      assert.equal(
        [...persistence.projections.executions.values()].filter(
          (item) => item.sourceInboxItemId === receipt.inboxItemId,
        ).length,
        1,
      );
      assert.equal((await consumed.execution!.result).status, 'CANCELLED');
    } finally {
      persistence.release.resolve();
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cancel 先取得 Session 临界区时，Consume 等待 CANCELLED 提交且不得创建 Execution', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new CancelCommitGate(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      completingLoop(),
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager);
    try {
      const receipt = await inbox.submitFollowUp(session.sessionId, 'race');
      const claim = await inbox.claimNext(session.sessionId, 'owner', 30_000);
      persistence.block = true;
      const cancelling = inbox.cancelItem(
        session.sessionId,
        receipt.inboxItemId,
      );
      await persistence.entered.promise;

      let consumeSettled = false;
      const consuming = inbox
        .consumeClaim(
          session.sessionId,
          receipt.inboxItemId,
          claim!.lease.leaseId,
          'owner',
        )
        .finally(() => {
          consumeSettled = true;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(consumeSettled, false);

      persistence.release.resolve();
      assert.deepEqual(await cancelling, { status: 'CANCELLED' });
      await assert.rejects(
        consuming,
        (error: unknown) =>
          error instanceof InboxError && error.code === 'claim_conflict',
      );
      assert.equal(inbox.list(session.sessionId)[0]?.status, 'CANCELLED');
      assert.equal(
        persistence.projections.executionByInboxItem.has(receipt.inboxItemId),
        false,
      );
    } finally {
      persistence.release.resolve();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Consume PREPARED/COMMITTED 崩溃窗口不谎报取消成功，Roll Forward 后保持 CONSUMED + 唯一 INTERRUPTED Execution', async () => {
  const root = await tempRoot();
  let sessionId: string;
  let inboxItemId: string;
  try {
    const first = await createHarness(root);
    sessionId = first.session.sessionId;
    inboxItemId = (
      await first.inbox.submitFollowUp(sessionId, 'prepared-window')
    ).inboxItemId;
    const claim = await first.inbox.claimNext(sessionId, 'owner', 30_000);
    const executionId = 'execution-prepared-window';
    const outcome = await first.runtime.commitSessionEventsAndInbox(
      sessionId,
      [
        {
          type: 'user/message',
          payload: { content: 'prepared-window' },
          executionId,
        },
        {
          type: 'execution/created',
          payload: {
            executionId,
            input: 'prepared-window',
            sourceInboxItemId: inboxItemId,
          },
          executionId,
        },
      ],
      [
        {
          inboxItemId,
          type: 'CONSUMED',
          payload: {
            leaseId: claim!.lease.leaseId,
            ownerId: 'owner',
            executionId,
          },
        },
      ],
      { failBeforeSyncIfPathIncludes: 'inbox.jsonl' },
    );
    assert.equal(outcome.status, 'commit_uncertain');
    assert.deepEqual(await first.inbox.cancelItem(sessionId, inboxItemId), {
      status: 'TRANSITIONING_RETRY',
    });
    await first.runtime.dispose();

    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const manager = restoreManager(persistence);
    const inbox = new InboxService(persistence, manager);
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    const service = new DefaultAgentApplicationService(manager, {
      modelCatalog,
      persistence,
      followUp: consumer,
    });
    try {
      const item = inbox
        .list(sessionId)
        .find((candidate) => candidate.inboxItemId === inboxItemId);
      assert.equal(item?.status, 'CONSUMED');
      const executionId = item?.executionId;
      assert.ok(executionId);
      assert.equal(
        persistence.projections.executions.get(executionId!)?.status,
        'INTERRUPTED',
      );
      assert.deepEqual(await service.cancelInboxItem(sessionId, inboxItemId), {
        target: 'INBOX',
        status: 'ALREADY_TERMINAL',
        inboxItemId,
        executionId,
      });
    } finally {
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Queue View 保留 Scheduler/Inbox 各自顺序并去重；排队取消持久化后才确认且不改变后续 FIFO', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const seen: string[] = [];
  const loop: AgentLoop = {
    async *run(context) {
      seen.push(context.input.content);
      yield { type: 'loop_start' };
      if (context.input.content === 'E1') {
        entered.resolve();
        await release.promise;
      }
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
  try {
    const harness = await createHarness(root, loop);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      const e1 = harness.session.submit('E1');
      await entered.promise;
      const e2 = harness.session.submit('E2');
      const e3 = harness.session.submit('E3');
      await waitFor(
        () => harness.session.getQueueSnapshot().queuedExecutions.length === 2,
      );

      const claimedId = (
        await harness.inbox.submitFollowUp(harness.session.sessionId, 'F1')
      ).inboxItemId;
      await harness.inbox.claimNext(harness.session.sessionId, 'owner', 30_000);
      const pendingId = (
        await harness.inbox.submitFollowUp(harness.session.sessionId, 'F2')
      ).inboxItemId;
      const view = service.getSessionQueue(harness.session.sessionId);
      assert.equal(view.consistency, 'WEAK');
      assert.equal(view.runningExecution?.executionId, e1.executionId);
      assert.deepEqual(
        view.queuedExecutions.map((item) => item.executionId),
        [e2.executionId, e3.executionId],
      );
      assert.deepEqual(
        view.claimedFollowUps.map((item) => item.inboxItemId),
        [claimedId],
      );
      assert.deepEqual(
        view.pendingFollowUps.map((item) => item.inboxItemId),
        [pendingId],
      );

      assert.deepEqual(
        await service.cancelExecution(
          harness.session.sessionId,
          e2.executionId,
        ),
        {
          target: 'EXECUTION',
          status: 'CANCELLED',
          executionId: e2.executionId,
        },
      );
      assert.equal((await e2.result).status, 'CANCELLED');
      assert.equal(
        (
          await service.cancelExecution(
            harness.session.sessionId,
            e2.executionId,
          )
        ).status,
        'ALREADY_CANCELLED',
      );
      assert.deepEqual(
        service
          .getSessionQueue(harness.session.sessionId)
          .queuedExecutions.map((item) => item.executionId),
        [e3.executionId],
      );

      release.resolve();
      assert.equal((await e1.result).status, 'COMPLETED');
      assert.equal((await e3.result).status, 'COMPLETED');
      assert.deepEqual(seen, ['E1', 'E3']);
    } finally {
      release.resolve();
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('并发取消同一排队 Execution 共享一次终态提交与同一结果', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const loop: AgentLoop = {
    async *run(context) {
      yield { type: 'loop_start' };
      if (context.input.content === 'hold') {
        entered.resolve();
        await release.promise;
      }
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new ExecutionCancelCommitGate(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const service = new DefaultAgentApplicationService(manager, {
      modelCatalog,
      persistence,
    });
    try {
      const running = session.submit('hold');
      await entered.promise;
      const queued = session.submit('queued');
      await waitFor(
        () => session.getQueueSnapshot().queuedExecutions.length === 1,
      );

      persistence.block = true;
      const first = service.cancelExecution(
        session.sessionId,
        queued.executionId,
      );
      await persistence.entered.promise;
      const second = service.cancelExecution(
        session.sessionId,
        queued.executionId,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(persistence.cancelWrites, 1);

      persistence.release.resolve();
      const expected = {
        target: 'EXECUTION' as const,
        status: 'CANCELLED' as const,
        executionId: queued.executionId,
      };
      assert.deepEqual(await Promise.all([first, second]), [
        expected,
        expected,
      ]);
      assert.equal((await queued.result).status, 'CANCELLED');
      assert.equal(persistence.cancelWrites, 1);

      release.resolve();
      assert.equal((await running.result).status, 'COMPLETED');
    } finally {
      persistence.release.resolve();
      release.resolve();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PENDING_PERSIST 提交立即出现在 Queue View，取消不冒充持久化终态', async () => {
  const root = await tempRoot();
  try {
    const harness = await createHarness(root);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      const execution = harness.session.submit('pending-persist');
      assert.deepEqual(
        harness.session
          .getQueueSnapshot()
          .queuedExecutions.map((item) => item.executionId),
        [execution.executionId],
      );
      assert.deepEqual(
        service
          .getSessionQueue(harness.session.sessionId)
          .queuedExecutions.map((item) => item.executionId),
        [execution.executionId],
      );

      assert.deepEqual(
        await service.cancelExecution(
          harness.session.sessionId,
          execution.executionId,
        ),
        {
          target: 'EXECUTION',
          status: 'CANCELLED_IN_MEMORY',
          executionId: execution.executionId,
        },
      );
      assert.equal((await execution.result).status, 'CANCELLED');
      assert.equal(
        harness.persistence.projections.executions.has(execution.executionId),
        false,
      );
      assert.deepEqual(
        await service.cancelExecution(
          harness.session.sessionId,
          execution.executionId,
        ),
        {
          target: 'EXECUTION',
          status: 'CANCELLED_IN_MEMORY',
          executionId: execution.executionId,
        },
      );
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('运行中 Execution 仅返回 CANCEL_REQUESTED，最终 CANCELLED 后同 Session 继续调度', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const loop: AgentLoop = {
    async *run(context: AgentLoopContext) {
      yield { type: 'loop_start' };
      if (context.input.content === 'running') {
        entered.resolve();
        await new Promise<void>((resolve) => {
          if (context.control.signal.aborted) resolve();
          else
            context.control.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
        context.control.signal.throwIfAborted();
      }
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
  try {
    const harness = await createHarness(root, loop);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      const running = harness.session.submit('running');
      await entered.promise;
      assert.deepEqual(
        await service.cancelExecution(
          harness.session.sessionId,
          running.executionId,
        ),
        {
          target: 'EXECUTION',
          status: 'CANCEL_REQUESTED',
          executionId: running.executionId,
        },
      );
      assert.equal((await running.result).status, 'CANCELLED');
      const next = harness.session.submit('next');
      assert.equal((await next.result).status, 'COMPLETED');
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('已消费 Follow-up 取消委托唯一排队 Execution，Inbox 保持 CONSUMED，并隔离其他 Session', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const loop: AgentLoop = {
    async *run(context) {
      yield { type: 'loop_start' };
      if (context.input.content === 'hold') {
        entered.resolve();
        await release.promise;
      }
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
  try {
    const harness = await createHarness(root, loop);
    const other = harness.manager.createSession() as DefaultSessionAgent;
    await other.ensureCreated();
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      const hold = harness.session.submit('hold');
      await entered.promise;
      const receipt = await consumer.submitFollowUp(
        harness.session.sessionId,
        'queued-follow-up',
      );
      await consumer.flushConsumption();
      const executionId =
        harness.persistence.projections.executionByInboxItem.get(
          receipt.inboxItemId,
        );
      assert.ok(executionId);
      assert.equal(
        (await service.cancelExecution(other.sessionId, executionId!)).status,
        'NOT_FOUND',
      );
      assert.deepEqual(
        await service.cancelInboxItem(
          harness.session.sessionId,
          receipt.inboxItemId,
        ),
        {
          target: 'INBOX',
          status: 'CANCELLED',
          inboxItemId: receipt.inboxItemId,
          executionId,
        },
      );
      assert.equal(
        harness.inbox
          .list(harness.session.sessionId)
          .find((item) => item.inboxItemId === receipt.inboxItemId)?.status,
        'CONSUMED',
      );
      assert.equal(
        harness.persistence.projections.executions.get(executionId!)?.status,
        'CANCELLED',
      );
      release.resolve();
      await hold.result;
    } finally {
      release.resolve();
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('已提交但尚未进入 Scheduler 的 Follow-up Execution 只显示为 transitioning，不重复显示 Inbox', async () => {
  const root = await tempRoot();
  try {
    const harness = await createHarness(root);
    const failingScheduler: FollowUpScheduler = {
      captureFollowUp: (...args) => harness.manager.captureFollowUp(...args),
      allocateFollowUpExecutionId: () =>
        harness.manager.allocateFollowUpExecutionId(),
      enqueueFollowUpExecution() {
        throw new Error('injected enqueue crash');
      },
      cancelFollowUpExecution: (...args) =>
        harness.manager.cancelFollowUpExecution(...args),
    };
    const inbox = new InboxService(harness.persistence, failingScheduler);
    const consumer = new FollowUpConsumer(inbox, harness.manager, { logger });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      const receipt = await inbox.submitFollowUp(
        harness.session.sessionId,
        'transition',
      );
      const claim = await inbox.claimNext(
        harness.session.sessionId,
        'owner',
        30_000,
      );
      await assert.rejects(() =>
        inbox.consumeClaim(
          harness.session.sessionId,
          receipt.inboxItemId,
          claim!.lease.leaseId,
          'owner',
        ),
      );
      const view = service.getSessionQueue(harness.session.sessionId);
      assert.equal(view.pendingFollowUps.length, 0);
      assert.equal(view.claimedFollowUps.length, 0);
      assert.equal(view.transitioningItems.length, 1);
      assert.equal(
        view.transitioningItems[0]?.inboxItemId,
        receipt.inboxItemId,
      );
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Queue Control 对缺失 Session 保持稳定应用错误', async () => {
  const root = await tempRoot();
  try {
    const harness = await createHarness(root);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      assert.throws(
        () => service.getSessionQueue('missing'),
        (error: unknown) =>
          error instanceof AgentApplicationError &&
          error.code === 'session_not_found',
      );
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Inbox cancel 的非字符串 reason 归一为稳定 invalid_input', async () => {
  const root = await tempRoot();
  try {
    const harness = await createHarness(root);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog,
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      await assert.rejects(
        () =>
          service.cancelInboxItem(
            harness.session.sessionId,
            'inbox-invalid-reason',
            42 as never,
          ),
        (error: unknown) =>
          error instanceof AgentApplicationError &&
          error.code === 'invalid_input',
      );
      await assert.rejects(
        () =>
          harness.inbox.cancelItem(
            harness.session.sessionId,
            'inbox-invalid-reason',
            { reason: 'bad' } as never,
          ),
        (error: unknown) =>
          error instanceof InboxError && error.code === 'invalid_input',
      );
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
