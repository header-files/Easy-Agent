import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DefaultAgentManager,
  DefaultExecutionEngine,
  FollowUpConsumer,
  InboxError,
  InboxService,
  createLogger,
  projectInbox,
  type AgentLoop,
  type AgentLoopContext,
  type FollowUpExecutionSnapshot,
  type FollowUpScheduler,
} from '../src/index.ts';
import type { DefaultSessionAgent } from '../src/agent/default-session-agent.ts';
import {
  DefaultAgentApplicationService,
  AgentApplicationError,
} from '../src/application/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  PersistenceError,
  type InboxRecordDraft,
  type InboxRecordEnvelope,
  type PersistenceRuntime,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';

const logger = createLogger({ destination: { write() {} } });

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ea-p31-'));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class GatedPersistenceBridge extends PersistenceBridge {
  readonly entered = deferred();
  readonly release = deferred();
  blockInboxCreate = false;
  blockAtomicConsume = false;

  override async requireInboxRecords(
    sessionId: string,
    drafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    if (
      this.blockInboxCreate &&
      drafts.some((draft) => draft.type === 'CREATED')
    ) {
      this.blockInboxCreate = false;
      this.entered.resolve();
      await this.release.promise;
    }
    return super.requireInboxRecords(sessionId, drafts);
  }

  override async requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    if (this.blockAtomicConsume) {
      this.blockAtomicConsume = false;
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

class CreatedBarrierBridge extends PersistenceBridge {
  readonly bothEntered = deferred();
  readonly release = deferred();
  private arrivals = 0;

  override async requireInboxRecords(
    sessionId: string,
    drafts: readonly InboxRecordDraft[],
  ): Promise<string> {
    if (drafts.some((draft) => draft.type === 'CREATED')) {
      this.arrivals += 1;
      if (this.arrivals === 2) this.bothEntered.resolve();
      await this.release.promise;
    }
    return super.requireInboxRecords(sessionId, drafts);
  }
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for state.');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function historyLoop(seen: AgentLoopContext[] = []): AgentLoop {
  return {
    async *run(context) {
      seen.push(context);
      yield { type: 'loop_start' };
      yield {
        type: 'loop_end',
        result: {
          status: 'completed',
          output: context.input.content,
          updatedContext: {
            messages: [
              ...context.context.messages,
              { role: 'user', content: context.input.content },
              { role: 'assistant', content: `answer:${context.input.content}` },
            ],
          },
        },
      };
    },
  };
}

async function createHarness(
  root: string,
  loop: AgentLoop = historyLoop(),
  executionIdFactory?: () => string,
) {
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  const manager = new DefaultAgentManager(
    new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
    loop,
    {
      logger,
      persistence,
      ...(executionIdFactory === undefined ? {} : { executionIdFactory }),
    },
  );
  const session = manager.createSession() as DefaultSessionAgent;
  await session.ensureCreated();
  const inbox = new InboxService(persistence, manager);
  return { runtime, persistence, manager, session, inbox };
}

function restoreManager(
  persistence: PersistenceBridge,
  loop: AgentLoop = historyLoop(),
) {
  const manager = new DefaultAgentManager(
    new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
    loop,
    { logger, persistence },
  );
  for (const session of persistence.projections.sessions.values()) {
    if (session.removed) continue;
    manager.restoreSession({
      projection: session,
      messages:
        persistence.projections.messagesBySession.get(session.sessionId) ?? [],
    });
  }
  return manager;
}

function inboxFact(
  sequence: number,
  type: InboxRecordEnvelope['type'],
  payload: unknown,
): InboxRecordEnvelope {
  return {
    id: `r-${sequence}`,
    sessionId: 's-projection',
    inboxItemId: 'i-projection',
    sequence,
    transactionId: `t-${sequence}`,
    type,
    payload,
    timestamp: new Date(sequence * 1_000).toISOString(),
    schemaVersion: 1,
  };
}

test('Inbox Projection 重放 CREATED/CLAIM/RENEW/RELEASE/CONSUMED 且业务状态仅三种', () => {
  const records = [
    inboxFact(1, 'CREATED', {
      type: 'FOLLOW_UP',
      content: 'next',
      config: {},
    }),
    inboxFact(2, 'CLAIMED', {
      leaseId: 'l-1',
      ownerId: 'o-1',
      expiresAt: new Date(10_000).toISOString(),
    }),
    inboxFact(3, 'LEASE_RENEWED', {
      leaseId: 'l-1',
      ownerId: 'o-1',
      expiresAt: new Date(20_000).toISOString(),
    }),
    inboxFact(4, 'RELEASED', { leaseId: 'l-1', ownerId: 'o-1' }),
    inboxFact(5, 'CLAIMED', {
      leaseId: 'l-2',
      ownerId: 'o-2',
      expiresAt: new Date(30_000).toISOString(),
    }),
    inboxFact(6, 'CONSUMED', {
      leaseId: 'l-2',
      ownerId: 'o-2',
      executionId: 'e-1',
    }),
  ];
  const item = projectInbox(records).get('i-projection');
  assert.equal(item?.status, 'CONSUMED');
  assert.equal(item?.executionId, 'e-1');
  assert.equal(item?.lease, undefined);
  assert.deepEqual(
    new Set(['PENDING', 'CLAIMED', 'CONSUMED']),
    new Set(['PENDING', 'CLAIMED', item?.status]),
  );
});

test('Claim Lease 支持续租、释放与过期后重新 Claim，且不增加 EXPIRED 状态', async () => {
  const root = await tempRoot();
  let now = 1_000;
  try {
    const harness = await createHarness(root);
    const inbox = new InboxService(harness.persistence, harness.manager, {
      now: () => now,
      leaseIdFactory: (() => {
        let id = 0;
        return () => `lease-${++id}`;
      })(),
    });
    try {
      const receipt = await inbox.submitFollowUp(
        harness.session.sessionId,
        'follow',
      );
      const first = await inbox.claimNext(receipt.sessionId, 'owner-a', 100);
      assert.equal(first?.status, 'CLAIMED');
      now = 1_050;
      const renewed = await inbox.renewClaim(
        receipt.sessionId,
        receipt.inboxItemId,
        first!.lease.leaseId,
        'owner-a',
        100,
      );
      assert.ok(Date.parse(renewed.lease.expiresAt) > 1_100);
      assert.equal(
        await inbox.releaseClaim(
          receipt.sessionId,
          receipt.inboxItemId,
          renewed.lease.leaseId,
          'owner-a',
        ),
        true,
      );
      const second = await inbox.claimNext(receipt.sessionId, 'owner-b', 100);
      now = Date.parse(second!.lease.expiresAt);
      assert.equal(inbox.list(receipt.sessionId)[0]?.status, 'PENDING');
      const reclaimed = await inbox.claimNext(
        receipt.sessionId,
        'owner-c',
        100,
      );
      assert.notEqual(reclaimed?.lease.leaseId, second?.lease.leaseId);
      assert.equal(reclaimed?.lease.ownerId, 'owner-c');
    } finally {
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('原子消费固化 sourceInboxItemId，重复 Consume 返回同一 Execution', async () => {
  const root = await tempRoot();
  const seen: AgentLoopContext[] = [];
  try {
    const harness = await createHarness(
      root,
      historyLoop(seen),
      () => 'execution-follow-up',
    );
    try {
      const receipt = await harness.inbox.submitFollowUp(
        harness.session.sessionId,
        'atomic',
      );
      const claim = await harness.inbox.claimNext(
        receipt.sessionId,
        'owner',
        30_000,
      );
      const consumed = await harness.inbox.consumeClaim(
        receipt.sessionId,
        receipt.inboxItemId,
        claim!.lease.leaseId,
        'owner',
      );
      assert.equal((await consumed.execution!.result).status, 'COMPLETED');
      const repeated = await harness.inbox.consumeClaim(
        receipt.sessionId,
        receipt.inboxItemId,
        claim!.lease.leaseId,
        'owner',
      );
      assert.equal(repeated.executionId, consumed.executionId);
      assert.equal(repeated.execution, undefined);
      assert.equal(
        harness.persistence.projections.executionByInboxItem.get(
          receipt.inboxItemId,
        ),
        consumed.executionId,
      );
      assert.equal(
        [...harness.persistence.projections.executions.values()].filter(
          (item) => item.sourceInboxItemId === receipt.inboxItemId,
        ).length,
        1,
      );
      assert.equal(seen[0]?.metadata?.sourceInboxItemId, receipt.inboxItemId);
    } finally {
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('并发重复 Consume 在 PREPARED 前按 sourceInboxItemId 收敛为同一 Execution', async () => {
  const root = await tempRoot();
  let executionSequence = 0;
  try {
    const harness = await createHarness(
      root,
      historyLoop(),
      () => `execution-race-${++executionSequence}`,
    );
    const competingInbox = new InboxService(
      harness.persistence,
      harness.manager,
    );
    try {
      const receipt = await harness.inbox.submitFollowUp(
        harness.session.sessionId,
        'atomic-race',
      );
      const claim = await harness.inbox.claimNext(
        receipt.sessionId,
        'shared-owner',
        30_000,
      );
      const results = await Promise.all([
        harness.inbox.consumeClaim(
          receipt.sessionId,
          receipt.inboxItemId,
          claim!.lease.leaseId,
          'shared-owner',
        ),
        competingInbox.consumeClaim(
          receipt.sessionId,
          receipt.inboxItemId,
          claim!.lease.leaseId,
          'shared-owner',
        ),
      ]);
      assert.equal(results[0]?.executionId, results[1]?.executionId);
      assert.equal(
        results.filter((item) => item.execution !== undefined).length,
        1,
      );
      await results.find((item) => item.execution)?.execution?.result;
      assert.equal(
        [...harness.persistence.projections.executions.values()].filter(
          (item) => item.sourceInboxItemId === receipt.inboxItemId,
        ).length,
        1,
      );
    } finally {
      competingInbox.close();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('同 Session 运行中 Follow-up 严格 FIFO，启动时读取最新已提交 Context', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const seen: AgentLoopContext[] = [];
  const loop: AgentLoop = {
    async *run(context) {
      seen.push(context);
      yield { type: 'loop_start' };
      if (context.input.content === 'E1') {
        entered.resolve();
        await release.promise;
      }
      yield {
        type: 'loop_end',
        result: {
          status: 'completed',
          output: context.input.content,
          updatedContext: {
            messages: [
              ...context.context.messages,
              { role: 'user', content: context.input.content },
              { role: 'assistant', content: `answer:${context.input.content}` },
            ],
          },
        },
      };
    },
  };
  try {
    const harness = await createHarness(root, loop);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    try {
      const first = harness.session.submit('E1');
      await entered.promise;
      const f1 = await consumer.submitFollowUp(harness.session.sessionId, 'F1');
      const f2 = await consumer.submitFollowUp(harness.session.sessionId, 'F2');
      await consumer.flushConsumption();
      assert.equal(harness.manager.listSessions()[0]?.queuedCount, 2);
      release.resolve();
      assert.equal((await first.result).status, 'COMPLETED');
      await waitFor(
        () =>
          [...harness.persistence.projections.executions.values()].filter(
            (item) => item.status === 'COMPLETED',
          ).length === 3,
      );
      assert.deepEqual(
        seen.map((item) => item.input.content),
        ['E1', 'F1', 'F2'],
      );
      assert.deepEqual(
        seen.map((item) => item.context.messages.length),
        [0, 2, 4],
      );
      assert.equal(seen[1]?.metadata?.sourceInboxItemId, f1.inboxItemId);
      assert.equal(seen[2]?.metadata?.sourceInboxItemId, f2.inboxItemId);
    } finally {
      release.resolve();
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('不同 Session 的 Follow-up Consumer 与现有 Scheduler 可并发推进', async () => {
  const root = await tempRoot();
  const bothEntered = deferred();
  const release = deferred();
  const entered = new Set<string>();
  const loop: AgentLoop = {
    async *run(context) {
      entered.add(context.metadata?.sessionId ?? '');
      if (entered.size === 2) bothEntered.resolve();
      yield { type: 'loop_start' };
      await release.promise;
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: context.input.content },
      };
    },
  };
  try {
    const harness = await createHarness(root, loop);
    const second = harness.manager.createSession() as DefaultSessionAgent;
    await second.ensureCreated();
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    try {
      await Promise.all([
        consumer.submitFollowUp(harness.session.sessionId, 'A'),
        consumer.submitFollowUp(second.sessionId, 'B'),
      ]);
      await bothEntered.promise;
      assert.deepEqual(
        new Set([harness.session.sessionId, second.sessionId]),
        entered,
      );
    } finally {
      release.resolve();
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('不同 Session 并发 CREATED 的重复 inboxItemId 在 PREPARED 前全局拒绝', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new CreatedBarrierBridge(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      historyLoop(),
      { logger, persistence },
    );
    const firstSession = manager.createSession() as DefaultSessionAgent;
    const secondSession = manager.createSession() as DefaultSessionAgent;
    await Promise.all([
      firstSession.ensureCreated(),
      secondSession.ensureCreated(),
    ]);
    const firstInbox = new InboxService(persistence, manager, {
      inboxItemIdFactory: () => 'duplicate-global-inbox-id',
    });
    const secondInbox = new InboxService(persistence, manager, {
      inboxItemIdFactory: () => 'duplicate-global-inbox-id',
    });
    try {
      const submissions = [
        firstInbox.submitFollowUp(firstSession.sessionId, 'first'),
        secondInbox.submitFollowUp(secondSession.sessionId, 'second'),
      ];
      await persistence.bothEntered.promise;
      persistence.release.resolve();
      const outcomes = await Promise.allSettled(submissions);
      assert.equal(
        outcomes.filter((outcome) => outcome.status === 'fulfilled').length,
        1,
      );
      assert.equal(
        outcomes.filter((outcome) => outcome.status === 'rejected').length,
        1,
      );
      assert.equal(
        [...persistence.projections.inboxRecordsBySession.values()]
          .flat()
          .filter(
            (record) =>
              record.type === 'CREATED' &&
              record.inboxItemId === 'duplicate-global-inbox-id',
          ).length,
        1,
      );
    } finally {
      persistence.release.resolve();
      firstInbox.close();
      secondInbox.close();
      await runtime.dispose();
    }

    const reopened = await openPersistenceRuntime(root);
    try {
      const reopenedPersistence = new PersistenceBridge(reopened);
      const reopenedManager = restoreManager(reopenedPersistence);
      assert.doesNotThrow(
        () => new InboxService(reopenedPersistence, reopenedManager),
      );
      const thirdSession =
        reopenedManager.createSession() as DefaultSessionAgent;
      await thirdSession.ensureCreated();
      await assert.rejects(
        () =>
          reopenedPersistence.requireInboxRecords(thirdSession.sessionId, [
            {
              inboxItemId: 'duplicate-global-inbox-id',
              type: 'CREATED',
              payload: { type: 'FOLLOW_UP', content: 'third', config: {} },
            },
          ]),
        (error: unknown) =>
          error instanceof PersistenceError && error.code === 'conflict',
      );
    } finally {
      await reopened.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PREPARED 前失败不创建 Execution，Item 可释放后重试', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    await persistence.requireSessionEvents('s-before-prepared', [
      { type: 'session/created', payload: { context: { messages: [] } } },
    ]);
    const snapshot: FollowUpExecutionSnapshot = { input: 'x', config: {} };
    const scheduler: FollowUpScheduler = {
      captureFollowUp: () => snapshot,
      allocateFollowUpExecutionId() {
        throw new Error('injected before PREPARED');
      },
      enqueueFollowUpExecution() {
        throw new Error('unreachable');
      },
      cancelFollowUpExecution: () => false,
    };
    const inbox = new InboxService(persistence, scheduler, {
      inboxItemIdFactory: () => 'i-before-prepared',
      leaseIdFactory: () => 'l-before-prepared',
    });
    try {
      const receipt = await inbox.submitFollowUp('s-before-prepared', 'x');
      const claim = await inbox.claimNext(receipt.sessionId, 'owner', 30_000);
      await assert.rejects(
        () =>
          inbox.consumeClaim(
            receipt.sessionId,
            receipt.inboxItemId,
            claim!.lease.leaseId,
            'owner',
          ),
        (error: unknown) =>
          error instanceof InboxError && error.code === 'invalid_input',
      );
      assert.equal(persistence.projections.executionByInboxItem.size, 0);
      assert.equal(inbox.list(receipt.sessionId)[0]?.status, 'CLAIMED');
      assert.equal(
        await inbox.releaseClaim(
          receipt.sessionId,
          receipt.inboxItemId,
          claim!.lease.leaseId,
          'owner',
        ),
        true,
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function seedClaimedItem(root: string) {
  const harness = await createHarness(root);
  const receipt = await harness.inbox.submitFollowUp(
    harness.session.sessionId,
    'crash-window',
  );
  const claim = await harness.inbox.claimNext(
    receipt.sessionId,
    'crash-owner',
    30_000,
  );
  return { ...harness, receipt, claim: claim! };
}

function atomicExecutionDrafts(
  sessionId: string,
  inboxItemId: string,
  leaseId: string,
  executionId: string,
) {
  return {
    session: [
      {
        type: 'user/message',
        payload: { content: 'crash-window' },
        executionId,
      },
      {
        type: 'execution/created',
        payload: {
          executionId,
          input: 'crash-window',
          sourceInboxItemId: inboxItemId,
        },
        executionId,
      },
    ],
    inbox: [
      {
        inboxItemId,
        type: 'CONSUMED' as const,
        payload: { leaseId, ownerId: 'crash-owner', executionId },
      },
    ],
    sessionId,
  };
}

async function assertRecoveredAtomic(
  runtime: PersistenceRuntime,
  inboxItemId: string,
  executionId: string,
) {
  assert.equal(
    runtime.projections.executionByInboxItem.get(inboxItemId),
    executionId,
  );
  assert.equal(
    [...runtime.projections.executions.values()].filter(
      (item) => item.sourceInboxItemId === inboxItemId,
    ).length,
    1,
  );
  const records = [
    ...runtime.projections.inboxRecordsBySession.values(),
  ].flat();
  assert.equal(projectInbox(records).get(inboxItemId)?.status, 'CONSUMED');
}

test('PREPARED 后 / COMMITTED 前崩溃由 Roll Forward 原子补齐且不重复', async () => {
  const root = await tempRoot();
  try {
    const seeded = await seedClaimedItem(root);
    const drafts = atomicExecutionDrafts(
      seeded.receipt.sessionId,
      seeded.receipt.inboxItemId,
      seeded.claim.lease.leaseId,
      'execution-roll-forward',
    );
    const outcome = await seeded.runtime.commitSessionEventsAndInbox(
      drafts.sessionId,
      drafts.session,
      drafts.inbox,
      { failBeforeSyncIfPathIncludes: 'inbox.jsonl' },
    );
    assert.equal(outcome.status, 'commit_uncertain');
    await seeded.runtime.dispose();

    const recovered = await openPersistenceRuntime(root);
    try {
      await assertRecoveredAtomic(
        recovered,
        seeded.receipt.inboxItemId,
        'execution-roll-forward',
      );
    } finally {
      await recovered.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('COMMITTED 后、Scheduler 入队前崩溃恢复为一个 CONSUMED/Execution，不自动执行恢复', async () => {
  const root = await tempRoot();
  try {
    const seeded = await seedClaimedItem(root);
    const drafts = atomicExecutionDrafts(
      seeded.receipt.sessionId,
      seeded.receipt.inboxItemId,
      seeded.claim.lease.leaseId,
      'execution-committed',
    );
    const outcome = await seeded.runtime.commitSessionEventsAndInbox(
      drafts.sessionId,
      drafts.session,
      drafts.inbox,
    );
    assert.equal(outcome.status, 'committed');
    await seeded.runtime.dispose();

    const recovered = await openPersistenceRuntime(root);
    try {
      await assertRecoveredAtomic(
        recovered,
        seeded.receipt.inboxItemId,
        'execution-committed',
      );
      assert.equal(
        recovered.projections.executions.get('execution-committed')?.status,
        'INTERRUPTED',
      );
    } finally {
      await recovered.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重启恢复 PENDING，并在 Lease 到期前阻止、到期后允许重新 Claim', async () => {
  const root = await tempRoot();
  let now = 1_000;
  let sessionId: string;
  let pendingId: string;
  let claimedId: string;
  try {
    const first = await createHarness(root);
    const inbox = new InboxService(first.persistence, first.manager, {
      now: () => now,
      leaseIdFactory: () => 'old-lease',
    });
    sessionId = first.session.sessionId;
    pendingId = (await inbox.submitFollowUp(sessionId, 'pending')).inboxItemId;
    claimedId = (await inbox.submitFollowUp(sessionId, 'claimed')).inboxItemId;
    const firstClaim = await inbox.claimNext(sessionId, 'old-owner', 100);
    assert.equal(firstClaim?.inboxItemId, pendingId);
    const consumed = await inbox.consumeClaim(
      sessionId,
      pendingId,
      firstClaim!.lease.leaseId,
      'old-owner',
    );
    await consumed.execution!.result;
    const secondClaim = await inbox.claimNext(sessionId, 'old-owner', 100);
    assert.equal(secondClaim?.inboxItemId, claimedId);
    await first.runtime.dispose();

    const reopened = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(reopened);
    const manager = restoreManager(persistence);
    const restoredInbox = new InboxService(persistence, manager, {
      now: () => now,
      leaseIdFactory: () => 'new-lease',
    });
    try {
      assert.equal(restoredInbox.list(sessionId)[0]?.status, 'CONSUMED');
      assert.equal(
        await restoredInbox.claimNext(sessionId, 'new-owner', 100),
        undefined,
      );
      now = 1_101;
      const reclaimed = await restoredInbox.claimNext(
        sessionId,
        'new-owner',
        100,
      );
      assert.equal(reclaimed?.inboxItemId, claimedId);
      assert.equal(reclaimed?.lease.ownerId, 'new-owner');
    } finally {
      await reopened.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重启恢复 PENDING Follow-up 并交给现有 Session Scheduler', async () => {
  const root = await tempRoot();
  const seen: AgentLoopContext[] = [];
  try {
    const first = await createHarness(root);
    const receipt = await first.inbox.submitFollowUp(
      first.session.sessionId,
      'restart-pending',
    );
    await first.runtime.dispose();

    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const manager = restoreManager(persistence, historyLoop(seen));
    const inbox = new InboxService(persistence, manager);
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    try {
      consumer.start();
      await waitFor(
        () =>
          persistence.projections.executionByInboxItem.has(
            receipt.inboxItemId,
          ) && seen.length === 1,
      );
      await waitFor(
        () =>
          persistence.projections.executions.get(
            persistence.projections.executionByInboxItem.get(
              receipt.inboxItemId,
            )!,
          )?.status === 'COMPLETED',
      );
      assert.equal(seen[0]?.input.content, 'restart-pending');
      assert.equal(seen[0]?.metadata?.sourceInboxItemId, receipt.inboxItemId);
    } finally {
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Application submitFollowUp 校验 Session，并返回持久化 Inbox 身份', async () => {
  const root = await tempRoot();
  try {
    const harness = await createHarness(root);
    const consumer = new FollowUpConsumer(harness.inbox, harness.manager, {
      logger,
    });
    const service = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog: { has: () => true, list: () => [] },
      persistence: harness.persistence,
      followUp: consumer,
    });
    try {
      await assert.rejects(
        () => service.submitFollowUp('missing', 'x'),
        (error: unknown) =>
          error instanceof AgentApplicationError &&
          error.code === 'session_not_found',
      );
      const receipt = await service.submitFollowUp(
        harness.session.sessionId,
        'from-application',
      );
      assert.equal(receipt.sessionId, harness.session.sessionId);
      assert.ok(receipt.inboxItemId.length > 0);
      await consumer.flushConsumption();
      assert.equal(
        harness.persistence.projections.executionByInboxItem.has(
          receipt.inboxItemId,
        ),
        true,
      );
    } finally {
      await consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Follow-up CREATED 提交与 Session 删除共享生命周期锁，不会接受后永久搁置', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new GatedPersistenceBridge(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      historyLoop(),
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager);
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    const service = new DefaultAgentApplicationService(manager, {
      modelCatalog: { has: () => true, list: () => [] },
      persistence,
      followUp: consumer,
    });
    try {
      persistence.blockInboxCreate = true;
      const submitted = service.submitFollowUp(
        session.sessionId,
        'race-delete',
      );
      await persistence.entered.promise;
      let deleteSettled = false;
      const deleted = service.deleteSession(session.sessionId).finally(() => {
        deleteSettled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(deleteSettled, false);

      persistence.release.resolve();
      const receipt = await submitted;
      assert.equal(await deleted, false);
      assert.equal(manager.getSession(session.sessionId), session);
      await consumer.flushConsumption();
      await waitFor(
        () =>
          persistence.projections.executions.get(
            persistence.projections.executionByInboxItem.get(
              receipt.inboxItemId,
            ) ?? '',
          )?.status === 'COMPLETED',
      );
    } finally {
      persistence.release.resolve();
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Lease 到期重领与在途 Consume 共享校验提交临界区，不产生 CONSUMED 后 CLAIMED', async () => {
  const root = await tempRoot();
  let now = 1_000;
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new GatedPersistenceBridge(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      historyLoop(),
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const first = new InboxService(persistence, manager, {
      now: () => now,
      leaseIdFactory: () => 'lease-old',
    });
    const second = new InboxService(persistence, manager, {
      now: () => now,
      leaseIdFactory: () => 'lease-new',
    });
    try {
      const receipt = await first.submitFollowUp(
        session.sessionId,
        'lease-race',
      );
      const claim = await first.claimNext(session.sessionId, 'owner-old', 100);
      persistence.blockAtomicConsume = true;
      const consuming = first.consumeClaim(
        session.sessionId,
        receipt.inboxItemId,
        claim!.lease.leaseId,
        'owner-old',
      );
      await persistence.entered.promise;
      now = 1_101;
      let reclaimSettled = false;
      const reclaiming = second
        .claimNext(session.sessionId, 'owner-new', 100)
        .finally(() => {
          reclaimSettled = true;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(reclaimSettled, false);

      persistence.release.resolve();
      const consumed = await consuming;
      assert.equal(await reclaiming, undefined);
      assert.equal((await consumed.execution!.result).status, 'COMPLETED');
      const records =
        persistence.projections.inboxRecordsBySession.get(session.sessionId) ??
        [];
      assert.equal(
        projectInbox(records).get(receipt.inboxItemId)?.status,
        'CONSUMED',
      );
      assert.equal(
        records.findLast((record) => record.inboxItemId === receipt.inboxItemId)
          ?.type,
        'CONSUMED',
      );
    } finally {
      persistence.release.resolve();
      first.close();
      second.close();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
