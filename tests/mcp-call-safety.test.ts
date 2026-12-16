import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { bootstrap } from '../src/composition/bootstrap.ts';
import type {
  ModelClient,
  ModelRequest,
  ModelResponse,
} from '../src/harness/contracts/model/index.ts';
import { createLogger } from '../src/runtime/logging/index.ts';
import {
  McpConnectionError,
  McpToolAdapter,
  parseMcpConfig,
  type McpToolCallInput,
  type McpToolCallResult,
  type McpToolDirectorySnapshot,
} from '../src/runtime/mcp/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  PersistenceError,
} from '../src/runtime/persistence/index.ts';
import {
  DefaultToolRegistry,
  GuardedToolExecutor,
} from '../src/runtime/tool/index.ts';
import { ApprovalService } from '../src/runtime/approval/index.ts';
import { WorkspaceAccessCoordinator } from '../src/runtime/workspace/index.ts';

const workspaceId = 'workspace-1';
const registeredName = 'mcp__remote__mutate';

function directory(): McpToolDirectorySnapshot {
  return {
    revision: 1,
    servers: {
      remote: {
        serverId: 'remote',
        protocolEra: 'modern',
        negotiatedProtocolVersion: '2026-07-28',
        generationId: 'generation-1',
        toolRevisions: { mutate: 'revision-1' },
        tools: [
          {
            name: 'mutate',
            inputSchema: { type: 'object', additionalProperties: false },
          },
        ],
      },
    },
  };
}

function serverConfigs() {
  return parseMcpConfig({
    servers: {
      remote: {
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
        workspace: {
          id: workspaceId,
          defaultAccess: 'write',
          toolAccess: {},
        },
      },
    },
    approval: { default: 'never', tools: {} },
  });
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-mcp-call-'));
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  await persistence.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: { workspaceId, name: 'workspace', rootPath: root },
    },
  ]);
  return { root, persistence };
}

interface Caller {
  calls: number;
  callTool(
    serverId: string,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult>;
}

function setup(
  caller: Caller,
  persistence: PersistenceBridge,
  coordinator = new WorkspaceAccessCoordinator(),
) {
  const config = serverConfigs();
  const registry = new DefaultToolRegistry();
  new McpToolAdapter(caller, {
    defaultApproval: config.approval.default,
    approval: config.approval.tools,
    serverConfigs: config.servers,
    persistence,
    coordinator,
  }).registerDirectory(directory(), registry);
  return {
    coordinator,
    registry,
    executor: new GuardedToolExecutor(registry, {
      coordinator,
      persistence,
      handlerSettleGraceMs: 10,
    }),
  };
}

test('Workspace写MCP在请求前提交intent，确认结果settled且固定绑定拒绝串用', async () => {
  const { root, persistence } = await fixture();
  const coordinator = new WorkspaceAccessCoordinator();
  const caller: Caller = {
    calls: 0,
    async callTool() {
      this.calls += 1;
      const projected = persistence.projections.workspaces.get(workspaceId);
      assert.equal(projected?.openIntents.size, 1);
      assert.equal(coordinator.hasActiveAccess(workspaceId), true);
      assert.equal(coordinator.listLiveMcpActivities(workspaceId).length, 1);
      return { content: [{ type: 'text', text: 'done' }], isError: false };
    },
  };
  const { executor, registry } = setup(caller, persistence, coordinator);
  try {
    assert.equal(registry.getMeta(registeredName)?.workspaceAccess, 'write');
    assert.equal(
      registry.getMeta(registeredName)?.fixedWorkspaceId,
      workspaceId,
    );
    const mismatch = await executor.execute(
      { id: 'wrong', name: registeredName, argumentsJson: '{}' },
      { workspaceId: 'workspace-2' },
    );
    assert.equal(mismatch.status, 'error');
    assert.equal(caller.calls, 0);

    const result = await executor.execute(
      { id: 'ok', name: registeredName, argumentsJson: '{}' },
      { workspaceId, executionId: 'execution-1' },
    );
    assert.equal(result.status, 'success');
    assert.equal(caller.calls, 1);
    assert.equal(
      persistence.projections.workspaces.get(workspaceId)?.openIntents.size,
      0,
    );
    assert.equal(coordinator.safety(workspaceId), 'NORMAL');
    assert.deepEqual(coordinator.listLiveMcpActivities(workspaceId), []);
  } finally {
    await persistence.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Server isError是确认结果；断连是不确定结果、只调用一次并置UNSAFE', async () => {
  const confirmedFixture = await fixture();
  const confirmedCaller: Caller = {
    calls: 0,
    async callTool() {
      this.calls += 1;
      return {
        content: [{ type: 'text', text: 'business failure' }],
        isError: true,
      };
    },
  };
  const confirmed = setup(confirmedCaller, confirmedFixture.persistence);
  try {
    const result = await confirmed.executor.execute(
      { id: 'reported', name: registeredName, argumentsJson: '{}' },
      { workspaceId },
    );
    assert.equal(result.status, 'error');
    assert.equal(confirmedCaller.calls, 1);
    assert.equal(confirmed.coordinator.safety(workspaceId), 'NORMAL');
    assert.equal(
      confirmedFixture.persistence.projections.workspaces.get(workspaceId)
        ?.openIntents.size,
      0,
    );
  } finally {
    await confirmedFixture.persistence.dispose();
    await fs.rm(confirmedFixture.root, { recursive: true, force: true });
  }

  const uncertainFixture = await fixture();
  const uncertainCaller: Caller = {
    calls: 0,
    async callTool() {
      this.calls += 1;
      throw new McpConnectionError('connection_closed');
    },
  };
  const uncertain = setup(uncertainCaller, uncertainFixture.persistence);
  try {
    const result = await uncertain.executor.execute(
      { id: 'disconnect', name: registeredName, argumentsJson: '{}' },
      { workspaceId },
    );
    assert.equal(result.status, 'error');
    assert.equal(uncertainCaller.calls, 1);
    assert.equal(uncertain.coordinator.safety(workspaceId), 'UNSAFE');
    assert.equal(
      uncertainFixture.persistence.projections.workspaces.get(workspaceId)
        ?.openIntents.size,
      1,
    );
  } finally {
    await uncertainFixture.persistence.dispose();
    await fs.rm(uncertainFixture.root, { recursive: true, force: true });
  }
});

test('intent提交失败严格阻断外部调用；遗留intent跨重启UNSAFE并可人工覆盖', async () => {
  const { root, persistence } = await fixture();
  const caller: Caller = {
    calls: 0,
    async callTool() {
      this.calls += 1;
      return {
        content: [{ type: 'text', text: 'unexpected' }],
        isError: false,
      };
    },
  };
  const secured = setup(caller, persistence);
  persistence.failNextCommittedSync();
  try {
    await assert.rejects(
      secured.executor.execute(
        { id: 'failed-intent', name: registeredName, argumentsJson: '{}' },
        { workspaceId },
      ),
    );
    assert.equal(caller.calls, 0);
    assert.equal(secured.coordinator.safety(workspaceId), 'UNSAFE');
  } finally {
    await persistence.dispose();
  }

  const recoveredRuntime = await openPersistenceRuntime(root);
  const recovered = new PersistenceBridge(recoveredRuntime);
  try {
    const workspace = recovered.projections.workspaces.get(workspaceId);
    assert.equal(workspace?.safety, 'UNSAFE');
    const covered = [...(workspace?.openIntents ?? [])];
    await recovered.requireWorkspaceRecords([
      {
        type: 'workspace/recovered',
        payload: { workspaceId, coveredActivityIds: covered },
      },
    ]);
  } finally {
    await recovered.dispose();
  }
  const reopened = await openPersistenceRuntime(root);
  try {
    assert.equal(
      reopened.projections.workspaces.get(workspaceId)?.safety,
      'NORMAL',
    );
  } finally {
    await reopened.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('timeout取消不重发Workspace写调用，未确认结果保持UNSAFE', async () => {
  const { root, persistence } = await fixture();
  let started!: () => void;
  const callStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const caller: Caller = {
    calls: 0,
    callTool(_serverId, input) {
      this.calls += 1;
      started();
      return new Promise((_resolve, reject) => {
        input.signal?.addEventListener(
          'abort',
          () => reject(new McpConnectionError('connection_cancelled')),
          { once: true },
        );
      });
    },
  };
  const secured = setup(caller, persistence);
  const abort = new AbortController();
  try {
    const executing = secured.executor.execute(
      { id: 'timeout', name: registeredName, argumentsJson: '{}' },
      { workspaceId, signal: abort.signal },
    );
    await callStarted;
    abort.abort();
    await assert.rejects(
      executing,
      (error: unknown) =>
        error instanceof Error && error.name === 'ToolExecutionError',
    );
    assert.equal(caller.calls, 1);
    assert.equal(secured.coordinator.safety(workspaceId), 'UNSAFE');
  } finally {
    await persistence.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('正式Composition仅在持久化安全链路下发布Workspace MCP工具', async () => {
  const dataRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'easy-agent-mcp-composition-'),
  );
  const workspaceRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'easy-agent-mcp-workspace-'),
  );
  const seededRuntime = await openPersistenceRuntime(dataRoot);
  const seeded = new PersistenceBridge(seededRuntime);
  await seeded.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: {
        workspaceId,
        name: 'workspace',
        rootPath: workspaceRoot,
      },
    },
  ]);
  await seeded.dispose();

  const requests: ModelRequest[] = [];
  const model: ModelClient = {
    generate: async () => {
      throw new Error('Default loop must use stream.');
    },
    async *stream(request) {
      requests.push(structuredClone(request));
      const response: ModelResponse =
        requests.length === 1
          ? {
              model: request.model,
              message: {
                role: 'assistant',
                content: null,
                toolCalls: [
                  {
                    id: 'composition-call',
                    name: registeredName,
                    argumentsJson: '{}',
                  },
                ],
              },
              finishReason: 'tool_calls',
            }
          : {
              model: request.model,
              message: { role: 'assistant', content: 'done' },
              finishReason: 'stop',
            };
      yield { type: 'message_start' as const, model: request.model };
      yield { type: 'message_end' as const, response };
    },
  };
  const fixturePath = fileURLToPath(
    new URL('./fixtures/mcp-stdio-server.ts', import.meta.url),
  );
  const logger = createLogger({
    level: 'error',
    destination: { write() {} },
  });
  const app = await bootstrap(
    {
      providers: {
        fixture: {
          type: 'openai-compatible',
          baseURL: 'https://provider.invalid/v1',
        },
      },
      models: ['fixture/model'],
      defaultModel: 'fixture/model',
      agent: { maxModelRetries: 2, maxToolResultTokens: 4096 },
      cli: { stream: true },
      logging: { level: 'error' },
      persistence: { dataDir: dataRoot },
      mcp: parseMcpConfig({
        servers: {
          remote: {
            transport: 'stdio',
            command: process.execPath,
            args: [fixturePath],
            workspace: {
              id: workspaceId,
              defaultAccess: 'write',
              toolAccess: {},
            },
          },
        },
        approval: { default: 'never', tools: {} },
      }),
    },
    {
      logger,
      providerFactories: {
        'openai-compatible': () => ({ client: model }),
      },
    },
  );
  try {
    const session = await app.service.createSession();
    const result = await app.service.submit(session.sessionId, 'write').result;
    assert.equal(result.status, 'COMPLETED');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]?.messages.at(-1), {
      role: 'tool',
      toolCallId: 'composition-call',
      content: 'fixture-write-complete',
      isError: false,
    });
  } finally {
    await app.dispose();
  }
  const reopened = await openPersistenceRuntime(dataRoot);
  try {
    const workspace = reopened.projections.workspaces.get(workspaceId);
    assert.equal(workspace?.safety, 'NORMAL');
    assert.equal(workspace?.openIntents.size, 0);
  } finally {
    await reopened.dispose();
    await fs.rm(dataRoot, { recursive: true, force: true });
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('approved Workspace write dispatches once and settles its own live MCP intent', async () => {
  const { root, persistence } = await fixture();
  const approval = new ApprovalService(persistence);
  const coordinator = new WorkspaceAccessCoordinator();
  const registry = new DefaultToolRegistry();
  let calls = 0;
  const caller: Caller = {
    calls: 0,
    async callTool() {
      calls++;
      const workspace = persistence.projections.workspaces.get(workspaceId)!;
      assert.equal(workspace.openIntents.size, 1);
      assert.ok(
        coordinator.ownsOpenIntents(workspaceId, workspace.openIntents),
      );
      return { content: [{ type: 'text', text: 'ok' }], isError: false };
    },
  };
  try {
    const sessionId = 'approval-session';
    await persistence.requireSessionEvents(sessionId, [
      { type: 'session/created', payload: { workspaceId } },
    ]);
    new McpToolAdapter(caller, {
      defaultApproval: 'always',
      serverConfigs: serverConfigs().servers,
      persistence,
      coordinator,
    }).registerDirectory(directory(), registry);
    const executor = new GuardedToolExecutor(registry, {
      approval,
      persistence,
      coordinator,
    });
    approval.subscribe((a) => {
      if (a.status === 'PENDING')
        void approval.decide(a.id, 'approve', sessionId);
    });
    const result = await executor.execute(
      { id: 'c', name: registeredName, argumentsJson: '{}' },
      { sessionId, executionId: 'e', workspaceId },
    );
    assert.equal(result.status, 'success');
    assert.equal(calls, 1);
    assert.equal(
      persistence.projections.workspaces.get(workspaceId)?.openIntents.size,
      0,
    );
    assert.equal(
      persistence.projections.workspaces.get(workspaceId)?.safety,
      'NORMAL',
    );
    assert.equal(coordinator.safety(workspaceId), 'NORMAL');
    assert.deepEqual(coordinator.listLiveMcpActivities(workspaceId), []);
  } finally {
    await persistence.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const failCommit of [false, true]) {
  test(
    `MCP write holds its lock through result commit while another Session approves (failCommit=${failCommit})`,
    { timeout: 15000 },
    async (t) => {
      const { root, persistence } = await fixture();
      const coordinator = new WorkspaceAccessCoordinator();
      const approval = new ApprovalService(persistence);
      const registry = new DefaultToolRegistry();
      const caller: Caller = {
        calls: 0,
        async callTool() {
          this.calls++;
          return { content: [{ type: 'text', text: 'done' }], isError: false };
        },
      };
      new McpToolAdapter(caller, {
        defaultApproval: 'always',
        serverConfigs: serverConfigs().servers,
        persistence,
        coordinator,
      }).registerDirectory(directory(), registry);
      const executor = new GuardedToolExecutor(registry, {
        approval,
        persistence,
        coordinator,
      });
      const endActivity = coordinator.endMcpActivity.bind(coordinator);
      const releases: string[] = [];
      t.mock.method(coordinator, 'endMcpActivity', (ws: string, id: string) => {
        releases.push(
          coordinator.hasActiveAccess(ws) ? coordinator.safety(ws) : 'unlocked',
        );
        endActivity(ws, id);
      });
      const commitStarted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const queued = Promise.withResolvers<void>();
      const commit = persistence.requireSessionAndWorkspace.bind(persistence);
      t.mock.method(
        persistence,
        'requireSessionAndWorkspace',
        async (...args: Parameters<typeof commit>) => {
          if (args[0] === 'first') {
            assert.equal(args[1][0]?.type, 'tool/result');
            assert.equal(args[2][0]?.type, 'workspace/mcp_call_settled');
            commitStarted.resolve();
            await release.promise;
            if (failCommit) throw new PersistenceError('io_failed');
          }
          return commit(...args);
        },
      );
      const secondPrompt = Promise.withResolvers<string>();
      approval.subscribe((a) => {
        if (a.status !== 'PENDING') return;
        if (a.sessionId === 'first')
          void approval.decide(a.id, 'approve', 'first');
        else secondPrompt.resolve(a.id);
      });
      const controller = new AbortController();
      const execute = (sessionId: string) =>
        executor.execute(
          { id: sessionId, name: registeredName, argumentsJson: '{}' },
          {
            sessionId,
            executionId: 'execution-' + sessionId,
            workspaceId,
            signal: controller.signal,
          },
        );
      const tasks: ReturnType<typeof execute>[] = [];
      try {
        for (const id of ['first', 'second'])
          await persistence.requireSessionEvents(id, [
            { type: 'session/created', payload: { workspaceId } },
          ]);
        const first = execute('first');
        tasks.push(first);
        await Promise.race([
          commitStarted.promise,
          first.then(() => assert.fail('missing result transaction')),
        ]);
        const run = coordinator.run.bind(coordinator);
        t.mock.method(
          coordinator,
          'run',
          (options: Parameters<typeof run>[0]) => {
            const pending = run(options);
            queued.resolve();
            return pending;
          },
        );
        const second = execute('second');
        tasks.push(second);
        const id = await Promise.race([
          secondPrompt.promise,
          second.then(() => assert.fail('missing second prompt')),
        ]);
        const prompt = approval.get(id, 'second');
        assert.equal(
          prompt?.actionable,
          true,
          prompt?.reason ?? 'missing actionable prompt',
        );
        assert.equal(coordinator.hasActiveAccess(workspaceId), true);
        assert.equal(
          (await approval.decide(id, 'approve', 'second')).status,
          'APPROVED',
        );
        await Promise.race([
          queued.promise,
          second.then(() => assert.fail('second did not wait for access')),
        ]);
        assert.equal(caller.calls, 1);
        assert.equal(
          persistence.projections.workspaces.get(workspaceId)?.openIntents.size,
          1,
        );
        release.resolve();
        if (failCommit) {
          await assert.rejects(first, { code: 'io_failed' });
          assert.equal((await second).status, 'error');
          assert.equal(caller.calls, 1);
          assert.equal(coordinator.safety(workspaceId), 'UNSAFE');
        } else {
          assert.equal((await first).status, 'success');
          assert.equal((await second).status, 'success');
          assert.equal(caller.calls, 2);
          assert.equal(coordinator.safety(workspaceId), 'NORMAL');
        }
        assert.deepEqual(
          releases,
          failCommit ? ['UNSAFE'] : ['NORMAL', 'NORMAL'],
        );
        assert.equal(approval.get(id, 'second')?.status, 'APPROVED');
        assert.equal(coordinator.hasActiveAccess(workspaceId), false);
        assert.deepEqual(coordinator.listLiveMcpActivities(workspaceId), []);
        assert.equal(
          persistence.projections.workspaces.get(workspaceId)?.openIntents.size,
          failCommit ? 1 : 0,
        );
      } finally {
        release.resolve();
        controller.abort();
        await Promise.allSettled(tasks);
        await persistence.dispose();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
}
