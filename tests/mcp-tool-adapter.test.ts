import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import {
  DefaultAgentLoop,
  DefaultToolRegistry,
  McpClientManager,
  McpToolAdapter,
  McpToolAdapterError,
  createMcpRegisteredName,
  createLogger,
  parseMcpConfig,
  type AgentLoopContext,
  type McpToolCallResult,
  type McpToolDirectorySnapshot,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from '../src/index.ts';
import { ApprovalService } from '../src/runtime/approval/index.ts';
import { connectMcpServerWithBindings } from '../src/runtime/mcp/sdk-adapter.ts';
import { GuardedToolExecutor } from '../src/runtime/tool/index.ts';
import { createMcpRegisteredNameWithDigest } from '../src/runtime/mcp/tool-adapter.ts';

const silentLogger = createLogger({
  level: 'error',
  destination: { write: () => {} },
});

function definition(
  name: string,
  inputSchema: Record<string, unknown> = { type: 'object' },
) {
  return {
    name,
    description: `${name} description`,
    inputSchema,
    annotations: { readOnlyHint: true },
  };
}

function directory(
  servers: Readonly<Record<string, readonly ReturnType<typeof definition>[]>>,
): McpToolDirectorySnapshot {
  return {
    revision: 7,
    servers: Object.fromEntries(
      Object.entries(servers).map(([serverId, tools]) => [
        serverId,
        {
          serverId,
          protocolEra: 'modern' as const,
          negotiatedProtocolVersion: '2026-07-28',
          generationId: `generation-${serverId}`,
          toolRevisions: Object.fromEntries(
            tools.map((tool, index) => [tool.name, `revision-${index}`]),
          ),
          tools,
        },
      ]),
    ),
  };
}

class FakeCaller {
  readonly calls: Array<{
    serverId: string;
    name: string;
    arguments: Readonly<Record<string, unknown>>;
    signal: AbortSignal | undefined;
  }> = [];
  result: McpToolCallResult = {
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  };

  async callTool(
    serverId: string,
    input: {
      name: string;
      arguments: Readonly<Record<string, unknown>>;
      signal?: AbortSignal;
    },
  ): Promise<McpToolCallResult> {
    this.calls.push({
      serverId,
      name: input.name,
      arguments: input.arguments,
      signal: input.signal,
    });
    return this.result;
  }
}

test('MCP名称映射覆盖特殊字符、大小写、超长Unicode且保留原始映射', () => {
  const caller = new FakeCaller();
  const registry = new DefaultToolRegistry();
  const adapter = new McpToolAdapter(caller);
  const identities = adapter.registerDirectory(
    directory({
      alpha: [
        definition('a.b'),
        definition('a-b'),
        definition('a_b'),
        definition('Case'),
        definition('case'),
        definition('工具'.repeat(80)),
      ],
      beta: [definition('a-b')],
    }),
    registry,
  );

  assert.equal(identities.length, 7);
  assert.equal(new Set(identities.map((item) => item.registeredName)).size, 7);
  assert.ok(
    identities.every(
      (item) =>
        /^[A-Za-z0-9_-]{1,64}$/.test(item.registeredName) &&
        adapter.resolve(item.registeredName) === item,
    ),
  );
  assert.equal(
    identities.find((item) => item.originalName === 'a.b')?.registeredName,
    createMcpRegisteredName('alpha', 'a.b'),
  );
  assert.equal(
    identities.find(
      (item) => item.serverId === 'alpha' && item.originalName === 'a-b',
    )?.registeredName,
    'mcp__alpha__a-b',
  );
  assert.equal(
    identities.find(
      (item) => item.serverId === 'beta' && item.originalName === 'a-b',
    )?.registeredName,
    'mcp__beta__a-b',
  );
  assert.ok(
    (identities.find((item) => item.originalName === '工具'.repeat(80))
      ?.registeredName.length ?? 65) <= 64,
  );
});

test('摘要碰撞和既有Registry名称冲突均显式失败且不部分注册', () => {
  const first = createMcpRegisteredNameWithDigest(
    'alpha',
    'a.b',
    () => 'aaaaaaaaaaaa',
  );
  const second = createMcpRegisteredNameWithDigest(
    'alpha',
    'a/b',
    () => 'aaaaaaaaaaaa',
  );
  assert.equal(first, second);

  const collisionRegistry = new DefaultToolRegistry();
  const collisionAdapter = new McpToolAdapter(
    new FakeCaller(),
    {},
    { nameDigest: () => 'aaaaaaaaaaaa' },
  );
  assert.throws(
    () =>
      collisionAdapter.registerDirectory(
        directory({ alpha: [definition('a.b'), definition('a/b')] }),
        collisionRegistry,
      ),
    (error: unknown) =>
      error instanceof McpToolAdapterError && error.code === 'name_collision',
  );
  assert.equal(collisionRegistry.list().length, 0);

  const registry = new DefaultToolRegistry();
  registry.register(
    {
      name: createMcpRegisteredName('alpha', 'a.b'),
      description: 'occupied',
      parameters: { type: 'object' },
    },
    () => ({ content: 'occupied' }),
  );
  const adapter = new McpToolAdapter(new FakeCaller());
  assert.throws(
    () =>
      adapter.registerDirectory(
        directory({ alpha: [definition('a.b')] }),
        registry,
      ),
    (error: unknown) =>
      error instanceof McpToolAdapterError && error.code === 'name_collision',
  );
  assert.equal(registry.list().length, 1);

  const reservedRegistry = new DefaultToolRegistry();
  reservedRegistry.register(
    {
      name: 'mcp__unrelated__reserved',
      description: 'reserved namespace',
      parameters: { type: 'object' },
    },
    () => ({ content: 'reserved' }),
  );
  assert.throws(
    () =>
      new McpToolAdapter(new FakeCaller()).registerDirectory(
        directory({ alpha: [definition('different')] }),
        reservedRegistry,
      ),
    (error: unknown) =>
      error instanceof McpToolAdapterError && error.code === 'name_collision',
  );
});

test('Schema在发布前由通用校验器预检，失败不留下半成品工具', () => {
  const registry = new DefaultToolRegistry();
  const adapter = new McpToolAdapter(new FakeCaller());
  assert.throws(
    () =>
      adapter.registerDirectory(
        directory({
          alpha: [
            definition('valid'),
            definition('invalid', { type: 'array' }),
          ],
        }),
        registry,
      ),
    (error: unknown) =>
      error instanceof McpToolAdapterError && error.code === 'invalid_schema',
  );
  assert.deepEqual(registry.list(), []);
});

test('MCP工具默认审批且拒绝时不调用Server；显式never仍经统一Executor和Schema', async () => {
  const caller = new FakeCaller();
  const registry = new DefaultToolRegistry();
  const neverName = 'mcp__alpha__trusted';
  new McpToolAdapter(caller, {
    approval: { [neverName]: 'never' },
  }).registerDirectory(
    directory({
      alpha: [
        definition('guarded', {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        }),
        definition('trusted', {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        }),
      ],
    }),
    registry,
  );
  assert.equal(registry.getMeta('mcp__alpha__guarded')?.approval, 'always');
  assert.equal(registry.getMeta(neverName)?.approval, 'never');
  assert.equal(registry.getMeta(neverName)?.workspaceAccess, 'none');

  const approval = new ApprovalService();
  approval.subscribe((request) => {
    if (request.status === 'PENDING') approval.decide(request.id, 'reject');
  });
  const executor = new GuardedToolExecutor(registry, {
    approval,
    logger: silentLogger,
  });
  const rejected = await executor.execute({
    id: 'rejected',
    name: 'mcp__alpha__guarded',
    argumentsJson: '{"value":"no"}',
  });
  assert.equal(rejected.status, 'error');
  assert.equal(caller.calls.length, 0);

  const invalid = await executor.execute({
    id: 'invalid',
    name: neverName,
    argumentsJson: '{"value":1}',
  });
  assert.equal(invalid.status, 'error');
  assert.equal(caller.calls.length, 0);

  const success = await executor.execute({
    id: 'success',
    name: neverName,
    argumentsJson: '{"value":"yes"}',
  });
  assert.equal(success.status, 'success');
  assert.equal(success.content, 'ok');
  assert.deepEqual(caller.calls[0]?.arguments, { value: 'yes' });
  assert.equal(caller.calls[0]?.name, 'trusted');
  assert.equal(caller.calls[0]?.serverId, 'alpha');
  assert.ok(caller.calls[0]?.signal instanceof AbortSignal);
});

test('Server isError和未支持富结果不会被包装为成功ToolResult', async () => {
  const caller = new FakeCaller();
  const registry = new DefaultToolRegistry();
  const name = 'mcp__alpha__result';
  new McpToolAdapter(caller, {
    approval: { [name]: 'never' },
  }).registerDirectory(directory({ alpha: [definition('result')] }), registry);
  const executor = new GuardedToolExecutor(registry, { logger: silentLogger });

  caller.result = {
    content: [{ type: 'text', text: 'server failure' }],
    isError: true,
  };
  assert.equal(
    (await executor.execute({ id: 'error', name, argumentsJson: '{}' })).status,
    'error',
  );
  caller.result = {
    content: [{ type: 'image', data: 'not-forwarded', mimeType: 'image/png' }],
    isError: false,
  };
  assert.equal(
    (await executor.execute({ id: 'rich', name, argumentsJson: '{}' })).status,
    'error',
  );
});

async function* modelStream(
  response: ModelResponse,
): AsyncGenerator<ModelStreamEvent> {
  yield { type: 'message_start', model: response.model };
  if (response.message.content) {
    yield { type: 'text_delta', text: response.message.content };
  }
  yield { type: 'message_end', response };
}

test('真实SDK tools/call经DefaultAgentLoop、通用Executor返回模型形成完整闭环', async () => {
  let toolCalls = 0;
  const manager = new McpClientManager(
    parseMcpConfig({
      servers: {
        remote: {
          transport: 'streamable-http',
          url: 'http://localhost:3000/mcp',
        },
      },
    }),
    {
      logger: silentLogger,
      environment: {},
      maxReconnectAttempts: 0,
      connector: async (serverId, config, options) => {
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        const server = new Server(
          { name: 'tool-adapter-fixture', version: '1.0.0' },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler('tools/list', () => ({
          tools: [
            {
              name: 'echo',
              description: 'Echo text',
              inputSchema: {
                type: 'object' as const,
                properties: { text: { type: 'string' } },
                required: ['text'],
                additionalProperties: false,
              },
            },
          ],
        }));
        server.setRequestHandler('tools/call', ({ params }) => {
          toolCalls += 1;
          const text = (params.arguments as { text?: unknown } | undefined)
            ?.text;
          return {
            content: [{ type: 'text', text: `remote:${String(text)}` }],
          };
        });
        await server.connect(serverTransport);
        return connectMcpServerWithBindings(serverId, config, options, {
          createClient: (info, clientOptions) =>
            new Client(info, clientOptions),
          createTransport: () => ({
            transport: clientTransport,
            processId: () => undefined,
            close: () => server.close(),
          }),
        });
      },
    },
  );
  try {
    await manager.start();
    const registry = new DefaultToolRegistry();
    const toolName = 'mcp__remote__echo';
    new McpToolAdapter(manager, {
      approval: { [toolName]: 'never' },
    }).registerDirectory(manager.getDirectory(), registry);
    const requests: ModelRequest[] = [];
    const model: ModelClient = {
      generate: async () => {
        throw new Error('DefaultAgentLoop must only use stream.');
      },
      stream(request) {
        requests.push(structuredClone(request));
        return modelStream(
          requests.length === 1
            ? {
                model: 'fixture-model',
                message: {
                  role: 'assistant',
                  content: null,
                  toolCalls: [
                    {
                      id: 'call-1',
                      name: toolName,
                      argumentsJson: '{"text":"hello"}',
                    },
                  ],
                },
                finishReason: 'tool_calls',
              }
            : {
                model: 'fixture-model',
                message: { role: 'assistant', content: 'done' },
                finishReason: 'stop',
              },
        );
      },
    };
    const loop = new DefaultAgentLoop(
      model,
      registry,
      new GuardedToolExecutor(registry, { logger: silentLogger }),
    );
    const context: AgentLoopContext = {
      input: { content: 'echo hello' },
      context: { messages: [] },
      config: { model: { name: 'fixture-model' } },
      control: { signal: new AbortController().signal },
    };
    const events = [];
    for await (const event of loop.run(context)) events.push(event);

    assert.equal(toolCalls, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1]?.messages.at(-1), {
      role: 'tool',
      toolCallId: 'call-1',
      content: 'remote:hello',
      isError: false,
    });
    const last = events.at(-1);
    assert.equal(last?.type, 'loop_end');
    assert.equal(
      last?.type === 'loop_end' ? last.result.output : undefined,
      'done',
    );
  } finally {
    await manager.close();
  }
});
