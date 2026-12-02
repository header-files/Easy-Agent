import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DefaultAgentApplicationService,
  type AgentApplicationService,
} from '../src/application/index.ts';
import type { AgentManager } from '../src/harness/contracts/agent/index.ts';
import {
  McpClientManager,
  McpRegistry,
  McpToolAdapter,
  initializeMcpRegistry,
  materializeMcpToolResult,
  parseMcpConfig,
  type McpConnection,
  type McpToolDefinition,
} from '../src/runtime/mcp/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../src/runtime/persistence/index.ts';
import {
  bindingProvenance,
  DefaultToolRegistry,
  GuardedToolExecutor,
  normalizeToolResultData,
} from '../src/runtime/tool/index.ts';

const jsonText =
  '{"__proto__":{"safe":"value"},"nested":[{"__proto__":null,"constructor":{"prototype":"data"}}]}';
const specialJson = () => JSON.parse(jsonText) as Record<string, unknown>;
const metadataText = '{"type":"text","text":"ok","__proto__":{"meta":"value"}}';
let calls = 0;

function assertJson(value: unknown) {
  assert.deepEqual(value, specialJson());
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.hasOwn(value as object, '__proto__'), true);
  assert.equal(({} as Record<string, unknown>).safe, undefined);
}

test('structuredContent与扩展元数据保留自有__proto__属性且不修改原型', async () => {
  const result = await materializeMcpToolResult({
    content: [JSON.parse(metadataText) as Record<string, unknown>],
    structuredContent: specialJson(),
    isError: false,
  });
  assertJson(result.data.structuredContent);
  const normalized = normalizeToolResultData(result.data);
  assertJson(normalized.structuredContent);
  const metadata = normalized.content[0]?.metadata;
  assert.deepEqual(metadata, JSON.parse('{"__proto__":{"meta":"value"}}'));
  assert.equal(Object.getPrototypeOf(metadata), Object.prototype);
  assert.equal(Object.hasOwn(metadata!, '__proto__'), true);
  // The size guard must count the preserved field, not silently discard it.
  await assert.rejects(
    materializeMcpToolResult(
      {
        content: [],
        structuredContent: specialJson(),
        isError: false,
      },
      { maxStructuredBytes: 2 },
    ),
    { code: 'capacity_exceeded' },
  );
});

class Connection implements McpConnection {
  readonly transport = 'streamable-http' as const;
  readonly requestedProtocolMode = 'auto' as const;
  readonly protocolEra = 'modern' as const;
  readonly negotiatedProtocolVersion = '2026-07-28';
  readonly processId = undefined;
  readonly serverId = 'remote';
  private readonly tools: () => readonly McpToolDefinition[];
  constructor(tools: () => readonly McpToolDefinition[]) {
    this.tools = tools;
  }
  async listTools() {
    return this.tools();
  }
  async callTool() {
    calls++;
    return {
      content: [JSON.parse(metadataText) as Record<string, unknown>],
      structuredContent: specialJson(),
      isError: false,
    };
  }
  onToolsChanged() {
    return () => {};
  }
  onUnavailable() {
    return () => {};
  }
  async close() {}
}

const managerStub = {
  listSessions: () => [],
  getSession: () => undefined,
} as unknown as AgentManager;
const models = { has: () => true, list: () => [] };

test('never在普通重连保留、契约变化撤销、显式更新可重新授权；版本事实与JSON跨重启保留', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-review-'));
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  const empty = parseMcpConfig({ servers: {} });
  await initializeMcpRegistry(persistence, empty);
  let tools: readonly McpToolDefinition[] = [
    { name: 'echo', inputSchema: { type: 'object' } },
  ];
  const manager = new McpClientManager(empty, {
    connector: async () => new Connection(() => tools),
  });
  const registry = new McpRegistry(persistence, manager);
  const toolRegistry = new DefaultToolRegistry();
  new McpToolAdapter(manager, {
    configurationProvider: (id) => registry.get(id),
  }).attach(toolRegistry);
  const service = new DefaultAgentApplicationService(managerStub, {
    modelCatalog: models,
    persistence,
    mcpRegistry: registry,
    mcpManager: manager,
    mcpToolApproval: (name) => toolRegistry.getMeta(name)?.approval,
  });
  const config = parseMcpConfig({
    servers: {
      remote: {
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
      },
    },
  }).servers.remote!;
  const never = { default: 'never' as const, tools: {} };
  const name = 'mcp__remote__echo';
  let oldLease: ReturnType<DefaultToolRegistry['acquireBindings']> | undefined;
  let expectedTraces: unknown;
  try {
    await manager.start();
    await service.registerMcpServer('remote', { config, approval: never });
    assert.equal(service.getMcpTool(name)?.approval, 'never');
    oldLease = toolRegistry.acquireBindings();
    const oldIdentity = bindingProvenance(oldLease.get(name)!);
    const authorizationId = registry.get('remote')?.authorizationId;
    await service.reconnectMcpServer('remote');
    assert.notEqual(
      service.getMcpTool(name)?.generationId,
      oldIdentity?.generationId,
    );
    assert.equal(service.getMcpTool(name)?.approval, 'never');
    assert.equal(registry.get('remote')?.authorizationId, authorizationId);
    tools = [
      {
        name: 'echo',
        inputSchema: {
          type: 'object',
          properties: { changed: { type: 'boolean' } },
        },
      },
    ];
    await service.refreshMcpServerTools('remote');
    assert.equal(service.getMcpTool(name)?.approval, 'always');
    assert.equal(service.getMcpTool(name)?.configuredApproval, 'never');
    const blocked = await new GuardedToolExecutor(toolRegistry).execute({
      id: 'blocked',
      name,
      argumentsJson: '{}',
    });
    assert.equal(blocked.status, 'error');
    assert.equal(calls, 0);
    await service.reconnectMcpServer('remote');
    assert.equal(service.getMcpTool(name)?.approval, 'always');
    await service.updateMcpServer('remote', { config });
    assert.equal(service.getMcpTool(name)?.approval, 'always');
    assert.equal(registry.get('remote')?.authorizationId, authorizationId);
    await service.updateMcpServer('remote', { config, approval: never });
    assert.equal(service.getMcpTool(name)?.approval, 'never');
    assert.notEqual(registry.get('remote')?.authorizationId, authorizationId);
    const otherSource = { ...config, url: 'http://localhost:3001/mcp' };
    await service.updateMcpServer('remote', { config: otherSource });
    assert.equal(service.getMcpTool(name)?.approval, 'always');
    await service.updateMcpServer('remote', {
      config: otherSource,
      approval: never,
    });
    assert.equal(service.getMcpTool(name)?.approval, 'never');

    const executor = new GuardedToolExecutor(toolRegistry, { persistence });
    const first = await executor
      .bind(oldLease)
      .execute(
        { id: 'old', name, argumentsJson: '{}' },
        { sessionId: 'audit', executionId: 'execution-old' },
      );
    const second = await executor.execute(
      { id: 'new', name, argumentsJson: '{}' },
      { sessionId: 'audit', executionId: 'execution-new' },
    );
    assert.equal(first.status, 'success');
    assert.equal(second.status, 'success');
    assertJson(first.data?.structuredContent);
    assertJson(second.data?.structuredContent);
    const traces = service.listMcpToolCallTraces();
    const old = traces.find((item) => item.toolCallId === 'old')!;
    const current = traces.find((item) => item.toolCallId === 'new')!;
    assert.equal(old.generationId, oldIdentity?.generationId);
    assert.equal(old.toolRevision, oldIdentity?.toolRevision);
    assert.equal(old.serverId, 'remote');
    assert.equal(old.originalName, 'echo');
    assert.notEqual(old.generationId, current.generationId);
    assert.notEqual(old.toolRevision, current.toolRevision);
    assert.equal(current.toolRevision, service.getMcpTool(name)?.toolRevision);
    const events = await fs.readFile(
      path.join(root, 'sessions/audit/events.jsonl'),
      'utf8',
    );
    const call = events
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            payload: Record<string, unknown>;
          },
      )
      .find((event) => event.type === 'tool/call');
    assert.deepEqual(call?.payload.binding, oldIdentity);
    assert.equal(call?.payload.argumentsJson, '{}');
    await service.removeMcpServer('remote');
    assert.deepEqual(service.listMcpToolCallTraces(), traces);
    // Old logs without binding metadata remain readable.
    await persistence.requireSessionEvents('audit', [
      { type: 'tool/call', payload: { toolCallId: 'legacy', name } },
    ]);
    expectedTraces = service.listMcpToolCallTraces();
    assert.equal(
      service
        .listMcpToolCallTraces()
        .find((item) => item.toolCallId === 'legacy')?.generationId,
      undefined,
    );
  } finally {
    await oldLease?.release();
    await manager.close();
    await persistence.dispose();
  }
  try {
    const restored = await openPersistenceRuntime(root);
    try {
      const recoveredService: AgentApplicationService &
        Pick<DefaultAgentApplicationService, 'listMcpToolCallTraces'> =
        new DefaultAgentApplicationService(managerStub, {
          modelCatalog: models,
          persistence: new PersistenceBridge(restored),
        });
      assert.deepEqual(
        recoveredService.listMcpToolCallTraces(),
        expectedTraces,
      );
      for (const fact of restored.projections.toolResults.values()) {
        assertJson(fact.data?.structuredContent);
        assert.equal(
          Object.hasOwn(fact.data!.content[0]!.metadata!, '__proto__'),
          true,
        );
      }
    } finally {
      await restored.dispose();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
