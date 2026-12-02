import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { DefaultAgentApplicationService } from '../src/application/index.ts';
import type { AgentManager } from '../src/harness/contracts/agent/index.ts';
import { ApprovalService } from '../src/runtime/approval/index.ts';
import { createLogger } from '../src/runtime/logging/index.ts';
import {
  connectMcpServer,
  initializeMcpRegistry,
  McpClientManager,
  McpConnectionError,
  McpRegistry,
  McpToolAdapter,
  createMcpRegisteredName,
  mcpConfigFromRegistry,
  parseMcpConfig,
  normalizeMcpToolDefinitions,
  materializeMcpToolResult,
  normalizeMcpToolCallResult,
  type McpConnection,
  type McpToolDefinition,
  type McpToolDirectorySnapshot,
} from '../src/runtime/mcp/index.ts';
import { createBoundedMcpFetch } from '../src/runtime/mcp/bounded-http-fetch.ts';
import { measureMcpJson } from '../src/runtime/mcp/json-capacity.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../src/runtime/persistence/index.ts';
import {
  DefaultToolRegistry,
  GuardedToolExecutor,
} from '../src/runtime/tool/index.ts';
import { WorkspaceAccessCoordinator } from '../src/runtime/workspace/index.ts';

const silent = createLogger({ destination: { write() {} } });
const managerStub = {
  listSessions: () => [],
  getSession: () => undefined,
} as unknown as AgentManager;
const models = { has: () => true, list: () => [] };
const name = 'mcp__remote__mutate';
const tool = (name: string): McpToolDefinition => ({
  name,
  inputSchema: { type: 'object' },
});
function directory(): McpToolDirectorySnapshot {
  return {
    revision: 1,
    servers: {
      remote: {
        serverId: 'remote',
        generationId: 'gen',
        toolRevisions: { mutate: 'rev' },
        negotiatedProtocolVersion: '2026-07-28',
        protocolEra: 'modern',
        tools: [tool('mutate')],
      },
    },
  };
}

class Connection implements McpConnection {
  readonly transport = 'streamable-http' as const;
  readonly requestedProtocolMode = 'auto' as const;
  readonly protocolEra = 'modern' as const;
  readonly negotiatedProtocolVersion = '2026-07-28';
  readonly processId = undefined;
  readonly serverId = '__proto__';
  async listTools() {
    return [tool('__proto__'), tool('constructor')];
  }
  async callTool() {
    return { content: [], isError: false };
  }
  onToolsChanged() {
    return () => {};
  }
  onUnavailable() {
    return () => {};
  }
  async close() {}
}

test('特殊Server与工具字典键经Registry重启加载；缺失覆盖不读取继承属性', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ea-proto-config-'));
  let runtime = await openPersistenceRuntime(root);
  try {
    let bridge = new PersistenceBridge(runtime);
    await bridge.requireWorkspaceRecords([
      {
        type: 'workspace/registered',
        payload: { workspaceId: 'ws', name: 'ws', rootPath: root },
      },
    ]);
    const config = parseMcpConfig({
      servers: Object.fromEntries([
        [
          '__proto__',
          {
            transport: 'streamable-http',
            url: 'http://localhost:3000/mcp',
            workspace: {
              id: 'ws',
              defaultAccess: 'write',
              toolAccess: JSON.parse('{"__proto__":"read"}'),
            },
          },
        ],
      ]),
    });
    await initializeMcpRegistry(bridge, config);
    await bridge.dispose();
    runtime = await openPersistenceRuntime(root);
    bridge = new PersistenceBridge(runtime);
    const restored = mcpConfigFromRegistry(bridge);
    assert.deepEqual(Object.keys(restored.servers), ['__proto__']);
    assert.equal(Object.getPrototypeOf(restored.servers), Object.prototype);
    assert.equal(
      Object.getOwnPropertyDescriptor(restored.servers, '__proto__')?.value
        .workspace.toolAccess.__proto__,
      'read',
    );
    const manager = new McpClientManager(restored, {
      connector: async () => new Connection(),
      logger: silent,
    });
    const registry = new McpRegistry(bridge, manager);
    const tools = new DefaultToolRegistry();
    new McpToolAdapter(manager, {
      configurationProvider: (id) => registry.get(id),
      persistence: bridge,
      coordinator: new WorkspaceAccessCoordinator(),
    }).attach(tools);
    try {
      await manager.start();
      assert.equal(manager.getServer('__proto__')?.state, 'CONNECTED');
      assert.equal(
        tools.getMeta(createMcpRegisteredName('__proto__', '__proto__'))
          ?.workspaceAccess,
        'read',
      );
      assert.equal(
        tools.getMeta(createMcpRegisteredName('__proto__', 'constructor'))
          ?.workspaceAccess,
        'write',
      );
    } finally {
      await manager.close();
    }
  } finally {
    await runtime.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('调用Outcome与结果存在性独立，断连/投影失败UNSAFE且重启Trace一致', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ea-outcome-'));
  let runtime = await openPersistenceRuntime(root);
  try {
    const bridge = new PersistenceBridge(runtime);
    await bridge.requireWorkspaceRecords([
      {
        type: 'workspace/registered',
        payload: { workspaceId: 'ws', name: 'ws', rootPath: root },
      },
    ]);
    const config = parseMcpConfig({
      servers: {
        remote: {
          transport: 'streamable-http',
          url: 'http://localhost:3000/mcp',
          workspace: { id: 'ws' },
        },
      },
    });
    const coordinator = new WorkspaceAccessCoordinator();
    let calls = 0;
    let behavior = 'disconnect';
    const caller = {
      async callTool() {
        calls++;
        if (behavior === 'disconnect')
          throw new McpConnectionError('transport_failed');
        if (behavior === 'projection')
          return { content: [{ type: 'unknown' }], isError: false };
        return {
          content: [{ type: 'text', text: 'business error' }],
          isError: true,
        };
      },
    };
    const view = () =>
      new DefaultAgentApplicationService(managerStub, {
        modelCatalog: models,
        persistence: bridge,
      }).listMcpToolCallTraces();
    for (const scenario of ['disconnect', 'projection', 'confirmed']) {
      behavior = scenario;
      coordinator.recover('ws');
      const tools = new DefaultToolRegistry();
      new McpToolAdapter(caller, {
        persistence: bridge,
        coordinator,
        serverConfigs: config.servers,
        defaultApproval: 'never',
      }).registerDirectory(directory(), tools);
      const executor = new GuardedToolExecutor(tools, {
        persistence: bridge,
        coordinator,
        logger: silent,
      });
      const result = await executor.execute(
        { id: scenario, name, argumentsJson: '{}' },
        { sessionId: 'audit', executionId: scenario, workspaceId: 'ws' },
      );
      assert.equal(result.status, 'error');
      const trace = view().find((item) => item.toolCallId === scenario)!;
      assert.equal(trace.uncertain, scenario !== 'confirmed');
      assert.equal(
        trace.outcome,
        scenario === 'confirmed' ? 'confirmed' : 'outcome_unknown',
      );
      assert.equal(
        coordinator.safety('ws'),
        scenario === 'confirmed' ? 'NORMAL' : 'UNSAFE',
      );
    }
    assert.equal(calls, 3);
    assert.equal(bridge.projections.workspaces.get('ws')?.openIntents.size, 2);
    // Approval persistence failure occurs after tool/call but before the Handler.
    const tools = new DefaultToolRegistry();
    new McpToolAdapter(caller, { persistence: bridge }).registerDirectory(
      directory(),
      tools,
    );
    const approval = new ApprovalService();
    approval.subscribe((request) => {
      bridge.failNextProjectionRefresh();
      approval.decide(request.id, 'approve');
    });
    const executor = new GuardedToolExecutor(tools, {
      persistence: bridge,
      approval,
      logger: silent,
    });
    await assert.rejects(
      executor.execute(
        { id: 'before-send', name, argumentsJson: '{}' },
        { sessionId: 'audit', executionId: 'before-send' },
      ),
    );
    assert.equal(calls, 3);
    const before = view().find((item) => item.toolCallId === 'before-send')!;
    assert.equal(before.resultStatus, undefined);
    assert.equal(before.uncertain, false);
    assert.equal(before.outcome, 'not_invoked');
    const phases = (traces: ReturnType<typeof view>) =>
      traces.map(
        ({
          toolCallId,
          invocationPhase,
          outcome,
          uncertain,
          resultStatus,
        }) => ({
          toolCallId,
          invocationPhase,
          outcome,
          uncertain,
          resultStatus,
        }),
      );
    const expected = phases(view());
    await bridge.dispose();
    runtime = await openPersistenceRuntime(root);
    const restored = new DefaultAgentApplicationService(managerStub, {
      modelCatalog: models,
      persistence: new PersistenceBridge(runtime),
    });
    assert.deepEqual(phases(restored.listMcpToolCallTraces()), expected);
  } finally {
    await runtime.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('JSON大小计数准确且在clone前限制整个定义与控制字符名称', () => {
  for (const value of [
    {
      text: '\u0000\n\r\t"\\工具😀\ud800\udfff',
      values: [null, -0, true, 1e20],
    },
    JSON.parse('{"__proto__":{"x":1}}'),
  ]) {
    const expected = Buffer.byteLength(JSON.stringify(value));
    assert.equal(measureMcpJson(value, expected), expected);
    assert.throws(() => measureMcpJson(value, expected - 1));
  }
  for (const extension of [
    { description: 'x'.repeat(2 * 1024 * 1024) },
    { _meta: { text: 'x'.repeat(2 * 1024 * 1024) } },
    { icons: [{ src: 'x'.repeat(2 * 1024 * 1024) }] },
  ]) {
    assert.throws(
      () =>
        normalizeMcpToolDefinitions([{ ...tool('safe'), ...extension }], {
          maxTools: 2,
          maxSchemaBytes: 128,
        }),
      { discoveryCode: 'definition_limit_exceeded' },
    );
  }
  for (const name of ['fake\ncommand', 'fake\x1b[31m', 'fake\u0085command']) {
    assert.throws(
      () =>
        normalizeMcpToolDefinitions([tool(name)], {
          maxTools: 2,
          maxSchemaBytes: 128,
        }),
      { discoveryCode: 'invalid_tool_definition' },
    );
  }
  assert.throws(
    () =>
      normalizeMcpToolDefinitions([tool('ok')], {
        maxTools: 1,
        maxSchemaBytes: 128,
        maxDefinitionBytes: 16,
      }),
    { discoveryCode: 'definition_limit_exceeded' },
  );
});

test('Base64先按解码长度拒绝容量越界，再校验和解码，不创建Artifact', async () => {
  assert.throws(
    () =>
      normalizeMcpToolCallResult({
        content: Array.from({ length: 129 }, () => ({
          type: 'text',
          text: '',
        })),
      }),
    { code: 'capacity_exceeded' },
  );
  let puts = 0;
  const artifactStore = {
    async put() {
      puts++;
      throw new Error('must not allocate/persist');
    },
  };
  for (const data of ['!'.repeat(128), 'AAAA'.repeat(32)]) {
    await assert.rejects(
      materializeMcpToolResult(
        {
          content: [{ type: 'image', mimeType: 'image/png', data }],
          isError: false,
        },
        { maxTotalBytes: 8, artifactStore },
      ),
      { code: 'capacity_exceeded' },
    );
  }
  assert.equal(puts, 0);
});

function fakeResponse(chunks: string[], headers: Record<string, string>) {
  let reads = 0;
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = chunks[reads++];
          if (next === undefined) controller.close();
          else controller.enqueue(new TextEncoder().encode(next));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers },
  );
  const fetch: typeof globalThis.fetch = async () => response;
  return { fetch, reads: () => reads, cancelled: () => cancelled };
}

test('HTTP在Content-Length/分块/SSE解析前限流并取消，SSE按完整事件而非连接累计', async () => {
  const declared = fakeResponse(['x'.repeat(128)], { 'content-length': '128' });
  await assert.rejects(
    createBoundedMcpFetch(32, declared.fetch)('https://fixture.invalid'),
    { code: 'response_limit_exceeded' },
  );
  assert.equal(declared.reads(), 0);
  assert.equal(declared.cancelled(), true);
  for (const headers of [
    { 'content-type': 'application/json' },
    { 'content-type': 'text/event-stream' },
  ]) {
    const source = fakeResponse(
      Array.from({ length: 100 }, () => 'x'.repeat(16)),
      headers,
    );
    const response = await createBoundedMcpFetch(
      32,
      source.fetch,
    )('https://fixture.invalid');
    await assert.rejects(response.text(), { code: 'response_limit_exceeded' });
    assert.equal(source.reads(), 3);
    assert.equal(source.cancelled(), true);
  }
  for (const delimiter of ['\n', '\r', '\r\n']) {
    const event = `data: ok${delimiter}${delimiter}`;
    const source = fakeResponse(
      Array.from({ length: 40 }, () => event)
        .join('')
        .split(''),
      { 'content-type': 'text/event-stream' },
    );
    const response = await createBoundedMcpFetch(
      Buffer.byteLength(event),
      source.fetch,
    )('https://fixture.invalid');
    assert.equal(await response.text(), event.repeat(40));
  }
});

test('真实SDK HTTP JSON/SSE超限及时拒绝单次调用并关闭，不重放', async () => {
  for (const mediaType of ['application/json', 'text/event-stream']) {
    let calls = 0;
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405);
        response.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString()) as {
        id?: number;
        method: string;
      };
      if (message.id === undefined) {
        response.writeHead(202);
        response.end();
        return;
      }
      if (message.method === 'initialize') {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            },
          }),
        );
      } else {
        calls++;
        response.setHeader('content-type', mediaType);
        // Chunked, without Content-Length; SSE never reaches an event delimiter.
        response.write(
          mediaType === 'text/event-stream' ? 'data: ' : '{"padding":"',
        );
        response.end('x'.repeat(4096));
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const config = parseMcpConfig({
      servers: {
        remote: {
          transport: 'streamable-http',
          url: `http://127.0.0.1:${address.port}/mcp`,
          protocol: { mode: 'legacy' },
          maxResponseBytes: 1024,
        },
      },
    }).servers.remote!;
    let connection: McpConnection | undefined;
    try {
      connection = await connectMcpServer('remote', config, { logger: silent });
      await assert.rejects(
        connection.callTool({
          name: 'huge',
          arguments: {},
          signal: AbortSignal.timeout(2000),
        }),
        (error: unknown) =>
          error instanceof McpConnectionError &&
          error.code !== 'connection_timeout',
      );
      assert.equal(calls, 1);
    } finally {
      await connection?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
