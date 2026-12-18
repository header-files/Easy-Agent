import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type {
  ClientOptions,
  ConnectOptions,
  Implementation,
  Transport,
} from '@modelcontextprotocol/client';
import {
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/client';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { createLogger } from '../src/runtime/logging/index.ts';
import {
  McpConnectionError,
  parseMcpConfig,
} from '../src/runtime/mcp/index.ts';
import {
  clientOptions,
  connectMcpServerWithBindings,
  MODERN_MCP_PROTOCOL_VERSION,
  versionNegotiation,
  type McpSdkAdapterBindings,
} from '../src/runtime/mcp/sdk-adapter.ts';
import { connectMcpServer } from '../src/runtime/mcp/index.ts';
import type { McpTransportHandle } from '../src/runtime/mcp/transport-factory.ts';

function onlyServer(config: unknown) {
  const servers = parseMcpConfig({ servers: { fixture: config } }).servers;
  const server = servers.fixture;
  assert.ok(server);
  return server;
}

test('SDK选项只声明空Capabilities、关闭input_required自动完成并精确映射协议模式', () => {
  assert.deepEqual(clientOptions('legacy').capabilities, {});
  assert.deepEqual(clientOptions('modern').inputRequired, {
    autoFulfill: false,
  });
  assert.equal(clientOptions('auto').enforceStrictCapabilities, true);
  assert.deepEqual(versionNegotiation('legacy'), { mode: 'legacy' });
  assert.deepEqual(versionNegotiation('auto'), { mode: 'auto' });
  assert.deepEqual(versionNegotiation('modern'), {
    mode: { pin: MODERN_MCP_PROTOCOL_VERSION },
  });
});

function fakeBindings(
  options: {
    createError?: Error;
    connectError?: Error;
    closeError?: Error;
    callError?: Error;
  } = {},
): {
  bindings: McpSdkAdapterBindings;
  captured: {
    clientInfo?: Implementation;
    clientOptions?: ClientOptions;
    client?: ReturnType<McpSdkAdapterBindings['createClient']>;
    connectOptions: ConnectOptions | undefined;
    clientClose: number;
    transportClose: number;
  };
} {
  const captured: {
    clientInfo?: Implementation;
    clientOptions?: ClientOptions;
    client?: ReturnType<McpSdkAdapterBindings['createClient']>;
    connectOptions: ConnectOptions | undefined;
    clientClose: number;
    transportClose: number;
  } = { connectOptions: undefined, clientClose: 0, transportClose: 0 };
  const transport = {
    start: async () => {},
    send: async () => {},
    close: async () => {},
  } satisfies Transport;
  const handle: McpTransportHandle = {
    transport,
    processId: () => 123,
    close: async () => {
      captured.transportClose += 1;
      if (options.closeError) throw options.closeError;
    },
  };
  const bindings: McpSdkAdapterBindings = {
    createTransport: () => handle,
    createClient: (info: Implementation, sdkOptions: ClientOptions) => {
      captured.clientInfo = info;
      captured.clientOptions = sdkOptions;
      if (options.createError) throw options.createError;
      const client: ReturnType<McpSdkAdapterBindings['createClient']> = {
        connect: async (
          _transport: Transport,
          connectOptions?: ConnectOptions,
        ) => {
          captured.connectOptions = connectOptions;
          if (options.connectError) throw options.connectError;
        },
        close: async () => {
          captured.clientClose += 1;
        },
        listTools: async () => ({ tools: [] }),
        callTool: async () => {
          if (options.callError) throw options.callError;
          return { content: [], isError: false };
        },
        getProtocolEra: () => 'modern' as const,
        getNegotiatedProtocolVersion: () => MODERN_MCP_PROTOCOL_VERSION,
      };
      captured.client = client;
      return client;
    },
  };
  return { bindings, captured };
}

test('连接生命周期传递有界超时并幂等关闭Client与Transport', async () => {
  const { bindings, captured } = fakeBindings();
  const config = onlyServer({
    transport: 'streamable-http',
    url: 'http://localhost:3000/mcp',
    protocol: { mode: 'modern' },
    connectTimeoutMs: 3210,
  });
  const connection = await connectMcpServerWithBindings(
    'fixture',
    config,
    { environment: {} },
    bindings,
  );

  const { name, version } = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(captured.clientInfo, { name, version });
  assert.deepEqual(captured.clientOptions?.capabilities, {});
  assert.equal(captured.clientOptions?.inputRequired?.autoFulfill, false);
  assert.equal(captured.connectOptions?.timeout, 3210);
  assert.equal(captured.connectOptions?.maxTotalTimeout, 3210);
  assert.equal(connection.processId, 123);
  await Promise.all([connection.close(), connection.close()]);
  assert.equal(captured.clientClose, 1);
  assert.equal(captured.transportClose, 1);
});

test('SDK适配层透传分页上限、Tools Changed和真实断连信号', async () => {
  const { bindings, captured } = fakeBindings();
  const connection = await connectMcpServerWithBindings(
    'fixture',
    onlyServer({
      transport: 'streamable-http',
      url: 'http://localhost:3000/mcp',
    }),
    { environment: {}, listMaxPages: 7 },
    bindings,
  );
  assert.equal(captured.clientOptions?.listMaxPages, 7);
  assert.equal(captured.clientOptions?.listChanged?.tools?.autoRefresh, false);
  let changed = 0;
  let unavailable = 0;
  connection.onToolsChanged(() => {
    changed += 1;
  });
  connection.onUnavailable(() => {
    unavailable += 1;
  });
  captured.clientOptions?.listChanged?.tools?.onChanged(null, null);
  captured.client?.onclose?.();
  assert.equal(changed, 1);
  assert.equal(unavailable, 1);
  await connection.close();
  captured.client?.onclose?.();
  assert.equal(unavailable, 1);
});

test('连接失败清理资源并将认证、超时和协商错误映射为稳定分类', async () => {
  const cases = [
    {
      error: new SdkHttpError(
        SdkErrorCode.ClientHttpAuthentication,
        'secret upstream message',
        { status: 401 },
      ),
      code: 'authentication_failed',
    },
    {
      error: new SdkError(SdkErrorCode.RequestTimeout, 'secret timeout'),
      code: 'connection_timeout',
    },
    {
      error: new SdkError(
        SdkErrorCode.EraNegotiationFailed,
        'secret negotiation',
      ),
      code: 'protocol_incompatible',
    },
  ] as const;
  const config = onlyServer({
    transport: 'streamable-http',
    url: 'http://localhost:3000/mcp',
  });

  for (const item of cases) {
    const { bindings, captured } = fakeBindings({ connectError: item.error });
    await assert.rejects(
      connectMcpServerWithBindings(
        'fixture',
        config,
        { environment: {} },
        bindings,
      ),
      (error: unknown) =>
        error instanceof McpConnectionError && error.code === item.code,
    );
    assert.equal(captured.clientClose, 1);
    assert.equal(captured.transportClose, 1);
  }
});

test('SDK Client构造失败也关闭已创建Transport且不泄漏原始错误', async () => {
  const { bindings, captured } = fakeBindings({
    createError: new Error('private constructor failure'),
  });
  await assert.rejects(
    connectMcpServerWithBindings(
      'fixture',
      onlyServer({
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
      }),
      { environment: {} },
      bindings,
    ),
    (error: unknown) =>
      error instanceof McpConnectionError &&
      error.code === 'transport_failed' &&
      !String(error).includes('private constructor failure'),
  );
  assert.equal(captured.clientClose, 0);
  assert.equal(captured.transportClose, 1);
});

test('tools/call远端方法消失或参数失配映射为明确契约变更', async () => {
  for (const code of [
    ProtocolErrorCode.MethodNotFound,
    ProtocolErrorCode.InvalidParams,
  ]) {
    const { bindings } = fakeBindings({
      callError: new ProtocolError(code, 'private remote details'),
    });
    const connection = await connectMcpServerWithBindings(
      'fixture',
      onlyServer({
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
      }),
      { environment: {} },
      bindings,
    );
    await assert.rejects(
      connection.callTool({ name: 'old', arguments: {} }),
      (error: unknown) =>
        error instanceof McpConnectionError &&
        error.code === 'tool_contract_changed' &&
        !error.message.includes('private remote details'),
    );
    await connection.close();
  }
});

test('input_required不自动完成、不重发并映射为明确不支持错误', async () => {
  const { bindings } = fakeBindings({
    callError: new SdkError(
      SdkErrorCode.UnsupportedResultType,
      'input_required payload must not leak',
      { resultType: 'input_required' },
    ),
  });
  const connection = await connectMcpServerWithBindings(
    'fixture',
    onlyServer({
      transport: 'streamable-http',
      url: 'http://localhost:3000/mcp',
    }),
    { environment: {} },
    bindings,
  );
  await assert.rejects(
    connection.callTool({ name: 'interactive', arguments: {} }),
    (error: unknown) =>
      error instanceof McpConnectionError &&
      error.code === 'input_required_unsupported' &&
      !error.message.includes('payload must not leak'),
  );
  await connection.close();
});

async function startMcpHttpServer(): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const handler = createMcpHandler(
    () =>
      new Server(
        { name: 'easy-agent-http-fixture', version: '1.0.0' },
        { capabilities: {} },
      ),
    { responseMode: 'json' },
  );
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      const webRequest = new Request(
        `http://127.0.0.1:${address.port}${request.url ?? '/mcp'}`,
        {
          method: request.method ?? 'GET',
          headers,
          ...(body.length === 0 ? {} : { body }),
        },
      );
      const result = await handler.fetch(webRequest);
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

async function closeHttpServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test('Streamable HTTP可按legacy/auto/modern策略建立并关闭真实SDK连接', async () => {
  const fixture = await startMcpHttpServer();
  try {
    for (const [mode, expectedEra] of [
      ['legacy', 'legacy'],
      ['auto', 'modern'],
      ['modern', 'modern'],
    ] as const) {
      const connection = await connectMcpServer(
        `http-${mode}`,
        onlyServer({
          transport: 'streamable-http',
          url: fixture.url,
          protocol: { mode },
        }),
        { environment: {} },
      );
      assert.equal(connection.protocolEra, expectedEra);
      if (expectedEra === 'modern') {
        assert.equal(
          connection.negotiatedProtocolVersion,
          MODERN_MCP_PROTOCOL_VERSION,
        );
      }
      await connection.close();
    }
  } finally {
    await fixture.close();
  }
});

test('stdio默认legacy及显式auto/modern均可连接，含auto探测进程全部回收', async () => {
  const fixturePath = fileURLToPath(
    new URL('./fixtures/mcp-stdio-server.ts', import.meta.url),
  );
  const directory = await mkdtemp(join(tmpdir(), 'easy-agent-mcp-stdio-'));
  try {
    for (const [mode, expectedEra] of [
      [undefined, 'legacy'],
      ['auto', 'modern'],
      ['modern', 'modern'],
    ] as const) {
      const pidFile = join(directory, `${mode ?? 'default'}.pids`);
      const connection = await connectMcpServer(
        `stdio-${mode ?? 'default'}`,
        onlyServer({
          transport: 'stdio',
          command: process.execPath,
          args: [fixturePath],
          env: { MCP_FIXTURE_PID_FILE: '${MCP_FIXTURE_PID_FILE}' },
          ...(mode === undefined ? {} : { protocol: { mode } }),
        }),
        { environment: { MCP_FIXTURE_PID_FILE: pidFile } },
      );
      assert.equal(connection.protocolEra, expectedEra);
      const pid = connection.processId;
      assert.ok(pid);
      process.kill(pid, 0);
      await connection.close();
      const spawnedPids = (await readFile(pidFile, 'utf8'))
        .trim()
        .split('\n')
        .map(Number);
      assert.ok(spawnedPids.includes(pid));
      if (mode === 'auto') assert.ok(spawnedPids.length >= 2);
      for (const spawnedPid of spawnedPids) {
        assert.throws(
          () => process.kill(spawnedPid, 0),
          (error: unknown) =>
            error instanceof Error && 'code' in error && error.code === 'ESRCH',
        );
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('凭据不进入日志且HTTP跨源重定向不转发认证Header', async () => {
  let redirectedRequests = 0;
  const target = createServer((_request, response) => {
    redirectedRequests += 1;
    response.statusCode = 200;
    response.end();
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetAddress = target.address();
  assert.ok(targetAddress && typeof targetAddress === 'object');
  const redirect = createServer((_request, response) => {
    response.statusCode = 307;
    response.setHeader(
      'Location',
      `http://127.0.0.1:${targetAddress.port}/mcp`,
    );
    response.end();
  });
  await new Promise<void>((resolve) =>
    redirect.listen(0, '127.0.0.1', resolve),
  );
  const redirectAddress = redirect.address();
  assert.ok(redirectAddress && typeof redirectAddress === 'object');
  const secret = 'phase-2.5.1-secret';
  const output: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (line) => output.push(line) },
  });
  try {
    await assert.rejects(
      connectMcpServer(
        'redirect',
        onlyServer({
          transport: 'streamable-http',
          url: `http://127.0.0.1:${redirectAddress.port}/mcp`,
          headers: { Authorization: 'Bearer ${MCP_TOKEN}' },
          connectTimeoutMs: 1000,
        }),
        { environment: { MCP_TOKEN: secret }, logger },
      ),
      McpConnectionError,
    );
    assert.equal(redirectedRequests, 0);
    assert.doesNotMatch(output.join(''), new RegExp(secret));
  } finally {
    await closeHttpServer(redirect);
    await closeHttpServer(target);
  }
});

test('Streamable HTTP实际401响应映射为认证失败且不回显凭据', async () => {
  const secret = 'phase-2.5.1-auth-secret';
  let authorization: string | undefined;
  const server = createServer((request, response) => {
    authorization = request.headers.authorization;
    response.statusCode = 401;
    response.setHeader('WWW-Authenticate', 'Bearer');
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await assert.rejects(
      connectMcpServer(
        'auth',
        onlyServer({
          transport: 'streamable-http',
          url: `http://127.0.0.1:${address.port}/mcp`,
          headers: { Authorization: 'Bearer ${MCP_TOKEN}' },
        }),
        { environment: { MCP_TOKEN: secret } },
      ),
      (error: unknown) =>
        error instanceof McpConnectionError &&
        error.code === 'authentication_failed' &&
        error.status === 401 &&
        !String(error).includes(secret),
    );
    assert.equal(authorization, `Bearer ${secret}`);
  } finally {
    await closeHttpServer(server);
  }
});
