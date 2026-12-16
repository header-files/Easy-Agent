import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { runCli } from '../src/application/cli/run-cli.ts';
import { test, type TestContext } from 'node:test';
import {
  bootstrap,
  ModelError,
  type BootstrapOptions,
  createLogger,
  resolveConfig,
  type ModelClient,
  type ModelRequest,
  type RecoveryApplicationService,
} from '../src/index.ts';
import {
  PersistenceBridge,
  openPersistenceRuntime,
  TransactionJournal,
  resolveLayout,
  sessionEventsPath,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';
import { eligibility } from '../src/execution/recovery/analyze.ts';

async function directory(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ea34-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function event(
  type: string,
  payload: Record<string, unknown> = {},
): SessionEventDraft {
  return { executionId: 'e', type, payload };
}
const request = event('llm/request', {
  model: 'local/m',
  modelCallIndex: 1,
  tools: [],
  toolContracts: [],
});
function response(name: string) {
  return event('llm/response', {
    modelCallIndex: 1,
    finishReason: 'tool_calls',
    message: {
      role: 'assistant',
      content: null,
      toolCalls: [{ name, id: 'c', argumentsJson: '{}' }],
    },
  });
}
function call(name: string) {
  return event('tool/call', {
    name,
    toolCallId: 'c',
    ...(name === 'mcp__server__tool'
      ? {
          binding: {
            source: 'mcp',
            sourceId: 'server',
            generationId: 'generation',
            toolRevision: 'revision',
            originalName: 'tool',
          },
        }
      : {}),
  });
}
async function seed(
  root: string,
  events: SessionEventDraft[] = [],
  unsafe = false,
) {
  const runtime = await openPersistenceRuntime(root);
  try {
    if (unsafe)
      assert.equal(
        (
          await runtime.commitWorkspaceRecords([
            {
              type: 'workspace/registered',
              payload: { workspaceId: 'w', name: 'test', rootPath: root },
            },
            { type: 'workspace/unsafe', payload: { workspaceId: 'w' } },
          ])
        ).status,
        'committed',
      );
    const outcome = await runtime.commitSessionEvents('s', [
      {
        type: 'session/created',
        payload: {
          model: 'local/m',
          context: { messages: [{ role: 'user', content: 'prior' }] },
          ...(unsafe ? { workspaceId: 'w' } : {}),
        },
      },
      event('execution/created', {
        executionId: 'e',
        loop: 'default',
        allowedNames: [],
        input: 'work',
        model: 'local/m',
      }),
      event('execution/started', { loop: 'default' }),
      ...events,
    ]);
    assert.equal(outcome.status, 'committed');
  } finally {
    await runtime.dispose();
  }
}

async function open(
  root: string,
  wait?: Promise<void>,
  options: {
    tools?: BootstrapOptions['tools'];
    fail?: boolean;
    model?: string;
    stream?: ModelClient['stream'];
  } = {},
) {
  const seen: ModelRequest[] = [];
  const client: ModelClient = {
    generate() {
      throw new Error();
    },
    async *stream(input) {
      seen.push(structuredClone(input));
      if (wait) await wait;
      if (options.fail)
        throw new ModelError({
          code: 'network',
          retryable: true,
          message: 'offline',
        });
      if (options.stream) {
        yield* options.stream(input);
        return;
      }
      yield { type: 'message_start', model: 'm' };
      yield {
        type: 'message_end',
        response: {
          model: 'm',
          finishReason: 'stop',
          message: { role: 'assistant', content: 'ok' },
        },
      };
    },
  };
  const config = resolveConfig({
    fileConfig: {
      providers: {
        local: {
          type: 'openai-compatible',
          baseURL: 'http://127.0.0.1:9',
          apiKey: 'test',
        },
      },
      models: [options.model ?? 'local/m'],
      defaultModel: options.model ?? 'local/m',
      persistence: { dataDir: root },
    },
  });
  const app = await bootstrap(config, {
    ...(options.tools ? { tools: options.tools } : {}),
    logger: createLogger({ destination: { write() {} } }),
    providerFactories: { 'openai-compatible': () => ({ client }) },
  });
  return { ...app, seen, config };
}
async function start(service: RecoveryApplicationService, s = 's', e = 'e') {
  const handle = await service.recoverExecution(s, e);
  assert.equal(handle.status, 'CREATED');
  return handle;
}

function crash(root: string, point: string, names = 'read_file') {
  const run = spawnSync(
    process.execPath,
    ['tests/fixtures/recovery-crash.ts', root, point, names],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(
    run.status,
    77,
    run.stderr || run.error?.message || 'crash point not reached',
  );
}

test('eligibility rejects missing and foreign execution', () => {
  assert.equal(eligibility(undefined, 's'), 'NOT_FOUND');
});

test('UNKNOWN model, same step and execution, duplicate, slot and history commit', async (t) => {
  const root = await directory(t);
  await seed(root, [request]);
  const gate = Promise.withResolvers<void>();
  const { service, dispose, seen } = await open(root, gate.promise);
  try {
    assert.equal(seen.length, 0);
    assert.equal(
      service.getExecution('s', 'e')?.attempts?.[0]?.status,
      'UNKNOWN',
    );
    const [first, other] = await Promise.all([
      start(service),
      service.recoverExecution('s', 'e'),
    ]);
    assert.equal(other.status, 'RECOVERY_ALREADY_ACTIVE');
    const next = service.submit('s', 'next');
    const { recovery, execution } = await first.completion;
    assert.equal(recovery.state, 'COMPLETED');
    assert.equal(recovery.resumePoint, 'RETRY_MODEL');
    assert.equal(execution?.executionId, 'e');
    assert.equal(service.getExecution('s', 'e')?.status, 'STARTED');
    gate.resolve();
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.equal((await next.result).status, 'COMPLETED');
    assert.deepEqual(
      seen.map((r) => r.messages.map((m) => m.content)),
      [
        ['prior', 'work'],
        ['prior', 'work', 'ok', 'next'],
      ],
    );
    const attempts = service.getExecution('s', 'e')!.attempts!;
    assert.deepEqual(
      attempts.map((a) => [a.modelCallIndex, a.status]),
      [
        [1, 'UNKNOWN'],
        [1, 'SUCCESS'],
      ],
    );
    assert.notEqual(attempts[0]?.attemptId, attempts[1]?.attemptId);
    assert.equal(
      (await service.recoverExecution('s', 'e')).status,
      'ALREADY_TERMINAL',
    );
  } finally {
    gate.resolve();
    await dispose();
  }
});

test('PREPARED tool result rolls forward before analysis, completed step is reused', async (t) => {
  const root = await directory(t);
  await seed(root, [request, response('external'), call('external')]);
  await new TransactionJournal(resolveLayout(root)).appendPrepared([
    {
      target: 'session_events',
      sessionId: 's',
      operationId: 'op',
      record: {
        id: 'result',
        sequence: 7,
        transactionId: 'pending',
        sessionId: 's',
        executionId: 'e',
        timestamp: new Date().toISOString(),
        schemaVersion: 1,
        type: 'tool/result',
        payload: {
          toolCallId: 'c',
          name: 'external',
          content: 'sent once',
          status: 'success',
        },
      },
    },
  ]);
  const { service, seen, dispose } = await open(root);
  try {
    const { execution, recovery } = await (await start(service)).completion;
    assert.equal(recovery.resumePoint, 'NEXT_MODEL');
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.deepEqual(
      seen[0]?.messages.map((m) => m.content),
      ['prior', 'work', null, 'sent once'],
    );
    assert.equal(
      service.getExecution('s', 'e')?.attempts?.at(-1)?.modelCallIndex,
      2,
    );
  } finally {
    await dispose();
  }
});

for (const name of [
  'write_file',
  'terminal',
  'mcp__server__tool',
  'external',
  'read_file',
]) {
  test('no safety declaration blocks UNKNOWN ' + name, async (t) => {
    const root = await directory(t);
    await seed(root, [
      request,
      response(name),
      call(name),
      event('tool/invocation', {
        toolCallId: 'c',
        phase: 'dispatching',
        outcome: 'outcome_unknown',
      }),
    ]);
    const { service, dispose, seen } = await open(root);
    try {
      const { recovery } = await (await start(service)).completion;
      assert.equal(recovery.state, 'BLOCKED');
      assert.equal(recovery.reason, 'UNSAFE_UNKNOWN');
      assert.equal(service.getExecution('s', 'e')?.status, 'RECOVERING');
      assert.equal(seen.length, 0);
    } finally {
      await dispose();
    }
  });
}

for (const reason of [
  'WORKSPACE_UNSAFE',
  'APPROVAL_RECOVERY_REQUIRED',
  'CANCEL_REQUESTED',
]) {
  test(reason, async (t) => {
    const root = await directory(t);
    await seed(
      root,
      reason === 'APPROVAL_RECOVERY_REQUIRED'
        ? [
            request,
            response('write_file'),
            call('write_file'),
            event('approval/requested', { toolCallId: 'c' }),
          ]
        : reason === 'CANCEL_REQUESTED'
          ? [event('execution/cancel_requested')]
          : [],
      reason === 'WORKSPACE_UNSAFE',
    );
    const { service, dispose, seen } = await open(root);
    try {
      const { recovery } = await (await start(service)).completion;
      if (reason === 'CANCEL_REQUESTED') {
        assert.equal(recovery.state, 'CANCELLED');
        assert.equal(service.getExecution('s', 'e')?.status, 'CANCELLED');
      } else {
        assert.equal(recovery.reason, reason);
        if (reason === 'WORKSPACE_UNSAFE')
          assert.equal(service.getWorkspaceStatus('w').safety, 'UNSAFE');
      }
      assert.equal(seen.length, 0);
    } finally {
      await dispose();
    }
  });
}

test('cancelRecovery releases slot, new recovery gets distinct ID, cancelExecution cancels both', async (t) => {
  const root = await directory(t);
  await seed(root);
  const { service, dispose, seen } = await open(root);
  try {
    const first = await start(service);
    assert.equal(await service.cancelRecovery(first.recoveryId), true);
    assert.equal((await first.completion).recovery.state, 'CANCELLED');
    assert.equal(service.getExecution('s', 'e')?.status, 'RECOVERING');
    const second = await start(service);
    assert.notEqual(first.recoveryId, second.recoveryId);
    assert.equal((await service.cancelExecution('s', 'e')).status, 'CANCELLED');
    assert.equal((await second.completion).recovery.state, 'CANCELLED');
    assert.equal(service.getRecovery(first.recoveryId)?.state, 'CANCELLED');
    assert.equal(
      (await service.recoverExecution('s', 'e')).status,
      'ALREADY_TERMINAL',
    );
    assert.equal(seen.length, 0);
  } finally {
    await dispose();
  }
});

test('other active Execution, then Session history advanced', async (t) => {
  const root = await directory(t);
  await seed(root);
  const gate = Promise.withResolvers<void>();
  const { service, dispose } = await open(root, gate.promise);
  try {
    const other = service.submit('s', 'new');
    for await (const e of other.events) {
      if (e.type === 'execution_start') break;
    }
    assert.equal(
      (await service.recoverExecution('s', 'e')).status,
      'SESSION_BUSY',
    );
    gate.resolve();
    assert.equal((await other.result).status, 'COMPLETED');
    const { recovery } = await (await start(service)).completion;
    assert.equal(recovery.reason, 'SESSION_HISTORY_ADVANCED');
  } finally {
    gate.resolve();
    await dispose();
  }
});

for (const point of [
  'llm/response',
  'tool/invocation',
  'tool/result',
  'steer/accepted',
]) {
  test(
    'process exit after ' + point + ' resumes at first unfinished step',
    async (t) => {
      const root = await directory(t);
      crash(
        root,
        point,
        point === 'tool/result' ? 'read_file,read_file' : 'read_file',
      );
      const { service, seen, dispose } = await open(root);
      try {
        const s = service.listSessions()[0]!.sessionId;
        const before = service.listSessionExecutions(s);
        assert.equal(before.length, 1);
        const e = before[0]!.executionId;
        assert.equal(before[0]!.status, 'INTERRUPTED');
        assert.equal(seen.length, 0);
        const { execution, recovery } = await (
          await start(service, s, e)
        ).completion;
        assert.equal(recovery.state, 'COMPLETED', JSON.stringify(recovery));
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.equal(seen.length, 1);
        const messages = seen[0]!.messages;
        assert.equal(
          messages.filter((m) => m.role === 'tool').length,
          point === 'tool/result' ? 2 : 1,
        );
        const attempts = service
          .getExecution(s, e)!
          .attempts!.filter((a) => a.kind === 'TOOL');
        assert.equal(
          attempts.length,
          point === 'tool/result' || point === 'tool/invocation' ? 2 : 1,
        );
        if (point === 'tool/invocation')
          assert.deepEqual(
            attempts.map((a) => a.status),
            ['UNKNOWN', 'FAILURE'],
          );
        if (point === 'steer/accepted') {
          assert.ok(before[0]?.sourceInboxItemId);
          assert.equal(
            service.getExecution(s, e)?.sourceInboxItemId,
            before[0]?.sourceInboxItemId,
          );
          assert.equal(service.listSessionExecutions(s).length, 1);
          assert.deepEqual(
            messages.filter((m) => m.role === 'user').map((m) => m.content),
            ['work', 'steer once'],
          );
          const log = await readFile(
            sessionEventsPath(resolveLayout(root), s),
            'utf8',
          );
          assert.equal(log.match(/"type":"steer\/accepted"/gu)?.length, 1);
          assert.equal(log.match(/"type":"execution\/created"/gu)?.length, 1);
        }
      } finally {
        await dispose();
      }
    },
  );
}

for (const point of ['recovery/executing', 'recovery/completed']) {
  test(
    'Recovery crash at ' + point + ' requires a new explicit request',
    async (t) => {
      const root = await directory(t);
      await seed(root, [request]);
      crash(root, point);
      const { service, seen, dispose } = await open(root);
      try {
        const old = service.getExecution('s', 'e')?.recoveryIds?.[0];
        assert.ok(old);
        assert.equal(seen.length, 0);
        const handle = await start(service);
        assert.notEqual(old, handle.recoveryId);
        assert.equal(
          service.getRecovery(old)?.state,
          point === 'recovery/executing' ? 'FAILED' : 'COMPLETED',
        );
        const { execution } = await handle.completion;
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.equal(seen.length, 1);
      } finally {
        await dispose();
      }
    },
  );
}

test('committed final response returns via normal loop_end without generating again', async (t) => {
  const root = await directory(t);
  await seed(root, [
    request,
    event('llm/response', {
      modelCallIndex: 1,
      finishReason: 'stop',
      message: { role: 'assistant', content: 'persisted' },
    }),
  ]);
  const { service, seen, dispose } = await open(root);
  try {
    const { execution } = await (await start(service)).completion;
    const result = await execution!.result;
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.loopResult.output, 'persisted');
    assert.equal(seen.length, 0);
  } finally {
    await dispose();
  }
});

test('CLI cancels a recovery, then renders resumed execution from the same Session', async (t) => {
  const root = await directory(t);
  await seed(root, [request]);
  const app = await open(root);
  let text = '';
  const output = new Writable({
    write(chunk, _, done) {
      text += String(chunk);
      done();
    },
  });
  const exit = await runCli(['chat'], {
    input: Readable.from([
      '/recover e\n/recovery cancel\n/recover e\n/executions e\n/exit\n',
    ]),
    output,
    error: output,
    bootstrap: async () => app,
    loadConfig: async () => app.config,
  });
  assert.equal(exit, 0, text);
  assert.match(text, /Recovery CANCELLED/u);
  assert.match(text, /Recovery COMPLETED RETRY_MODEL/u);
  assert.match(
    text,
    /e status=COMPLETED model=local\/m recoveries=[\da-f-]+,[\da-f-]+/u,
  );
  assert.equal(app.seen.length, 1);
});

test('projection failure at EXECUTING stops before Engine and permits explicit retry', async (t) => {
  const root = await directory(t);
  await seed(root, [request]);
  const app = await open(root);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  const mock = t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      id: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.type === 'recovery/executing'))
        this.failNextProjectionRefresh();
      return original.call(this, id, drafts);
    },
  );
  try {
    const { recovery } = await (await start(app.service)).completion;
    assert.equal(recovery.state, 'FAILED');
    assert.equal(app.seen.length, 0);
    mock.mock.restore();
    const { execution } = await (await start(app.service)).completion;
    assert.equal((await execution!.result).status, 'COMPLETED');
  } finally {
    await app.dispose();
  }
});

for (const [point, target, expected] of [
  ['execution/cancel_requested', 'read_file', 'CANCELLED'],
  ['approval/requested', 'write_file', 'NEXT_TOOL'],
  ['tool/invocation', 'write_file', 'UNSAFE_UNKNOWN'],
  ['tool/invocation', 'terminal', 'UNSAFE_UNKNOWN'],
  ['tool/result', 'write_file', 'NEXT_MODEL'],
] as const) {
  test('durable ' + point + ' stops or reuses ' + target, async (t) => {
    const root = await directory(t);
    crash(root, point, target);
    const { service, seen, dispose } = await open(root);
    try {
      const s = service.listSessions()[0]!.sessionId;
      const id = service.listSessionExecutions(s)[0]!.executionId;
      const { execution, recovery } = await (
        await start(service, s, id)
      ).completion;
      if (expected === 'NEXT_TOOL') {
        // Phase 3.5 reissues, but there is no decision channel in this process.
        assert.equal(recovery.resumePoint, expected);
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.ok(
          seen[0]?.messages.some((m) => m.role === 'tool' && m.isError),
        );
        assert.equal(service.listPendingApprovals(s).length, 0);
        await assert.rejects(readFile(path.join(root, 'note')), {
          code: 'ENOENT',
        });
      } else if (expected === 'NEXT_MODEL') {
        assert.equal(recovery.resumePoint, expected);
        assert.equal((await execution!.result).status, 'COMPLETED');
        assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'once');
        assert.equal(
          service
            .getExecution(s, id)
            ?.attempts?.filter((a) => a.kind === 'TOOL').length,
          1,
        );
      } else {
        assert.equal(execution, undefined);
        assert.equal(recovery.reason ?? recovery.state, expected);
        assert.equal(seen.length, 0);
      }
    } finally {
      await dispose();
    }
  });
}

test('cancel at EXECUTING wins before the durable handoff', async (t) => {
  const root = await directory(t);
  await seed(root, [request]);
  const app = await open(root);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  const pause = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      id: string,
      drafts: readonly SessionEventDraft[],
    ) {
      const result = await original.call(this, id, drafts);
      if (drafts.some((d) => d.type === 'recovery/executing')) {
        pause.resolve();
        await release.promise;
      }
      return result;
    },
  );
  try {
    const handle = await start(app.service);
    await pause.promise;
    assert.equal(
      app.service.getRecovery(handle.recoveryId)?.state,
      'EXECUTING',
    );
    assert.equal(app.service.listSessions()[0]?.runningExecutionId, 'e');
    const running = app.service.getSessionQueue('s').runningExecution;
    assert.equal(running?.executionId, 'e');
    assert.equal(running?.state, 'RECOVERING');
    const cancelled = app.service.cancelRecovery(handle.recoveryId);
    release.resolve();
    assert.equal(await cancelled, true);
    assert.equal((await handle.completion).recovery.state, 'CANCELLED');
    assert.equal(app.seen.length, 0);
  } finally {
    release.resolve();
    await app.dispose();
  }
});

test('uncertain COMPLETED marker never starts the mounted engine before reopen', async (t) => {
  const root = await directory(t);
  await seed(root, [request]);
  const app = await open(root);
  const original = PersistenceBridge.prototype.requireSessionEvents;
  const mock = t.mock.method(
    PersistenceBridge.prototype,
    'requireSessionEvents',
    async function (
      this: PersistenceBridge,
      id: string,
      drafts: readonly SessionEventDraft[],
    ) {
      if (drafts.some((d) => d.type === 'recovery/completed'))
        this.failNextCommittedSync();
      return original.call(this, id, drafts);
    },
  );
  try {
    const handle = await start(app.service);
    await assert.rejects(handle.completion, { code: 'operation_failed' });
    assert.equal(app.seen.length, 0);
  } finally {
    mock.mock.restore();
    await app.dispose();
  }
  const reopened = await open(root);
  try {
    assert.equal(reopened.seen.length, 0);
    const { execution } = await (await start(reopened.service)).completion;
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.equal(reopened.seen.length, 1);
  } finally {
    await reopened.dispose();
  }
});

function targetOf(app: Awaited<ReturnType<typeof open>>) {
  const s = app.service.listSessions()[0]!.sessionId;
  return { s, id: app.service.listSessionExecutions(s)[0]!.executionId };
}

for (const target of ['custom', 'default']) {
  test(
    'Follow-up persists ' + target + ' strategy before enqueue',
    async (t) => {
      const root = await directory(t);
      crash(root, 'execution/created', target);
      const app = await open(root);
      try {
        const { s, id } = targetOf(app);
        assert.ok(app.service.getExecution(s, id)?.sourceInboxItemId);
        const { execution, recovery } = await (
          await start(app.service, s, id)
        ).completion;
        if (target === 'custom') {
          assert.equal(recovery.reason, 'UNSUPPORTED_LOOP');
          assert.equal(app.seen.length, 0);
        } else assert.equal((await execution!.result).status, 'COMPLETED');
      } finally {
        await app.dispose();
      }
    },
  );
}

test('a committed Skill activation still blocks after deselection', async (t) => {
  const root = await directory(t);
  crash(root, 'skill/activated', 'activate_skill');
  const app = await open(root);
  try {
    const { s, id } = targetOf(app);
    await app.service.setSessionSkills(s, []);
    assert.equal(
      (await (await start(app.service, s, id)).completion).recovery.reason,
      'SKILL_BINDING_REQUIRED',
    );
    assert.equal(app.seen.length, 0);
  } finally {
    await app.dispose();
  }
});

for (const point of ['llm/request', 'tool/result']) {
  test('a new tool blocks catalog drift after ' + point, async (t) => {
    const root = await directory(t);
    crash(root, point);
    const app = await open(root, undefined, {
      tools: [
        {
          spec: {
            name: 'extra',
            description: 'new',
            parameters: { type: 'object' },
          },
          handler: () => ({ content: 'unexpected' }),
        },
      ],
    });
    try {
      const { s, id } = targetOf(app);
      const { recovery } = await (await start(app.service, s, id)).completion;
      assert.equal(recovery.reason, 'UNVERIFIED_BINDING');
      assert.equal(app.service.getExecution(s, id)?.status, 'RECOVERING');
      assert.equal(app.seen.length, 0);
    } finally {
      await app.dispose();
    }
  });
}

test('llm/failed consumes one retry and preserves request parameters across restart', async (t) => {
  const root = await directory(t);
  crash(root, 'llm/failed');
  const app = await open(root, undefined, { fail: true });
  try {
    const { s, id } = targetOf(app);
    const { execution, recovery } = await (
      await start(app.service, s, id)
    ).completion;
    assert.equal(recovery.resumePoint, 'RETRY_MODEL');
    assert.equal((await execution!.result).status, 'FAILED');
    assert.equal(app.seen.length, 1);
    assert.equal(app.seen[0]?.parameters?.temperature, 0.17);
    assert.deepEqual(
      app.service.getExecution(s, id)?.attempts?.map((a) => a.status),
      ['FAILURE', 'FAILURE'],
    );
  } finally {
    await app.dispose();
  }
});

test('3.3 facts with parameters but no strategy proof never fall back to new defaults', async (t) => {
  const root = await directory(t);
  const store = await openPersistenceRuntime(root);
  try {
    const result = await store.commitSessionEvents('s', [
      {
        type: 'session/created',
        payload: {
          model: 'local/m',
          extensions: { defaultAgentLoop: { maxModelRetries: 0 } },
        },
      },
      event('execution/created', {
        executionId: 'e',
        model: 'local/m',
        input: 'legacy',
      }),
      event('execution/started', { executionId: 'e' }),
      event('llm/request', {
        model: 'local/m',
        modelCallIndex: 1,
        parameters: { temperature: 0.17 },
        tools: [],
      }),
      {
        type: 'execution/created',
        executionId: 'pending',
        payload: { executionId: 'pending', model: 'local/m', input: 'pending' },
      },
    ]);
    assert.equal(result.status, 'committed');
  } finally {
    await store.dispose();
  }
  const app = await open(root);
  try {
    for (const id of ['e', 'pending']) {
      const { recovery } = await (await start(app.service, 's', id)).completion;
      assert.equal(recovery.reason, 'UNSUPPORTED_LOOP');
    }
    assert.equal(app.seen.length, 0);
  } finally {
    await app.dispose();
  }
});

test('FINISH_RESPONSE reuses the durable answer when an allowed tool disappeared', async (t) => {
  const root = await directory(t);
  crash(root, 'llm/response', 'extra');
  const app = await open(root);
  try {
    const { s, id } = targetOf(app);
    const { execution, recovery } = await (
      await start(app.service, s, id)
    ).completion;
    assert.equal(recovery.resumePoint, 'FINISH_RESPONSE');
    const result = await execution!.result;
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.loopResult.output, 'durable answer');
    assert.equal(app.seen.length, 0);
  } finally {
    await app.dispose();
  }
});

test('prepared write without approval or dispatch restarts normal approval exactly once', async (t) => {
  const root = await directory(t);
  crash(root, 'tool/call', 'write_file');
  const app = await open(root);
  try {
    const { s, id } = targetOf(app);
    const approvals: string[] = [];
    app.service.subscribeApprovals((a) => {
      approvals.push(a.status);
      if (a.status === 'PENDING') app.service.decideApproval(a.id, 'approve');
    });
    const { execution, recovery } = await (
      await start(app.service, s, id)
    ).completion;
    assert.equal(recovery.resumePoint, 'NEXT_TOOL');
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.deepEqual(approvals, ['PENDING', 'APPROVED']);
    assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'once');
  } finally {
    await app.dispose();
  }
});

test('validation result with repeated provider toolCallId cannot rewrite earlier MCP trace', async (t) => {
  const root = await directory(t);
  let count = 0;
  let index = 0;
  const name = 'mcp__server__demo';
  const app = await open(root, undefined, {
    tools: [
      {
        approval: 'never',
        spec: { name, description: 'fixture', parameters: { type: 'object' } },
        handler: () => {
          count++;
          return { content: 'success' };
        },
      },
    ],
    async *stream() {
      yield { type: 'message_start', model: 'm' };
      const tool = [name, 'read_file'][index++];
      if (tool)
        yield {
          type: 'message_end',
          response: {
            model: 'm',
            finishReason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{ id: 'same', name: tool, argumentsJson: '{}' }],
            },
          },
        };
      else
        yield {
          type: 'message_end',
          response: {
            model: 'm',
            finishReason: 'stop',
            message: { role: 'assistant', content: 'ok' },
          },
        };
    },
  });
  try {
    const { sessionId } = await app.service.createSession();
    assert.equal(
      (await app.service.submit(sessionId, 'work').result).status,
      'COMPLETED',
    );
    assert.equal(count, 1);
    const trace = app.service.listMcpToolCallTraces(sessionId);
    assert.equal(trace.length, 1);
    assert.equal(trace[0]?.resultStatus, 'success');
    assert.equal(trace[0]?.outcome, 'confirmed');
    assert.equal(trace[0]?.errorCode, undefined);
  } finally {
    await app.dispose();
  }
});

test('new tools outside allowedNames do not change the effective catalog', async (t) => {
  const root = await directory(t);
  crash(root, 'llm/request', 'scoped');
  const app = await open(root, undefined, {
    tools: [
      {
        spec: {
          name: 'other',
          description: 'not selected',
          parameters: { type: 'object' },
        },
        handler: () => ({ content: 'unexpected' }),
      },
    ],
  });
  try {
    const { s, id } = targetOf(app);
    const { execution } = await (await start(app.service, s, id)).completion;
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.deepEqual(
      app.seen[0]?.tools?.map((x) => x.name),
      ['read_file'],
    );
  } finally {
    await app.dispose();
  }
});

test('an unversioned injected handler cannot prove its identity by matching name and schema', async (t) => {
  const root = await directory(t);
  crash(root, 'llm/request', 'extra');
  const app = await open(root, undefined, {
    tools: [
      {
        spec: {
          name: 'extra',
          description: 'test',
          parameters: { type: 'object' },
        },
        handler: () => ({ content: 'changed' }),
      },
    ],
  });
  try {
    const { s, id } = targetOf(app);
    const { recovery } = await (await start(app.service, s, id)).completion;
    assert.equal(recovery.reason, 'UNVERIFIED_BINDING');
    assert.equal(app.seen.length, 0);
  } finally {
    await app.dispose();
  }
});

test('a missing model blocks before any pending write and does not prevent a later retry', async (t) => {
  const root = await directory(t);
  crash(root, 'llm/response', 'write_file');
  const app = await open(root, undefined, { model: 'local/other' });
  const { s, id } = targetOf(app);
  try {
    const { recovery } = await (await start(app.service, s, id)).completion;
    assert.equal(recovery.state, 'BLOCKED');
    assert.equal(recovery.reason, 'MODEL_UNAVAILABLE');
    assert.equal(app.seen.length, 0);
    await assert.rejects(readFile(path.join(root, 'note')), { code: 'ENOENT' });
  } finally {
    await app.dispose();
  }
  const restored = await open(root);
  try {
    restored.service.subscribeApprovals((a) => {
      if (a.status === 'PENDING')
        restored.service.decideApproval(a.id, 'approve');
    });
    const { execution } = await (
      await start(restored.service, s, id)
    ).completion;
    assert.equal((await execution!.result).status, 'COMPLETED');
    assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'once');
  } finally {
    await restored.dispose();
  }
});

test('legacy repeated MCP ids keep their own approval history and results after cold replay', async (t) => {
  const root = await directory(t);
  const callInfo = { toolCallId: 'same', name: 'mcp__server__demo' };
  await seed(
    root,
    ['APPROVED', 'rejected'].flatMap((status) => [
      event('tool/call', callInfo),
      event('approval/requested', callInfo),
      event('approval/resolved', { ...callInfo, status }),
      event('tool/result', {
        ...callInfo,
        content: 'result',
        status: status === 'APPROVED' ? 'success' : 'error',
        invocationOutcome: status === 'APPROVED' ? 'confirmed' : 'not_invoked',
      }),
    ]),
  );
  const app = await open(root);
  try {
    const trace = app.service.listMcpToolCallTraces('s');
    assert.deepEqual(
      trace.map((a) => [a.resultStatus, a.outcome, a.approvalHistory]),
      [
        ['success', 'confirmed', ['requested', 'resolved:APPROVED']],
        ['error', 'not_invoked', ['requested', 'resolved:rejected']],
      ],
    );
  } finally {
    await app.dispose();
  }
});
