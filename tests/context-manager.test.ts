import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DefaultAgentLoop } from '../src/execution/loops/index.ts';
import type { AgentLoopContext } from '../src/harness/contracts/agent-loop/index.ts';
import type {
  ModelClient,
  ModelRequest,
  ModelResponse,
} from '../src/harness/contracts/model/index.ts';
import { ModelError } from '../src/harness/contracts/model/index.ts';
import type {
  ToolExecutor,
  ToolRegistry,
  ToolResultData,
} from '../src/harness/contracts/tool/index.ts';
import {
  ContextBudgetError,
  DefaultContextManager,
  TEXT_ONLY_MODEL_CAPABILITIES,
} from '../src/runtime/context/index.ts';
import {
  OpenAICompatibleModelClient,
  OpenAIResponsesModelClient,
} from '../src/runtime/model/index.ts';
import { createLogger } from '../src/runtime/logging/index.ts';
import { openPersistenceRuntime } from '../src/runtime/persistence/index.ts';

const sha256 = 'a'.repeat(64);
const imageArtifact = {
  id: `sha256:${sha256}`,
  sha256,
  size: 12,
  mediaType: 'image/png',
};

function richData(): ToolResultData {
  return {
    content: [
      { type: 'text', text: '{"answer":42}' },
      {
        type: 'artifact',
        sourceType: 'image',
        artifact: imageArtifact,
      },
      {
        type: 'resource_link',
        uri: 'https://example.test/report',
        name: 'report',
      },
    ],
    structuredContent: { answer: 42 },
  };
}

test('Context投影去重结构化JSON并对文本模型明确降级Artifact', () => {
  const manager = new DefaultContextManager();
  const source = {
    role: 'tool' as const,
    toolCallId: 'call-rich',
    content: 'legacy projection',
    data: richData(),
  };
  const before = structuredClone(source);
  const projection = manager.project({
    modelId: 'local/text',
    messages: [source],
    capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
    tokenBudget: { maxToolResultTokens: 1024 },
  });
  const message = projection.messages[0]!;
  assert.equal(message.role, 'tool');
  if (message.role !== 'tool') throw new Error('expected tool result');
  assert.equal(message.data, undefined);
  assert.equal(message.artifactInputs, undefined);
  assert.equal(message.content.match(/\{"answer":42\}/g)?.length, 1);
  assert.match(message.content, /image input is unsupported/);
  assert.match(message.content, new RegExp(imageArtifact.id));
  assert.match(message.content, /Resource link preserved without fetching/);
  assert.deepEqual(source, before);
  assert.equal(projection.truncated, false);
});

test('能力允许时只生成通用Artifact输入引用，不把Base64伪装成文本', () => {
  const manager = new DefaultContextManager();
  const base64 = Buffer.from('binary image').toString('base64');
  const projection = manager.project({
    modelId: 'custom/vision',
    messages: [
      {
        role: 'tool',
        toolCallId: 'call-image',
        content: base64,
        data: {
          content: [
            {
              type: 'artifact',
              sourceType: 'image',
              artifact: imageArtifact,
            },
          ],
        },
      },
    ],
    capabilities: { input: { text: true, image: true, audio: false } },
    tokenBudget: { maxToolResultTokens: 128 },
  });
  const message = projection.messages[0]!;
  assert.equal(message.role, 'tool');
  if (message.role !== 'tool') throw new Error('expected tool result');
  assert.deepEqual(message.artifactInputs, [
    { modality: 'image', artifact: imageArtifact },
  ]);
  assert.doesNotMatch(message.content, new RegExp(base64));
});

test('当前内置Provider明确拒绝Artifact多模态输入且不发网络请求', async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    calls++;
    throw new Error('must not fetch');
  };
  const logger = createLogger({ destination: { write() {} } });
  const request: ModelRequest = {
    model: 'text-model',
    messages: [
      {
        role: 'tool',
        toolCallId: 'call-image',
        content: 'image input',
        artifactInputs: [{ modality: 'image', artifact: imageArtifact }],
      },
    ],
  };
  for (const client of [
    new OpenAICompatibleModelClient({
      baseURL: 'https://provider.invalid/v1',
      fetch,
      logger,
    }),
    new OpenAIResponsesModelClient({
      baseURL: 'https://provider.invalid/v1',
      fetch,
      logger,
    }),
  ]) {
    await assert.rejects(
      client.generate(request),
      (error: unknown) =>
        error instanceof ModelError && error.code === 'unsupported_capability',
    );
  }
  assert.equal(calls, 0);
});

test('Token预算只裁剪派生视图并优先保留最新工具结果', () => {
  const manager = new DefaultContextManager();
  const oldData: ToolResultData = {
    content: [{ type: 'text', text: `old-${'x'.repeat(500)}` }],
  };
  const latestData: ToolResultData = {
    content: [{ type: 'text', text: 'latest fact' }],
  };
  const source = [
    {
      role: 'tool' as const,
      toolCallId: 'old',
      content: 'old fallback',
      data: oldData,
    },
    {
      role: 'tool' as const,
      toolCallId: 'latest',
      content: 'latest fallback',
      data: latestData,
    },
  ];
  const projection = manager.project({
    modelId: 'local/text',
    messages: source,
    capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
    tokenBudget: { maxToolResultTokens: 24, charactersPerToken: 4 },
  });
  assert.equal(projection.truncated, true);
  assert.equal(projection.messages[1]?.content, 'latest fact');
  assert.match(
    projection.messages[0]?.content ?? '',
    /complete fact is preserved/,
  );
  assert.equal(oldData.content[0]?.type, 'text');
  if (oldData.content[0]?.type === 'text') {
    assert.equal(oldData.content[0].text.length, 504);
  }
});

test('整体预算保留当前用户任务及完整Assistant Tool Call与Result协议组', () => {
  const manager = new DefaultContextManager();
  const protectedMessages = [
    { role: 'system' as const, content: 'a'.repeat(265) },
    { role: 'system' as const, content: 'b'.repeat(265) },
  ];
  const currentUser = { role: 'user' as const, content: 'current task' };
  const activationCall = {
    role: 'assistant' as const,
    content: null,
    toolCalls: [
      {
        id: 'call',
        name: 'activate_skill',
        argumentsJson: '{"skillId":"skill"}',
      },
    ],
  };
  const activationResult = {
    role: 'tool' as const,
    toolCallId: 'call',
    content: '{"skillId":"skill","activated":true}',
  };
  const current = [currentUser, activationCall, activationResult];
  const requiredCharacters =
    530 +
    currentUser.content.length +
    activationCall.toolCalls[0]!.id.length +
    activationCall.toolCalls[0]!.name.length +
    activationCall.toolCalls[0]!.argumentsJson.length +
    activationResult.content.length;
  const request = {
    modelId: 'local/text',
    messages: [
      { role: 'user' as const, content: 'old task'.repeat(100) },
      { role: 'assistant' as const, content: 'old answer'.repeat(100) },
      ...current,
    ],
    protectedMessages,
    capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
    tokenBudget: {
      maxToolResultTokens: 1_000,
      maxInputTokens: requiredCharacters,
      charactersPerToken: 1,
    },
  };
  const projected = manager.project(request);
  assert.deepEqual(
    projected.messages.map((message) => message.role),
    ['system', 'system', 'user', 'assistant', 'tool'],
  );
  assert.equal(projected.messages[2]?.content, 'current task');
  assert.equal(
    projected.messages[3]?.role === 'assistant'
      ? projected.messages[3].toolCalls?.[0]?.id
      : undefined,
    'call',
  );
  assert.throws(
    () =>
      manager.project({
        ...request,
        tokenBudget: {
          ...request.tokenBudget,
          maxInputTokens: requiredCharacters - 1,
        },
      }),
    ContextBudgetError,
  );
});

test('极小预算、多条省略和Artifact引用共享严格文本上限', () => {
  const manager = new DefaultContextManager();
  const source = Array.from({ length: 40 }, (_, index) => ({
    role: 'tool' as const,
    toolCallId: `call-${index}`,
    content: 'fallback',
    data: {
      content: [
        { type: 'text' as const, text: 'long content '.repeat(100) },
        {
          type: 'artifact' as const,
          sourceType: 'image' as const,
          artifact: imageArtifact,
        },
      ],
    },
  }));
  const before = structuredClone(source);
  for (const maxToolResultTokens of [1, 2, 3, 18, 24, 30, 50, 120]) {
    const projection = manager.project({
      modelId: 'local/text',
      messages: source,
      capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
      tokenBudget: { maxToolResultTokens, charactersPerToken: 4 },
    });
    const text = projection.messages
      .map((message) => message.content ?? '')
      .join('');
    assert.ok(text.length <= maxToolResultTokens * 4);
    assert.equal(
      projection.estimatedToolResultTokens,
      Math.ceil(text.length / 4),
    );
    assert.ok(projection.estimatedToolResultTokens <= maxToolResultTokens);
    assert.equal(projection.messages.length, source.length);
    assert.equal(projection.truncated, true);
    if (maxToolResultTokens === 50) assert.ok(text.includes(imageArtifact.id));
  }
  assert.deepEqual(source, before);
});

function registry(): ToolRegistry {
  return {
    register() {},
    unregister: () => false,
    get: () => undefined,
    list: () => [
      {
        name: 'rich',
        description: 'Rich result',
        parameters: { type: 'object' },
      },
    ],
  };
}

function response(
  finishReason: ModelResponse['finishReason'],
  content: string | null,
): ModelResponse {
  return {
    model: 'local/text',
    message: {
      role: 'assistant',
      content,
      ...(finishReason === 'tool_calls'
        ? {
            toolCalls: [{ id: 'call-rich', name: 'rich', argumentsJson: '{}' }],
          }
        : {}),
    },
    finishReason,
  };
}

function client(
  responses: ModelResponse[],
  requests: ModelRequest[],
): ModelClient {
  return {
    generate() {
      throw new Error('generate unused');
    },
    async *stream(request) {
      requests.push(structuredClone(request));
      const next = responses.shift();
      if (!next) throw new Error('unexpected model request');
      yield { type: 'message_start', model: next.model };
      yield { type: 'message_end', response: next };
    },
  };
}

test('Loop请求使用派生结果而updatedContext保留完整ToolResult事实', async () => {
  const requests: ModelRequest[] = [];
  const executor: ToolExecutor = {
    execute: async () => ({
      toolCallId: 'call-rich',
      name: 'rich',
      status: 'success',
      content: 'legacy projection',
      data: {
        content: [{ type: 'text', text: 'visible fact' }],
        structuredContent: { hiddenDetail: 7 },
      },
    }),
  };
  const loop = new DefaultAgentLoop(
    client([response('tool_calls', null), response('stop', 'done')], requests),
    registry(),
    executor,
  );
  const context: AgentLoopContext = {
    input: { content: 'run' },
    context: { messages: [] },
    config: { model: { name: 'local/text' } },
    control: { signal: new AbortController().signal },
  };
  let updated: AgentLoopContext['context'] | undefined;
  for await (const event of loop.run(context)) {
    if (event.type === 'loop_end') updated = event.result.updatedContext;
  }
  const requestTool = requests[1]!.messages.find(
    (item) => item.role === 'tool',
  );
  assert.equal(requestTool?.role, 'tool');
  if (requestTool?.role !== 'tool') throw new Error('tool message missing');
  assert.equal(requestTool.data, undefined);
  assert.match(requestTool.content, /visible fact/);
  assert.match(requestTool.content, /"hiddenDetail":7/);
  const storedTool = updated?.messages.find((item) => item.role === 'tool');
  assert.equal(storedTool?.role, 'tool');
  if (storedTool?.role !== 'tool')
    throw new Error('stored tool message missing');
  assert.deepEqual(storedTool.data?.structuredContent, { hiddenDetail: 7 });
});

test('成功Execution的富ToolResult经持久化重启仍在Message Projection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ea-context-restart-'));
  try {
    const first = await openPersistenceRuntime(root);
    await first.commitSessionEvents('session-context', [
      {
        type: 'session/created',
        payload: { model: 'local/text', context: { messages: [] } },
      },
      {
        type: 'execution/created',
        executionId: 'execution-context',
        payload: { executionId: 'execution-context', input: 'run' },
      },
      {
        type: 'execution/completed',
        executionId: 'execution-context',
        payload: {
          context: {
            messages: [
              { role: 'user', content: 'run' },
              {
                role: 'assistant',
                content: null,
                toolCalls: [
                  { id: 'call-rich', name: 'rich', argumentsJson: '{}' },
                ],
              },
              {
                role: 'tool',
                toolCallId: 'call-rich',
                content: 'visible fact',
                data: {
                  content: [{ type: 'text', text: 'visible fact' }],
                  structuredContent: { durable: true },
                },
              },
              { role: 'assistant', content: 'done' },
            ],
          },
        },
      },
    ]);
    await first.dispose();

    const second = await openPersistenceRuntime(root);
    try {
      const messages =
        second.projections.messagesBySession.get('session-context');
      const tool = messages?.find((message) => message.role === 'tool');
      assert.deepEqual(tool?.data?.structuredContent, { durable: true });
    } finally {
      await second.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
