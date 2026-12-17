import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import {
  bootstrap,
  resolveConfig,
  createLogger,
  hasSteer,
  type ModelClient,
  type ModelRequest,
  type SessionExecution,
} from '../src/index.ts';
import { runCli } from '../src/application/cli/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  sessionEventsPath,
  resolveLayout,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';

async function temp(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ea36-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function config(root: string) {
  return resolveConfig({
    fileConfig: {
      providers: {
        local: {
          type: 'openai-compatible',
          baseURL: 'http://127.0.0.1:9',
          apiKey: 'test',
        },
      },
      models: ['local/m', 'local/other'],
      defaultModel: 'local/m',
      persistence: { dataDir: root },
      workspace: { path: root },
    },
  });
}
async function open(
  root: string,
  before?: (request: ModelRequest) => Promise<void>,
) {
  const seen: ModelRequest[] = [];
  const client: ModelClient = {
    generate() {
      throw Error('unexpected generate');
    },
    async *stream(request) {
      seen.push(request);
      await before?.(request);
      yield { type: 'message_start', model: 'm' };
      const write = request.messages.at(-1)?.content === 'write';
      yield {
        type: 'message_end',
        response: {
          model: 'm',
          finishReason: write ? 'tool_calls' : 'stop',
          message: write
            ? {
                role: 'assistant',
                content: null,
                toolCalls: [
                  {
                    name: 'write_file',
                    id: 'call',
                    argumentsJson: '{"path":"note","content":"once"}',
                  },
                ],
              }
            : { role: 'assistant', content: 'done' },
        },
      };
    },
  };
  const app = await bootstrap(config(root), {
    logger: createLogger({ destination: { write() {} } }),
    providerFactories: { 'openai-compatible': () => ({ client }) },
  });
  return { ...app, seen };
}
async function completed(execution: SessionExecution) {
  const result = await execution.result;
  assert.equal(result.status, 'COMPLETED');
  return execution.executionId;
}
function users(request: ModelRequest) {
  return request.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content);
}

test('E3 分支、父子并发、FIFO、多级回到祖先、重启与删除引用', async (t) => {
  const root = await temp(t);
  const first = await open(root);
  const s = first.service;
  const { sessionId: p } = await s.createSession({
    context: {
      messages: [{ role: 'system', content: 'initial' }],
      data: { key: 1 },
    },
    config: { tools: { allowedNames: [] } },
  });
  const ids: string[] = [];
  for (let i = 1; i <= 5; i++) ids.push(await completed(s.submit(p, 'E' + i)));
  const file = sessionEventsPath(resolveLayout(root), p);
  const before = await readFile(file, 'utf8');
  const { sessionId: c } = await s.branchSession(p, ids[2]!);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(s.listSessionExecutions(c), []);
  assert.equal(s.getExecution(c, ids[2]!), undefined);
  assert.equal(s.getSessionWorkspaceId(p), s.getSessionWorkspaceId(c));
  const w = s.getSessionWorkspaceId(c)!;
  assert.equal(s.getWorkspaceStatus(w).sessionRefs, 2);
  assert.equal(await s.deleteSession(p), false);
  assert.deepEqual(
    s.getSessionHistory(c).map((x) => x.executionId),
    ids.slice(0, 3),
  );
  await s.setSessionModel(p, 'local/other');
  const [e6, f1, f2, sibling] = await Promise.all([
    completed(s.submit(p, 'E6')),
    completed(s.submit(c, 'F1')),
    completed(s.submit(c, 'F2')),
    s.branchSession(p, ids[2]!),
  ]);
  assert.equal(s.getSessionModel(sibling.sessionId), 'local/m');
  assert.equal(s.getSessionModel(c), 'local/m');
  assert.notEqual(sibling.sessionId, c);
  assert.deepEqual(users(first.seen.find((r) => users(r).at(-1) === 'F2')!), [
    'E1',
    'E2',
    'E3',
    'F1',
    'F2',
  ]);
  assert.deepEqual(
    s.getSessionHistory(p).map((x) => x.executionId),
    [...ids, e6],
  );
  await assert.rejects(s.branchSession(c, ids[3]!), {
    code: 'ANCHOR_NOT_VISIBLE',
  });
  await assert.rejects(s.branchSession(p, f1), { code: 'ANCHOR_NOT_VISIBLE' });
  const { sessionId: d } = await s.branchSession(c, f1);
  const { sessionId: b } = await s.branchSession(c, ids[1]!);
  assert.deepEqual(
    s.getSessionHistory(d).map((x) => x.executionId),
    [...ids.slice(0, 3), f1],
  );
  assert.deepEqual(
    s.getSessionHistory(b).map((x) => x.executionId),
    ids.slice(0, 2),
  );
  assert.deepEqual(
    s.getSessionLineage(b).map((x) => x.sessionId),
    [p, c, b],
  );
  assert.equal(s.getSessionLineage(b).at(-1)?.origin?.anchorSessionId, p);
  assert.equal(s.listSessionBranches(c).length, 2);
  assert.equal(await s.deleteSession(c), false);
  await first.dispose();
  const second = await open(root);
  try {
    const api = second.service;
    assert.deepEqual(
      api.getSessionHistory(c).map((x) => x.executionId),
      [...ids.slice(0, 3), f1, f2],
    );
    for (const [id, expected] of [
      [b, ['E1', 'E2']],
      [d, ['E1', 'E2', 'E3', 'F1']],
      [c, ['E1', 'E2', 'E3', 'F1', 'F2']],
    ] as const) {
      await completed(api.submit(id, 'next'));
      const request = second.seen.at(-1)!;
      assert.deepEqual(users(request), [...expected, 'next']);
      assert.equal(
        request.messages.filter(
          (m) => m.role === 'system' && m.content === 'initial',
        ).length,
        1,
      );
      assert.equal(request.tools?.length ?? 0, 0);
    }
    assert.equal(api.getWorkspaceStatus(w).sessionRefs, 5);
    for (const id of [b, d, c, sibling.sessionId, p])
      assert.equal(await api.deleteSession(id), true);
    assert.equal(api.getWorkspaceStatus(w).sessionRefs, 0);
  } finally {
    await second.dispose();
  }
});

async function seed(root: string, extra: SessionEventDraft[] = []) {
  const runtime = await openPersistenceRuntime(root);
  try {
    await new PersistenceBridge(runtime).requireSessionEvents('root', [
      { type: 'session/created', payload: { model: 'local/m' } },
      {
        type: 'execution/created',
        executionId: 'e',
        payload: { model: 'local/m' },
      },
      {
        type: 'execution/completed',
        executionId: 'e',
        payload: {
          context: {
            messages: [{ role: 'user', content: 'saved' }],
            data: { source: 'e' },
          },
        },
      },
      ...extra,
    ]);
  } finally {
    await runtime.dispose();
  }
}
for (const point of ['before', 'prepared', 'operations', 'committed']) {
  test(
    '故障注入 ' + point + ' 后连续两次冷启动，分支 ID 与引用唯一',
    async (t) => {
      const root = await temp(t);
      await seed(root);
      const exit = spawnSync(
        process.execPath,
        ['tests/fixtures/branch-crash.ts', root, point],
        { timeout: 15000, encoding: 'utf8' },
      );
      assert.equal(exit.status, 77, exit.stderr);
      for (let i = 0; i < 2; i++) {
        const app = await open(root);
        try {
          const s = app.service;
          assert.deepEqual(
            s.listSessionBranches('root').map((x) => x.sessionId),
            point === 'before' ? [] : ['fixed-child'],
          );
          assert.equal(app.seen.length, 0);
          if (point !== 'before') {
            assert.equal(await s.deleteSession('root'), false);
            const result = await s.submit('fixed-child', 'child' + i).result;
            assert.equal(result.status, 'COMPLETED');
            assert.deepEqual(
              users(app.seen[0]!),
              i ? ['saved', 'child0', 'child1'] : ['saved', 'child0'],
            );
          }
        } finally {
          await app.dispose();
        }
      }
    },
  );
}

test('旧日志和无效锚点拒绝，旧 root 可继续；恢复、取消与查询限于本会话', async (t) => {
  const root = await temp(t);
  const events: SessionEventDraft[] = [];
  for (const [id, type, payload] of [
    ['empty', 'completed', {}],
    ['legacy', 'completed', { messages: [{ role: 'user', content: 'delta' }] }],
    ['failed', 'failed', {}],
    ['cancelled', 'cancelled', {}],
    ['interrupted', 'interrupted_detected', {}],
  ] as const)
    events.push(
      { type: 'execution/created', executionId: id, payload: {} },
      { type: 'execution/' + type, executionId: id, payload },
    );
  await seed(root, events);
  const app = await open(root);
  try {
    const s = app.service;
    for (const id of ['failed', 'cancelled', 'interrupted'])
      await assert.rejects(s.branchSession('root', id), {
        code: 'ANCHOR_NOT_COMPLETED',
      });
    for (const id of ['empty', 'legacy'])
      await assert.rejects(s.branchSession('root', id), {
        code: 'ANCHOR_CONTEXT_UNAVAILABLE',
      });
    await completed(s.submit('root', 'continue'));
    assert.deepEqual(users(app.seen[0]!), ['saved', 'delta', 'continue']);
    const { sessionId: c } = await s.branchSession('root', 'e');
    assert.equal(
      (await s.recoverExecution(c, 'interrupted')).status,
      'NOT_FOUND',
    );
    assert.equal(
      (await s.cancelExecution(c, 'interrupted')).status,
      'NOT_FOUND',
    );
    await completed(s.submit(c, 'fork'));
    assert.deepEqual(users(app.seen[1]!), ['saved', 'fork']);
  } finally {
    await app.dispose();
  }
});

test('运行与排队期间，提前到达的 Follow-up 不进入分支，已接受 Steer 仅出现一次', async (t) => {
  const root = await temp(t);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const app = await open(root, async (r) => {
    if (r.messages.at(-1)?.content === 'E3') {
      entered.resolve();
      await release.promise;
    }
  });
  const s = app.service;
  try {
    assert.ok(hasSteer(s));
    const { sessionId: p } = await s.createSession();
    const run = s.submit(p, 'E3');
    await entered.promise;
    const queued = s.submit(p, 'queued');
    const receipt = await s.submitFollowUp(p, 'E4');
    const steer = await s.submitSteer(p, run.executionId, 'adjust');
    await assert.rejects(s.branchSession(p, run.executionId), {
      code: 'ANCHOR_NOT_COMPLETED',
    });
    await assert.rejects(s.branchSession(p, queued.executionId), {
      code: 'ANCHOR_NOT_COMPLETED',
    });
    release.resolve();
    const { sessionId: c } = await s.branchSession(p, await completed(run));
    assert.equal(s.getSteer(p, steer.inboxItemId)?.outcome, 'ACCEPTED');
    assert.equal(s.getSteer(c, steer.inboxItemId), undefined);
    assert.equal(
      (await s.cancelInboxItem(c, receipt.inboxItemId)).status,
      'NOT_FOUND',
    );
    assert.equal(s.getSessionQueue(c).pendingFollowUps.length, 0);
    assert.deepEqual(s.listSessionExecutions(c), []);
    await completed(s.submit(c, 'F1'));
    await completed(queued);
    assert.deepEqual(users(app.seen.find((r) => users(r).at(-1) === 'F1')!), [
      'E3',
      'adjust',
      'F1',
    ]);
  } finally {
    release.resolve();
    await app.dispose();
  }
});

test('共享实时 Workspace，父审批和运行控制隔离，工具事实不重放，新写入独立审批', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  const s = app.service;
  try {
    assert.ok(hasSteer(s));
    const { sessionId: p } = await s.createSession();
    const e = await completed(s.submit(p, 'start'));
    const pending = Promise.withResolvers<string>();
    s.subscribeApprovals((a) => {
      if (a.status === 'PENDING') pending.resolve(a.id);
    });
    const run = s.submit(p, 'write');
    const id = await Promise.race([
      pending.promise,
      run.result.then(() => assert.fail('missing approval')),
    ]);
    const { sessionId: c } = await s.branchSession(p, e);
    assert.equal(s.listPendingApprovals(c).length, 0);
    assert.equal(s.getSessionQueue(c).runningExecution, undefined);
    assert.equal(s.getApproval(c, id), undefined);
    await assert.rejects(s.decideApproval(c, id, 'approve'));
    assert.equal(
      (await s.cancelExecution(c, run.executionId)).status,
      'NOT_FOUND',
    );
    await assert.rejects(s.submitSteer(c, run.executionId, 'cross'));
    await completed(s.submit(c, 'independent'));
    assert.equal(s.listPendingApprovals(p).length, 1);
    await s.decideApproval(p, id, 'approve');
    const { sessionId: d } = await s.branchSession(p, await completed(run));
    const fresh = Promise.withResolvers<string>();
    let prompts = 0;
    s.subscribeApprovals((a) => {
      if (a.status === 'PENDING') {
        prompts++;
        fresh.resolve(a.id);
      }
    });
    await completed(s.submit(d, 'continue'));
    const messages = app.seen.at(-1)!.messages;
    assert.equal(messages.filter((m) => m.role === 'tool').length, 1);
    assert.equal(
      messages.filter((m) => m.role === 'assistant' && m.toolCalls?.length)
        .length,
      1,
    );
    assert.equal(prompts, 0);
    assert.equal(await readFile(path.join(root, 'note'), 'utf8'), 'once');
    const retry = s.submit(d, 'write');
    const next = await Promise.race([
      fresh.promise,
      retry.result.then(() => assert.fail('missing new approval')),
    ]);
    assert.notEqual(next, id);
    await s.decideApproval(d, next, 'reject');
    await completed(retry);
  } finally {
    await app.dispose();
  }
});

test('创建与删除竞争，先获得父生命周期锁的一方决定结果', async (t) => {
  const root = await temp(t);
  await seed(root);
  const app = await open(root);
  try {
    const s = app.service;
    const [a, deleted, b] = await Promise.all([
      s.branchSession('root', 'e'),
      s.deleteSession('root'),
      s.branchSession('root', 'e'),
    ]);
    assert.equal(deleted, false);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(s.listSessionBranches('root').length, 2);
    await s.deleteSession(a.sessionId);
    await s.deleteSession(b.sessionId);
    const [remove, branch] = await Promise.allSettled([
      s.deleteSession('root'),
      s.branchSession('root', 'e'),
    ]);
    assert.deepEqual(remove, { status: 'fulfilled', value: true });
    assert.equal(branch.status, 'rejected');
    assert.equal(s.listSessions().length, 0);
  } finally {
    await app.dispose();
  }
});

for (const fault of [
  'failNextProjectionRefresh',
  'failNextCommittedSync',
] as const) {
  test('提交故障 ' + fault + ' 不发布半成品，不允许删除来源', async (t) => {
    const root = await temp(t);
    await seed(root);
    const app = await open(root);
    const original = PersistenceBridge.prototype.requireSessionEvents;
    const mock = t.mock.method(
      PersistenceBridge.prototype,
      'requireSessionEvents',
      function (
        this: PersistenceBridge,
        id: string,
        drafts: SessionEventDraft[],
      ) {
        if (id !== 'root') this[fault]();
        return original.call(this, id, drafts);
      },
    );
    try {
      await assert.rejects(app.service.branchSession('root', 'e'), {
        code: 'BRANCH_COMMIT_FAILED',
      });
      assert.equal(app.service.listSessions().length, 1);
      assert.equal(await app.service.deleteSession('root'), false);
    } finally {
      mock.mock.restore();
      await app.dispose();
    }
    const again = await open(root);
    try {
      const children = again.service.listSessionBranches('root');
      assert.equal(children.length, 1);
      await completed(again.service.submit(children[0]!.sessionId, 'after'));
      assert.deepEqual(users(again.seen[0]!), ['saved', 'after']);
    } finally {
      await again.dispose();
    }
  });
}

test('CLI 创建、树、历史及切换，错误不中断当前 Session', async (t) => {
  const root = await temp(t);
  await seed(root);
  const app = await open(root);
  const io = { output: new PassThrough(), error: new PassThrough() };
  let out = '',
    err = '';
  const created = Promise.withResolvers<void>();
  io.output.on('data', (chunk) => {
    out += String(chunk);
    if (out.includes('已创建分支')) created.resolve();
  });
  io.error.on('data', (chunk) => {
    err += String(chunk);
  });
  async function* input() {
    yield '/session branch unknown\n';
    yield '/session branch e\n';
    yield '/session tree\n';
    await created.promise;
    const child = app.service.listSessionBranches('root')[0]!;
    yield '/session switch ' + child.sessionId + '\n';
    yield '/session history\n';
    yield '/session switch root\n';
    yield '/exit\n';
  }
  const status = await runCli(['chat'], {
    ...io,
    input: Readable.from(input(), { highWaterMark: 1 }),
    loadConfig: async () => config(root),
    bootstrap: async () => app,
  });
  assert.equal(status, 0);
  assert.match(out, /已创建分支/);
  assert.match(out, /child .*parent=root anchor=root\/e/);
  assert.match(out, /inherited e origin=root/);
  assert.match(out, /已切换至 Session root/);
  assert.match(err, /ANCHOR_NOT_VISIBLE/);
});

async function registerDemo(
  root: string,
  s: Awaited<ReturnType<typeof open>>['service'],
) {
  const dir = path.join(root, '.agents', 'skills', 'demo');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    '---\nname: demo\ndescription: Demo test workflow.\n---\nProtected directive.\n',
  );
  const candidate = (await s.discoverSkills({ scope: 'workspace' })).skills[0]!;
  const { registrationId: id } = await s.registerSkill({
    discoveryId: candidate.discoveryId,
    confirmedDigest: candidate.candidateDigest!,
  });
  return id;
}

test('模型和 Skill 取自锚点，后续修改不漂移；已禁用的能力拒绝绑定', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  try {
    const s = app.service;
    const id = await registerDemo(root, s);
    const { sessionId: p } = await s.createSession();
    await s.setSessionSkills(p, [id]);
    const e = await completed(
      s.submit(p, 'start', {
        config: {
          model: { name: 'local/other', parameters: { temperature: 0.25 } },
        },
      }),
    );
    await s.setSessionSkills(p, []);
    const { sessionId: c } = await s.branchSession(p, e);
    assert.deepEqual(s.getSessionSkills(c), [id]);
    assert.equal(s.getSessionModel(c), 'local/other');
    assert.deepEqual(s.getSessionSkills(p), []);
    await completed(s.submit(c, 'next'));
    assert.equal(app.seen.at(-1)?.parameters?.temperature, 0.25);
    await s.disableSkill(id);
    await assert.rejects(s.branchSession(p, e), {
      code: 'BINDING_UNAVAILABLE',
    });
    assert.equal(s.listSessionBranches(p).length, 1);
  } finally {
    await app.dispose();
  }
});

test('RECOVERING、未注册模型、缺失工具和孤立工具结果不可作为有效分支', async (t) => {
  const root = await temp(t);
  const events: SessionEventDraft[] = [];
  for (const id of ['model', 'tool', 'broken', 'recovery']) {
    events.push({
      type: 'execution/created',
      executionId: id,
      payload: {
        model: id === 'model' ? 'removed/m' : 'local/m',
        allowedNames: id === 'tool' ? ['gone'] : [],
      },
    });
    if (id === 'recovery') {
      events.push(
        {
          type: 'execution/interrupted_detected',
          executionId: id,
          payload: {},
        },
        {
          type: 'recovery/created',
          executionId: id,
          payload: { recoveryId: 'r' },
        },
      );
    } else
      events.push({
        type: 'execution/completed',
        executionId: id,
        payload: {
          context: {
            messages:
              id === 'broken'
                ? [{ role: 'tool', content: 'orphan', toolCallId: 'x' }]
                : [],
          },
        },
      });
  }
  await seed(root, events);
  const app = await open(root);
  try {
    const s = app.service;
    for (const id of ['model', 'tool'])
      await assert.rejects(s.branchSession('root', id), {
        code: 'BINDING_UNAVAILABLE',
      });
    await assert.rejects(s.branchSession('root', 'broken'), {
      code: 'ANCHOR_CONTEXT_UNAVAILABLE',
    });
    await assert.rejects(s.branchSession('root', 'recovery'), {
      code: 'ANCHOR_NOT_COMPLETED',
    });
    const { sessionId: c } = await s.branchSession('root', 'e');
    assert.equal(s.getSessionQueue(c).runningExecution, undefined);
    assert.equal((await s.recoverExecution(c, 'recovery')).status, 'NOT_FOUND');
  } finally {
    await app.dispose();
  }
});

test('重放拒绝循环、缺失父节点和错误的完成事件引用', async (t) => {
  for (const kind of ['cycle', 'missing', 'wrong-commit']) {
    const root = await temp(t);
    await seed(root);
    const store = await openPersistenceRuntime(root);
    const commit = store.projections.executions.get('e')!.contextCommit!;
    const result = await store.commitSessionEvents('child', [
      {
        type: 'session/created',
        payload: {
          origin: {
            parentSessionId:
              kind === 'cycle'
                ? 'child'
                : kind === 'missing'
                  ? 'missing'
                  : 'root',
            anchorSessionId: 'root',
            branchFromExecutionId: 'e',
            anchorContextCommitId:
              kind === 'wrong-commit' ? 'other' : commit.id,
          },
        },
      },
    ]);
    assert.equal(result.status, 'committed');
    await store.dispose();
    await assert.rejects(openPersistenceRuntime(root), {
      code: 'corrupt_store',
    });
  }
});

test('运行期间锚点落盘内容与 Journal 不符时不创建 child', async (t) => {
  const root = await temp(t);
  await seed(root);
  const app = await open(root);
  try {
    const file = sessionEventsPath(resolveLayout(root), 'root');
    const original = await readFile(file, 'utf8');
    await writeFile(file, original.replace('saved', 'modified'));
    await assert.rejects(app.service.branchSession('root', 'e'), {
      code: 'BRANCH_COMMIT_FAILED',
    });
    assert.equal(app.service.listSessions().length, 1);
  } finally {
    await app.dispose();
  }
});

test('运行中子日志丢失，父删除被拒且不发布残缺投影', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  const s = app.service;
  try {
    const { sessionId: p } = await s.createSession();
    const e = await completed(s.submit(p, 'start'));
    const { sessionId: c } = await s.branchSession(p, e);
    const file = sessionEventsPath(resolveLayout(root), c);
    const body = await readFile(file, 'utf8');
    const journal = resolveLayout(root).journalFile;
    const before = await readFile(journal, 'utf8');
    await rm(file);
    assert.equal(await s.deleteSession(p), false);
    assert.equal(s.listSessionBranches(p)[0]?.sessionId, c);
    assert.equal(await readFile(journal, 'utf8'), before);
    await writeFile(file, body);
    assert.equal(await s.deleteSession(c), true);
    assert.equal(await s.deleteSession(p), true);
  } finally {
    await app.dispose();
  }
});

async function injectUnregisteredDelete(root: string, child: string) {
  const file = sessionEventsPath(resolveLayout(root), child);
  const body = await readFile(file, 'utf8');
  const created = JSON.parse(body.split('\n')[0]!) as object;
  await writeFile(
    file,
    body +
      JSON.stringify({
        ...created,
        id: 'extra',
        sequence: 99,
        type: 'session/deleted',
        payload: {},
      }) +
      '\n',
  );
  return () => writeFile(file, body);
}

async function seedBranch(root: string) {
  const app = await open(root);
  try {
    const s = app.service;
    const { sessionId: parent } = await s.createSession();
    const e = await completed(s.submit(parent, 'start'));
    const { sessionId: child } = await s.branchSession(parent, e);
    return { parent, child, workspace: s.getSessionWorkspaceId(child)! };
  } finally {
    await app.dispose();
  }
}

for (const mode of ['普通刷新', '冷启动']) {
  test(mode + '拒绝借用已提交事务 ID 的未登记子分支删除', async (t) => {
    const root = await temp(t);
    const { parent, child, workspace } = await seedBranch(root);
    const journal = resolveLayout(root).journalFile;
    const before = await readFile(journal, 'utf8');
    if (mode === '普通刷新') {
      const runtime = await openPersistenceRuntime(root);
      try {
        const previous = runtime.projections.sessions.get(child);
        assert.equal(previous?.origin?.parentSessionId, parent);
        const restore = await injectUnregisteredDelete(root, child);
        await assert.rejects(runtime.refreshProjections(), {
          code: 'corrupt_store',
        });
        assert.equal(runtime.projections.sessions.get(child), previous);
        assert.equal(previous.removed, false);
        assert.ok(
          runtime.projections.workspaceSessionRefs.get(workspace)?.has(child),
        );
        await restore();
        await runtime.refreshProjections();
      } finally {
        await runtime.dispose();
      }
    } else {
      const restore = await injectUnregisteredDelete(root, child);
      await assert.rejects(
        async () => {
          const runtime = await openPersistenceRuntime(root);
          await runtime.dispose();
        },
        { code: 'corrupt_store' },
      );
      await restore();
    }
    assert.equal(await readFile(journal, 'utf8'), before);
    const reopened = await open(root);
    try {
      assert.equal(
        reopened.service.listSessionBranches(parent)[0]?.sessionId,
        child,
      );
      assert.equal(await reopened.service.deleteSession(parent), false);
    } finally {
      await reopened.dispose();
    }
  });
}

test('配置、目录、Skill 和来源事实均须匹配原 Journal，额外伪造的删除也被拒绝', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  const s = app.service;
  try {
    const id = await registerDemo(root, s);
    const { sessionId: p } = await s.createSession();
    await s.setSessionSkills(p, [id]);
    const e = await completed(s.submit(p, 'start'));
    const { sessionId: c } = await s.branchSession(p, e);
    const layout = resolveLayout(root);
    const journal = await readFile(layout.journalFile, 'utf8');
    for (const [sid, type, change] of [
      [p, 'execution/created', { model: 'local/other' }],
      [p, 'llm/request', { tools: [] }],
      [p, 'skill/selection_changed', { skillIds: [] }],
      [p, 'execution/completed', { boundSkillIds: [] }],
      [c, 'session/created', { origin: undefined }],
    ] as const) {
      const file = sessionEventsPath(layout, sid);
      const original = await readFile(file, 'utf8');
      const lines = original.trimEnd().split('\n');
      const index = lines.findIndex((line) =>
        line.includes('"type":"' + type + '"'),
      );
      assert.ok(index >= 0);
      const event = JSON.parse(lines[index]!) as {
        payload: Record<string, unknown>;
      };
      Object.assign(event.payload, change);
      lines[index] = JSON.stringify(event);
      await writeFile(file, lines.join('\n') + '\n');
      await assert.rejects(s.branchSession(c, e), {
        code: 'BRANCH_COMMIT_FAILED',
      });
      assert.equal(await s.deleteSession(p), false);
      await writeFile(file, original);
    }
    await injectUnregisteredDelete(root, c);
    assert.equal(await s.deleteSession(p), false);
    assert.equal(await readFile(layout.journalFile, 'utf8'), journal);
    assert.equal(s.listSessionBranches(p)[0]?.sessionId, c);
  } finally {
    await app.dispose();
  }
});

test('锚点没有 Skill 时仅临时隐藏控制工具，分支仍遵守显式选择和空白名单', async (t) => {
  const root = await temp(t);
  const app = await open(root);
  const s = app.service;
  try {
    const id = await registerDemo(root, s);
    const controls = [
      'activate_skill',
      'read_skill_resource',
      'prepare_skill_script',
    ];
    const offered = () =>
      app.seen
        .at(-1)!
        .tools?.map((tool) => tool.name)
        .filter((name) => controls.includes(name)) ?? [];
    for (const allowedNames of [undefined, [], ['activate_skill']]) {
      const { sessionId: p } = await s.createSession(
        allowedNames ? { config: { tools: { allowedNames } } } : {},
      );
      const e = await completed(s.submit(p, 'before'));
      assert.deepEqual(offered(), []);
      const { sessionId: c } = await s.branchSession(p, e);
      for (const sid of [p, c]) {
        await s.setSessionSkills(sid, [id]);
        await completed(s.submit(sid, 'after'));
        assert.deepEqual(offered(), allowedNames ?? controls);
      }
    }
  } finally {
    await app.dispose();
  }
});

for (const add of [true, false]) {
  test(
    'started 后改变选择，分支重启以实际 Skill Binding 为准 ' +
      (add ? '添加' : '清空'),
    async (t) => {
      const root = await temp(t);
      const app = await open(root);
      const s = app.service;
      let p: string, e: string, expected: string[];
      try {
        const id = await registerDemo(root, s);
        expected = add ? [id] : [];
        p = (await s.createSession()).sessionId;
        const previous = add ? [] : [id];
        await s.setSessionSkills(p, previous);
        const original = PersistenceBridge.prototype.requireSessionEvents;
        const mock = t.mock.method(
          PersistenceBridge.prototype,
          'requireSessionEvents',
          async function (
            this: PersistenceBridge,
            sid: string,
            drafts: SessionEventDraft[],
          ) {
            const result = await original.call(this, sid, drafts);
            if (sid === p && drafts.some((d) => d.type === 'execution/started'))
              await s.setSessionSkills(p, expected);
            if (sid === p && drafts.some((d) => d.type === 'llm/request'))
              await s.setSessionSkills(p, previous);
            return result;
          },
        );
        e = await completed(s.submit(p, 'anchor'));
        mock.mock.restore();
        assert.equal(
          app.seen[0]?.messages.some((m) => m.content?.includes(id)),
          add,
        );
        assert.deepEqual(s.getSessionSkills(p), previous);
      } finally {
        await app.dispose();
      }
      const again = await open(root);
      try {
        const { sessionId: c } = await again.service.branchSession(p, e);
        assert.deepEqual(again.service.getSessionSkills(c), expected);
        await completed(again.service.submit(c, 'continue'));
        assert.equal(
          again.seen[0]!.tools?.some((tool) => tool.name === 'activate_skill'),
          add,
        );
      } finally {
        await again.dispose();
      }
    },
  );
}

test('旧增量贡献可见历史但不可独立分支，按提交顺序截断且不重复', async (t) => {
  const root = await temp(t);
  await seed(root, [
    { type: 'execution/created', executionId: 'old', payload: {} },
    {
      type: 'execution/completed',
      executionId: 'old',
      payload: { messages: [{ role: 'user', content: 'legacy' }] },
    },
  ]);
  const app = await open(root);
  try {
    const s = app.service;
    const e = await completed(s.submit('root', 'new'));
    const { sessionId: c } = await s.branchSession('root', e);
    const child = await completed(s.submit(c, 'child'));
    assert.deepEqual(users(app.seen.at(-1)!), [
      'saved',
      'legacy',
      'new',
      'child',
    ]);
    const { sessionId: d } = await s.branchSession(c, child);
    const history = s.getSessionHistory(d);
    assert.deepEqual(
      history.map((x) => x.executionId),
      ['e', 'old', e, child],
    );
    assert.deepEqual(history[1], {
      executionId: 'old',
      status: 'COMPLETED',
      originSessionId: 'root',
      inherited: true,
      contextCommitted: false,
    });
    await assert.rejects(s.branchSession(d, 'old'), {
      code: 'ANCHOR_CONTEXT_UNAVAILABLE',
    });
    const { sessionId: b } = await s.branchSession(d, 'e');
    assert.deepEqual(
      s.getSessionHistory(b).map((x) => x.executionId),
      ['e'],
    );
    await assert.rejects(s.branchSession(b, 'old'), {
      code: 'ANCHOR_NOT_VISIBLE',
    });
  } finally {
    await app.dispose();
  }
});

test('分支共享 UNSAFE，审批不能绕过写入阻断', async (t) => {
  const root = await temp(t),
    app = await open(root),
    s = app.service;
  const { sessionId: p } = await s.createSession();
  const e = await completed(s.submit(p, 'anchor'));
  const w = s.getSessionWorkspaceId(p)!;
  await app.dispose();
  const store = await openPersistenceRuntime(root);
  await new PersistenceBridge(store).requireWorkspaceRecords([
    { type: 'workspace/unsafe', payload: { workspaceId: w } },
  ]);
  await store.dispose();
  const app2 = await open(root);
  try {
    const api = app2.service;
    const { sessionId: c } = await api.branchSession(p, e);
    assert.equal(api.getSessionWorkspaceId(c), w);
    api.subscribeApprovals((a) => {
      if (a.status === 'PENDING')
        void api.decideApproval(c, a.id, 'approve').catch(() => {});
    });
    const result = await api.submit(c, 'write').result;
    assert.equal(api.getWorkspaceStatus(w).safety, 'UNSAFE');
    assert.equal(result.status, 'FAILED');
    await assert.rejects(readFile(path.join(root, 'note'), 'utf8'), {
      code: 'ENOENT',
    });
  } finally {
    await app2.dispose();
  }
});
