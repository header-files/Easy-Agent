import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  bootstrap,
  createLogger,
  resolveConfig,
  type ModelClient,
  type ModelRequest,
  type SessionExecution,
} from '../../src/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../../src/runtime/persistence/index.ts';

export async function directory(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ea37-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export function users(request: ModelRequest) {
  return request.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content);
}

export async function completed(run: SessionExecution) {
  const result = await run.result;
  assert.equal(result.status, 'COMPLETED');
  return run.executionId;
}

// Wait only for observable state. Interleavings use explicit barriers.
export async function until(ready: () => boolean, description: string) {
  const end = performance.now() + 20000;
  while (!ready()) {
    assert.ok(performance.now() < end, description);
    await delay(10);
  }
}

export async function open(
  root: string,
  before?: (request: ModelRequest) => Promise<void>,
) {
  const seen: ModelRequest[] = [];
  const signals = new Set<AbortSignal>();
  const client: ModelClient = {
    generate() {
      throw Error('unexpected non-streaming request');
    },
    async *stream(request, options) {
      seen.push(request);
      if (options?.signal) signals.add(options.signal);
      await before?.(request);
      yield { type: 'message_start', model: 'm' };
      const last = request.messages.at(-1);
      const file =
        last?.role === 'user' && last.content?.startsWith('write:')
          ? last.content.slice(6)
          : undefined;
      yield {
        type: 'message_end',
        response: {
          model: 'm',
          finishReason: file ? 'tool_calls' : 'stop',
          message: file
            ? {
                role: 'assistant',
                content: null,
                toolCalls: [
                  {
                    id: 'reused-id',
                    name: 'write_file',
                    argumentsJson: JSON.stringify({
                      path: file,
                      content: file,
                    }),
                  },
                ],
              }
            : { role: 'assistant', content: 'done' },
        },
      };
    },
  };
  const app = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          local: {
            type: 'openai-compatible',
            baseURL: 'http://127.0.0.1:9',
            apiKey: 'test',
          },
        },
        models: ['local/m'],
        defaultModel: 'local/m',
        persistence: { dataDir: root },
        workspace: { path: root },
      },
    }),
    {
      logger: createLogger({ destination: { write() {} } }),
      providerFactories: { 'openai-compatible': () => ({ client }) },
    },
  );
  return { ...app, seen, signals };
}

export type Service = Awaited<ReturnType<typeof open>>['service'];

export async function interrupted(root: string, sessionId: string) {
  const runtime = await openPersistenceRuntime(root);
  try {
    await new PersistenceBridge(runtime).requireSessionEvents(sessionId, [
      {
        executionId: 'old',
        type: 'execution/created',
        payload: {
          executionId: 'old',
          loop: 'default',
          input: 'original',
          model: 'local/m',
          allowedNames: [],
        },
      },
      {
        executionId: 'old',
        type: 'execution/started',
        payload: { loop: 'default' },
      },
      {
        executionId: 'old',
        type: 'llm/request',
        payload: {
          model: 'local/m',
          modelCallIndex: 1,
          tools: [],
          toolContracts: [],
        },
      },
    ]);
  } finally {
    await runtime.dispose();
  }
}
