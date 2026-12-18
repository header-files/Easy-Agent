import assert from 'node:assert/strict';
import {
  ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  resolveLayout,
  sessionEventsPath,
} from '../src/runtime/persistence/index.ts';
import { TerminalExecutor } from '../src/runtime/tool/index.ts';
import { ExecutionControl } from '../src/runtime/tool/execution-control.ts';
import { completed, directory, open, users } from './fixtures/phase-3.7.ts';

test('execution_end 观察者迟到取消不能追加与既定成功冲突的 cancel_requested', async (t) => {
  const root = await directory(t);
  const { service: s, dispose } = await open(root);
  const { sessionId: id } = await s.createSession();
  try {
    const run = s.submit(id, 'completed');
    let late;
    for await (const event of run.events) {
      if (event.type === 'execution_end') {
        assert.equal(event.result.status, 'COMPLETED');
        late = await s.cancelExecution(id, run.executionId);
      }
    }
    await completed(run);
    const log = await readFile(
      sessionEventsPath(resolveLayout(root), id),
      'utf8',
    );
    assert.doesNotMatch(log, /execution\/cancel_requested/u);
    assert.ok(
      late?.status === 'ALREADY_TERMINAL' ||
        late?.status === 'TRANSITIONING_RETRY',
    );
  } finally {
    await dispose();
  }
  const again = await open(root);
  try {
    await completed(again.service.submit(id, 'next'));
    assert.deepEqual(users(again.seen[0]!), ['completed', 'next']);
  } finally {
    await again.dispose();
  }
});

// No I/O between samples. A pending grace timer would keep this worker alive.
function timers() {
  return process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
}

test('协作取消及时收尾后不残留 Handler 宽限计时器或 abort 监听', async () => {
  const before = timers();
  const controller = new AbortController();
  const control = new ExecutionControl({ signal: controller.signal });
  try {
    const entered = Promise.withResolvers<void>();
    const task = control.runUntilSettled(async () => {
      entered.resolve();
      await new Promise<void>((resolve) =>
        control.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
    });
    await entered.promise;
    controller.abort();
    await assert.rejects(task, { code: 'aborted' });
  } finally {
    control.dispose();
  }
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(timers(), before);
});

function withoutPid() {
  // Model the exit wait in isolation, without starting or signalling an OS process.
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams['stdio'] = [
    stdin,
    stdout,
    stderr,
    undefined,
    undefined,
  ];
  return Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
}
const request = { command: 'fixture', cwd: process.cwd() };

test('Terminal 已退出时清除剩余的退出等待计时器', async () => {
  const child = withoutPid();
  const before = timers();
  const stopped = new TerminalExecutor()['terminate'](child, request);
  child.emit('exit', 0, null);
  await stopped;
  assert.equal(timers(), before);
});

test('Terminal 退出等待到期仍报 UNSAFE，并移除 exit / error 监听', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = withoutPid();
  const stopped = new TerminalExecutor()['terminate'](child, request);
  t.mock.timers.tick(3000);
  await assert.rejects(stopped, { code: 'unsafe' });
  assert.equal(child.listenerCount('exit'), 0);
  assert.equal(child.listenerCount('error'), 0);
});
