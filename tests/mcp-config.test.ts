import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigurationError, resolveConfig } from '../src/composition/index.ts';
import {
  McpConfigurationError,
  parseMcpConfig,
} from '../src/runtime/mcp/index.ts';

const applicationConfig = {
  providers: {
    local: {
      type: 'openai-compatible',
      baseURL: 'http://localhost:1234/v1',
    },
  },
  models: ['local/model'],
  defaultModel: 'local/model',
};

test('MCP JSON配置解析Transport默认协议并仅保留凭据环境引用', () => {
  const mcp = parseMcpConfig({
    servers: {
      local: {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { MCP_TOKEN: '${LOCAL_MCP_TOKEN}' },
      },
      remote: {
        transport: 'streamable-http',
        url: 'https://mcp.example.invalid/rpc',
        headers: { Authorization: 'Bearer ${REMOTE_MCP_TOKEN}' },
      },
    },
  });

  assert.equal(mcp.servers.local?.protocol.mode, 'legacy');
  assert.equal(mcp.servers.remote?.protocol.mode, 'auto');
  assert.deepEqual(
    mcp.servers.local?.transport === 'stdio'
      ? mcp.servers.local.env.MCP_TOKEN
      : undefined,
    { kind: 'environment', name: 'LOCAL_MCP_TOKEN' },
  );
  assert.deepEqual(
    mcp.servers.remote?.transport === 'streamable-http'
      ? mcp.servers.remote.headers.Authorization
      : undefined,
    {
      kind: 'environment',
      name: 'REMOTE_MCP_TOKEN',
      prefix: 'Bearer ',
    },
  );
  assert.doesNotMatch(JSON.stringify(mcp), /secret|token-value/i);
});

test('MCP协议允许显式legacy/auto/modern且Composition沿用JSON配置', () => {
  const config = resolveConfig({
    fileConfig: {
      ...applicationConfig,
      mcp: {
        servers: {
          modern: {
            transport: 'streamable-http',
            url: 'http://127.0.0.1:3000/mcp',
            protocol: { mode: 'modern' },
          },
          legacy: {
            transport: 'stdio',
            command: 'mcp-server',
            protocol: { mode: 'legacy' },
          },
          auto: {
            transport: 'stdio',
            command: 'mcp-server',
            protocol: { mode: 'auto' },
          },
        },
      },
    },
    env: {},
  });

  assert.equal(config.mcp?.servers.modern?.protocol.mode, 'modern');
  assert.equal(config.mcp?.servers.legacy?.protocol.mode, 'legacy');
  assert.equal(config.mcp?.servers.auto?.protocol.mode, 'auto');
});

test('MCP配置拒绝远程明文HTTP、URL凭据、字面凭据和Transport托管Header', () => {
  const invalid: unknown[] = [
    {
      servers: {
        bad: { transport: 'streamable-http', url: 'http://example.com/mcp' },
      },
    },
    {
      servers: {
        bad: {
          transport: 'streamable-http',
          url: 'https://user:pass@example.com/mcp',
        },
      },
    },
    {
      servers: {
        bad: {
          transport: 'streamable-http',
          url: 'https://example.com/mcp?token=x',
        },
      },
    },
    {
      servers: {
        bad: {
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer literal-secret' },
        },
      },
    },
    {
      servers: {
        bad: {
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: { 'Mcp-Session-Id': '${SESSION_ID}' },
        },
      },
    },
    {
      servers: {
        bad: {
          transport: 'stdio',
          command: 'server',
          env: { TOKEN: 'literal-secret' },
        },
      },
    },
  ];

  for (const value of invalid) {
    assert.throws(() => parseMcpConfig(value), McpConfigurationError);
    assert.throws(
      () =>
        resolveConfig({
          fileConfig: { ...applicationConfig, mcp: value },
          env: {},
        }),
      (error: unknown) =>
        error instanceof ConfigurationError &&
        !String(error).includes('literal-secret'),
    );
  }
});
