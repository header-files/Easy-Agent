import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { hasSteer } from '../src/index.ts';
import {
  WorkspaceAccessCoordinator,
  type RunAccessOptions,
} from '../src/runtime/workspace/index.ts';
import {
  PersistenceBridge,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';
import {
  completed,
  directory,
  interrupted,
  open,
  until,
  users,
  type Service,
} from './fixtures/phase-3.7.ts';

async function pending(service: Service, s: string) {
  await until(
    () => service.listPendingApprovals(s).length === 1,
    'missing pending approval',
  );
  return service.listPendingApprovals(s)[0]!;
}

test('A · Follow-up 从 FIFO 进入审批，取消后迟到批准无效，下一项只见已提交历史', async (t) => {
  const root = await directory(t);
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const {
    service: s,
    dispose,
    seen,
  } = await open(root, async (request) => {
    if (users(request).at(-1) === 'head') {
      start.resolve();
      await release.promise;
    }
  });
  const stop = s.subscribeApprovals(() => {});
  try {
    const { sessionId: id } = await s.createSession();
    const head = s.submit(id, 'head');
    await start.promise;
    const ids = [];
    for (const input of ['write:cancelled', 'second', 'third'])
      ids.push((await s.submitFollowUp(id, input)).inboxItemId);
    await until(
      () => s.getSessionQueue(id).queuedExecutions.length === 3,
      'FIFO admission',
    );
    assert.deepEqual(
      s.getSessionQueue(id).queuedExecutions.map((e) => e.sourceInboxItemId),
      ids,
    );
    release.resolve();
    await completed(head);
    const vote = await pending(s, id);
    assert.equal(
      s.getSessionQueue(id).runningExecution?.executionId,
      vote.executionId,
    );
    assert.equal(
      (await s.cancelExecution(id, vote.executionId)).status,
      'CANCEL_REQUESTED',
    );
    await assert.rejects(s.decideApproval(id, vote.id, 'approve'));
    await until(
      () => s.listSessionExecutions(id).at(-1)?.status === 'COMPLETED',
      'next Follow-ups',
    );
    assert.equal(s.getApproval(id, vote.id)?.status, 'CANCELLED');
    assert.deepEqual(
      s
        .listSessionExecutions(id)
        .slice(1)
        .map((e) => [e.sourceInboxItemId, e.status]),
      ids.map((source, i) => [source, i === 0 ? 'CANCELLED' : 'COMPLETED']),
    );
    assert.deepEqual(seen.map(users), [
      ['head'],
      ['head', 'write:cancelled'],
      ['head', 'second'],
      ['head', 'second', 'third'],
    ]);
    await assert.rejects(readFile(path.join(root, 'cancelled')), {
      code: 'ENOENT',
    });
  } finally {
    release.resolve();
    stop();
    await dispose();
  }
});

test('B · Steer 在 Tool 等待审批时到达，下一步复用调用 ID 仍需核准新参数', async (t) => {
  const root = await directory(t);
  const { service: s, seen, dispose } = await open(root);
  const stop = s.subscribeApprovals(() => {});
  try {
    assert.ok(hasSteer(s));
    const { sessionId: id } = await s.createSession();
    const run = s.submit(id, 'write:first');
    const old = await pending(s, id);
    const receipt = await s.submitSteer(id, run.executionId, 'write:next');
    assert.equal(s.getSteer(id, receipt.inboxItemId)?.status, 'PENDING');
    assert.equal(seen.length, 1);
    await s.decideApproval(id, old.id, 'approve');
    const next = await pending(s, id);
    assert.equal(await readFile(path.join(root, 'first'), 'utf8'), 'first');
    assert.equal(next.toolCallId, old.toolCallId);
    assert.notEqual(next.id, old.id);
    assert.notEqual(next.attemptId, old.attemptId);
    assert.notEqual(next.argumentsHash, old.argumentsHash);
    assert.equal(next.arguments.path, 'next');
    assert.equal(s.getSteer(id, receipt.inboxItemId)?.outcome, 'ACCEPTED');
    assert.deepEqual(users(seen[1]!), ['write:first', 'write:next']);
    await s.decideApproval(id, next.id, 'reject');
    await completed(run);
    assert.deepEqual(users(seen.at(-1)!), ['write:first', 'write:next']);
    await assert.rejects(readFile(path.join(root, 'next')), { code: 'ENOENT' });
  } finally {
    stop();
    await dispose();
  }
});

test('H · 父子同时等审批，批准后共享写锁，子分支看到实时目录', async (t) => {
  const root = await directory(t);
  const { service: s, dispose } = await open(root);
  const stop = s.subscribeApprovals(() => {});
  const release = Promise.withResolvers<void>();
  const original = WorkspaceAccessCoordinator.prototype.run;
  let hasAccess: (() => boolean) | undefined;
  let requests = 0;
  const entered: number[] = [];
  t.mock.method(WorkspaceAccessCoordinator.prototype, 'run', function <
    T,
  >(this: WorkspaceAccessCoordinator, options: RunAccessOptions<T>) {
    if (options.access !== 'write') return original.call(this, options);
    hasAccess = () => this.hasActiveAccess(options.workspaceId);
    const order = ++requests;
    return original.call(this, {
      ...options,
      task: async () => {
        entered.push(order);
        if (order === 1) await release.promise;
        return options.task();
      },
    });
  });
  try {
    const { sessionId: p } = await s.createSession();
    const e = await completed(s.submit(p, 'anchor'));
    const { sessionId: c } = await s.branchSession(p, e);
    const w = s.getSessionWorkspaceId(p)!;
    assert.equal(s.getSessionWorkspaceId(c), w);
    const parent = s.submit(p, 'write:parent');
    const child = s.submit(c, 'write:child');
    const [a, b] = await Promise.all([pending(s, p), pending(s, c)]);
    assert.equal(requests, 0);
    await s.decideApproval(p, a.id, 'approve');
    await until(() => entered.length === 1, 'first writer');
    await s.decideApproval(c, b.id, 'approve');
    await until(() => requests === 2, 'second writer waiting');
    assert.deepEqual(entered, [1]);
    assert.ok(hasAccess);
    assert.ok(hasAccess());
    release.resolve();
    await Promise.all([completed(parent), completed(child)]);
    assert.deepEqual(entered, [1, 2]);
    assert.equal(hasAccess(), false);
    for (const file of ['parent', 'child'])
      assert.equal(await readFile(path.join(root, file), 'utf8'), file);
  } finally {
    release.resolve();
    stop();
    await dispose();
  }
});

for (const advanced of [false, true]) {
  test(
    advanced
      ? 'J · 历史推进后旧恢复阻断且不自动分支'
      : 'G/I · 恢复占槽时提交 Follow-up，父恢复和新历史不进入子会话',
    async (t) => {
      const root = await directory(t);
      const first = await open(root);
      const { sessionId: p } = await first.service.createSession();
      const anchor = await completed(first.service.submit(p, 'anchor'));
      const { sessionId: c } = await first.service.branchSession(p, anchor);
      await first.dispose();
      await interrupted(root, p);
      const gate = Promise.withResolvers<void>();
      const {
        service: s,
        dispose,
        seen,
      } = await open(root, async (r) => {
        if (users(r).at(-1) === 'original') await gate.promise;
      });
      try {
        if (advanced) await completed(s.submit(p, 'later'));
        const handle = await s.recoverExecution(p, 'old');
        assert.equal(handle.status, 'CREATED');
        if (advanced) {
          const { recovery, execution } = await handle.completion;
          assert.equal(execution, undefined);
          assert.equal(recovery.state, 'BLOCKED');
          assert.equal(recovery.reason, 'SESSION_HISTORY_ADVANCED');
          assert.equal(s.listSessions().length, 2);
          assert.equal(s.listSessionBranches(p).length, 1);
          assert.deepEqual(seen.map(users), [['anchor', 'later']]);
          return;
        }
        assert.equal(
          s.getSessionQueue(p).runningExecution?.state,
          'RECOVERING',
        );
        const f = await s.submitFollowUp(p, 'new');
        const { execution, recovery } = await handle.completion;
        assert.equal(recovery.state, 'COMPLETED', recovery.reason ?? '');
        assert.equal(execution?.executionId, 'old');
        await until(
          () =>
            s.getSessionQueue(p).queuedExecutions[0]?.sourceInboxItemId ===
              f.inboxItemId && seen.length > 0,
          'queued behind recovery',
        );
        assert.deepEqual(seen.map(users), [['anchor', 'original']]);
        gate.resolve();
        await completed(execution!);
        await until(
          () =>
            s
              .listSessionExecutions(p)
              .find((e) => e.sourceInboxItemId === f.inboxItemId)?.status ===
            'COMPLETED',
          'follow-up completed',
        );
        assert.equal(s.listSessionExecutions(p).length, 3);
        await completed(s.submit(c, 'child'));
        assert.deepEqual(seen.slice(1).map(users), [
          ['anchor', 'original', 'new'],
          ['anchor', 'child'],
        ]);
        assert.equal(s.getExecution(c, 'old'), undefined);
      } finally {
        gate.resolve();
        await dispose();
      }
    },
  );
}

test('批准已提交但尚未获得写锁时标记 UNSAFE，工具不得派发', async (t) => {
  const root = await directory(t);
  const { service: s, dispose } = await open(root);
  const stop = s.subscribeApprovals(() => {});
  let blocked = false,
    invoked = false;
  const access = WorkspaceAccessCoordinator.prototype.run;
  t.mock.method(WorkspaceAccessCoordinator.prototype, 'run', function <
    T,
  >(this: WorkspaceAccessCoordinator, options: RunAccessOptions<T>) {
    if (options.access === 'write') {
      this.markUnsafe(options.workspaceId);
      blocked = true;
    }
    return access.call(this, options);
  });
  const append = PersistenceBridge.prototype.requireSessionEvents;
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    function (
      this: PersistenceBridge,
      id: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.type === 'tool/invocation')) invoked = true;
      return append.call(this, id, drafts);
    },
  );
  try {
    const { sessionId: id } = await s.createSession();
    const run = s.submit(id, 'write:unsafe');
    const a = await pending(s, id);
    await s.decideApproval(id, a.id, 'approve');
    await run.result;
    assert.ok(blocked);
    assert.equal(s.getApproval(id, a.id)?.status, 'APPROVED');
    assert.equal(s.getWorkspaceStatus(a.workspaceId!).safety, 'UNSAFE');
    assert.equal(invoked, false);
    await assert.rejects(readFile(path.join(root, 'unsafe')), {
      code: 'ENOENT',
    });
  } finally {
    stop();
    await dispose();
  }
});
