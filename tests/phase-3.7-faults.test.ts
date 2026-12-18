import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { hasSteer } from '../src/index.ts';
import {
  resolveLayout,
  TransactionJournal,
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
} from './fixtures/phase-3.7.ts';

async function journal(root: string) {
  return (await new TransactionJournal(resolveLayout(root)).readAll()).records;
}
async function crash(
  t: TestContext,
  scenario: string,
  event: string,
  boundary: string,
) {
  const root = await directory(t);
  const first = await open(root);
  const { sessionId: id } = await first.service.createSession();
  await first.dispose();
  if (scenario === 'recovery') await interrupted(root, id);
  const run = spawnSync(
    process.execPath,
    ['tests/fixtures/phase-3.7-crash.ts', root, scenario, event, boundary],
    { timeout: 30000, encoding: 'utf8' },
  );
  assert.equal(run.status, 77, run.stderr || run.error?.message || event);
  const before = await journal(root);
  const last = before.at(-1)!;
  // Verify the cut on disk too. A missed hook must not count as an injected crash.
  const prepared = before.find((r) => r.transactionId === last.transactionId);
  assert.ok(prepared?.state === 'PREPARED');
  const target = prepared.operations.find((op) => op.record.type === event);
  if (boundary === 'before') assert.equal(target, undefined);
  else {
    assert.ok(target);
    assert.equal(
      last.state,
      boundary === 'committed' ? 'COMMITTED' : 'PREPARED',
    );
  }
  async function verify() {
    const after = await journal(root);
    assert.deepEqual(after.slice(0, before.length), before);
    const commits = after
      .filter((r) => r.state === 'COMMITTED')
      .map((r) => r.transactionId);
    assert.equal(new Set(commits).size, commits.length);
    assert.deepEqual(
      commits.sort(),
      after
        .filter((r) => r.state === 'PREPARED')
        .map((r) => r.transactionId)
        .sort(),
    );
  }
  const lease = before
    .flatMap((r) => (r.state === 'PREPARED' ? r.operations : []))
    .find((o) => o.record.type === 'CLAIMED');
  const expires = lease
    ? Date.parse((lease.record.payload as { expiresAt: string }).expiresAt)
    : 0;
  return { root, id, target: target?.record, verify, expires };
}

for (const cut of ['before', 'prepared', 'committed']) {
  test('F · Follow-up consume ' + cut, async (t) => {
    const { root, id, target, verify } = await crash(
      t,
      'follow',
      'execution/created',
      cut,
    );
    const now = Date.now() + 60000;
    t.mock.method(Date, 'now', () => now);
    const { service: s, dispose, seen } = await open(root);
    try {
      await until(
        () => s.listSessionExecutions(id).at(1)?.status === 'COMPLETED',
        'pending successor',
      );
      const executions = s.listSessionExecutions(id);
      assert.equal(executions.length, 2);
      assert.equal(new Set(executions.map((e) => e.sourceInboxItemId)).size, 2);
      assert.ok(executions.every((e) => e.sourceInboxItemId));
      if (target) {
        assert.ok('executionId' in target);
        assert.equal(executions[0]?.executionId, target.executionId);
        assert.equal(executions[0]?.status, 'INTERRUPTED');
        assert.deepEqual(seen.map(users), [['two']]);
      } else {
        assert.deepEqual(seen.map(users), [['one'], ['one', 'two']]);
      }
      assert.deepEqual(s.getSessionQueue(id).claimedFollowUps, []);
    } finally {
      await dispose();
    }
    await verify();
  });

  test('E · Steer accept ' + cut, async (t) => {
    const { root, id, verify, expires } = await crash(
      t,
      'steer',
      'steer/accepted',
      cut,
    );
    // Explicitly recover while the old lease is valid. Expire it at handoff,
    // so the next live boundary can claim it before any terminal reroute.
    assert.ok(expires);
    let now = expires - 30000;
    t.mock.method(Date, 'now', () => now);
    const append = PersistenceBridge.prototype.requireSessionEvents;
    t.mock.method(
      PersistenceBridge.prototype,
      'requireSessionEvents',
      async function (
        this: PersistenceBridge,
        sid: string,
        drafts: readonly SessionEventDraft[],
      ) {
        const tx = await append.call(this, sid, drafts);
        if (drafts.some((d) => d.type === 'recovery/completed')) now += 60000;
        return tx;
      },
    );
    const { service: s, dispose, seen } = await open(root);
    try {
      assert.ok(hasSteer(s));
      const e = s.listSessionExecutions(id)[0]!;
      const steer = s.getSessionQueue(id).steers![0]!;
      assert.equal(steer.outcome, cut === 'before' ? undefined : 'ACCEPTED');
      assert.equal(seen.length, 0);
      const handle = await s.recoverExecution(id, e.executionId);
      assert.equal(handle.status, 'CREATED');
      const { execution } = await handle.completion;
      assert.equal(await completed(execution!), e.executionId);
      assert.equal(s.getSteer(id, steer.inboxItemId)?.outcome, 'ACCEPTED');
      assert.deepEqual(seen.map(users), [['start', 'control']]);
      assert.equal(s.listSessionExecutions(id).length, 1);
      const accepted = (await journal(root)).filter(
        (r) =>
          r.state === 'PREPARED' &&
          r.operations.some((o) => o.record.type === 'steer/accepted'),
      );
      assert.equal(accepted.length, 1);
    } finally {
      await dispose();
    }
    await verify();
  });
}

for (const [event, cut] of [
  ['approval/resolved', 'before-commit'],
  ['approval/resolved', 'committed'],
  ['tool/invocation', 'before'],
] as const) {
  test('C · ' + event + ' ' + cut, async (t) => {
    const { root, id, verify } = await crash(t, 'approval', event, cut);
    const { service: s, seen, dispose } = await open(root);
    const stop = s.subscribeApprovals(() => {});
    try {
      const e = s.listSessionExecutions(id)[0]!;
      assert.equal(seen.length, 0);
      await assert.rejects(readFile(path.join(root, 'note')), {
        code: 'ENOENT',
      });
      const h = await s.recoverExecution(id, e.executionId);
      assert.equal(h.status, 'CREATED');
      const { execution } = await h.completion;
      await until(() => s.listPendingApprovals(id).length === 1, 'new review');
      const fresh = s.listPendingApprovals(id)[0]!;
      assert.ok(fresh.supersedesApprovalId);
      const old = s.getApproval(id, fresh.supersedesApprovalId)!;
      assert.equal(old.status, 'APPROVED');
      assert.notEqual(old.attemptId, fresh.attemptId);
      await s.decideApproval(id, fresh.id, 'approve');
      assert.equal(await completed(execution!), e.executionId);
      assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'note');
      const facts = (await journal(root)).flatMap((r) =>
        r.state === 'PREPARED' ? r.operations.map((o) => o.record.type) : [],
      );
      assert.equal(facts.filter((x) => x === 'approval/resolved').length, 2);
      assert.equal(facts.filter((x) => x === 'tool/invocation').length, 1);
    } finally {
      stop();
      await dispose();
    }
    await verify();
  });
}

for (const [event, cut] of [
  ['recovery/created', 'committed'],
  ['recovery/analyzing', 'committed'],
  ['recovery/planning', 'committed'],
  ['llm/request', 'before'],
  ['llm/request', 'prepared'],
] as const) {
  test('Recovery ' + event + ' ' + cut, async (t) => {
    const { root, id, target, verify } = await crash(t, 'recovery', event, cut);
    const { service: s, dispose, seen } = await open(root);
    try {
      const old = s.getExecution(id, 'old')!;
      const previous = old.recoveryIds![0]!;
      const handedOff = event === 'llm/request';
      assert.equal(
        s.getRecovery(previous)?.state,
        handedOff ? 'COMPLETED' : event.split('/')[1]!.toUpperCase(),
      );
      assert.equal(seen.length, 0);
      assert.equal(old.attempts?.length, cut === 'prepared' ? 2 : 1);
      if (cut === 'prepared')
        assert.equal(old.attempts?.at(-1)?.attemptId, target?.id);
      assert.ok(old.attempts?.every((a) => a.status === 'UNKNOWN'));
      const handle = await s.recoverExecution(id, 'old');
      assert.equal(handle.status, 'CREATED');
      assert.notEqual(handle.recoveryId, previous);
      assert.equal(
        s.getRecovery(previous)?.state,
        handedOff ? 'COMPLETED' : 'FAILED',
      );
      const { recovery, execution } = await handle.completion;
      assert.equal(recovery.state, 'COMPLETED');
      assert.equal(await completed(execution!), 'old');
      assert.equal(s.listSessionExecutions(id).length, 1);
      assert.deepEqual(seen.map(users), [['original']]);
      const attempts = s.getExecution(id, 'old')!.attempts!;
      assert.deepEqual(attempts.slice(0, -1), old.attempts);
      assert.equal(attempts.at(-1)?.status, 'SUCCESS');
      assert.equal(
        new Set(attempts.map((a) => a.attemptId)).size,
        attempts.length,
      );
    } finally {
      await dispose();
    }
    await verify();
  });
}
