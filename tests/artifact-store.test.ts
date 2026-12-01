import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ArtifactStore,
  ArtifactStoreError,
} from '../src/runtime/artifact/index.ts';
import {
  McpToolAdapter,
  McpToolResultProjectionError,
  materializeMcpToolResult,
  parseMcpConfig,
  type McpToolCallInput,
  type McpToolCallResult,
  type McpToolDirectorySnapshot,
} from '../src/runtime/mcp/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  PersistenceError,
  resolveLayout,
  TransactionJournal,
} from '../src/runtime/persistence/index.ts';
import {
  DefaultToolRegistry,
  GuardedToolExecutor,
} from '../src/runtime/tool/index.ts';
import { WorkspaceAccessCoordinator } from '../src/runtime/workspace/index.ts';

const workspaceId = 'workspace-artifacts';
const sessionId = 'session-artifacts';
const executionId = 'execution-artifacts';
const registeredName = 'mcp__rich__render';

function directory(): McpToolDirectorySnapshot {
  return {
    revision: 1,
    servers: {
      rich: {
        serverId: 'rich',
        protocolEra: 'modern',
        negotiatedProtocolVersion: '2026-07-28',
        generationId: 'generation-rich-1',
        toolRevisions: { render: 'revision-rich-1' },
        tools: [
          {
            name: 'render',
            inputSchema: { type: 'object', additionalProperties: false },
          },
        ],
      },
    },
  };
}

function config() {
  return parseMcpConfig({
    servers: {
      rich: {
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-artifact-'));
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  await persistence.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: { workspaceId, name: 'artifact workspace', rootPath: root },
    },
  ]);
  await persistence.requireSessionEvents(sessionId, [
    { type: 'session/created', payload: { workspaceId } },
  ]);
  return { root, persistence };
}

function setup(
  persistence: PersistenceBridge,
  callTool: (
    serverId: string,
    input: McpToolCallInput,
  ) => Promise<McpToolCallResult>,
) {
  const coordinator = new WorkspaceAccessCoordinator();
  const registry = new DefaultToolRegistry();
  const resolved = config();
  new McpToolAdapter(
    { callTool },
    {
      defaultApproval: resolved.approval.default,
      approval: resolved.approval.tools,
      serverConfigs: resolved.servers,
      persistence,
      coordinator,
      artifactStore: persistence.artifacts,
    },
  ).registerDirectory(directory(), registry);
  return {
    coordinator,
    executor: new GuardedToolExecutor(registry, {
      persistence,
      coordinator,
    }),
  };
}

function richResult(): McpToolCallResult {
  return {
    content: [
      { type: 'text', text: 'plain text', annotations: { audience: ['user'] } },
      {
        type: 'image',
        data: Buffer.from('image bytes').toString('base64'),
        mimeType: 'image/png',
      },
      {
        type: 'audio',
        data: Buffer.from('audio bytes').toString('base64'),
        mimeType: 'audio/wav',
      },
      {
        type: 'resource_link',
        uri: 'https://example.test/resource',
        name: 'reference',
        description: 'remote resource',
        mimeType: 'text/html',
        size: 42,
        annotations: { priority: 0.5 },
      },
      {
        type: 'resource',
        resource: {
          uri: 'memory://inline',
          mimeType: 'text/plain',
          text: 'embedded text',
        },
      },
      {
        type: 'resource',
        resource: {
          uri: 'memory://blob',
          mimeType: 'application/octet-stream',
          blob: Buffer.from('embedded bytes').toString('base64'),
        },
      },
    ],
    structuredContent: { answer: 42, nested: ['a', true, null] },
    isError: false,
  };
}

test('Artifact Store按SHA-256不可变发布、去重、校验并执行容量限制', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-blob-'));
  try {
    const store = new ArtifactStore(root, { maxArtifactBytes: 8 });
    const first = await store.put(Buffer.from('payload'), 'text/plain');
    const second = await store.put(Buffer.from('payload'), 'text/plain');
    assert.deepEqual(second, first);
    assert.deepEqual(
      Buffer.from(await store.read(first)),
      Buffer.from('payload'),
    );
    assert.match(first.id, /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.size, 7);
    await assert.rejects(
      store.put(Buffer.from('too large'), 'text/plain'),
      (error: unknown) =>
        error instanceof ArtifactStoreError &&
        error.code === 'capacity_exceeded',
    );
    const orphans = await store.listOrphans([]);
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]?.id, first.id);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('MCP多类型结果完整持久化，tool/result与settled同Journal事务且重启可校验恢复', async () => {
  const { root, persistence } = await fixture();
  let calls = 0;
  const secured = setup(persistence, async () => {
    calls += 1;
    return richResult();
  });
  let artifactId: string | undefined;
  try {
    const result = await secured.executor.execute(
      { id: 'rich-call', name: registeredName, argumentsJson: '{}' },
      { workspaceId, sessionId, executionId },
    );
    assert.equal(result.status, 'success');
    assert.equal(calls, 1);
    assert.ok(result.data);
    assert.equal(result.data?.content.length, 6);
    assert.equal(result.content.includes('aW1hZ2UgYnl0ZXM='), false);
    const image = result.data?.content[1];
    assert.equal(image?.type, 'artifact');
    if (image?.type !== 'artifact') assert.fail('expected image artifact');
    artifactId = image.artifact.id;
    assert.deepEqual(
      Buffer.from(await persistence.artifacts.read(image.artifact)),
      Buffer.from('image bytes'),
    );

    const facts = [...persistence.projections.toolResults.values()];
    assert.equal(facts.length, 1);
    assert.deepEqual(facts[0]?.data, result.data);
    assert.equal(
      persistence.projections.workspaces.get(workspaceId)?.openIntents.size,
      0,
    );
    const journal = await new TransactionJournal(resolveLayout(root)).readAll();
    const mixed = journal.records.find(
      (record) =>
        record.state === 'PREPARED' &&
        record.operations.some((op) => op.target === 'session_events') &&
        record.operations.some((op) => op.target === 'workspace_registry'),
    );
    assert.ok(mixed && mixed.state === 'PREPARED');
    if (mixed?.state === 'PREPARED') {
      const event = mixed.operations.find(
        (op) =>
          op.target === 'session_events' && op.record.type === 'tool/result',
      );
      const settled = mixed.operations.find(
        (op) =>
          op.target === 'workspace_registry' &&
          op.record.type === 'workspace/mcp_call_settled',
      );
      assert.ok(event);
      assert.ok(settled);
    }
    assert.deepEqual(await persistence.listArtifactOrphans(), []);
  } finally {
    await persistence.dispose();
  }

  const recoveredRuntime = await openPersistenceRuntime(root);
  const recovered = new PersistenceBridge(recoveredRuntime);
  try {
    assert.ok(artifactId);
    const facts = [...recovered.projections.toolResults.values()];
    assert.equal(facts.length, 1);
    assert.ok(recovered.projections.artifactReferences.has(artifactId));
    assert.equal(
      recovered.projections.workspaces.get(workspaceId)?.safety,
      'NORMAL',
    );
  } finally {
    await recovered.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('结果提交不确定时不返回成功；重启Roll Forward恢复结果与settled', async () => {
  const { root, persistence } = await fixture();
  let calls = 0;
  const secured = setup(persistence, async () => {
    calls += 1;
    persistence.failNextCommittedSync();
    return {
      content: [
        {
          type: 'image',
          data: Buffer.from('uncertain image').toString('base64'),
          mimeType: 'image/png',
        },
      ],
      isError: false,
    };
  });
  try {
    await assert.rejects(
      secured.executor.execute(
        { id: 'uncertain-call', name: registeredName, argumentsJson: '{}' },
        { workspaceId, sessionId, executionId: 'execution-uncertain' },
      ),
      (error: unknown) => error instanceof PersistenceError,
    );
    assert.equal(calls, 1);
    assert.equal(secured.coordinator.safety(workspaceId), 'UNSAFE');
    assert.equal(persistence.projections.toolResults.size, 0);
    // PREPARED references are protected even before cold-start Roll Forward.
    assert.deepEqual(await persistence.listArtifactOrphans(), []);
  } finally {
    await persistence.dispose();
  }

  const recoveredRuntime = await openPersistenceRuntime(root);
  const recovered = new PersistenceBridge(recoveredRuntime);
  try {
    const facts = [...recovered.projections.toolResults.values()];
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.toolCallId, 'uncertain-call');
    assert.equal(
      recovered.projections.workspaces.get(workspaceId)?.openIntents.size,
      0,
    );
    assert.equal(
      recovered.projections.workspaces.get(workspaceId)?.safety,
      'NORMAL',
    );
    assert.deepEqual(await recovered.listArtifactOrphans(), []);
  } finally {
    await recovered.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Result Materializer将大文本转Artifact并明确拒绝容量越界/非法Base64', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-result-'));
  try {
    const store = new ArtifactStore(root);
    const materialized = await materializeMcpToolResult(
      {
        content: [{ type: 'text', text: 'large text' }],
        isError: false,
      },
      { artifactStore: store, maxInlineTextBytes: 4 },
    );
    assert.equal(materialized.data.content[0]?.type, 'artifact');
    await assert.rejects(
      materializeMcpToolResult(
        {
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
          isError: false,
        },
        { artifactStore: store, maxBlocks: 1 },
      ),
      (error: unknown) =>
        error instanceof McpToolResultProjectionError &&
        error.code === 'capacity_exceeded',
    );
    await assert.rejects(
      materializeMcpToolResult(
        {
          content: [
            { type: 'image', data: 'not base64', mimeType: 'image/png' },
          ],
          isError: false,
        },
        { artifactStore: store },
      ),
      (error: unknown) =>
        error instanceof McpToolResultProjectionError &&
        error.code === 'invalid_result',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('未引用Blob可审计；已提交引用缺失或损坏时冷启动fail-closed', async () => {
  const { root, persistence } = await fixture();
  const orphan = await persistence.artifacts.put(
    Buffer.from('unreferenced'),
    'application/octet-stream',
  );
  assert.equal((await persistence.listArtifactOrphans())[0]?.id, orphan.id);

  const secured = setup(persistence, async () => ({
    content: [
      {
        type: 'image',
        data: Buffer.from('referenced').toString('base64'),
        mimeType: 'image/png',
      },
    ],
    isError: false,
  }));
  const result = await secured.executor.execute(
    { id: 'missing-call', name: registeredName, argumentsJson: '{}' },
    { workspaceId, sessionId, executionId: 'execution-missing' },
  );
  assert.equal(result.status, 'success');
  const block = result.data?.content[0];
  if (block?.type !== 'artifact') assert.fail('expected artifact');
  await persistence.dispose();

  await fs.unlink(
    path.join(root, 'artifacts', `${block.artifact.sha256}.blob`),
  );
  try {
    await assert.rejects(
      openPersistenceRuntime(root),
      (error: unknown) =>
        error instanceof PersistenceError && error.code === 'corrupt_store',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
