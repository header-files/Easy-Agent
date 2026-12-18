import type { ApprovalRequest } from '../src/runtime/approval/index.ts';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { hasSteer } from '../src/index.ts';
import { projectInbox } from '../src/agent/inbox/index.ts';
import { DefaultToolRegistry } from '../src/runtime/tool/index.ts';
import {
  openPersistenceRuntime,
  resolveLayout,
  sessionEventsPath,
  sessionInboxPath,
} from '../src/runtime/persistence/index.ts';
import {
  completed,
  directory,
  interrupted,
  open,
  until,
  users,
} from './fixtures/phase-3.7.ts';

async function projections(root: string) {
  const runtime = await openPersistenceRuntime(root);
  try {
    const p = runtime.projections;
    for (const e of p.executions.values())
      assert.equal(e.activeRecoveryId, undefined);
    return structuredClone({
      sessions: p.sessions,
      messages: p.messagesBySession,
      executions: p.executions,
      approvals: p.approvalById,
      recoveries: p.recoveries,
      steers: p.steerResultsByInboxItem,
      inbox: new Map(
        [...p.inboxRecordsBySession].map(([id, log]) => [
          id,
          projectInbox(log),
        ]),
      ),
      sources: p.executionByInboxItem,
    });
  } finally {
    await runtime.dispose();
  }
}

test('多级分支、审批与恢复共存，截断尾修复和两次冷启动保留全部已提交前缀', async (t) => {
  const root = await directory(t);
  const app = await open(root);
  const s = app.service;
  const { sessionId: p } = await s.createSession();
  const stop = s.subscribeApprovals(() => {});
  let child: string,
    grandchild: string,
    anchor: string,
    approval: string,
    source: string;
  try {
    await completed(s.submit(p, 'E1'));
    source = (await s.submitFollowUp(p, 'write:note')).inboxItemId;
    await until(() => s.listPendingApprovals(p).length === 1, 'approval');
    const a: ApprovalRequest = s.listPendingApprovals(p)[0]!;
    approval = a.id;
    anchor = a.executionId;
    await s.decideApproval(p, approval, 'approve');
    await until(
      () => s.getExecution(p, anchor)?.status === 'COMPLETED',
      'anchor',
    );
    await completed(s.submit(p, 'E3'));
    child = (await s.branchSession(p, anchor)).sessionId;
    const local = await completed(s.submit(child, 'branch'));
    grandchild = (await s.branchSession(child, local)).sessionId;
    await completed(s.submit(p, 'E4'));
  } finally {
    stop();
    await app.dispose();
  }
  await interrupted(root, p);
  const next = await open(root);
  try {
    const handle = await next.service.recoverExecution(p, 'old');
    assert.equal(handle.status, 'CREATED');
    const { execution } = await handle.completion;
    await completed(execution!);
    assert.deepEqual(users(next.seen[0]!), [
      'E1',
      'write:note',
      'E3',
      'E4',
      'original',
    ]);
  } finally {
    await next.dispose();
  }
  const expected = await projections(root);
  assert.equal(expected.approvals.get(approval)?.status, 'APPROVED');
  assert.equal(expected.approvals.size, 1);
  assert.deepEqual(
    [...expected.recoveries.values()].map((r) => r.state),
    ['COMPLETED'],
  );
  assert.equal(expected.inbox.get(p)?.get(source)?.status, 'CONSUMED');
  assert.equal(expected.sources.get(source), anchor);
  assert.equal(
    expected.sessions.get(child)?.origin?.anchorContextCommitId,
    expected.executions.get(anchor)?.contextCommit?.id,
  );
  const layout = resolveLayout(root);
  const files = [
    layout.journalFile,
    sessionInboxPath(layout, p),
    ...[p, child, grandchild].map((id) => sessionEventsPath(layout, id)),
  ];
  const logs = await Promise.all(
    files.map(async (file) => ({ file, bytes: await readFile(file) })),
  );
  for (const file of files) await appendFile(file, '{"interrupted":');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await projections(root), expected);
    for (const { file, bytes } of logs)
      assert.deepEqual(await readFile(file), bytes);
  }
  // Local workspace is live even when the immutable branch history predates a file change.
  await appendFile(path.join(root, 'note'), '-later');
  const last = await open(root);
  try {
    const api = last.service;
    assert.equal(last.seen.length, 0);
    assert.equal(api.listPendingApprovals().length, 0);
    assert.deepEqual(
      api.getSessionLineage(grandchild).map((x) => x.sessionId),
      [p, child, grandchild],
    );
    assert.equal(
      api.getSessionWorkspaceId(grandchild),
      api.getSessionWorkspaceId(p),
    );
    const workspace = api.getWorkspaceStatus(
      api.getSessionWorkspaceId(grandchild)!,
    );
    assert.equal(
      await readFile(path.join(workspace.rootPath, 'note'), 'utf8'),
      'note-later',
    );
    await completed(api.submit(grandchild, 'resume'));
    assert.deepEqual(last.seen.map(users), [
      ['E1', 'write:note', 'branch', 'resume'],
    ]);
    assert.equal(
      last.seen[0]!.messages.filter((m) => m.role === 'tool').length,
      1,
    );
    await completed(api.submit(p, 'parent'));
    assert.deepEqual(users(last.seen[1]!), [
      'E1',
      'write:note',
      'E3',
      'E4',
      'original',
      'parent',
    ]);
  } finally {
    await last.dispose();
  }
  for (const { file, bytes } of logs)
    assert.deepEqual((await readFile(file)).subarray(0, bytes.length), bytes);
});

test('稳定性 · 并发会话、多次 Steer、连续查询与审批，重启后释放租约和监听', async (t) => {
  const root = await directory(t);
  const start = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const registry = DefaultToolRegistry.prototype;
  const acquire = registry.acquireBindings;
  const leases = new Set<ReturnType<typeof acquire>>();
  t.mock.method(
    registry,
    'acquireBindings',
    function (this: DefaultToolRegistry) {
      const lease = acquire.call(this);
      leases.add(lease);
      const release = lease.release.bind(lease);
      lease.release = async () => {
        await release();
        leases.delete(lease);
      };
      return lease;
    },
  );
  let concurrent = 0;
  const app = await open(root, async (request) => {
    if (request.messages.length === 1) {
      if (++concurrent === 3) start.resolve();
      await gate.promise;
    }
  });
  const s = app.service;
  const sessions = (
    await Promise.all(Array.from({ length: 3 }, () => s.createSession()))
  ).map((x) => x.sessionId);
  const p = sessions[0]!;
  let stale = 0;
  let notices = 0;
  const stop = s.subscribeApprovals((a) => {
    if (a.status === 'PENDING') notices++;
  });
  const follow = [];
  try {
    assert.ok(hasSteer(s));
    const runs = sessions.map((id) => s.submit(id, 'head'));
    await start.promise;
    assert.equal(leases.size, 3);
    const controls = ['alpha', 'beta', 'gamma'];
    for (const control of controls)
      await s.submitSteer(p, runs[0]!.executionId, control);
    for (let i = 0; i < 6; i++) {
      s.subscribeApprovals(() => stale++)();
      follow.push(
        (await s.submitFollowUp(p, i % 2 === 0 ? 'write:f' + i : 'text' + i))
          .inboxItemId,
      );
      for (let j = 0; j < 10; j++) {
        const q = s.getSessionQueue(p);
        assert.equal(q.runningExecution?.executionId, runs[0]!.executionId);
        assert.equal(q.steers?.length, 3);
        assert.equal(
          q.queuedExecutions.length +
            q.claimedFollowUps.length +
            q.pendingFollowUps.length +
            q.transitioningItems.length,
          i + 1,
        );
      }
    }
    gate.resolve();
    await Promise.all(runs.map(completed));
    for (let i = 0; i < 3; i++) {
      await until(() => s.listPendingApprovals(p).length === 1, 'review ' + i);
      const a: ApprovalRequest = s.listPendingApprovals(p)[0]!;
      assert.equal(a.arguments.path, 'f' + i * 2);
      await s.decideApproval(p, a.id, 'approve');
    }
    await until(
      () =>
        s.listSessionExecutions(p).length === 7 &&
        s.getSessionQueue(p).runningExecution === undefined &&
        leases.size === 0,
      'all work completed',
    );
    assert.equal(stale, 0);
    assert.equal(notices, 3);
    assert.equal(s.listPendingApprovals().length, 0);
    assert.deepEqual(
      s
        .listSessionExecutions(p)
        .slice(1)
        .map((e) => e.sourceInboxItemId),
      follow,
    );
    assert.deepEqual(
      s.getSessionQueue(p).steers?.map((x) => x.outcome),
      controls.map(() => 'ACCEPTED'),
    );
    assert.deepEqual(users(app.seen.at(-1)!), [
      'head',
      ...controls,
      'write:f0',
      'text1',
      'write:f2',
      'text3',
      'write:f4',
      'text5',
    ]);
  } finally {
    gate.resolve();
    stop();
    await app.dispose();
  }
  assert.ok(app.signals.size >= 3);
  for (const signal of app.signals)
    assert.deepEqual(getEventListeners(signal, 'abort'), []);
  const state = await projections(root);
  const items = [...state.inbox.get(p)!.values()];
  assert.equal(items.length, 9);
  assert.ok(items.every((x) => x.status === 'CONSUMED' && !x.lease));
  assert.equal(state.steers.size, 3);
  const last = await open(root);
  try {
    assert.equal(last.service.listPendingApprovals().length, 0);
    assert.equal(last.seen.length, 0);
    await Promise.all(
      sessions.map((id) => completed(last.service.submit(id, 'again'))),
    );
    assert.equal(last.seen.length, 3);
  } finally {
    await last.dispose();
  }
  assert.equal(leases.size, 0);
});
