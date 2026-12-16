import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  bootstrap,
  resolveConfig,
  createLogger,
  type ModelClient,
  type ModelRequest,
} from '../src/index.ts';
import {
  TransactionJournal,
  resolveLayout,
  PersistenceBridge,
  type SessionEventDraft,
  openPersistenceRuntime,
} from '../src/runtime/persistence/index.ts';
import type { ApprovalRequest } from '../src/runtime/approval/index.ts';

import {
  TerminalExecutor,
  type TerminalRunRequest,
} from '../src/runtime/tool/builtins/terminal-executor.ts';
import { redactCommandForDisplay } from '../src/runtime/approval/display.ts';

async function temp(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ea35-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function open(
  root: string,
  approvalTimeoutMs = 120000,
  drift = false,
  terminalCommand?: string,
) {
  const seen: ModelRequest[] = [];
  const client: ModelClient = {
    generate() {
      throw new Error();
    },
    async *stream(input) {
      seen.push(input);
      yield { type: 'message_start', model: 'm' };
      if (input.messages.some((m) => m.role === 'tool'))
        yield {
          type: 'message_end',
          response: {
            model: 'm',
            finishReason: 'stop',
            message: { role: 'assistant', content: 'done' },
          },
        };
      else
        yield {
          type: 'message_end',
          response: {
            model: 'm',
            finishReason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                {
                  ...(terminalCommand &&
                  input.messages.some(
                    (m) => m.role === 'user' && m.content === 'terminal',
                  )
                    ? {
                        name: 'terminal',
                        id: 'terminal',
                        argumentsJson: JSON.stringify({
                          command: terminalCommand,
                        }),
                      }
                    : {
                        name: 'write_file',
                        id: 'same',
                        argumentsJson: JSON.stringify({
                          path: 'note',
                          content: 'classified',
                        }),
                      }),
                },
              ],
            },
          },
        };
    },
  };
  const app = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          local: {
            type: 'openai-compatible',
            baseURL: 'http://127.0.0.1:9',
            apiKey: 'test',
          },
        },
        models: ['local/m'],
        defaultModel: 'local/m',
        persistence: { dataDir: root },
        workspace: { path: root, approvalTimeoutMs },
      },
    }),
    {
      logger: createLogger({ destination: { write() {} } }),
      providerFactories: { 'openai-compatible': () => ({ client }) },
      ...(drift
        ? {
            tools: [
              {
                spec: {
                  name: 'extra',
                  description: 'extra',
                  parameters: { type: 'object' },
                },
                handler: () => ({ content: 'ok' }),
              },
            ],
          }
        : {}),
    },
  );
  return { ...app, seen };
}
function crash(root: string, point: string, reject = false) {
  const run = spawnSync(
    process.execPath,
    [
      'tests/fixtures/recovery-crash.ts',
      root,
      point,
      'write_file',
      reject ? 'reject' : 'approve',
    ],
    { timeout: 15000, encoding: 'utf8' },
  );
  assert.equal(run.status, 77, run.stderr || point);
}
async function facts(root: string) {
  const { records } = await new TransactionJournal(
    resolveLayout(root),
  ).readAll();
  const committed = new Set(
    records.filter((r) => r.state === 'COMMITTED').map((r) => r.transactionId),
  );
  return records.flatMap((r) =>
    r.state === 'PREPARED' && committed.has(r.transactionId)
      ? r.operations.flatMap((op) =>
          op.target === 'session_events' ? [op.record] : [],
        )
      : [],
  );
}
const absent = (root: string) =>
  assert.rejects(readFile(path.join(root, 'note')), { code: 'ENOENT' });
for (const point of [
  'approval/requested:prepared',
  'approval/requested',
  'approval/resolved:prepared',
  'approval/resolved',
]) {
  test(
    'real Journal crash ' + point + ' requires a fresh decision',
    async (t) => {
      const root = await temp(t);
      crash(root, point);
      const first = await open(root);
      const s = first.service.listSessions()[0]!.sessionId;
      const e = first.service.listSessionExecutions(s)[0]!.executionId;
      const id = (
        (await facts(root)).find((f) => f.type === 'approval/requested')!
          .payload as { approvalId: string }
      ).approvalId;
      const old = first.service.getApproval(s, id)!;
      assert.equal(
        old.status,
        point.includes('requested') ? 'PENDING' : 'APPROVED',
      );
      assert.equal(old.actionable, false);
      assert.equal(first.seen.length, 0);
      if (old.status === 'PENDING')
        await assert.rejects(first.service.decideApproval(s, id, 'approve'));
      await first.dispose();
      const { service, dispose, seen } = await open(root);
      try {
        assert.deepEqual(service.getApproval(s, id), old);
        const pending = Promise.withResolvers<ApprovalRequest>();
        service.subscribeApprovals((a) => {
          if (a.status === 'PENDING') pending.resolve(a);
        });
        const start = await service.recoverExecution(s, e);
        assert.equal(start.status, 'CREATED');
        const { execution, recovery } = await start.completion;
        assert.equal(recovery.state, 'COMPLETED', recovery.reason ?? '');
        const fresh = await Promise.race([
          pending.promise,
          execution!.result.then(() => assert.fail('no new approval')),
        ]);
        assert.equal(fresh.supersedesApprovalId, id);
        assert.notEqual(fresh.attemptId, old.attemptId);
        assert.equal(service.listPendingApprovals(s, e).length, 1);
        assert.equal(
          service.getApproval(s, id)?.status,
          old.status === 'PENDING' ? 'CANCELLED' : 'APPROVED',
        );
        const events = await facts(root);
        const tx = events
          .filter((f) => f.transactionId === events.at(-1)!.transactionId)
          .map((f) => f.type);
        assert.deepEqual(tx, [
          ...(old.status === 'PENDING' ? ['approval/resolved'] : []),
          'tool/call',
          'approval/requested',
        ]);
        await absent(root);
        assert.equal(seen.length, 0);
        await service.decideApproval(s, fresh.id, 'approve');
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'once');
        assert.equal(
          (await facts(root)).filter((f) => f.type === 'tool/invocation')
            .length,
          1,
        );
      } finally {
        await dispose();
      }
    },
  );
}

for (const mode of ['reject', 'unsafe', 'drift', 'intent', 'result'] as const) {
  test('Recovery safety ' + mode, async (t) => {
    const root = await temp(t);
    crash(
      root,
      mode === 'intent'
        ? 'tool/invocation'
        : mode === 'result'
          ? 'tool/result'
          : 'approval/resolved',
      mode === 'reject',
    );
    if (mode === 'unsafe') {
      const runtime = await openPersistenceRuntime(root);
      const workspaceId = [...runtime.projections.workspaces.keys()][0]!;
      await runtime.commitWorkspaceRecords([
        { type: 'workspace/unsafe', payload: { workspaceId } },
      ]);
      await runtime.dispose();
    }
    const { service, dispose, seen } = await open(
      root,
      120000,
      mode === 'drift',
    );
    try {
      const s = service.listSessions()[0]!.sessionId;
      const e = service.listSessionExecutions(s)[0]!.executionId;
      const start = await service.recoverExecution(s, e);
      assert.equal(start.status, 'CREATED');
      const { execution, recovery } = await start.completion;
      if (mode === 'reject' || mode === 'result') {
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.equal(
          service.getExecution(s, e)?.attempts?.find((a) => a.kind === 'TOOL')
            ?.status,
          mode === 'reject' ? 'FAILURE' : 'SUCCESS',
        );
        assert.ok(
          seen[0]?.messages.some(
            (m) => m.role === 'tool' && m.isError === (mode === 'reject'),
          ),
        );
      } else {
        assert.equal(recovery.state, 'BLOCKED');
        if (mode === 'intent')
          assert.equal(
            service.getExecution(s, e)?.attempts?.find((a) => a.kind === 'TOOL')
              ?.status,
            'UNKNOWN',
          );
        assert.equal(
          recovery.reason,
          mode === 'unsafe'
            ? 'WORKSPACE_UNSAFE'
            : mode === 'drift'
              ? 'UNVERIFIED_BINDING'
              : 'UNSAFE_UNKNOWN',
        );
        assert.equal(seen.length, 0);
      }
      assert.equal(
        (await facts(root)).filter((f) => f.type === 'approval/requested')
          .length,
        1,
      );
      if (mode !== 'result') await absent(root);
    } finally {
      await dispose();
    }
  });
}

async function running(t: TestContext, timeout?: number) {
  const root = await temp(t);
  const { service, dispose } = await open(root, timeout);
  t.after(dispose);
  const s = (await service.createSession()).sessionId;
  const pending = Promise.withResolvers<ApprovalRequest>();
  const notified: string[] = [];
  service.subscribeApprovals((a) => {
    notified.push(a.status);
    if (a.status === 'PENDING') pending.resolve(a);
  });
  const execution = service.submit(s, 'work');
  const request = await Promise.race([
    pending.promise,
    execution.result.then(() => assert.fail('missing prompt')),
  ]);
  return { service, root, s, id: request.id, execution, notified };
}
for (const winner of ['approve', 'reject'] as const) {
  test('same and opposite concurrent decisions ' + winner, async (t) => {
    const { root, service, s, id, execution, notified } = await running(t);
    const before = await facts(root);
    assert.equal(before.at(-1)?.type, 'approval/requested');
    assert.ok(!JSON.stringify(before.at(-1)).includes('classified'));
    assert.equal(service.getApproval('foreign', id), undefined);
    assert.equal(service.listPendingApprovals('foreign').length, 0);
    await assert.rejects(service.decideApproval('foreign', id, 'approve'));
    const votes = await Promise.allSettled([
      service.decideApproval(s, id, winner),
      service.decideApproval(s, id, winner),
      service.decideApproval(
        s,
        id,
        winner === 'approve' ? 'reject' : 'approve',
      ),
    ]);
    assert.deepEqual(
      votes.map((v) => v.status),
      ['fulfilled', 'fulfilled', 'rejected'],
    );
    assert.equal((await execution.result).status, 'COMPLETED');
    assert.equal(service.getApproval(s, id)?.actionable, false);
    assert.deepEqual(notified, [
      'PENDING',
      winner === 'approve' ? 'APPROVED' : 'REJECTED',
    ]);
    assert.equal(
      (await facts(root)).filter((f) => f.type === 'approval/resolved').length,
      1,
    );
    if (winner === 'approve')
      assert.equal(
        await readFile(path.join(root, 'note'), 'utf8'),
        'classified',
      );
    else await absent(root);
  });
}
test('cancel and late approve', async (t) => {
  const { root, service, s, id, execution } = await running(t);
  const cancel = service.cancelExecution(s, execution.executionId);
  await assert.rejects(service.decideApproval(s, id, 'approve'));
  await cancel;
  assert.equal((await execution.result).status, 'CANCELLED');
  assert.equal(service.getApproval(s, id)?.status, 'CANCELLED');
  await absent(root);
});
test('deadline and late approve', async (t) => {
  const { root, service, s, id, execution } = await running(t, 350);
  await execution.result;
  await assert.rejects(service.decideApproval(s, id, 'approve'));
  assert.equal(service.getApproval(s, id)?.status, 'EXPIRED');
  await absent(root);
});
test('cancel after committed approval before dispatch', async (t) => {
  const { root, service, s, id, execution } = await running(t);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      sid: string,
      drafts: readonly SessionEventDraft[],
    ) {
      const result = await original.call(this, sid, drafts);
      if (drafts.some((d) => d.type === 'approval/resolved')) {
        blocked.resolve();
        await release.promise;
      }
      return result;
    },
  );
  const approval = service.decideApproval(s, id, 'approve');
  await blocked.promise;
  const cancel = service.cancelExecution(s, execution.executionId);
  release.resolve();
  assert.equal((await approval).status, 'APPROVED');
  await cancel;
  assert.equal((await execution.result).status, 'CANCELLED');
  await absent(root);
});

test('decision queued before deadline is rechecked before PREPARED', async (t) => {
  const { service, root, s, id, execution } = await running(t);
  const deadline = Date.parse(service.getApproval(s, id)!.expiresAt!);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      sid: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.beforePrepare))
        t.mock.method(Date, 'now', () => deadline);
      return original.call(this, sid, drafts);
    },
  );
  await assert.rejects(service.decideApproval(s, id, 'approve'));
  await execution.result;
  assert.equal(service.getApproval(s, id)?.status, 'EXPIRED');
  await absent(root);
});

test('projection refresh failure after approval commit never starts a handler or duplicates the vote', async (t) => {
  const { service, root, s, id, execution } = await running(t);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      sid: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.type === 'approval/resolved'))
        this.failNextProjectionRefresh();
      return original.call(this, sid, drafts);
    },
  );
  await assert.rejects(service.decideApproval(s, id, 'approve'));
  assert.equal((await execution.result).status, 'FAILED');
  assert.equal(service.getApproval(s, id)?.status, 'APPROVED');
  assert.equal(
    (await facts(root)).filter((f) => f.type === 'approval/resolved').length,
    1,
  );
  await absent(root);
});

test('expired on cold start converges once and is never reissued', async (t) => {
  const root = await temp(t);
  crash(root, 'approval/requested');
  const original = (await facts(root)).find(
    (f) => f.type === 'approval/requested',
  )!.payload as { approvalId: string; expiresAt: string };
  const clock = t.mock.method(Date, 'now', () =>
    Date.parse(original.expiresAt),
  );
  const app = await open(root);
  clock.mock.restore();
  await app.dispose();
  const { service, dispose, seen } = await open(root);
  try {
    const s = service.listSessions()[0]!.sessionId;
    const record = service.getApproval(s, original.approvalId)!;
    assert.equal(record.status, 'EXPIRED');
    const start = await service.recoverExecution(s, record.executionId);
    assert.equal(start.status, 'CREATED');
    const { execution } = await start.completion;
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.equal(
      service
        .getExecution(s, record.executionId)
        ?.attempts?.find((a) => a.attemptId === record.attemptId)?.status,
      'FAILURE',
    );
    assert.ok(seen[0]?.messages.some((m) => m.role === 'tool' && m.isError));
    assert.equal(
      (await facts(root)).filter((f) => f.type === 'approval/resolved').length,
      1,
    );
    await absent(root);
  } finally {
    await dispose();
  }
});

test('CLI detail and decision enforce Session ownership and redact input', async (t) => {
  const { approvalCommand } =
    await import('../src/application/cli/render-execution.ts');
  const { Writable } = await import('node:stream');
  const { service, s, id, execution, root } = await running(t);
  let out = '';
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      out += String(chunk);
      callback();
    },
  });
  const command = (line: string, session = s) =>
    approvalCommand(line, session, service, sink, sink);
  await command('/approval ' + id, 'foreign');
  await command('/approve ' + id, 'foreign');
  assert.ok(!out.includes(id));
  await command('/approvals');
  await command('/approval ' + id);
  assert.ok(
    out.includes(id) &&
      out.includes('actionable=true') &&
      !out.includes('classified'),
  );
  await command('/reject ' + id);
  assert.match(out, /REJECTED/);
  await execution.result;
  await absent(root);
});

test('missing policy never bypasses review, replacement while waiting for lock fails closed', async () => {
  const { ApprovalService } = await import('../src/runtime/approval/index.ts');
  const { GuardedToolExecutor, DefaultToolRegistry } =
    await import('../src/runtime/tool/index.ts');
  const { WorkspaceAccessCoordinator } =
    await import('../src/runtime/workspace/index.ts');
  const registry = new DefaultToolRegistry();
  const approval = new ApprovalService();
  const coordinator = new WorkspaceAccessCoordinator();
  const executor = new GuardedToolExecutor(registry, { approval, coordinator });
  const spec = {
    name: 'do_work',
    description: 'work',
    parameters: { type: 'object' },
  };
  let count = 0;
  const register = () =>
    registry.register(
      spec,
      () => {
        count++;
        return { content: 'done' };
      },
      { workspaceAccess: 'write' },
    );
  register();
  const call = { id: 'call', name: spec.name, argumentsJson: '{}' };
  const options = { executionId: 'e', workspaceId: 'w', timeoutMs: 30 };
  assert.equal((await executor.execute(call, options)).status, 'error');
  const pending = Promise.withResolvers<ApprovalRequest>();
  approval.subscribe((a) => {
    if (a.status === 'PENDING') pending.resolve(a);
  });
  const result = executor.execute(call, options);
  const a = await pending.promise;
  assert.equal(coordinator.hasActiveAccess('w'), false);
  await coordinator.run({
    workspaceId: 'w',
    access: 'write',
    task: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await approval.decide(a.id, 'approve');
      await new Promise((resolve) => setTimeout(resolve, 50));
      registry.unregister(spec.name);
      register();
    },
  });
  assert.equal((await result).status, 'error');
  assert.equal(count, 0);
});

test('waiting retains FIFO slot while a separate Session can decide independently', async (t) => {
  const { service, s, id, execution, root } = await running(t);
  const second = service.submit(s, 'queued');
  const other = (await service.createSession()).sessionId;
  const ready = Promise.withResolvers<ApprovalRequest>();
  service.subscribeApprovals((a) => {
    if (a.sessionId === other && a.status === 'PENDING') ready.resolve(a);
  });
  const concurrent = service.submit(other, 'concurrent');
  const request = await Promise.race([
    ready.promise,
    concurrent.result.then(() => assert.fail('missing concurrent prompt')),
  ]);
  assert.equal(
    service.getSessionQueue(s).runningExecution?.executionId,
    execution.executionId,
  );
  assert.deepEqual(
    service.listPendingApprovals(s).map((a) => a.id),
    [id],
  );
  await assert.rejects(service.decideApproval(s, request.id, 'approve'));
  await service.decideApproval(other, request.id, 'reject');
  assert.equal((await concurrent.result).status, 'COMPLETED');
  await service.cancelExecution(s, second.executionId);
  await service.cancelExecution(s, execution.executionId);
  await Promise.all([execution.result, second.result]);
  await assert.rejects(service.decideApproval(s, id, 'approve'));
  await absent(root);
});

test('Recovery refuses mismatched protected arguments even if the approval hash still matches the model response', async (t) => {
  const root = await temp(t);
  crash(root, 'approval/requested');
  const runtime = await openPersistenceRuntime(root);
  try {
    const { planRecovery } =
      await import('../src/execution/recovery/analyze.ts');
    const state = runtime.projections;
    const execution = [...state.executions.values()][0]!;
    const source = execution.facts.find((f) => f.type === 'tool/call')!;
    const { matchesArguments } =
      await import('../src/runtime/approval/arguments.ts');
    source.payload.argumentsVerified = matchesArguments(
      '{"path":"elsewhere"}',
      source.payload.argumentsHash,
    );
    assert.equal(planRecovery(state, execution, true), 'UNVERIFIED_BINDING');
    await absent(root);
  } finally {
    await runtime.dispose();
  }
});

test('committed vote survives failed refresh, failed verification and queued opposite vote', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  const service = app.service;
  const s = (await service.createSession()).sessionId;
  const pending = Promise.withResolvers<ApprovalRequest>();
  service.subscribeApprovals((a) => {
    if (a.status === 'PENDING') pending.resolve(a);
  });
  const execution = service.submit(s, 'work');
  const { id } = await pending.promise;
  const write = PersistenceBridge.prototype.requireSessionEvents;
  const verify = PersistenceBridge.prototype.verifyRecoveryJournal;
  let checks = 0;
  let votes = 0;
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      sid: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.type === 'approval/resolved') && ++votes === 1)
        this.failNextProjectionRefresh();
      return write.call(this, sid, drafts);
    },
  );
  t.mock.method(
    PersistenceBridge.prototype,
    'verifyRecoveryJournal',
    async function (this: PersistenceBridge) {
      if (++checks <= 2) throw new Error('verification unavailable');
      return verify.call(this);
    },
  );
  try {
    const results = await Promise.allSettled([
      service.decideApproval(s, id, 'approve'),
      service.decideApproval(s, id, 'reject'),
    ]);
    assert.deepEqual(
      results.map((v) => v.status),
      ['rejected', 'rejected'],
    );
    assert.equal((await execution.result).status, 'FAILED');
    assert.ok(checks >= 3);
    assert.equal(votes, 1);
  } finally {
    t.mock.restoreAll();
    await app.dispose();
  }
  const restarted = await open(root);
  try {
    assert.equal(restarted.service.getApproval(s, id)?.status, 'APPROVED');
    assert.equal(
      (await facts(root)).filter((f) => f.type === 'approval/resolved').length,
      1,
    );
    await absent(root);
  } finally {
    await restarted.dispose();
  }
});

test('Basic credentials are removed from the notification, journal display and reopened query', async (t) => {
  const root = await temp(t);
  const secret = 'ZmFrZTp0b2tlbg==';
  const command = `echo "Authorization: Basic ${secret}"&&echo visible`;
  const sanitized = redactCommandForDisplay(command).text;
  assert.equal(
    sanitized,
    'echo "Authorization: Basic <redacted>"&&echo visible',
  );
  assert.equal(redactCommandForDisplay(sanitized).text, sanitized);
  assert.equal(
    redactCommandForDisplay(`Authorization:<redacted> ${secret}`).text,
    'Authorization:<redacted>',
  );
  const app = await open(root, 120000, false, command);
  const s = (await app.service.createSession()).sessionId;
  const pending = Promise.withResolvers<ApprovalRequest>();
  app.service.subscribeApprovals((a) => {
    if (a.status === 'PENDING') pending.resolve(a);
  });
  const execution = app.service.submit(s, 'terminal');
  const a = await pending.promise;
  try {
    const fact = (await facts(root)).find(
      (f) => f.type === 'approval/requested',
    )!;
    for (const view of [a, app.service.getApproval(s, a.id), fact]) {
      assert.ok(JSON.stringify(view).includes('visible'));
      assert.ok(!JSON.stringify(view).includes(secret));
    }
    await app.service.decideApproval(s, a.id, 'reject');
    await execution.result;
  } finally {
    await app.dispose();
  }
  const reopened = await open(root);
  t.after(reopened.dispose);
  assert.equal(
    reopened.service.getApproval(s, a.id)?.arguments.command,
    sanitized,
  );
});

test(
  'shared Workspace lets a second Session approve a write while Terminal owns a live intent',
  { timeout: 20000 },
  async (t) => {
    const root = await temp(t);
    const { service, dispose } = await open(
      root,
      120000,
      false,
      'echo fixture',
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = TerminalExecutor.prototype.run;
    t.mock.method(
      TerminalExecutor.prototype,
      'run',
      async function (this: TerminalExecutor, req: TerminalRunRequest) {
        entered.resolve();
        await release.promise;
        return run.call(this, req);
      },
    );
    try {
      const a = (await service.createSession()).sessionId;
      const b = (await service.createSession()).sessionId;
      const terminal = Promise.withResolvers<ApprovalRequest>();
      const write = Promise.withResolvers<ApprovalRequest>();
      service.subscribeApprovals((r) => {
        if (r.status === 'PENDING')
          (r.sessionId === a ? terminal : write).resolve(r);
      });
      const first = service.submit(a, 'terminal');
      const term = await terminal.promise;
      await service.decideApproval(a, term.id, 'approve');
      await Promise.race([
        entered.promise,
        first.result.then(() => assert.fail('Terminal did not start')),
      ]);
      const second = service.submit(b, 'work');
      const file = await Promise.race([
        write.promise,
        second.result.then(() => assert.fail('missing request')),
      ]);
      assert.equal(file.workspaceId, term.workspaceId);
      assert.equal(service.getApproval(b, file.id)?.actionable, true);
      assert.equal(
        (await service.decideApproval(b, file.id, 'approve')).status,
        'APPROVED',
      );
      await absent(root);
      release.resolve();
      assert.equal((await first.result).status, 'COMPLETED');
      assert.equal((await second.result).status, 'COMPLETED');
      assert.equal(
        await readFile(path.join(root, 'note'), 'utf8'),
        'classified',
      );
    } finally {
      release.resolve();
      await dispose();
    }
  },
);
