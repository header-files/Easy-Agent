import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runCli } from '../src/application/cli/run-cli.ts';
import { bootstrap, type EasyAgentConfig } from '../src/composition/index.ts';
import type {
  ModelClient,
  ModelResponse,
} from '../src/harness/contracts/model/index.ts';
import { createLogger } from '../src/runtime/logging/index.ts';

class Capture extends Writable {
  value = '';
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.value += chunk.toString();
    callback();
  }
}

function modelClient(): ModelClient {
  let request = 0;
  return {
    async generate() {
      throw new Error('DefaultAgentLoop must use stream.');
    },
    async *stream(input) {
      request += 1;
      const response: ModelResponse =
        request % 2 === 1
          ? {
              model: input.model,
              message: {
                role: 'assistant',
                content: null,
                toolCalls: [
                  {
                    id: `cli-call-${request}`,
                    name: 'mcp__dynamic__mutate',
                    argumentsJson: '{}',
                  },
                ],
              },
              finishReason: 'tool_calls',
            }
          : {
              model: input.model,
              message: { role: 'assistant', content: 'done' },
              finishReason: 'stop',
            };
      yield { type: 'message_start' as const, model: input.model };
      yield { type: 'message_end' as const, response };
    },
  };
}

test('纯CLI动态配置、选择、审批、调用、Trace与重启后再次调用', async () => {
  const dataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'easy-agent-mcp-cli-'),
  );
  const fixturePath = fileURLToPath(
    new URL('./fixtures/mcp-stdio-server.ts', import.meta.url),
  );
  const config: EasyAgentConfig = {
    providers: {
      fixture: {
        type: 'openai-compatible',
        baseURL: 'https://provider.invalid/v1',
      },
    },
    models: ['fixture/model'],
    defaultModel: 'fixture/model',
    agent: { maxModelRetries: 2, maxToolResultTokens: 4096 },
    cli: { stream: false },
    logging: { level: 'error' },
    persistence: { dataDir },
  };
  const logger = createLogger({
    level: 'error',
    destination: { write() {} },
  });
  const registration = JSON.stringify({
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
  });

  const run = async (lines: readonly string[]) => {
    const output = new Capture();
    const error = new Capture();
    const input = new PassThrough();
    const answer = lines.indexOf('y');
    const write = output._write.bind(output);
    output._write = (chunk, encoding, callback) => {
      write(chunk, encoding, callback);
      if (String(chunk).includes('批准?'))
        setImmediate(() => input.end(lines.slice(answer).join('\n') + '\n'));
    };
    input.write(lines.slice(0, answer).join('\n') + '\n');
    const result = await runCli(['chat'], {
      input,
      output,
      error,
      async loadConfig() {
        return config;
      },
      async bootstrap(value) {
        return bootstrap(value, {
          logger,
          providerFactories: {
            'openai-compatible': () => ({ client: modelClient() }),
          },
        });
      },
    });
    assert.equal(result, 0, error.value);
    return { output: output.value, error: error.value };
  };

  try {
    const first = await run([
      `/mcp register dynamic ${registration}`,
      '/mcp tools dynamic',
      '/tools mcp__dynamic__mutate',
      '/new',
      'write once',
      'y',
      '/mcp trace',
      '/exit',
    ]);
    assert.match(first.output, /dynamic .*state=CONNECTED/);
    assert.match(first.output, /mcp__dynamic__mutate .*available=true/);
    assert.match(first.output, /fixture-write-complete|done/);
    assert.match(first.output, /result=success uncertain=false/);
    assert.match(first.output, /approval=requested,resolved:APPROVED/);
    assert.doesNotMatch(`${first.output}${first.error}`, /provider\.invalid/);

    const second = await run([
      '/mcp server dynamic',
      '/tools mcp__dynamic__mutate',
      '/new',
      'write after restart',
      'y',
      '/mcp trace',
      '/exit',
    ]);
    assert.match(second.output, /dynamic .*state=CONNECTED/);
    assert.equal(
      second.output.match(/result=success uncertain=false/g)?.length,
      2,
    );
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
