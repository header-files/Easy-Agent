import assert from 'node:assert/strict';
import { createServer, type Server as HttpServer } from 'node:http';
import { test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { createLogger } from '../src/runtime/logging/index.ts';
import {
  connectMcpServer,
  McpClientManager,
  McpConnectionError,
  McpToolDiscoveryError,
  normalizeMcpToolDefinitions,
  parseMcpConfig,
  type McpConnection,
  type McpToolDefinition,
  type McpToolsChangedListener,
  type McpUnavailableListener,
} from '../src/runtime/mcp/index.ts';
import {
  connectMcpServerWithBindings,
  type McpSdkAdapterBindings,
} from '../src/runtime/mcp/sdk-adapter.ts';

const silentLogger = createLogger({
  level: 'error',
  destination: { write: () => {} },
});

function config(ids: readonly string[]) {
  return parseMcpConfig({
    servers: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          transport: 'streamable-http',
          url: `http://localhost:3000/${id}`,
        },
      ]),
    ),
  });
}

function tool(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    description: `${name} description`,
    inputSchema: { type: 'object' as const },
    ...extra,
  };
}

class FakeConnection implements McpConnection {
  readonly serverId: string;
  readonly transport = 'streamable-http' as const;
  readonly requestedProtocolMode = 'auto' as const;
  readonly protocolEra = 'modern' as const;
  readonly negotiatedProtocolVersion = '2026-07-28';
  readonly processId = undefined;
  closeCount = 0;
  closeError = false;
  toolCallCount = 0;
  private tools: readonly McpToolDefinition[];
  private readonly changed = new Set<McpToolsChangedListener>();
  private readonly unavailable = new Set<McpUnavailableListener>();

  constructor(serverId: string, tools: readonly McpToolDefinition[]) {
    this.serverId = serverId;
    this.tools = tools;
  }

  listTools = async (): Promise<readonly McpToolDefinition[]> => this.tools;

  callTool = async () => {
    this.toolCallCount += 1;
    return { content: [{ type: 'text', text: 'fixture' }], isError: false };
  };

  onToolsChanged(listener: McpToolsChangedListener): () => void {
    this.changed.add(listener);
    return () => this.changed.delete(listener);
  }

  onUnavailable(listener: McpUnavailableListener): () => void {
    this.unavailable.add(listener);
    return () => this.unavailable.delete(listener);
  }

  close = async (): Promise<void> => {
    this.closeCount += 1;
    if (this.closeError) throw new Error('fixture cleanup failure');
  };

  replaceTools(tools: readonly McpToolDefinition[]): void {
    this.tools = tools;
    for (const listener of this.changed) listener(undefined);
  }

  failRefresh(error: McpConnectionError): void {
    for (const listener of this.changed) listener(error);
  }

  disconnect(): void {
    const error = new McpConnectionError('connection_closed');
    for (const listener of this.unavailable) listener(error);
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for state.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('工具定义规范化执行数量、Schema、重复名称限制并冻结快照', () => {
  const normalized = normalizeMcpToolDefinitions([tool('alpha')], {
    maxTools: 2,
    maxSchemaBytes: 128,
  });
  assert.ok(Object.isFrozen(normalized));
  assert.ok(Object.isFrozen(normalized[0]));
  assert.ok(Object.isFrozen(normalized[0]?.inputSchema));
  assert.throws(
    () =>
      normalizeMcpToolDefinitions([tool('same'), tool('same')], {
        maxTools: 2,
        maxSchemaBytes: 128,
      }),
    (error: unknown) =>
      error instanceof McpToolDiscoveryError &&
      error.discoveryCode === 'duplicate_tool_name',
  );
  assert.throws(
    () =>
      normalizeMcpToolDefinitions([tool('one'), tool('two')], {
        maxTools: 1,
        maxSchemaBytes: 128,
      }),
    (error: unknown) =>
      error instanceof McpToolDiscoveryError &&
      error.discoveryCode === 'tool_limit_exceeded',
  );
  assert.throws(
    () =>
      normalizeMcpToolDefinitions(
        [
          tool('large', {
            inputSchema: { type: 'object', x: 'x'.repeat(200) },
          }),
        ],
        { maxTools: 2, maxSchemaBytes: 64 },
      ),
    (error: unknown) =>
      error instanceof McpToolDiscoveryError &&
      error.discoveryCode === 'schema_limit_exceeded',
  );
});

test('三Server启动故障隔离且连接并发受限，401不进入自动重连', async () => {
  let active = 0;
  let maximum = 0;
  const calls = new Map<string, number>();
  const manager = new McpClientManager(config(['one', 'bad', 'two']), {
    logger: silentLogger,
    maxConcurrentConnections: 2,
    maxReconnectAttempts: 3,
    connector: async (serverId) => {
      calls.set(serverId, (calls.get(serverId) ?? 0) + 1);
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      if (serverId === 'bad') {
        throw new McpConnectionError('authentication_failed', { status: 401 });
      }
      return new FakeConnection(serverId, [tool(`${serverId}-tool`)]);
    },
  });
  try {
    await manager.start();
    assert.equal(maximum, 2);
    assert.deepEqual(Object.keys(manager.getDirectory().servers).sort(), [
      'one',
      'two',
    ]);
    assert.equal(manager.getServer('bad')?.state, 'UNAVAILABLE');
    assert.equal(
      manager.getServer('bad')?.lastError?.code,
      'authentication_failed',
    );
    assert.equal(manager.getServer('bad')?.reconnectAttempt, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.get('bad'), 1);
  } finally {
    await manager.close();
  }
});

test('Tools Changed先构建完整新目录再原子替换，旧快照保持不变', async () => {
  const connection = new FakeConnection('tools', [tool('old')]);
  const manager = new McpClientManager(config(['tools']), {
    logger: silentLogger,
    maxReconnectAttempts: 0,
    connector: async () => connection,
  });
  try {
    await manager.start();
    const oldDirectory = manager.getDirectory();
    connection.replaceTools([tool('new')]);
    await waitFor(
      () => manager.getDirectory().revision > oldDirectory.revision,
    );
    assert.equal(oldDirectory.servers.tools?.tools[0]?.name, 'old');
    assert.equal(manager.getDirectory().servers.tools?.tools[0]?.name, 'new');

    connection.failRefresh(new McpConnectionError('tool_discovery_failed'));
    await waitFor(() => manager.getServer('tools')?.state === 'UNAVAILABLE');
    assert.equal(manager.getDirectory().servers.tools, undefined);
    assert.equal(manager.getServer('tools')?.lastKnownTools[0]?.name, 'new');
  } finally {
    await manager.close();
  }
});

test('官方SDK Legacy tools/list_changed通知触发Manager重新发现并发布', async () => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  let definitions = [tool('before-notification')];
  const server = new Server(
    { name: 'notification-fixture', version: '1.0.0' },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler('tools/list', () => ({ tools: definitions }));
  await server.connect(serverTransport);
  const bindings: McpSdkAdapterBindings = {
    createClient: (info, options) => new Client(info, options),
    createTransport: () => ({
      transport: clientTransport,
      processId: () => undefined,
      close: () => clientTransport.close(),
    }),
  };
  const parsed = parseMcpConfig({
    servers: {
      notify: {
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
        protocol: { mode: 'legacy' },
      },
    },
  });
  const manager = new McpClientManager(parsed, {
    logger: silentLogger,
    maxReconnectAttempts: 0,
    connector: (serverId, serverConfig, options) =>
      connectMcpServerWithBindings(serverId, serverConfig, options, bindings),
  });
  try {
    await manager.start();
    const previous = manager.getDirectory();
    definitions = [tool('after-notification')];
    await server.sendToolListChanged();
    await waitFor(() => manager.getDirectory().revision > previous.revision);
    assert.equal(
      manager.getDirectory().servers.notify?.tools[0]?.name,
      'after-notification',
    );
  } finally {
    await manager.close();
    await server.close();
  }
});

test('运行断连立即撤下目录，退避重连后重新发现且绝不重放旧Tool Call', async () => {
  const first = new FakeConnection('restart', [tool('before')]);
  const second = new FakeConnection('restart', [tool('after')]);
  const queue = [first, second];
  let connectCount = 0;
  const manager = new McpClientManager(config(['restart']), {
    logger: silentLogger,
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    reconnectJitterRatio: 0,
    maxReconnectAttempts: 2,
    connector: async () => {
      connectCount += 1;
      const connection = queue.shift();
      assert.ok(connection);
      return connection;
    },
  });
  try {
    await manager.start();
    first.disconnect();
    await waitFor(() => manager.getDirectory().servers.restart === undefined);
    assert.equal(
      manager.getServer('restart')?.lastKnownTools[0]?.name,
      'before',
    );
    await waitFor(
      () =>
        connectCount === 2 &&
        manager.getServer('restart')?.state === 'CONNECTED',
    );
    assert.equal(connectCount, 2);
    assert.equal(first.closeCount, 1);
    assert.equal(
      manager.getDirectory().servers.restart?.tools[0]?.name,
      'after',
    );
    assert.equal(first.toolCallCount + second.toolCallCount, 0);
  } finally {
    await manager.close();
  }
});

test('有界指数重连耗尽后保持UNAVAILABLE且关闭会清理计时器', async () => {
  let attempts = 0;
  const manager = new McpClientManager(config(['down']), {
    logger: silentLogger,
    reconnectInitialDelayMs: 2,
    reconnectMaxDelayMs: 4,
    reconnectMultiplier: 2,
    reconnectJitterRatio: 0,
    maxReconnectAttempts: 2,
    connector: async () => {
      attempts += 1;
      throw new McpConnectionError('transport_failed');
    },
  });
  await manager.start();
  await waitFor(() => attempts === 3);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(attempts, 3);
  assert.equal(manager.getServer('down')?.state, 'UNAVAILABLE');
  assert.equal(manager.getServer('down')?.reconnectAttempt, 2);
  await manager.close();
  assert.equal(manager.getServer('down')?.state, 'CLOSED');
});

test('旧连接清理失败时不创建可能重复的重连进程', async () => {
  const connection = new FakeConnection('cleanup', [tool('before')]);
  let attempts = 0;
  const manager = new McpClientManager(config(['cleanup']), {
    logger: silentLogger,
    reconnectInitialDelayMs: 1,
    reconnectMaxDelayMs: 1,
    reconnectJitterRatio: 0,
    maxReconnectAttempts: 2,
    connector: async () => {
      attempts += 1;
      return connection;
    },
  });
  try {
    await manager.start();
    connection.closeError = true;
    connection.disconnect();
    await waitFor(
      () => manager.getServer('cleanup')?.lastError?.code === 'cleanup_failed',
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(attempts, 1);
    assert.equal(manager.getServer('cleanup')?.reconnectAttempt, 0);
  } finally {
    connection.closeError = false;
    await assert.rejects(
      manager.close(),
      (error: unknown) =>
        error instanceof McpConnectionError && error.code === 'cleanup_failed',
    );
  }
});

async function closeHttpServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function startPagedServer(cyclic: boolean): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const handler = createMcpHandler(
    () => {
      const server = new Server(
        { name: 'paged-tools', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler('tools/list', ({ params }) => {
        const cursor = params?.cursor;
        if (cursor === undefined) {
          return { tools: [tool('page-1')], nextCursor: 'a' };
        }
        if (cursor === 'a') {
          return { tools: [tool('page-2')], nextCursor: 'b' };
        }
        return {
          tools: [tool('page-3')],
          ...(cyclic ? { nextCursor: 'a' } : {}),
        };
      });
      return server;
    },
    { responseMode: 'json' },
  );
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      const body = Buffer.concat(chunks);
      const result = await handler.fetch(
        new Request(
          `http://127.0.0.1:${address.port}${request.url ?? '/mcp'}`,
          {
            method: request.method ?? 'GET',
            headers,
            ...(body.length === 0 ? {} : { body }),
          },
        ),
      );
      response.statusCode = result.status;
      result.headers.forEach((value, name) => response.setHeader(name, value));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      response.statusCode = 500;
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      await handler.close();
      await closeHttpServer(server);
    },
  };
}

test('真实SDK完整聚合分页；游标循环触发页数上限且不发布半成品', async () => {
  for (const cyclic of [false, true]) {
    const fixture = await startPagedServer(cyclic);
    const parsed = parseMcpConfig({
      servers: {
        paged: { transport: 'streamable-http', url: fixture.url },
      },
    });
    const manager = new McpClientManager(parsed, {
      logger: silentLogger,
      maxListPages: 3,
      maxReconnectAttempts: 0,
      connector: connectMcpServer,
      environment: {},
    });
    try {
      await manager.start();
      if (cyclic) {
        assert.equal(manager.getServer('paged')?.state, 'UNAVAILABLE');
        assert.equal(
          manager.getServer('paged')?.lastError?.code,
          'tool_discovery_failed',
        );
        assert.equal(manager.getDirectory().servers.paged, undefined);
        assert.deepEqual(manager.getServer('paged')?.lastKnownTools, []);
      } else {
        assert.equal(manager.getServer('paged')?.state, 'CONNECTED');
        assert.deepEqual(
          manager.getDirectory().servers.paged?.tools.map((item) => item.name),
          ['page-1', 'page-2', 'page-3'],
        );
      }
    } finally {
      await manager.close();
      await fixture.close();
    }
  }
});
