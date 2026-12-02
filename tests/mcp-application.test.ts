import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AgentApplicationError,
  DefaultAgentApplicationService,
} from '../src/application/index.ts';
import type { AgentManager } from '../src/harness/contracts/agent/index.ts';
import {
  initializeMcpRegistry,
  McpClientManager,
  McpRegistry,
  parseMcpConfig,
  McpToolAdapter,
  type McpConnection,
  type McpToolDefinition,
} from '../src/runtime/mcp/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../src/runtime/persistence/index.ts';
import { DefaultToolRegistry } from '../src/runtime/tool/index.ts';

class Connection implements McpConnection {
  readonly transport = 'streamable-http' as const;
  readonly requestedProtocolMode = 'auto' as const;
  readonly protocolEra = 'modern' as const;
  readonly negotiatedProtocolVersion = '2026-07-28';
  readonly processId = undefined;
  readonly serverId: string;
  tools: readonly McpToolDefinition[];

  constructor(serverId: string, toolName = 'echo') {
    this.serverId = serverId;
    this.tools = [
      {
        name: toolName,
        description: 'safe tool',
        inputSchema: { type: 'object', additionalProperties: false },
      },
    ];
  }

  async listTools() {
    return this.tools;
  }
  async callTool() {
    return {
      content: [{ type: 'text' as const, text: 'ok' }],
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

const noSessions = {
  createSession() {
    throw new Error('unused');
  },
  getSession() {
    return undefined;
  },
  listSessions() {
    return [];
  },
  async deleteSession() {
    return false;
  },
} as unknown as AgentManager;

const models = {
  has() {
    return true;
  },
  list() {
    return [];
  },
};

test('Application MCP管理返回脱敏状态、工具目录并投影安全调用历史', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-mcp-app-'));
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  const empty = parseMcpConfig({ servers: {} });
  await initializeMcpRegistry(persistence, empty);
  let connections = 0;
  const manager = new McpClientManager(empty, {
    connector: async (serverId) => {
      connections += 1;
      return new Connection(serverId, connections > 2 ? 'changed' : 'echo');
    },
    reconnectInitialDelayMs: 1,
    reconnectMaxDelayMs: 1,
    reconnectJitterRatio: 0,
  });
  await manager.start();
  const registry = new McpRegistry(persistence, manager);
  const tools = new DefaultToolRegistry();
  new McpToolAdapter(manager, {
    configurationProvider: (id) => registry.get(id),
  }).attach(tools);
  const service = new DefaultAgentApplicationService(noSessions, {
    modelCatalog: models,
    persistence,
    mcpRegistry: registry,
    mcpManager: manager,
    mcpToolApproval: (name) => tools.getMeta(name)?.approval,
  });
  const parsed = parseMcpConfig({
    servers: {
      remote: {
        transport: 'streamable-http',
        url: 'http://localhost:3000/mcp',
        headers: { Authorization: 'Bearer ${MCP_SECRET}' },
      },
    },
    approval: { default: 'always', tools: {} },
  });

  try {
    const registered = await service.registerMcpServer('remote', {
      config: parsed.servers.remote!,
      approval: parsed.approval,
    });
    assert.equal(registered.state, 'CONNECTED');
    assert.equal(registered.enabled, true);
    assert.equal(registered.toolCount, 1);
    assert.doesNotMatch(JSON.stringify(registered), /url|header|MCP_SECRET/);

    const tool = service.getMcpTool('mcp__remote__echo');
    assert.equal(tool?.available, true);
    assert.equal(tool?.approval, 'always');
    assert.equal(tool?.workspaceAccess, 'none');
    assert.equal(
      await service.refreshMcpServerTools('remote').then((x) => x.state),
      'CONNECTED',
    );
    assert.equal(
      await service.reconnectMcpServer('remote').then((x) => x.state),
      'CONNECTED',
    );

    const disabled = await service.disableMcpServer('remote');
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.state, 'CLOSED');
    assert.equal(service.getMcpTool('mcp__remote__echo')?.available, false);
    assert.equal((await service.enableMcpServer('remote')).state, 'CONNECTED');

    const updatedConfig = parseMcpConfig({
      servers: {
        remote: {
          transport: 'streamable-http',
          url: 'http://localhost:3001/mcp',
        },
      },
    }).servers.remote!;
    const updated = await service.updateMcpServer('remote', {
      config: updatedConfig,
      approval: { default: 'never', tools: {} },
    });
    assert.equal(updated.state, 'CONNECTED');
    assert.equal(service.listMcpTools('remote')[0]?.approval, 'never');

    await persistence.requireSessionEvents('audit-session', [
      {
        type: 'tool/call',
        executionId: 'execution-1',
        payload: {
          toolCallId: 'call-1',
          name: 'mcp__remote__changed',
          argumentsJson: '{"secret":"must-not-project"}',
          invocationPhase: 'prepared',
          invocationOutcome: 'not_invoked',
        },
      },
      {
        type: 'approval/requested',
        executionId: 'execution-1',
        payload: { toolCallId: 'call-1', toolName: 'mcp__remote__changed' },
      },
      {
        type: 'approval/resolved',
        executionId: 'execution-1',
        payload: { toolCallId: 'call-1', status: 'APPROVED' },
      },
      {
        type: 'tool/result',
        executionId: 'execution-1',
        payload: {
          toolCallId: 'call-1',
          name: 'mcp__remote__changed',
          status: 'error',
          invocationOutcome: 'confirmed',
          content: 'redacted result',
          error: { code: 'tool_contract_changed', message: 'private' },
        },
      },
    ]);
    const trace = service.listMcpToolCallTraces()[0]!;
    assert.equal(trace.errorCode, 'tool_contract_changed');
    assert.equal(trace.uncertain, false);
    assert.deepEqual(trace.approvalHistory, ['requested', 'resolved:APPROVED']);
    assert.doesNotMatch(
      JSON.stringify(trace),
      /must-not-project|redacted result|private/,
    );

    assert.equal(await service.removeMcpServer('remote'), true);
    assert.equal(service.getMcpServer('remote'), undefined);
    await assert.rejects(
      service.reconnectMcpServer('missing'),
      (error: unknown) =>
        error instanceof AgentApplicationError &&
        error.code === 'mcp_server_not_found',
    );
  } finally {
    await manager.close();
    await persistence.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});
