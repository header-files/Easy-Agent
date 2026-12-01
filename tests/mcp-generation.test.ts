import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DefaultToolExecutor,
  DefaultToolRegistry,
  McpClientManager,
  McpConnectionError,
  McpToolAdapter,
  parseMcpConfig,
  type McpConnection,
  type McpToolCallInput,
  type McpToolCallResult,
  type McpToolDefinition,
} from '../src/index.ts';

class GenerationConnection implements McpConnection {
  readonly transport = 'streamable-http' as const;
  readonly requestedProtocolMode = 'auto' as const;
  readonly protocolEra = 'modern' as const;
  readonly negotiatedProtocolVersion = '2026-07-28';
  readonly processId = undefined;
  closeCount = 0;
  callCount = 0;
  contractChanged = false;
  readonly serverId: string;
  private readonly label: string;

  constructor(serverId: string, label: string) {
    this.serverId = serverId;
    this.label = label;
  }

  async listTools(): Promise<readonly McpToolDefinition[]> {
    return [
      {
        name: 'echo',
        description: 'Echo',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        },
      },
    ];
  }

  async callTool(input: McpToolCallInput): Promise<McpToolCallResult> {
    this.callCount += 1;
    if (this.contractChanged) {
      throw new McpConnectionError('tool_contract_changed');
    }
    return {
      content: [
        {
          type: 'text',
          text: `${this.label}:${String(input.arguments.value)}`,
        },
      ],
      isError: false,
    };
  }

  onToolsChanged(): () => void {
    return () => {};
  }

  onUnavailable(): () => void {
    return () => {};
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

function config() {
  return parseMcpConfig({
    servers: {
      remote: {
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
      },
    },
  });
}

test('disable原子撤下新Binding，旧Execution保留Generation直到Lease释放', async () => {
  const connection = new GenerationConnection('remote', 'old');
  const manager = new McpClientManager(config(), {
    maxReconnectAttempts: 0,
    connector: async () => connection,
  });
  const registry = new DefaultToolRegistry();
  const adapter = new McpToolAdapter(manager);
  adapter.attach(registry);
  await manager.start();

  const name = 'mcp__remote__echo';
  const lease = registry.acquireBindings();
  const bound = new DefaultToolExecutor(registry).bind(lease);
  assert.ok(lease.get(name));

  assert.equal(await manager.disableServer('remote'), true);
  assert.equal(registry.get(name), undefined);
  assert.equal(connection.closeCount, 0);

  const result = await bound.execute({
    id: 'old-call',
    name,
    argumentsJson: '{"value":"kept"}',
  });
  assert.deepEqual(result, {
    toolCallId: 'old-call',
    name,
    status: 'success',
    content: 'old:kept',
    data: { content: [{ type: 'text', text: 'old:kept' }] },
  });
  assert.equal(connection.callCount, 1);
  assert.equal(connection.closeCount, 0);

  await lease.release();
  assert.equal(connection.closeCount, 1);
  await manager.close();
});

test('update发布新Generation，旧Binding不漂移且分别在引用归零后关闭', async () => {
  const oldConnection = new GenerationConnection('remote', 'old');
  const newConnection = new GenerationConnection('remote', 'new');
  const pending = [oldConnection, newConnection];
  const manager = new McpClientManager(config(), {
    maxReconnectAttempts: 0,
    connector: async () => pending.shift()!,
  });
  const registry = new DefaultToolRegistry();
  new McpToolAdapter(manager).attach(registry);
  await manager.start();
  const name = 'mcp__remote__echo';
  const oldLease = registry.acquireBindings();
  const executor = new DefaultToolExecutor(registry);
  const oldExecutor = executor.bind(oldLease);

  assert.equal(
    await manager.updateServer('remote', config().servers.remote!),
    true,
  );
  assert.equal(oldConnection.closeCount, 0);
  const newLease = registry.acquireBindings();
  const newExecutor = executor.bind(newLease);

  const [oldResult, newResult] = await Promise.all([
    oldExecutor.execute({
      id: 'old',
      name,
      argumentsJson: '{"value":"x"}',
    }),
    newExecutor.execute({
      id: 'new',
      name,
      argumentsJson: '{"value":"x"}',
    }),
  ]);
  assert.equal(oldResult.content, 'old:x');
  assert.equal(newResult.content, 'new:x');
  await oldLease.release();
  assert.equal(oldConnection.closeCount, 1);
  assert.equal(newConnection.closeCount, 0);
  await newLease.release();
  await manager.close();
  assert.equal(newConnection.closeCount, 1);
});

test('remove仅撤下新引用，旧Execution结束后才关闭连接', async () => {
  const connection = new GenerationConnection('remote', 'removed');
  const manager = new McpClientManager(config(), {
    maxReconnectAttempts: 0,
    connector: async () => connection,
  });
  const registry = new DefaultToolRegistry();
  new McpToolAdapter(manager).attach(registry);
  await manager.start();
  const lease = registry.acquireBindings();
  const executor = new DefaultToolExecutor(registry).bind(lease);

  assert.equal(await manager.removeServer('remote'), true);
  assert.equal(manager.getServer('remote'), undefined);
  assert.equal(registry.list().length, 0);
  assert.equal(connection.closeCount, 0);
  const result = await executor.execute({
    id: 'removed',
    name: 'mcp__remote__echo',
    argumentsJson: '{"value":"still-running"}',
  });
  assert.equal(result.content, 'removed:still-running');
  await lease.release();
  assert.equal(connection.closeCount, 1);
  await manager.close();
});

test('旧远端Schema失配返回明确contract_changed且不迁移参数或重试', async () => {
  const connection = new GenerationConnection('remote', 'old');
  const manager = new McpClientManager(config(), {
    maxReconnectAttempts: 0,
    connector: async () => connection,
  });
  const registry = new DefaultToolRegistry();
  new McpToolAdapter(manager).attach(registry);
  await manager.start();
  const lease = registry.acquireBindings();
  const executor = new DefaultToolExecutor(registry).bind(lease);
  connection.contractChanged = true;

  const result = await executor.execute({
    id: 'changed',
    name: 'mcp__remote__echo',
    argumentsJson: '{"value":"unchanged"}',
  });
  assert.equal(result.status, 'error');
  if (result.status === 'error') {
    assert.equal(result.error.code, 'tool_contract_changed');
  }
  assert.equal(connection.callCount, 1);
  await lease.release();
  await manager.close();
});

test('Runtime关闭对未释放Generation使用有界等待并明确失败', async () => {
  const connection = new GenerationConnection('remote', 'held');
  const manager = new McpClientManager(config(), {
    maxReconnectAttempts: 0,
    generationDrainTimeoutMs: 10,
    connector: async () => connection,
  });
  const registry = new DefaultToolRegistry();
  new McpToolAdapter(manager).attach(registry);
  await manager.start();
  const lease = registry.acquireBindings();

  await assert.rejects(
    manager.close(),
    (error: unknown) =>
      error instanceof McpConnectionError && error.code === 'cleanup_failed',
  );
  assert.equal(connection.closeCount, 0);
  await lease.release();
  assert.equal(connection.closeCount, 1);
});
