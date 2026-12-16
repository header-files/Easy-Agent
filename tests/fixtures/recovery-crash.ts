import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  bootstrap,
  createLogger,
  hasSteer,
  ModelError,
  resolveConfig,
  type ModelClient,
} from '../../src/index.ts';
import {
  PersistenceBridge,
  TransactionJournal,
} from '../../src/runtime/persistence/index.ts';

const root = process.argv[2]!;
const point = process.argv[3]!;
const target = process.argv[4]!;
const prepare = TransactionJournal.prototype.appendPreparedFixed;
TransactionJournal.prototype.appendPreparedFixed = async function (
  transaction,
  hooks,
) {
  await prepare.call(this, transaction, hooks);
  if (
    transaction.operations.some(
      (op) =>
        op.target === 'session_events' &&
        op.record.type + ':prepared' === point,
    )
  )
    process.exit(77);
};
const original = PersistenceBridge.prototype.requireSessionEvents;
PersistenceBridge.prototype.requireSessionEvents = async function (
  sessionId,
  drafts,
) {
  const result = await original.call(this, sessionId, drafts);
  if (drafts.some((d) => d.type === point)) process.exit(77);
  return result;
};
const both = PersistenceBridge.prototype.requireSessionEventsAndInbox;
PersistenceBridge.prototype.requireSessionEventsAndInbox = async function (
  sessionId,
  drafts,
  inbox,
  options,
) {
  const result = await both.call(this, sessionId, drafts, inbox, options);
  if (drafts.some((d) => d.type === point)) process.exit(77);
  return result;
};
let steer: () => Promise<void>;
let skillId: string;
const client: ModelClient = {
  generate() {
    throw new Error();
  },
  async *stream() {
    if (point === 'steer/accepted' || point === 'execution/cancel_requested')
      await steer();
    if (point === 'llm/failed')
      throw new ModelError({
        code: 'network',
        message: 'retry',
        retryable: true,
      });
    yield { type: 'message_start', model: 'm' };
    if (target === 'extra') {
      yield {
        type: 'message_end',
        response: {
          model: 'm',
          finishReason: 'stop',
          message: { role: 'assistant', content: 'durable answer' },
        },
      };
      return;
    }
    const toolCalls = target.split(',').map((name, index) => ({
      id: 'call' + index,
      name,
      argumentsJson: JSON.stringify(
        name === 'activate_skill'
          ? { skillId }
          : name === 'terminal'
            ? { command: 'echo fixture' }
            : name === 'write_file'
              ? { path: 'note', content: 'once' }
              : { path: 'absent' },
      ),
    }));
    yield {
      type: 'message_end',
      response: {
        model: 'm',
        message: { role: 'assistant', content: null, toolCalls },
        finishReason: 'tool_calls',
      },
    };
  },
};
const config = resolveConfig({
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
});
const app = await bootstrap(config, {
  ...(target === 'extra'
    ? {
        tools: [
          {
            spec: {
              name: 'extra',
              description: 'test',
              parameters: { type: 'object' },
            },
            handler: () => ({ content: 'ok' }),
          },
        ],
      }
    : {}),
  logger: createLogger({ destination: { write() {} } }),
  providerFactories: { 'openai-compatible': () => ({ client }) },
});
const service = app.service;
if (point.startsWith('recovery/')) {
  const start = await service.recoverExecution('s', 'e');
  if (start.status === 'CREATED') await start.completion;
} else {
  const { sessionId } = await service.createSession(
    target === 'custom'
      ? {
          loop: {
            run() {
              throw new Error('unexpected custom loop start');
            },
          },
        }
      : {},
  );
  if (point === 'skill/activated') {
    const dir = path.join(root, '.agents', 'skills', 'demo');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'SKILL.md'),
      '---\nname: demo\ndescription: Demo test workflow.\n---\nProtected directive.\n',
    );
    const candidate = (await service.discoverSkills({ scope: 'workspace' }))
      .skills[0]!;
    skillId = (
      await service.registerSkill({
        discoveryId: candidate.discoveryId,
        confirmedDigest: candidate.candidateDigest!,
      })
    ).registrationId;
    await service.setSessionSkills(sessionId, [skillId]);
  }
  service.subscribeApprovals((approval) => {
    if (approval.status === 'PENDING')
      service.decideApproval(
        approval.id,
        process.argv[5] === 'reject' ? 'reject' : 'approve',
      );
  });
  steer = async () => {
    const id = service.listSessionExecutions(sessionId)[0]!.executionId;
    if (point === 'execution/cancel_requested') {
      await service.cancelExecution(sessionId, id);
      return;
    }
    if (!hasSteer(service)) throw new Error();
    await service.submitSteer(sessionId, id, 'steer once');
  };
  if (point === 'steer/accepted' || point === 'execution/created')
    await service.submitFollowUp(sessionId, 'work');
  else
    await service.submit(sessionId, 'work', {
      config: {
        model: { parameters: { temperature: 0.17 } },
        extensions: { defaultAgentLoop: { maxModelRetries: 1 } },
        ...(target === 'extra'
          ? { tools: { allowedNames: ['extra'] } }
          : target === 'scoped'
            ? { tools: { allowedNames: ['read_file'] } }
            : {}),
      },
    }).result;
}
setTimeout(() => process.exit(1), 4000);
