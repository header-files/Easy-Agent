import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ModelClient } from '../src/harness/contracts/model/index.ts';
import {
  initializeMcpRegistry,
  McpClientManager,
  McpRegistry,
  mcpConfigFromRegistry,
  parseMcpConfig,
  type McpRegistryManager,
  type McpConnection,
  type McpToolCallResult,
  type McpServerConfig,
} from '../src/runtime/mcp/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  PERSISTENCE_SCHEMA_VERSION,
  TransactionJournal,
  writeOperation,
  type McpRegistryRecord,
  type PersistOperation,
} from '../src/runtime/persistence/index.ts';
import { bootstrap, BootstrapError } from '../src/composition/bootstrap.ts';
import { createLogger } from '../src/runtime/logging/index.ts';

class FakeManager implements McpRegistryManager {
  readonly servers = new Map<string, McpServerConfig>();
  mutations = 0;

  constructor(initial: Readonly<Record<string, McpServerConfig>> = {}) {
    for (const [id, config] of Object.entries(initial)) {
      this.servers.set(id, structuredClone(config));
    }
  }

  async addServer(id: string, config: McpServerConfig): Promise<boolean> {
    if (this.servers.has(id)) return false;
    this.mutations++;
    this.servers.set(id, structuredClone(config));
    return true;
  }

  async updateServer(id: string, config: McpServerConfig): Promise<boolean> {
    if (!this.servers.has(id)) return false;
    this.mutations++;
    this.servers.set(id, structuredClone(config));
    return true;
  }

  async enableServer(id: string): Promise<boolean> {
    const config = this.servers.get(id);
    if (!config || config.enabled) return false;
    this.mutations++;
    this.servers.set(id, { ...config, enabled: true });
    return true;
  }

  async disableServer(id: string): Promise<boolean> {
    const config = this.servers.get(id);
    if (!config || !config.enabled) return false;
    this.mutations++;
    this.servers.set(id, { ...config, enabled: false });
    return true;
  }

  async removeServer(id: string): Promise<boolean> {
    if (!this.servers.has(id)) return false;
    this.mutations++;
    return this.servers.delete(id);
  }
}

class EmptyConnection implements McpConnection {
  readonly transport = 'stdio' as const;
  readonly requestedProtocolMode = 'legacy' as const;
  readonly protocolEra = 'legacy' as const;
  readonly negotiatedProtocolVersion = '2025-11-25';
  readonly processId = undefined;
  readonly serverId: string;

  constructor(serverId: string) {
    this.serverId = serverId;
  }

  async listTools() {
    return [];
  }

  async callTool(): Promise<McpToolCallResult> {
    return { content: [], isError: false };
  }

  onToolsChanged(): () => void {
    return () => undefined;
  }

  onUnavailable(): () => void {
    return () => undefined;
  }

  async close(): Promise<void> {}
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ea-mcp-registry-'));
}

function initialConfig(command = 'server-a', workspaceId?: string) {
  return parseMcpConfig({
    servers: {
      local: {
        transport: 'stdio',
        command,
        enabled: true,
        ...(workspaceId === undefined
          ? {}
          : {
              workspace: {
                id: workspaceId,
                defaultAccess: 'write',
                toolAccess: { read_file: 'read' },
              },
            }),
        env: { TOKEN: '${MCP_TOKEN}' },
      },
    },
    approval: { default: 'always', tools: { read_file: 'never' } },
  });
}

async function registerWorkspace(
  bridge: PersistenceBridge,
  workspaceId: string,
  rootPath: string,
): Promise<void> {
  await bridge.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: { workspaceId, name: workspaceId, rootPath },
    },
  ]);
}

function unusedClient(): ModelClient {
  return {
    generate() {
      throw new Error('unused');
    },
    async *stream() {
      yield { type: 'message_start', model: 'model' };
      yield {
        type: 'message_end',
        response: {
          model: 'model',
          message: { role: 'assistant', content: 'unused' },
          finishReason: 'stop',
        },
      };
    },
  };
}

test('MCP Registry 注册、更新、禁用跨重启保留且初始JSON不覆盖', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const bridge = new PersistenceBridge(runtime);
    await initializeMcpRegistry(bridge, initialConfig());
    const seeded = mcpConfigFromRegistry(bridge);
    const manager = new FakeManager(seeded.servers);
    const registry = new McpRegistry(bridge, manager);
    await registry.disable('local');
    const updated = initialConfig('server-updated').servers.local!;
    await registry.update(
      'local',
      { ...updated, enabled: false },
      seeded.approval,
    );
    await bridge.dispose();

    const reopened = await openPersistenceRuntime(root);
    const reopenedBridge = new PersistenceBridge(reopened);
    // This changed bootstrap input must be ignored after initialization.
    await initializeMcpRegistry(
      reopenedBridge,
      parseMcpConfig({
        servers: {
          replacement: { transport: 'stdio', command: 'must-not-import' },
        },
      }),
    );
    const restored = mcpConfigFromRegistry(reopenedBridge);
    assert.deepEqual(Object.keys(restored.servers), ['local']);
    assert.equal(restored.servers.local?.enabled, false);
    assert.equal(
      restored.servers.local?.transport === 'stdio'
        ? restored.servers.local.command
        : undefined,
      'server-updated',
    );
    assert.deepEqual(restored.approval.tools, { read_file: 'never' });
    await reopenedBridge.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('未COMMITTED的MCP Operation对Projection不可见，重启Roll Forward后可见', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const config = initialConfig().servers.local!;
    const transactionId = randomUUID();
    const initialized: McpRegistryRecord = {
      id: randomUUID(),
      sequence: 1,
      transactionId,
      type: 'mcp/registry_initialized',
      payload: { approval: { default: 'always', tools: {} } },
      timestamp: new Date().toISOString(),
      schemaVersion: PERSISTENCE_SCHEMA_VERSION,
    };
    const record: McpRegistryRecord = {
      id: randomUUID(),
      sequence: 2,
      transactionId,
      type: 'mcp/server_registered',
      payload: {
        serverId: 'local',
        config,
        approval: { default: 'always', tools: {} },
      },
      timestamp: new Date().toISOString(),
      schemaVersion: PERSISTENCE_SCHEMA_VERSION,
    };
    const operations: PersistOperation[] = [initialized, record].map(
      (item) => ({
        operationId: randomUUID(),
        target: 'mcp_registry',
        record: item,
      }),
    );
    const journal = new TransactionJournal(runtime.layout);
    await journal.appendPreparedFixed({
      transactionId,
      state: 'PREPARED',
      schemaVersion: PERSISTENCE_SCHEMA_VERSION,
      operations,
      createdAt: new Date().toISOString(),
    });
    for (const operation of operations) {
      await writeOperation(runtime.layout, operation);
    }
    await runtime.refreshProjections();
    assert.equal(runtime.projections.mcpServers.has('local'), false);
    await runtime.dispose();

    const recovered = await openPersistenceRuntime(root);
    assert.equal(recovered.projections.mcpServers.has('local'), true);
    await recovered.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Registry提交不确定时不更新Client Manager', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const bridge = new PersistenceBridge(runtime);
    await initializeMcpRegistry(bridge, parseMcpConfig({ servers: {} }));
    const manager = new FakeManager();
    const registry = new McpRegistry(bridge, manager);
    bridge.failNextCommittedSync();
    await assert.rejects(() =>
      registry.register(
        'local',
        initialConfig().servers.local!,
        initialConfig().approval,
      ),
    );
    assert.equal(manager.mutations, 0);
    assert.equal(manager.servers.size, 0);
    assert.equal(registry.get('local'), undefined);
    await bridge.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('正式Bootstrap拒绝没有persistence.dataDir的MCP配置', async () => {
  await assert.rejects(
    () =>
      bootstrap(
        {
          providers: {
            local: {
              type: 'openai-compatible',
              baseURL: 'http://127.0.0.1:9',
            },
          },
          models: ['local/model'],
          defaultModel: 'local/model',
          agent: { maxModelRetries: 2, maxToolResultTokens: 4096 },
          cli: { stream: true },
          logging: { level: 'error' },
          mcp: initialConfig('must-not-start'),
        },
        {
          providerFactories: {
            'openai-compatible': () => ({ client: unusedClient() }),
          },
        },
      ),
    (error: unknown) =>
      error instanceof BootstrapError && error.stage === 'mcp-registry',
  );
});

test('禁用Server仍保留Workspace引用并阻止删除', async () => {
  const root = await tempRoot();
  const workspaceRoot = await tempRoot();
  const logger = createLogger({ destination: { write() {} } });
  const client = unusedClient();
  try {
    const seededRuntime = await openPersistenceRuntime(root);
    const seededBridge = new PersistenceBridge(seededRuntime);
    await registerWorkspace(seededBridge, 'workspace-fixed', workspaceRoot);
    await seededBridge.dispose();
    const app = await bootstrap(
      {
        providers: {
          local: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:9' },
        },
        models: ['local/model'],
        defaultModel: 'local/model',
        agent: { maxModelRetries: 2, maxToolResultTokens: 4096 },
        cli: { stream: true },
        logging: { level: 'error' },
        persistence: { dataDir: root },
        mcp: {
          ...initialConfig('disabled', 'workspace-fixed'),
          servers: {
            local: {
              ...initialConfig('disabled', 'workspace-fixed').servers.local!,
              enabled: false,
            },
          },
        },
      },
      {
        logger,
        providerFactories: {
          'openai-compatible': () => ({ client }),
        },
      },
    );
    try {
      const workspaceId = app.service.listWorkspaces()[0]!.id;
      await assert.rejects(() => app.service.removeWorkspace(workspaceId));
      assert.equal(app.service.listWorkspaces().length, 1);
    } finally {
      await app.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('MCP注册与Workspace删除竞争不会产生悬空引用', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const bridge = new PersistenceBridge(runtime);
    await registerWorkspace(bridge, 'w-race', root);
    await initializeMcpRegistry(bridge, parseMcpConfig({ servers: {} }));
    const manager = new FakeManager();
    const registry = new McpRegistry(bridge, manager);
    const config = initialConfig('race', 'w-race').servers.local!;

    const registering = registry.register(
      'local',
      config,
      initialConfig().approval,
    );
    const deleting = bridge.lifecycle.withExclusive('w-race', async () => {
      if ((bridge.projections.workspaceMcpRefs.get('w-race')?.size ?? 0) > 0) {
        throw new Error('referenced');
      }
      await bridge.requireWorkspaceRecords([
        { type: 'workspace/removed', payload: { workspaceId: 'w-race' } },
      ]);
    });
    const results = await Promise.allSettled([registering, deleting]);
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    const server = bridge.projections.mcpServers.get('local');
    const workspace = bridge.projections.workspaces.get('w-race');
    assert.equal(
      Boolean(server && !server.removed && workspace?.removed),
      false,
    );
    await bridge.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('已移除Server的DRAINING Generation继续阻止Workspace删除', async () => {
  const root = await tempRoot();
  try {
    const runtime = await openPersistenceRuntime(root);
    const bridge = new PersistenceBridge(runtime);
    await registerWorkspace(bridge, 'w-draining', root);
    const initial = initialConfig('draining', 'w-draining');
    await initializeMcpRegistry(bridge, initial);
    const manager = new McpClientManager(mcpConfigFromRegistry(bridge), {
      connector: async (serverId) => new EmptyConnection(serverId),
      generationResourceFactory: (_serverId, config) =>
        config.workspace === undefined
          ? undefined
          : bridge.lifecycle.acquireSharedLease(config.workspace.id),
    });
    await manager.start();
    const generationId = manager.getServer('local')?.currentGenerationId;
    assert.ok(generationId);
    const generation = manager.acquireGeneration(generationId);
    const registry = new McpRegistry(bridge, manager);
    await registry.remove('local');
    assert.equal(
      bridge.projections.workspaceMcpRefs.get('w-draining')?.size ?? 0,
      0,
    );

    let removed = false;
    const deletion = bridge.lifecycle.withExclusive('w-draining', async () => {
      await bridge.requireWorkspaceRecords([
        {
          type: 'workspace/removed',
          payload: { workspaceId: 'w-draining' },
        },
      ]);
      removed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(removed, false);
    await generation.release();
    await deletion;
    assert.equal(removed, true);
    await manager.close();
    await bridge.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
