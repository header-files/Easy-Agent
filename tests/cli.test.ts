import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import type { AgentApplicationService } from '../src/application/index.ts';
import { AgentApplicationError } from '../src/application/index.ts';
import { hasMcpManagement } from '../src/application/index.ts';
import type { SkillManagementApplicationService } from '../src/application/index.ts';
import { manageLifecycle } from '../src/composition/lifecycle.ts';
import { runCli } from '../src/application/cli/index.ts';
import {
  resolveConfig,
  type EasyAgentApplication,
  type EasyAgentConfig,
  type LoadConfigOptions,
} from '../src/composition/index.ts';
import type { SessionExecution } from '../src/harness/contracts/agent/index.ts';
import type {
  ExecutionEvent,
  ExecutionResult,
} from '../src/harness/contracts/execution/index.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

function io(input: Readable = Readable.from([])) {
  const text = { output: '', error: '' };
  return {
    input,
    output: new Writable({
      write(chunk, _encoding, done) {
        text.output += String(chunk);
        done();
      },
    }),
    error: new Writable({
      write(chunk, _encoding, done) {
        text.error += String(chunk);
        done();
      },
    }),
    text,
  };
}

function config(stream = true): EasyAgentConfig {
  return resolveConfig({
    fileConfig: {
      providers: {
        fixture: {
          type: 'openai-compatible',
          baseURL: 'https://provider.invalid/v1',
        },
      },
      models: ['fixture/offline', 'fixture/other'],
      defaultModel: 'fixture/offline',
      cli: { stream },
    },
  });
}

function completed(output: string): ExecutionResult {
  return { status: 'COMPLETED', loopResult: { status: 'completed', output } };
}

test('既有Application实现无需MCP方法，Lifecycle和CLI按能力检测', async () => {
  const instance = application();
  assert.equal(hasMcpManagement(instance.app.service), false);
  const managed = manageLifecycle(instance.app.service);
  assert.equal(hasMcpManagement(managed.service), false);
  const streams = io(Readable.from(['/mcp servers\n', 'hello\n', '/exit\n']));
  const status = await runCli(['chat'], {
    ...streams,
    loadConfig: async () => config(),
    bootstrap: async () => ({ ...instance.app, service: managed.service }),
  });
  assert.equal(status, 0);
  assert.match(streams.text.error, /不支持 MCP 管理/);
  assert.equal(instance.submitted[0]?.input, 'hello');
});

test('CLI Skill Selection支持select、unselect与显式Skill任务', async () => {
  const instance = application();
  const selected = new Map<string, readonly string[]>();
  const explicit: string[] = [];
  const skillService: SkillManagementApplicationService = {
    ...instance.app.service,
    async discoverSkills() {
      return { skills: [], diagnostics: [] };
    },
    async listSkills() {
      return [];
    },
    async getSkill() {
      return undefined;
    },
    async registerSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async enableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async disableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async refreshSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async removeSkill() {
      return false;
    },
    async setSessionSkills(sessionId, registrationIds) {
      selected.set(sessionId, [...registrationIds]);
    },
    getSessionSkills(sessionId) {
      return selected.get(sessionId) ?? [];
    },
    submitWithSkill(sessionId, registrationId, input) {
      explicit.push(`${sessionId}:${registrationId}:${input}`);
      return observed('skill done');
    },
  };
  const streams = io(
    Readable.from([
      '/skills select alpha,beta\n',
      '/skills unselect alpha\n',
      '/skills selected\n',
      '/skill beta do it\n',
      '/exit\n',
    ]),
  );

  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config(false);
    },
    async bootstrap() {
      return { ...instance.app, service: skillService };
    },
  });

  assert.equal(result, 0);
  assert.deepEqual(selected.get('session-1'), ['beta']);
  assert.deepEqual(explicit, ['session-1:beta:do it']);
  assert.match(streams.text.output, /\[Selected Skills\] alpha,beta/);
  assert.match(streams.text.output, /\[Selected Skills\] beta/);
  assert.match(streams.text.output, /skill done/);
  assert.equal(streams.text.error, '');
});

test('CLI Skill Discovery在无候选时仍展示根级诊断', async () => {
  const instance = application();
  const skillService: SkillManagementApplicationService = {
    ...instance.app.service,
    async discoverSkills() {
      return {
        skills: [],
        diagnostics: [
          {
            code: 'skill_directory_unsafe',
            severity: 'error',
            message: 'Discovery root is not a safe readable directory.',
            path: '/unsafe/.agents/skills',
          },
        ],
      };
    },
    async listSkills() {
      return [];
    },
    async getSkill() {
      return undefined;
    },
    async registerSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async enableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async disableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async refreshSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async removeSkill() {
      return false;
    },
    async setSessionSkills() {},
    getSessionSkills() {
      return [];
    },
    submitWithSkill() {
      return observed('unused');
    },
  };
  const streams = io(
    Readable.from(['/skills discover workspace\n', '/exit\n']),
  );
  const result = await runCli(['chat'], {
    ...streams,
    loadConfig: async () => config(false),
    bootstrap: async () => ({ ...instance.app, service: skillService }),
  });

  assert.equal(result, 0);
  assert.match(streams.text.output, /\(no discovered Skills\)/);
  assert.match(streams.text.output, /skill_directory_unsafe/);
  assert.match(streams.text.output, /\/unsafe\/\.agents\/skills/);
  assert.match(streams.text.output, /not a safe readable directory/);
});

test('CLI Skill注册与Refresh展示完整文件、差异并绑定交互确认', async () => {
  const instance = application();
  const oldDigest = 'a'.repeat(64);
  const newDigest = 'b'.repeat(64);
  const oldFiles = [
    {
      path: 'SKILL.md',
      size: 100,
      sha256: '1'.repeat(64),
      mediaType: 'text/markdown',
    },
    {
      path: 'scripts/run.sh',
      size: 10,
      sha256: '2'.repeat(64),
      mediaType: 'text/x-shellscript',
    },
  ] as const;
  const newFiles = [
    oldFiles[0],
    {
      path: 'scripts/run.sh',
      size: 12,
      sha256: '3'.repeat(64),
      mediaType: 'text/x-shellscript',
    },
    {
      path: 'assets/config.json',
      size: 2,
      sha256: '4'.repeat(64),
      mediaType: 'application/json',
    },
  ] as const;
  const manifest = {
    name: 'reviewed',
    description: 'Reviewed Skill candidate.',
  } as const;
  const current = {
    registrationId: 'registration',
    scope: 'global',
    sourcePath: '/safe/reviewed',
    manifest,
    generationId: 'generation-old',
    manifestDigest: oldDigest,
    enabled: true,
    trusted: true,
    sourceState: 'SOURCE_MODIFIED',
    resources: ['scripts/run.sh'],
    files: oldFiles,
  } as const;
  let registered = false;
  const calls: string[] = [];
  const skillService: SkillManagementApplicationService = {
    ...instance.app.service,
    async discoverSkills() {
      const refresh = registered;
      return {
        skills: [
          {
            discoveryId: 'discovery',
            scope: 'global',
            sourcePath: '/safe/reviewed',
            manifest,
            candidateDigest: refresh ? newDigest : oldDigest,
            files: refresh ? newFiles : oldFiles,
            diagnostics: [],
          },
        ],
        diagnostics: [],
      };
    },
    async listSkills() {
      return [current];
    },
    async getSkill() {
      return current;
    },
    async registerSkill(input) {
      calls.push(`register:${input.confirmedDigest}`);
      registered = true;
      return current;
    },
    async refreshSkill(input) {
      calls.push(`refresh:${input.confirmedDigest}`);
      return {
        ...current,
        generationId: 'generation-new',
        manifestDigest: newDigest,
        sourceState: 'READY',
        resources: ['scripts/run.sh', 'assets/config.json'],
        files: newFiles,
      };
    },
    async enableSkill() {
      return current;
    },
    async disableSkill() {
      return current;
    },
    async removeSkill() {
      return false;
    },
    async setSessionSkills() {},
    getSessionSkills() {
      return [];
    },
    submitWithSkill() {
      return observed('unused');
    },
  };
  const streams = io(
    Readable.from([
      '/skills list\n',
      '/skills info registration\n',
      '/skills register discovery\n',
      'y\n',
      '/skills refresh registration\n',
      'yes\n',
      '/exit\n',
    ]),
  );

  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config(false);
    },
    async bootstrap() {
      return { ...instance.app, service: skillService };
    },
  });

  assert.equal(result, 0);
  assert.deepEqual(calls, [`register:${oldDigest}`, `refresh:${newDigest}`]);
  assert.match(streams.text.output, /Skill registration preview/);
  assert.match(streams.text.output, /scripts\/run\.sh size=10/);
  assert.match(streams.text.output, /Skill refresh preview/);
  assert.match(streams.text.output, /oldDigest=a{64}/);
  assert.match(streams.text.output, /newDigest=b{64}/);
  assert.match(streams.text.output, /~ scripts\/run\.sh/);
  assert.match(streams.text.output, /\+ assets\/config\.json/);
  assert.match(
    streams.text.output,
    /sourceState=SOURCE_MODIFIED source=\/safe\/reviewed/,
  );
  assert.match(streams.text.output, /source=\/safe\/reviewed\n/);
  assert.equal(streams.text.error, '');
});

test('/skills list仅展示当前Session可见的Global与Workspace Skill', async () => {
  const instance = application();
  const skill = (
    registrationId: string,
    scope: 'global' | 'workspace',
    workspaceId?: string,
  ) => ({
    registrationId,
    scope,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    sourcePath: `/safe/${registrationId}`,
    manifest: {
      name: registrationId,
      description: `${registrationId} description`,
    },
    generationId: `generation-${registrationId}`,
    manifestDigest: registrationId.padEnd(64, 'a'),
    enabled: true,
    trusted: true,
    sourceState: 'READY' as const,
    resources: [],
    files: [],
  });
  const skillService: SkillManagementApplicationService = {
    ...instance.app.service,
    getSessionWorkspaceId() {
      return 'workspace-current';
    },
    async discoverSkills() {
      return { skills: [], diagnostics: [] };
    },
    async listSkills(query) {
      assert.deepEqual(query, { workspaceId: 'workspace-current' });
      return [
        skill('global-skill', 'global'),
        skill('current-skill', 'workspace', 'workspace-current'),
        skill('foreign-skill', 'workspace', 'workspace-foreign'),
      ];
    },
    async getSkill() {
      return undefined;
    },
    async registerSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async enableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async disableSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async refreshSkill() {
      throw new AgentApplicationError('operation_failed');
    },
    async removeSkill() {
      return false;
    },
    async setSessionSkills() {},
    getSessionSkills() {
      return [];
    },
    submitWithSkill() {
      return observed('unused');
    },
  };
  const streams = io(Readable.from(['/skills list\n', '/exit\n']));
  const result = await runCli(['chat'], {
    ...streams,
    loadConfig: async () => config(false),
    bootstrap: async () => ({ ...instance.app, service: skillService }),
  });

  assert.equal(result, 0);
  assert.match(streams.text.output, /global-skill/);
  assert.match(streams.text.output, /current-skill/);
  assert.doesNotMatch(streams.text.output, /foreign-skill/);
  assert.equal(streams.text.error, '');
});

function observed(output: string, prefix = output): SessionExecution {
  return {
    executionId: 'execution',
    events: (async function* (): AsyncIterable<ExecutionEvent> {
      yield {
        type: 'loop_event',
        executionId: 'execution',
        event: {
          type: 'model_event',
          modelCallIndex: 1,
          event: { type: 'text_delta', text: prefix },
        },
      };
      yield {
        type: 'loop_event',
        executionId: 'execution',
        event: { type: 'output_delta', content: prefix },
      };
    })(),
    result: Promise.resolve(completed(output)),
  };
}

function application(
  submit: AgentApplicationService['submit'] = (_session, input) =>
    observed(input.toUpperCase()),
) {
  let created = 0;
  let disposed = 0;
  const models = new Map<string, string>();
  const submitted: { sessionId: string; input: string }[] = [];
  const cancelled: { sessionId: string; executionId: string }[] = [];
  const service: AgentApplicationService = {
    async createSession() {
      const sessionId = `session-${++created}`;
      models.set(sessionId, 'fixture/offline');
      return { sessionId };
    },
    listModels() {
      return [
        {
          id: 'fixture/offline',
          providerId: 'fixture',
          modelId: 'offline',
        },
        { id: 'fixture/other', providerId: 'fixture', modelId: 'other' },
      ];
    },
    getSessionModel(sessionId) {
      const model = models.get(sessionId);
      if (model === undefined) {
        throw new AgentApplicationError('session_not_found');
      }
      return model;
    },
    async setSessionModel(sessionId, modelId) {
      if (!['fixture/offline', 'fixture/other'].includes(modelId)) {
        throw new AgentApplicationError('invalid_input');
      }
      models.set(sessionId, modelId);
    },
    listSessions() {
      return [...models.keys()].map((sessionId) => ({
        sessionId,
        createdAt: '2026-11-26T00:00:00Z',
        queuedCount: 0,
      }));
    },
    async deleteSession() {
      return false;
    },
    listSessionExecutions() {
      return [];
    },
    getExecution() {
      return undefined;
    },
    submit(sessionId, input, options) {
      submitted.push({ sessionId, input });
      return submit(sessionId, input, options);
    },
    cancel(sessionId, executionId) {
      cancelled.push({ sessionId, executionId });
      return true;
    },
    registerWorkspace() {
      throw new AgentApplicationError('operation_failed');
    },
    createWorkspace() {
      throw new AgentApplicationError('operation_failed');
    },
    listWorkspaces() {
      return [];
    },
    getWorkspaceStatus() {
      throw new AgentApplicationError('session_not_found');
    },
    async recoverWorkspace() {},
    async removeWorkspace() {
      return false;
    },
    getSessionWorkspaceId() {
      return undefined;
    },
    getTerminalShell() {
      return '/bin/sh';
    },
    getApproval() {
      return undefined;
    },
    listPendingApprovals() {
      return [];
    },
    decideApproval() {
      throw new AgentApplicationError('invalid_input');
    },
    subscribeApprovals() {
      return () => {};
    },
  };
  const app: EasyAgentApplication = {
    service,
    async dispose() {
      disposed++;
    },
  };
  return {
    app,
    submitted,
    cancelled,
    currentModel(sessionId: string) {
      return models.get(sessionId);
    },
    get created() {
      return created;
    },
    get disposed() {
      return disposed;
    },
  };
}

test('CLI帮助和版本不解析模型配置、不装配应用或暴露环境', async () => {
  for (const args of [['--help'], [], ['--version']]) {
    const streams = io();
    let called = 0;
    const result = await runCli(args, {
      ...streams,
      env: { OPENAI_API_KEY: 'secret-not-for-display' },
      version: '1.2.3',
      async loadConfig() {
        called++;
        throw new Error();
      },
      async bootstrap() {
        called++;
        throw new Error();
      },
    });
    assert.equal(result, 0);
    assert.equal(called, 0);
    assert.equal(streams.text.error, '');
    assert.ok(!streams.text.output.includes('secret-not-for-display'));
    assert.match(
      streams.text.output,
      args[0] === '--version' ? /1.2.3/ : /用法/,
    );
  }
});

test('CLI选项仅映射到统一loadConfig，配置交给Bootstrap', async () => {
  const streams = io(Readable.from(['/exit\n']));
  const instance = application();
  let loaded: LoadConfigOptions | undefined;
  const env = { EASY_AGENT_DEFAULT_MODEL: 'fixture/offline' };
  const final = config(false);
  const result = await runCli(
    [
      'chat',
      '--config',
      'example.json',
      '--model',
      'fixture/other',
      '--max-model-retries',
      '0',
      '--no-stream',
    ],
    {
      ...streams,
      env,
      async loadConfig(options) {
        loaded = options;
        return final;
      },
      async bootstrap(value) {
        assert.equal(value, final);
        return instance.app;
      },
    },
  );
  assert.equal(result, 0);
  assert.deepEqual(loaded, {
    filePath: 'example.json',
    env,
    overrides: {
      defaultModel: 'fixture/other',
      agent: { maxModelRetries: 0 },
      cli: { stream: false },
    },
  });
  assert.equal(instance.disposed, 1);
});

test('CLI /model列出注册模型并只切换当前Session，无效选择保持原值', async () => {
  const streams = io(
    Readable.from([
      '/model\n/model fixture/other\n/model\n/new\n/model\n/model missing/x\n/model\n/exit\n',
    ]),
  );
  const instance = application();
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  assert.equal(result, 0);
  assert.equal(instance.currentModel('session-1'), 'fixture/other');
  assert.equal(instance.currentModel('session-2'), 'fixture/offline');
  assert.match(streams.text.output, /\* fixture\/other/);
  assert.match(streams.text.output, /\* fixture\/offline/);
  assert.match(streams.text.error, /模型未注册或标识无效/);
});

test('CLI /queue 与显式类型 /cancel 清晰区分持久化取消和运行中请求', async () => {
  const streams = io(
    Readable.from([
      '/queue\n/cancel inbox inbox-1\n/cancel execution execution-2\n/cancel execution execution-3\n/exit\n',
    ]),
  );
  const instance = application();
  const calls: string[] = [];
  const service = Object.assign(instance.app.service, {
    getSessionQueue(sessionId: string) {
      return {
        sessionId,
        consistency: 'WEAK' as const,
        runningExecution: {
          executionId: 'execution-1',
          sessionId,
          state: 'RUNNING' as const,
          createdAt: '2026-12-08T00:00:00.000Z',
          sourceInboxItemId: 'inbox-running',
        },
        queuedExecutions: [
          {
            executionId: 'execution-2',
            sessionId,
            state: 'QUEUED' as const,
            createdAt: '2026-12-08T00:00:01.000Z',
          },
        ],
        pendingFollowUps: [
          {
            inboxItemId: 'inbox-1',
            sessionId,
            status: 'PENDING' as const,
            createdAt: '2026-12-08T00:00:02.000Z',
          },
        ],
        claimedFollowUps: [],
        transitioningItems: [],
      };
    },
    async cancelInboxItem(_sessionId: string, inboxItemId: string) {
      calls.push(`inbox:${inboxItemId}`);
      return {
        target: 'INBOX' as const,
        status: 'CANCELLED' as const,
        inboxItemId,
      };
    },
    async cancelExecution(_sessionId: string, executionId: string) {
      calls.push(`execution:${executionId}`);
      return {
        target: 'EXECUTION' as const,
        status:
          executionId === 'execution-3'
            ? ('CANCELLED_IN_MEMORY' as const)
            : ('CANCEL_REQUESTED' as const),
        executionId,
      };
    },
  });
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return { ...instance.app, service };
    },
  });
  assert.equal(result, 0);
  assert.deepEqual(calls, [
    'inbox:inbox-1',
    'execution:execution-2',
    'execution:execution-3',
  ]);
  assert.match(streams.text.output, /queue consistency=WEAK/);
  assert.match(streams.text.output, /RUNNING execution-1 source=inbox-running/);
  assert.match(streams.text.output, /QUEUED execution-2/);
  assert.match(streams.text.output, /PENDING FOLLOW_UP inbox-1/);
  assert.match(streams.text.output, /INBOX inbox-1: CANCELLED/);
  assert.match(
    streams.text.output,
    /EXECUTION execution-2: CANCEL_REQUESTED.*最终取消尚未确认/,
  );
  assert.match(
    streams.text.output,
    /EXECUTION execution-3: CANCELLED_IN_MEMORY.*没有持久化取消终态/,
  );
  assert.equal(streams.text.error, '');
});

test('CLI 在 Execution 流式运行期间接收 /steer，不把控制命令当成下一轮普通输入', async () => {
  const input = new PassThrough();
  const streams = io(input);
  const submitted = deferred<void>();
  const steered = deferred<void>();
  const finished = deferred<ExecutionResult>();
  const calls: string[] = [];
  const instance = application(() => ({
    executionId: 'running-execution',
    events: (async function* (): AsyncIterable<ExecutionEvent> {
      submitted.resolve();
      yield {
        type: 'loop_event',
        executionId: 'running-execution',
        event: { type: 'output_delta', content: '' },
      };
      await finished.promise;
    })(),
    result: finished.promise,
  }));
  const service = Object.assign(instance.app.service, {
    async submitSteer(
      sessionId: string,
      targetExecutionId: string,
      content: string,
    ) {
      calls.push(`${sessionId}:${targetExecutionId}:${content}`);
      steered.resolve();
      return {
        sessionId,
        inboxItemId: 'steer-1',
        targetExecutionId,
        status: 'PENDING' as const,
      };
    },
    getSteer() {
      return undefined;
    },
  });
  const running = runCli(['chat'], {
    ...streams,
    loadConfig: async () => config(false),
    bootstrap: async () => ({ ...instance.app, service }),
  });

  input.write('start\n');
  await submitted.promise;
  input.write('/steer running-execution change course\n');
  await steered.promise;
  finished.resolve(completed('done'));
  input.write('/exit\n');
  input.end();

  assert.equal(await running, 0);
  assert.deepEqual(calls, ['session-1:running-execution:change course']);
  assert.deepEqual(
    instance.submitted.map((item) => item.input),
    ['start'],
  );
  assert.match(
    streams.text.output,
    /已入队，等待目标 Execution 的下一个 Step 边界/,
  );
  assert.equal(streams.text.error, '');
});

test('assembleUserInput：heredoc、续行与 TTY 粘贴合并', async () => {
  const { assembleUserInput, createLineSource } =
    await import('../src/application/cli/run-cli.ts');

  const heredoc = createLineSource(
    (async function* () {
      yield 'line-a';
      yield 'line-b';
      yield '"""';
    })(),
  );
  assert.equal(
    await assembleUserInput('"""', heredoc, { coalescePaste: false }),
    'line-a\nline-b',
  );

  const continued = createLineSource(
    (async function* () {
      yield 'world';
    })(),
  );
  assert.equal(
    await assembleUserInput('hello \\', continued, { coalescePaste: false }),
    'hello \nworld',
  );

  const paste = createLineSource(
    (async function* () {
      yield 'second';
      yield 'third';
      yield '/exit';
    })(),
  );
  assert.equal(
    await assembleUserInput('first', paste, { coalescePaste: true }),
    'first\nsecond\nthird',
  );
  const leftover = await paste.next();
  assert.equal(leftover.done, false);
  assert.equal(leftover.value, '/exit');

  const delayed = createLineSource(
    (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 60));
      yield 'next-turn';
      yield 'after-next';
    })(),
  );
  assert.equal(
    await assembleUserInput('single-turn', delayed, { coalescePaste: true }),
    'single-turn',
  );
  const nextTurn = await delayed.next();
  assert.equal(nextTurn.done, false);
  assert.equal(nextTurn.value, 'next-turn');
  const afterNext = await delayed.next();
  assert.equal(afterNext.done, false);
  assert.equal(afterNext.value, 'after-next');
});

test('CLI TTY 粘贴多行只 submit 一次', async () => {
  const input = Readable.from(['hello\nworld\n/exit\n']);
  Object.defineProperty(input, 'isTTY', { value: true });
  const streams = io(input);
  Object.defineProperty(streams.output, 'isTTY', { value: true });
  const instance = application();
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  assert.equal(result, 0);
  assert.deepEqual(instance.submitted, [
    { sessionId: 'session-1', input: 'hello\nworld' },
  ]);
});

test('CLI /sessions 与 /session 可切回已有 Session', async () => {
  const streams = io(
    Readable.from([
      '/new\n/sessions\n/session session-1\nhello\n/session missing\n/exit\n',
    ]),
  );
  const instance = application();
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  assert.equal(result, 0);
  assert.match(streams.text.output, /\* session-2/);
  assert.match(streams.text.output, /已切换至 Session session-1/);
  assert.deepEqual(instance.submitted, [
    { sessionId: 'session-1', input: 'hello' },
  ]);
  assert.match(streams.text.error, /Session 不存在/);
});

test('CLI /session 支持唯一 ID 前缀；歧义前缀拒绝', async () => {
  const { resolveSessionIdQuery } =
    await import('../src/application/cli/run-cli.ts');
  const sessions = [
    { sessionId: '72aab98e-a78d-4fd7-997d-1525dc3869df' },
    { sessionId: '72bb0000-0000-4000-8000-000000000001' },
    { sessionId: 'a1111111-0000-4000-8000-000000000002' },
  ];
  assert.deepEqual(resolveSessionIdQuery('a111', sessions), {
    ok: true,
    sessionId: 'a1111111-0000-4000-8000-000000000002',
  });
  assert.deepEqual(resolveSessionIdQuery('72a', sessions), {
    ok: true,
    sessionId: '72aab98e-a78d-4fd7-997d-1525dc3869df',
  });
  assert.deepEqual(resolveSessionIdQuery('72', sessions), {
    ok: false,
    reason: 'ambiguous',
  });
  assert.deepEqual(
    resolveSessionIdQuery('72aab98e-a78d-4fd7-997d-1525dc3869df', sessions),
    {
      ok: true,
      sessionId: '72aab98e-a78d-4fd7-997d-1525dc3869df',
    },
  );
  assert.deepEqual(resolveSessionIdQuery('missing', sessions), {
    ok: false,
    reason: 'not_found',
  });

  const streams = io(
    Readable.from([
      '/new\n/session session-1\nping\n/session session-\n/session session-2\n/exit\n',
    ]),
  );
  const instance = application();
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  assert.equal(result, 0);
  assert.match(streams.text.output, /已切换至 Session session-1/);
  assert.match(streams.text.error, /前缀匹配到多个/);
  assert.match(streams.text.output, /已切换至 Session session-2/);
  assert.deepEqual(instance.submitted, [
    { sessionId: 'session-1', input: 'ping' },
  ]);
});

test('管道多轮、空行、未知命令、new与exit保持顺序，正文不重复打印', async () => {
  const streams = io(
    Readable.from(['one\n\n/unknown\ntwo\n/new\nthree\n/exit\nfour\n']),
  );
  const instance = application();
  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  assert.equal(result, 0);
  assert.deepEqual(instance.submitted, [
    { sessionId: 'session-1', input: 'one' },
    { sessionId: 'session-1', input: 'two' },
    { sessionId: 'session-2', input: 'three' },
  ]);
  assert.equal(instance.created, 2);
  assert.equal(instance.disposed, 1);
  for (const answer of ['ONE', 'TWO', 'THREE'])
    assert.equal(streams.text.output.split(answer).length - 1, 1);
  assert.match(streams.text.error, /未知交互命令/);
  assert.deepEqual(instance.cancelled, []);
});

test(
  'CLI在result完成前实时输出，EOF不丢已收到的输入',
  { timeout: 2000 },
  async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const instance = application(() => ({
      executionId: 'execution',
      events: (async function* (): AsyncIterable<ExecutionEvent> {
        yield {
          type: 'loop_event',
          executionId: 'execution',
          event: { type: 'output_delta', content: 'live' },
        };
        entered.resolve();
        await release.promise;
      })(),
      result: release.promise.then(() => completed('live answer')),
    }));
    const streams = io(Readable.from(['first\n']));
    const pending = runCli(['chat'], {
      ...streams,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        return instance.app;
      },
    });
    await entered.promise;
    assert.match(streams.text.output, /live$/);
    assert.equal(instance.disposed, 0);
    release.resolve();
    assert.equal(await pending, 0);
    assert.match(streams.text.output, /live answer\n\[COMPLETED\]/);
    assert.equal(instance.disposed, 1);
  },
);

test('观察流失败后仍等待最终result并补缺失后缀，不取消执行', async () => {
  const streams = io(Readable.from(['first\n/exit\n']));
  const instance = application(() => ({
    executionId: 'execution',
    events: (async function* (): AsyncIterable<ExecutionEvent> {
      yield {
        type: 'loop_event',
        executionId: 'execution',
        event: { type: 'output_delta', content: 'partial' },
      };
      throw new Error('raw-secret-observation-error');
    })(),
    result: Promise.resolve(completed('partial complete')),
  }));
  assert.equal(
    await runCli(['chat'], {
      ...streams,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        return instance.app;
      },
    }),
    0,
  );
  assert.equal(streams.text.output.split('partial').length - 1, 1);
  assert.match(streams.text.output, /partial complete/);
  assert.match(streams.text.error, /事件观察中断/);
  assert.ok(!streams.text.error.includes('raw-secret'));
  assert.deepEqual(instance.cancelled, []);
});

test('最终结果与增量不一致时明确替换预览，no-stream只显示最终答案', async () => {
  for (const stream of [true, false]) {
    const streams = io(Readable.from(['first\n/exit\n']));
    const instance = application(() => observed('authoritative', 'preview'));
    assert.equal(
      await runCli(['chat'], {
        ...streams,
        async loadConfig() {
          return config(stream);
        },
        async bootstrap() {
          return instance.app;
        },
      }),
      0,
    );
    assert.equal(streams.text.output.split('authoritative').length - 1, 1);
    assert.equal(streams.text.output.includes('preview'), stream);
    assert.equal(streams.text.output.includes('替换此前预览'), stream);
  }
});

test('模型工具往返的前置文字与最终回答分开比较，最终正文不重复', async () => {
  const streams = io(Readable.from(['first\n/exit\n']));
  const instance = application(() => ({
    executionId: 'execution',
    events: (async function* (): AsyncIterable<ExecutionEvent> {
      for (const [index, text] of ['我来计算', '5'].entries()) {
        yield {
          type: 'loop_event',
          executionId: 'execution',
          event: {
            type: 'model_event',
            modelCallIndex: index + 1,
            event: { type: 'message_start', model: 'offline' },
          },
        };
        yield {
          type: 'loop_event',
          executionId: 'execution',
          event: { type: 'output_delta', content: text },
        };
      }
    })(),
    result: Promise.resolve(completed('5')),
  }));
  assert.equal(
    await runCli(['chat'], {
      ...streams,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        return instance.app;
      },
    }),
    0,
  );
  assert.match(streams.text.output, /我来计算\n5\n\[COMPLETED\]/);
  assert.equal(streams.text.output.split('5').length - 1, 1);
  assert.ok(!streams.text.output.includes('替换此前预览'));
});

test(
  'Bootstrap期间的退出等待装配完成再清理，清理失败保留失败退出码',
  { timeout: 2000 },
  async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const signals = new EventEmitter();
    const instance = application();
    let disposals = 0;
    instance.app.dispose = async () => {
      disposals++;
      throw new Error('private-cleanup-error');
    };
    const streams = io();
    const pending = runCli(['chat'], {
      ...streams,
      signals,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        entered.resolve();
        await release.promise;
        return instance.app;
      },
    });
    await entered.promise;
    signals.emit('SIGINT');
    signals.emit('SIGINT');
    assert.equal(disposals, 0);
    release.resolve();
    assert.equal(await pending, 1);
    assert.equal(instance.created, 0);
    assert.equal(disposals, 1);
    assert.match(streams.text.error, /资源清理失败/);
    assert.ok(!streams.text.error.includes('private-cleanup-error'));
    assert.equal(signals.listenerCount('SIGINT'), 0);
  },
);

test(
  'Ctrl+C显式取消一次并等待最终收尾，重复信号不重复dispose',
  { timeout: 2000 },
  async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const signals = new EventEmitter();
    const instance = application(() => ({
      executionId: 'execution',
      events: (async function* () {
        entered.resolve();
        await release.promise;
        yield* [];
      })(),
      result: release.promise.then(() => ({ status: 'CANCELLED' })),
    }));
    const streams = io(Readable.from(['first\n/exit\n']));
    const pending = runCli(['chat'], {
      ...streams,
      signals,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        return instance.app;
      },
    });
    await entered.promise;
    signals.emit('SIGINT');
    signals.emit('SIGINT');
    assert.deepEqual(instance.cancelled, [
      { sessionId: 'session-1', executionId: 'execution' },
    ]);
    assert.equal(instance.disposed, 0);
    release.resolve();
    assert.equal(await pending, 0);
    assert.match(streams.text.output, /\[CANCELLED\]/);
    assert.equal(instance.disposed, 1);
    assert.equal(signals.listenerCount('SIGINT'), 0);
  },
);

test('空闲Ctrl+C退出并移除信号处理', { timeout: 2000 }, async () => {
  const input = new PassThrough();
  const signals = new EventEmitter();
  const ready = deferred<void>();
  const streams = io(input);
  const instance = application();
  const original = instance.app.service.createSession;
  instance.app.service.createSession = (...args) => {
    const value = original(...args);
    setImmediate(() => ready.resolve());
    return value;
  };
  const pending = runCli(['chat'], {
    ...streams,
    signals,
    async loadConfig() {
      return config();
    },
    async bootstrap() {
      return instance.app;
    },
  });
  await ready.promise;
  signals.emit('SIGINT');
  assert.equal(await pending, 0);
  assert.equal(instance.disposed, 1);
  assert.equal(signals.listenerCount('SIGINT'), 0);
  input.destroy();
});

test('FAILED和独立result拒绝不会伪装成功或泄漏原始错误', async () => {
  for (const reject of [false, true]) {
    const streams = io(Readable.from(['first\n/exit\n']));
    const instance = application(() => ({
      executionId: 'execution',
      events: (async function* () {
        await new Promise<void>((yes) => setImmediate(yes));
        yield* [];
      })(),
      result: reject
        ? Promise.reject(new Error('private-key-secret'))
        : Promise.resolve({
            status: 'FAILED',
            error: { code: 'loop_error', message: 'safe failure' },
          }),
    }));
    assert.equal(
      await runCli(['chat'], {
        ...streams,
        async loadConfig() {
          return config();
        },
        async bootstrap() {
          return instance.app;
        },
      }),
      1,
    );
    assert.match(
      streams.text.error,
      reject ? /无法获取最终结果/ : /FAILED: loop_error/,
    );
    assert.ok(!streams.text.error.includes('private-key-secret'));
    assert.ok(!streams.text.output.includes('[COMPLETED]'));
    assert.equal(instance.disposed, 1);
  }
});

test('无效CLI参数不启动，提交错误可继续，启动与清理错误安全呈现', async () => {
  for (const args of [
    ['unknown'],
    ['chat', '--model'],
    ['chat', '--max-model-retries', '-1'],
    ['chat', '--token', 'secret'],
  ]) {
    const streams = io();
    assert.equal(
      await runCli(args, {
        ...streams,
        async bootstrap() {
          throw new Error('must not start');
        },
      }),
      1,
    );
    assert.match(streams.text.error, /命令或选项无效/);
    assert.ok(!streams.text.error.includes('secret'));
  }
  const streams = io(Readable.from(['bad\ngood\n/exit\n']));
  const instance = application((_session, input) => {
    if (input === 'bad') throw new AgentApplicationError('invalid_input');
    return observed('OK');
  });
  instance.app.dispose = async () => {
    throw new Error('cleanup-secret');
  };
  assert.equal(
    await runCli(['chat'], {
      ...streams,
      async loadConfig() {
        return config();
      },
      async bootstrap() {
        return instance.app;
      },
    }),
    1,
  );
  assert.match(streams.text.error, /输入或会话选项无效/);
  assert.match(streams.text.error, /资源清理失败/);
  assert.match(streams.text.output, /OK\n\[COMPLETED\]/);
  assert.ok(!streams.text.error.includes('cleanup-secret'));
  const startup = io();
  assert.equal(
    await runCli(['chat'], {
      ...startup,
      async loadConfig() {
        throw new Error('startup-secret');
      },
    }),
    1,
  );
  assert.ok(!startup.text.error.includes('startup-secret'));
});

test('CLI MCP管理命令全部委托统一Service且不回显注册配置', async () => {
  const streams = io(
    Readable.from([
      '/mcp servers\n',
      '/mcp server remote\n',
      '/mcp register remote {"transport":"streamable-http","url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer ${SECRET}"}}\n',
      '/mcp update remote {"config":{"transport":"streamable-http","url":"https://example.invalid/v2"},"approval":{"default":"never","tools":{}}}\n',
      '/mcp disable remote\n',
      '/mcp enable remote\n',
      '/mcp reconnect remote\n',
      '/mcp refresh remote\n',
      '/mcp tools remote\n',
      '/mcp tool mcp__remote__echo\n',
      '/mcp trace\n',
      '/mcp remove remote confirm\n',
      '/exit\n',
    ]),
  );
  const instance = application();
  const calls: string[] = [];
  const server = {
    serverId: 'remote',
    transport: 'streamable-http' as const,
    protocolMode: 'auto' as const,
    enabled: true,
    state: 'CONNECTED' as const,
    negotiatedProtocolVersion: '2026-07-28',
    protocolEra: 'modern' as const,
    reconnectAttempt: 0,
    toolCount: 1,
    currentGenerationId: 'generation-safe',
    drainingGenerationCount: 0,
  };
  Object.assign(instance.app.service, {
    listMcpServers() {
      calls.push('servers');
      return [server];
    },
    getMcpServer(id: string) {
      calls.push(`server:${id}`);
      return server;
    },
    async registerMcpServer(id: string) {
      calls.push(`register:${id}`);
      return server;
    },
    async updateMcpServer(id: string) {
      calls.push(`update:${id}`);
      return server;
    },
    async disableMcpServer(id: string) {
      calls.push(`disable:${id}`);
      return { ...server, enabled: false, state: 'CLOSED' as const };
    },
    async enableMcpServer(id: string) {
      calls.push(`enable:${id}`);
      return server;
    },
    async reconnectMcpServer(id: string) {
      calls.push(`reconnect:${id}`);
      return server;
    },
    async refreshMcpServerTools(id: string) {
      calls.push(`refresh:${id}`);
      return server;
    },
    listMcpTools(id?: string) {
      calls.push(`tools:${id ?? ''}`);
      return [
        {
          registeredName: 'mcp__remote__echo',
          serverId: 'remote',
          originalName: 'echo\x1b[31m\nforged',
          available: true,
          approval: 'always' as const,
          workspaceAccess: 'none' as const,
          generationId: 'generation-safe',
          toolRevision: 'revision-safe',
          inputSchema: { type: 'object' },
        },
      ];
    },
    getMcpTool(name: string) {
      calls.push(`tool:${name}`);
      return this.listMcpTools()[0];
    },
    listMcpToolCallTraces() {
      calls.push('trace');
      return [];
    },
    async removeMcpServer(id: string) {
      calls.push(`remove:${id}`);
      return true;
    },
  });

  const result = await runCli(['chat'], {
    ...streams,
    async loadConfig() {
      return config(false);
    },
    async bootstrap() {
      return instance.app;
    },
  });

  assert.equal(result, 0);
  assert.deepEqual(calls, [
    'servers',
    'server:remote',
    'register:remote',
    'update:remote',
    'disable:remote',
    'enable:remote',
    'reconnect:remote',
    'refresh:remote',
    'tools:remote',
    'tool:mcp__remote__echo',
    'tools:',
    'trace',
    'remove:remote',
  ]);
  assert.match(streams.text.output, /state=CONNECTED/);
  assert.match(streams.text.output, /mcp__remote__echo/);
  assert.ok(
    streams.text.output.includes('original=echo\\u001b[31m\\u000aforged'),
  );
  assert.ok(!streams.text.output.includes('\x1b'));
  assert.doesNotMatch(
    `${streams.text.output}${streams.text.error}`,
    /example\.invalid|SECRET|Authorization/,
  );
});
