import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DefaultAgentLoop,
  DefaultAgentApplicationService,
  DefaultAgentManager,
  DefaultExecutionEngine,
  FollowUpConsumer,
  InboxService,
  createLogger,
  type AgentLoop,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
  type ToolExecutor,
  type ToolRegistry,
} from '../src/index.ts';
import type { DefaultSessionAgent } from '../src/agent/default-session-agent.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  type InboxRecordDraft,
  type SessionEventDraft,
} from '../src/runtime/persistence/index.ts';

const logger = createLogger({ destination: { write() {} } });

class FailAcceptedCommitBridge extends PersistenceBridge {
  private failed = false;

  override requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    options?: { readonly precondition?: () => boolean },
  ): Promise<string> {
    if (
      !this.failed &&
      sessionDrafts.some((draft) => draft.type === 'steer/accepted')
    ) {
      this.failed = true;
      this.failNextCommittedSync();
    }
    return super.requireSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
      options,
    );
  }
}

class FailReroutedCommitBridge extends PersistenceBridge {
  private failed = false;

  override requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    options?: { readonly precondition?: () => boolean },
  ): Promise<string> {
    if (
      !this.failed &&
      sessionDrafts.some((draft) => draft.type === 'steer/rerouted')
    ) {
      this.failed = true;
      this.failNextCommittedSync();
    }
    return super.requireSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
      options,
    );
  }
}

class DelayAcceptedCommitBridge extends PersistenceBridge {
  readonly entered = deferred();
  readonly release = deferred();

  override async requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    options?: { readonly precondition?: () => boolean },
  ): Promise<string> {
    if (sessionDrafts.some((draft) => draft.type === 'steer/accepted')) {
      this.entered.resolve();
      await this.release.promise;
    }
    return super.requireSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
      options,
    );
  }
}

class FailRerouteAfterCreateBridge extends PersistenceBridge {
  private failed = false;

  override requireSessionEventsAndInbox(
    sessionId: string,
    sessionDrafts: readonly SessionEventDraft[],
    inboxDrafts: readonly InboxRecordDraft[],
    options?: { readonly precondition?: () => boolean },
  ): Promise<string> {
    if (
      !this.failed &&
      sessionDrafts.some((draft) => draft.type === 'steer/rerouted')
    ) {
      this.failed = true;
      return Promise.reject(new Error('injected reroute failure'));
    }
    return super.requireSessionEventsAndInbox(
      sessionId,
      sessionDrafts,
      inboxDrafts,
      options,
    );
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ea-p33-'));
}

async function waitFor(check: () => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for state.');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function response(
  content: string | null,
  finishReason: ModelResponse['finishReason'] = 'stop',
  toolCalls?: readonly ToolCall[],
): ModelResponse {
  return {
    model: 'test/model',
    message: {
      role: 'assistant',
      content,
      ...(toolCalls === undefined ? {} : { toolCalls: [...toolCalls] }),
    },
    finishReason,
  };
}

async function* responseStream(
  value: ModelResponse,
): AsyncGenerator<ModelStreamEvent> {
  yield { type: 'message_start', model: value.model };
  if (value.message.content) {
    yield { type: 'text_delta', text: value.message.content };
  }
  yield { type: 'message_end', response: value };
}

function registry(): ToolRegistry {
  return {
    register() {},
    unregister: () => false,
    get: () => undefined,
    list: () => [
      { name: 'echo', description: 'Echo', parameters: { type: 'object' } },
    ],
  };
}

function scriptedModel(
  scripts: Array<{
    readonly value: ModelResponse;
    readonly entered?: ReturnType<typeof deferred>;
    readonly release?: Promise<void>;
  }>,
  requests: ModelRequest[],
): ModelClient {
  return {
    generate() {
      throw new Error('generate must not be called');
    },
    stream(request) {
      requests.push(structuredClone(request));
      const script = scripts.shift();
      if (!script) throw new Error('Unexpected model call.');
      return (async function* () {
        script.entered?.resolve();
        await script.release;
        yield* responseStream(script.value);
      })();
    },
  };
}

async function createHarness(
  root: string,
  model: ModelClient,
  toolExecutor: ToolExecutor = {
    execute: async (call) => ({
      toolCallId: call.id,
      name: call.name,
      status: 'success',
      content: call.argumentsJson,
    }),
  },
) {
  const runtime = await openPersistenceRuntime(root);
  const persistence = new PersistenceBridge(runtime);
  const loop = new DefaultAgentLoop(model, registry(), toolExecutor, {
    persistence,
  });
  const manager = new DefaultAgentManager(
    new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
    loop,
    { logger, persistence },
  );
  const session = manager.createSession({
    config: { model: { name: 'test/model' } },
  }) as DefaultSessionAgent;
  await session.ensureCreated();
  const inbox = new InboxService(persistence, manager, {
    steerTargets: manager,
  });
  const consumer = new FollowUpConsumer(inbox, manager, { logger });
  manager.attachSteerController(consumer);
  consumer.start();
  return { runtime, persistence, manager, session, inbox, consumer };
}

test('模型运行期间只入队，stop 后的下个有效边界原子接受并进入下一次模型上下文', async () => {
  const root = await tempRoot();
  const firstEntered = deferred();
  const firstRelease = deferred();
  const secondEntered = deferred();
  const secondRelease = deferred();
  const requests: ModelRequest[] = [];
  try {
    const harness = await createHarness(
      root,
      scriptedModel(
        [
          {
            value: response('first'),
            entered: firstEntered,
            release: firstRelease.promise,
          },
          {
            value: response('final'),
            entered: secondEntered,
            release: secondRelease.promise,
          },
        ],
        requests,
      ),
    );
    try {
      const execution = harness.session.submit('start');
      await firstEntered.promise;
      const receipt = await harness.consumer.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'change direction',
      );
      const secondReceipt = await harness.consumer.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'then preserve citations',
      );
      assert.equal(receipt.status, 'PENDING');
      assert.equal(secondReceipt.status, 'PENDING');
      assert.equal(
        harness.consumer.getInboxItem(
          harness.session.sessionId,
          receipt.inboxItemId,
        )?.status,
        'PENDING',
      );

      firstRelease.resolve();
      await secondEntered.promise;
      const item = harness.consumer.getInboxItem(
        harness.session.sessionId,
        receipt.inboxItemId,
      );
      assert.equal(item?.status, 'CONSUMED');
      assert.equal(item?.steerResult?.status, 'ACCEPTED');
      assert.deepEqual(
        requests[1]?.messages.map((message) => [message.role, message.content]),
        [
          ['user', 'start'],
          ['assistant', 'first'],
          ['user', 'change direction'],
          ['user', 'then preserve citations'],
        ],
      );
      assert.equal(
        harness.consumer.getInboxItem(
          harness.session.sessionId,
          secondReceipt.inboxItemId,
        )?.steerResult?.status,
        'ACCEPTED',
      );

      const events = JSON.parse(
        `[${(
          await readFile(
            harness.runtime.layout.sessionsDir +
              `/${harness.session.sessionId}/events.jsonl`,
            'utf8',
          )
        )
          .trim()
          .split('\n')
          .join(',')}]`,
      ) as Array<Record<string, unknown>>;
      const accepted = events.find((event) => event.type === 'steer/accepted');
      const consumed = (
        harness.persistence.projections.inboxRecordsBySession.get(
          harness.session.sessionId,
        ) ?? []
      ).find(
        (fact) =>
          fact.inboxItemId === receipt.inboxItemId && fact.type === 'CONSUMED',
      );
      assert.equal(accepted?.transactionId, consumed?.transactionId);

      secondRelease.resolve();
      assert.equal((await execution.result).status, 'COMPLETED');
    } finally {
      firstRelease.resolve();
      secondRelease.resolve();
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('工具运行期间 Steer 不打断工具，只在工具批次后的模型边界接受', async () => {
  const root = await tempRoot();
  const toolEntered = deferred();
  const toolRelease = deferred();
  const secondModelEntered = deferred();
  const requests: ModelRequest[] = [];
  const calls = [{ id: 'call-1', name: 'echo', argumentsJson: '{"value":1}' }];
  const tool: ToolExecutor = {
    async execute(call) {
      toolEntered.resolve();
      await toolRelease.promise;
      return {
        toolCallId: call.id,
        name: call.name,
        status: 'success',
        content: 'tool-done',
      };
    },
  };
  try {
    const harness = await createHarness(
      root,
      scriptedModel(
        [
          { value: response('calling', 'tool_calls', calls) },
          { value: response('done'), entered: secondModelEntered },
        ],
        requests,
      ),
      tool,
    );
    try {
      const execution = harness.session.submit('use tool');
      await toolEntered.promise;
      const receipt = await harness.consumer.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'after tool',
      );
      assert.equal(
        harness.consumer.getInboxItem(
          harness.session.sessionId,
          receipt.inboxItemId,
        )?.status,
        'PENDING',
      );
      toolRelease.resolve();
      await secondModelEntered.promise;
      assert.equal(
        harness.consumer.getInboxItem(
          harness.session.sessionId,
          receipt.inboxItemId,
        )?.steerResult?.status,
        'ACCEPTED',
      );
      assert.equal(requests[1]?.messages.at(-1)?.content, 'after tool');
      assert.equal((await execution.result).status, 'COMPLETED');
    } finally {
      toolRelease.resolve();
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Steer 拒绝排队目标、跨 Session 目标和不存在的目标', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const requests: ModelRequest[] = [];
  try {
    const harness = await createHarness(
      root,
      scriptedModel(
        [
          { value: response('active'), entered, release: release.promise },
          { value: response('queued') },
        ],
        requests,
      ),
    );
    try {
      const active = harness.session.submit('active');
      await entered.promise;
      const queued = harness.session.submit('queued');
      await assert.rejects(() =>
        harness.consumer.submitSteer(
          harness.session.sessionId,
          queued.executionId,
          'must not target queued work',
        ),
      );

      const otherSession = harness.manager.createSession({
        config: { model: { name: 'test/model' } },
      }) as DefaultSessionAgent;
      await otherSession.ensureCreated();
      await assert.rejects(() =>
        harness.consumer.submitSteer(
          otherSession.sessionId,
          active.executionId,
          'must not cross sessions',
        ),
      );
      await assert.rejects(() =>
        harness.consumer.submitSteer(
          harness.session.sessionId,
          'missing-execution',
          'must exist',
        ),
      );

      release.resolve();
      assert.equal((await active.result).status, 'COMPLETED');
      assert.equal((await queued.result).status, 'COMPLETED');
      assert.equal(harness.inbox.list(harness.session.sessionId).length, 0);
    } finally {
      release.resolve();
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cancel 与 Accept 共享决定边界：取消先赢不接受，接受先赢不可撤回且不取消目标', async () => {
  for (const winner of ['cancel', 'accept'] as const) {
    const root = await tempRoot();
    const entered = deferred();
    const release = deferred();
    const requests: ModelRequest[] = [];
    try {
      const harness = await createHarness(
        root,
        scriptedModel(
          [
            { value: response('first'), entered, release: release.promise },
            { value: response('final') },
          ],
          requests,
        ),
      );
      try {
        const execution = harness.session.submit(`race-${winner}`);
        await entered.promise;
        const receipt = await harness.consumer.submitSteer(
          harness.session.sessionId,
          execution.executionId,
          `steer-${winner}`,
        );
        if (winner === 'cancel') {
          assert.deepEqual(
            await harness.consumer.cancelInboxItem(
              harness.session.sessionId,
              receipt.inboxItemId,
            ),
            { status: 'CANCELLED' },
          );
          release.resolve();
          assert.equal((await execution.result).status, 'COMPLETED');
          assert.equal(
            harness.persistence.projections.steerResultsByInboxItem.has(
              receipt.inboxItemId,
            ),
            false,
          );
          assert.equal(requests.length, 1);
        } else {
          release.resolve();
          await waitFor(
            () =>
              harness.persistence.projections.steerResultsByInboxItem.get(
                receipt.inboxItemId,
              )?.status === 'ACCEPTED',
          );
          assert.deepEqual(
            await harness.consumer.cancelInboxItem(
              harness.session.sessionId,
              receipt.inboxItemId,
            ),
            { status: 'ALREADY_PROCESSED_STEER' },
          );
          assert.equal((await execution.result).status, 'COMPLETED');
        }
      } finally {
        release.resolve();
        await harness.consumer.dispose();
        await harness.runtime.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('终态目标立即可靠转 Follow-up，重复对账不重复创建派生 Item 或 Execution', async () => {
  const root = await tempRoot();
  const requests: ModelRequest[] = [];
  try {
    const harness = await createHarness(
      root,
      scriptedModel(
        [{ value: response('original') }, { value: response('follow-up') }],
        requests,
      ),
    );
    try {
      const execution = harness.session.submit('finish');
      assert.equal((await execution.result).status, 'COMPLETED');
      const receipt = await harness.consumer.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'late control',
      );
      assert.equal(receipt.status, 'REROUTED');
      assert.ok(receipt.derivedFollowUpInboxItemId);
      await harness.consumer.flushConsumption();
      await waitFor(
        () =>
          [...harness.persistence.projections.executions.values()].filter(
            (item) => item.status === 'COMPLETED',
          ).length === 2,
      );
      await harness.inbox.reconcileTerminalTarget(
        harness.session.sessionId,
        execution.executionId,
      );
      const items = harness.inbox.list(harness.session.sessionId);
      assert.equal(
        items.filter(
          (item) => item.sourceSteerInboxItemId === receipt.inboxItemId,
        ).length,
        1,
      );
      assert.equal(
        [...harness.persistence.projections.executions.values()].filter(
          (item) =>
            item.sourceInboxItemId === receipt.derivedFollowUpInboxItemId,
        ).length,
        1,
      );
      assert.equal(
        harness.persistence.projections.steerResultsByInboxItem.get(
          receipt.inboxItemId,
        )?.status,
        'REROUTED',
      );
    } finally {
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('运行中取消先于下一边界终止目标时，遗留 Steer 转 Follow-up 而不注入旧 Execution', async () => {
  const root = await tempRoot();
  const entered = deferred();
  let calls = 0;
  const model: ModelClient = {
    generate() {
      throw new Error('generate must not be called');
    },
    stream(_request, options) {
      calls += 1;
      if (calls > 1) return responseStream(response('derived'));
      const signal = options?.signal;
      if (!signal) throw new Error('signal is required');
      return (async function* () {
        entered.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
        yield* responseStream(response('unreachable'));
      })();
    },
  };
  try {
    const harness = await createHarness(root, model);
    try {
      const execution = harness.session.submit('cancel target');
      await entered.promise;
      const receipt = await harness.consumer.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'after cancellation',
      );
      assert.equal(harness.session.cancel(execution.executionId), true);
      assert.equal((await execution.result).status, 'CANCELLED');
      await waitFor(
        () =>
          harness.persistence.projections.steerResultsByInboxItem.get(
            receipt.inboxItemId,
          )?.status === 'REROUTED',
      );
      const steer = harness.consumer.getInboxItem(
        harness.session.sessionId,
        receipt.inboxItemId,
      );
      assert.equal(steer?.steerResult?.status, 'REROUTED');
      assert.equal(
        harness.persistence.projections.steerResultsByInboxItem.get(
          receipt.inboxItemId,
        )?.status,
        'REROUTED',
      );
    } finally {
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Accept PREPARED/COMMITTED 崩溃窗口经 Roll Forward 重建唯一 accepted，不重复接受或恢复执行', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  let sessionId!: string;
  let executionId!: string;
  let inboxItemId!: string;
  try {
    {
      const requests: ModelRequest[] = [];
      const runtime = await openPersistenceRuntime(root);
      const persistence = new FailAcceptedCommitBridge(runtime);
      const loop = new DefaultAgentLoop(
        scriptedModel(
          [{ value: response('first'), entered, release: release.promise }],
          requests,
        ),
        registry(),
        {
          execute: async (call) => ({
            toolCallId: call.id,
            name: call.name,
            status: 'success',
            content: '',
          }),
        },
        { persistence },
      );
      const manager = new DefaultAgentManager(
        new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
        loop,
        { logger, persistence },
      );
      const session = manager.createSession({
        config: { model: { name: 'test/model' } },
      }) as DefaultSessionAgent;
      await session.ensureCreated();
      const inbox = new InboxService(persistence, manager, {
        steerTargets: manager,
      });
      const consumer = new FollowUpConsumer(inbox, manager, { logger });
      manager.attachSteerController(consumer);
      consumer.start();
      const harness = {
        runtime,
        persistence,
        manager,
        session,
        inbox,
        consumer,
      };
      sessionId = harness.session.sessionId;
      const execution = harness.session.submit('crash window');
      executionId = execution.executionId;
      await entered.promise;
      const receipt = await harness.consumer.submitSteer(
        sessionId,
        executionId,
        'durable accept',
      );
      inboxItemId = receipt.inboxItemId;
      release.resolve();
      await execution.result;
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }

    const runtime = await openPersistenceRuntime(root);
    try {
      const persistence = new PersistenceBridge(runtime);
      const manager = new DefaultAgentManager(
        new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
        { async *run() {} },
        { logger, persistence },
      );
      for (const session of persistence.projections.sessions.values()) {
        if (!session.removed) {
          manager.restoreSession({
            projection: session,
            messages:
              persistence.projections.messagesBySession.get(
                session.sessionId,
              ) ?? [],
          });
        }
      }
      const inbox = new InboxService(persistence, manager, {
        steerTargets: manager,
      });
      const item = inbox
        .list(sessionId)
        .find((candidate) => candidate.inboxItemId === inboxItemId);
      assert.equal(item?.status, 'CONSUMED');
      assert.equal(item?.steerResult?.status, 'ACCEPTED');
      assert.equal(
        persistence.projections.executions.get(executionId)?.status,
        'INTERRUPTED',
      );
      const eventsText = await readFile(
        `${runtime.layout.sessionsDir}/${sessionId}/events.jsonl`,
        'utf8',
      );
      assert.equal(
        eventsText
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { type: string })
          .filter((event) => event.type === 'steer/accepted').length,
        1,
      );
      await inbox.reconcileTerminalTarget(sessionId, executionId);
      assert.equal(
        inbox
          .list(sessionId)
          .filter((candidate) => candidate.inboxItemId === inboxItemId).length,
        1,
      );
    } finally {
      await runtime.dispose();
    }
  } finally {
    release.resolve();
    await rm(root, { recursive: true, force: true });
  }
});

test('Reroute COMMITTED 后故障经 Roll Forward 保留唯一派生 Follow-up', async () => {
  const root = await tempRoot();
  let sessionId = '';
  let steerInboxItemId = '';
  try {
    {
      const runtime = await openPersistenceRuntime(root);
      const persistence = new FailReroutedCommitBridge(runtime);
      const loop = new DefaultAgentLoop(
        scriptedModel([{ value: response('original') }], []),
        registry(),
        {
          execute: async (call) => ({
            toolCallId: call.id,
            name: call.name,
            status: 'success',
            content: '',
          }),
        },
        { persistence },
      );
      const manager = new DefaultAgentManager(
        new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
        loop,
        { logger, persistence },
      );
      const session = manager.createSession({
        config: { model: { name: 'test/model' } },
      }) as DefaultSessionAgent;
      await session.ensureCreated();
      const inbox = new InboxService(persistence, manager, {
        steerTargets: manager,
      });
      const consumer = new FollowUpConsumer(inbox, manager, { logger });
      manager.attachSteerController(consumer);
      consumer.start();
      sessionId = session.sessionId;
      const execution = session.submit('finish first');
      assert.equal((await execution.result).status, 'COMPLETED');
      await assert.rejects(async () => {
        try {
          await consumer.submitSteer(
            sessionId,
            execution.executionId,
            'reroute durably',
          );
        } catch (error) {
          const created = inbox
            .list(sessionId)
            .find((item) => item.type === 'STEER');
          steerInboxItemId = created?.inboxItemId ?? '';
          throw error;
        }
      });
      assert.ok(steerInboxItemId);
      await consumer.dispose();
      await runtime.dispose();
    }

    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const requests: ModelRequest[] = [];
    const loop = new DefaultAgentLoop(
      scriptedModel([{ value: response('derived') }], requests),
      registry(),
      {
        execute: async (call) => ({
          toolCallId: call.id,
          name: call.name,
          status: 'success',
          content: '',
        }),
      },
      { persistence },
    );
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    for (const session of persistence.projections.sessions.values()) {
      if (!session.removed) {
        manager.restoreSession({
          projection: session,
          messages:
            persistence.projections.messagesBySession.get(session.sessionId) ??
            [],
        });
      }
    }
    const inbox = new InboxService(persistence, manager, {
      steerTargets: manager,
    });
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    manager.attachSteerController(consumer);
    try {
      consumer.start();
      await consumer.flushConsumption();
      await waitFor(() => requests.length === 1);
      const items = inbox.list(sessionId);
      assert.equal(
        items.filter((item) => item.sourceSteerInboxItemId === steerInboxItemId)
          .length,
        1,
      );
      assert.equal(
        persistence.projections.steerResultsByInboxItem.get(steerInboxItemId)
          ?.status,
        'REROUTED',
      );
      const derived = items.find(
        (item) => item.sourceSteerInboxItemId === steerInboxItemId,
      );
      assert.equal(
        [...persistence.projections.executions.values()].filter(
          (execution) => execution.sourceInboxItemId === derived?.inboxItemId,
        ).length,
        1,
      );
    } finally {
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Application 提供 Steer 提交、状态查询、Queue View，已接受 Steer 取消不转成目标取消', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const requests: ModelRequest[] = [];
  try {
    const harness = await createHarness(
      root,
      scriptedModel(
        [
          { value: response('first'), entered, release: release.promise },
          { value: response('final') },
        ],
        requests,
      ),
    );
    const application = new DefaultAgentApplicationService(harness.manager, {
      modelCatalog: { has: () => true, list: () => [] },
      persistence: harness.persistence,
      followUp: harness.consumer,
    });
    try {
      const execution = harness.session.submit('application');
      await entered.promise;
      const receipt = await application.submitSteer(
        harness.session.sessionId,
        execution.executionId,
        'application steer',
      );
      assert.equal(
        application.getSteer(harness.session.sessionId, receipt.inboxItemId)
          ?.status,
        'PENDING',
      );
      assert.equal(
        application
          .getSessionQueue(harness.session.sessionId)
          .steers?.some((item) => item.inboxItemId === receipt.inboxItemId),
        true,
      );
      release.resolve();
      await waitFor(
        () =>
          application.getSteer(harness.session.sessionId, receipt.inboxItemId)
            ?.outcome === 'ACCEPTED',
      );
      assert.equal(
        (
          await application.cancelInboxItem(
            harness.session.sessionId,
            receipt.inboxItemId,
          )
        ).status,
        'ALREADY_PROCESSED',
      );
      assert.equal((await execution.result).status, 'COMPLETED');
    } finally {
      release.resolve();
      await harness.consumer.dispose();
      await harness.runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重启对账等待旧 Owner Steer Lease 到期后仅转交一次，不把 user/control 注入旧上下文', async () => {
  const root = await tempRoot();
  let sessionId!: string;
  let executionId!: string;
  try {
    {
      const requests: ModelRequest[] = [];
      const first = await createHarness(
        root,
        scriptedModel([{ value: response('done') }], requests),
      );
      const execution = first.session.submit('original');
      await execution.result;
      sessionId = first.session.sessionId;
      executionId = execution.executionId;
      await first.persistence.requireSessionEventsAndInbox(
        sessionId,
        [
          {
            type: 'user/control',
            executionId,
            payload: {
              inboxItemId: 'restart-steer',
              targetExecutionId: executionId,
              content: 'recover me',
            },
          },
        ],
        [
          {
            inboxItemId: 'restart-steer',
            type: 'CREATED',
            payload: {
              type: 'STEER',
              targetExecutionId: executionId,
              content: 'recover me',
              config: { model: { name: 'test/model' } },
            },
          },
        ],
      );
      const oldLeaseExpiresAt = new Date(Date.now() + 200).toISOString();
      await first.persistence.requireInboxRecords(sessionId, [
        {
          inboxItemId: 'restart-steer',
          type: 'CLAIMED',
          payload: {
            leaseId: 'old-steer-lease',
            ownerId: 'old-steer-owner',
            expiresAt: oldLeaseExpiresAt,
          },
        },
      ]);
      await first.consumer.dispose();
      await first.runtime.dispose();
    }

    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const requests: ModelRequest[] = [];
    const loop = new DefaultAgentLoop(
      scriptedModel([{ value: response('derived') }], requests),
      registry(),
      {
        execute: async (call) => ({
          toolCallId: call.id,
          name: call.name,
          status: 'success',
          content: '',
        }),
      },
      { persistence },
    );
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    for (const session of persistence.projections.sessions.values()) {
      if (!session.removed) {
        manager.restoreSession({
          projection: session,
          messages:
            persistence.projections.messagesBySession.get(session.sessionId) ??
            [],
        });
      }
    }
    const inbox = new InboxService(persistence, manager, {
      steerTargets: manager,
      steerOwnerId: 'new-steer-owner',
    });
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    manager.attachSteerController(consumer);
    try {
      assert.notEqual(inbox.nextClaimableAt(sessionId), undefined);
      consumer.start();
      await consumer.flushConsumption();
      await waitFor(
        () =>
          persistence.projections.steerResultsByInboxItem.get('restart-steer')
            ?.status === 'REROUTED',
      );
      await waitFor(() => requests.length === 1);
      await inbox.reconcileTerminalTarget(sessionId, executionId);
      assert.equal(
        inbox
          .list(sessionId)
          .filter((item) => item.sourceSteerInboxItemId === 'restart-steer')
          .length,
        1,
      );
      assert.equal(
        requests[0]?.messages.filter(
          (message) =>
            message.role === 'user' && message.content === 'recover me',
        ).length,
        1,
      );
    } finally {
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('未声明 Step Boundary 能力的自定义 Loop 明确拒绝运行中 Steer', async () => {
  const root = await tempRoot();
  const entered = deferred();
  const release = deferred();
  const loop: AgentLoop = {
    async *run() {
      yield { type: 'loop_start' };
      entered.resolve();
      await release.promise;
      yield {
        type: 'loop_end',
        result: { status: 'completed', output: 'done' },
      };
    },
  };
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new PersistenceBridge(runtime);
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    const session = manager.createSession() as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager, {
      steerTargets: manager,
    });
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    manager.attachSteerController(consumer);
    try {
      const execution = session.submit('custom');
      await entered.promise;
      await assert.rejects(() =>
        consumer.submitSteer(
          session.sessionId,
          execution.executionId,
          'unsupported',
        ),
      );
      release.resolve();
      await execution.result;
    } finally {
      release.resolve();
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('接受事务进行中取消目标：不提交 accepted，终态后转 Follow-up', async () => {
  const root = await tempRoot();
  const firstEntered = deferred();
  const firstRelease = deferred();
  const requests: ModelRequest[] = [];
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new DelayAcceptedCommitBridge(runtime);
    const loop = new DefaultAgentLoop(
      scriptedModel(
        [
          {
            value: response('first'),
            entered: firstEntered,
            release: firstRelease.promise,
          },
          { value: response('derived') },
        ],
        requests,
      ),
      registry(),
      {
        execute: async (call) => ({
          toolCallId: call.id,
          name: call.name,
          status: 'success',
          content: '',
        }),
      },
      { persistence },
    );
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    const session = manager.createSession({
      config: { model: { name: 'test/model' } },
    }) as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager, {
      steerTargets: manager,
    });
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    manager.attachSteerController(consumer);
    consumer.start();
    try {
      const execution = session.submit('cancel during accept');
      await firstEntered.promise;
      const receipt = await consumer.submitSteer(
        session.sessionId,
        execution.executionId,
        'must reroute',
      );
      firstRelease.resolve();
      await persistence.entered.promise;
      assert.equal(session.cancel(execution.executionId), true);
      persistence.release.resolve();
      assert.equal((await execution.result).status, 'CANCELLED');
      await waitFor(
        () =>
          persistence.projections.steerResultsByInboxItem.get(
            receipt.inboxItemId,
          )?.status === 'REROUTED',
      );
      assert.equal(
        persistence.projections.steerResultsByInboxItem.get(receipt.inboxItemId)
          ?.status,
        'REROUTED',
      );
      const eventsText = await readFile(
        `${runtime.layout.sessionsDir}/${session.sessionId}/events.jsonl`,
        'utf8',
      );
      assert.equal(
        eventsText
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { type: string })
          .filter((event) => event.type === 'steer/accepted').length,
        0,
      );
    } finally {
      firstRelease.resolve();
      persistence.release.resolve();
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('终态转交在 CREATED 后失败时 Consumer 重试且不重复派生', async () => {
  const root = await tempRoot();
  const requests: ModelRequest[] = [];
  try {
    const runtime = await openPersistenceRuntime(root);
    const persistence = new FailRerouteAfterCreateBridge(runtime);
    const loop = new DefaultAgentLoop(
      scriptedModel(
        [{ value: response('original') }, { value: response('derived') }],
        requests,
      ),
      registry(),
      {
        execute: async (call) => ({
          toolCallId: call.id,
          name: call.name,
          status: 'success',
          content: '',
        }),
      },
      { persistence },
    );
    const manager = new DefaultAgentManager(
      new DefaultExecutionEngine({ logger, maxRetainedSnapshots: 0 }),
      loop,
      { logger, persistence },
    );
    const session = manager.createSession({
      config: { model: { name: 'test/model' } },
    }) as DefaultSessionAgent;
    await session.ensureCreated();
    const inbox = new InboxService(persistence, manager, {
      steerTargets: manager,
    });
    const consumer = new FollowUpConsumer(inbox, manager, { logger });
    manager.attachSteerController(consumer);
    consumer.start();
    try {
      const execution = session.submit('finish first');
      assert.equal((await execution.result).status, 'COMPLETED');
      let steerInboxItemId = '';
      await assert.rejects(async () => {
        try {
          await consumer.submitSteer(
            session.sessionId,
            execution.executionId,
            'retry reroute',
          );
        } catch (error) {
          const created = inbox
            .list(session.sessionId)
            .find((item) => item.type === 'STEER');
          steerInboxItemId = created?.inboxItemId ?? '';
          throw error;
        }
      });
      assert.ok(steerInboxItemId);
      const pending = inbox
        .list(session.sessionId)
        .find((item) => item.inboxItemId === steerInboxItemId);
      assert.ok(pending);
      assert.notEqual(pending.status, 'CONSUMED');
      assert.notEqual(inbox.nextClaimableAt(session.sessionId), undefined);
      await consumer.flushConsumption();
      await waitFor(
        () =>
          persistence.projections.steerResultsByInboxItem.get(steerInboxItemId)
            ?.status === 'REROUTED',
      );
      assert.equal(
        inbox
          .list(session.sessionId)
          .filter((item) => item.sourceSteerInboxItemId === steerInboxItemId)
          .length,
        1,
      );
      await waitFor(() => requests.length === 1);
    } finally {
      await consumer.dispose();
      await runtime.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
