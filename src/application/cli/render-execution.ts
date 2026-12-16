import { redactCommandForDisplay } from '../../runtime/approval/display.ts';
export { redactCommandForDisplay };
import type { Readable, Writable } from 'node:stream';
import type { SessionExecution } from '../../harness/contracts/agent/index.ts';
import type { ExecutionResult } from '../../harness/contracts/execution/index.ts';
import type { AgentApplicationService } from '../agent-application-service.ts';
import type { ApprovalRequest } from '../../runtime/approval/index.ts';

export interface RenderExecutionOptions {
  service?: AgentApplicationService;
  ask?: (question: string) => Promise<string>;
  /**
   * When set, approval prompts are already handled by this subscription and
   * renderExecution will not subscribe/unsubscribe.
   */
  approvalSubscriptionActive?: boolean;
}

/** Subscribe before submit so ApprovalService fail-closed sees a decision channel. */
export function subscribeApprovalPrompts(
  service: AgentApplicationService,
  output: Writable,
  error: Writable,
  ask?: (question: string, approvalId: string) => Promise<string | undefined>,
  sessionId?: string,
  onSettled?: (id: string) => void,
): () => void {
  const pendingPrompts = new Set<string>();
  return service.subscribeApprovals((request) => {
    if (sessionId && request.sessionId !== sessionId) return;
    if (request.status !== 'PENDING') return onSettled?.(request.id);
    if (pendingPrompts.has(request.id)) return;
    pendingPrompts.add(request.id);
    void promptApproval(request, service, output, error, ask).finally(() =>
      pendingPrompts.delete(request.id),
    );
  });
}

/** Observe presentation only; neither an observation error nor return cancels work. */
export async function renderExecution(
  execution: SessionExecution,
  output: Writable,
  error: Writable,
  stream: boolean,
  options: RenderExecutionOptions = {},
): Promise<ExecutionResult['status'] | 'ERROR'> {
  const final = execution.result.then(
    (result) => ({ result }),
    () => ({ result: undefined }),
  );
  let shown = '';
  const unsubscribe =
    options.service === undefined || options.approvalSubscriptionActive
      ? undefined
      : subscribeApprovalPrompts(options.service, output, error, options.ask);
  try {
    for await (const item of execution.events) {
      if (
        stream &&
        item.type === 'loop_event' &&
        item.event.type === 'model_event' &&
        item.event.event.type === 'message_start'
      ) {
        if (shown && !shown.endsWith('\n')) output.write('\n');
        shown = '';
      }
      if (
        stream &&
        item.type === 'loop_event' &&
        item.event.type === 'output_delta'
      ) {
        output.write(item.event.content);
        shown += item.event.content;
      }
    }
  } catch {
    error.write('事件观察中断，正在等待最终结果。\n');
  } finally {
    unsubscribe?.();
  }
  const { result } = await final;
  if (result === undefined) {
    if (shown && !shown.endsWith('\n')) output.write('\n');
    error.write('[ERROR] 无法获取最终结果。\n');
    return 'ERROR';
  }
  if (result.status === 'COMPLETED') {
    const answer = result.loopResult.output ?? '';
    if (answer.startsWith(shown)) {
      output.write(answer.slice(shown.length));
    } else {
      output.write('\n[最终答案，替换此前预览]\n');
      output.write(answer);
    }
    if (!answer.endsWith('\n')) output.write('\n');
    output.write('[COMPLETED]\n');
  } else {
    if (shown && !shown.endsWith('\n')) output.write('\n');
    if (result.status === 'CANCELLED') output.write('[CANCELLED]\n');
    else error.write(`[FAILED: ${result.error.code}] 执行失败。\n`);
  }
  return result.status;
}

async function promptApproval(
  request: ApprovalRequest,
  service: AgentApplicationService,
  output: Writable,
  error: Writable,
  ask?: (question: string, approvalId: string) => Promise<string | undefined>,
): Promise<void> {
  const args = request.arguments;
  const command = typeof args.command === 'string' ? args.command : undefined;
  const filePath = typeof args.path === 'string' ? args.path : undefined;
  let workspaceLine = request.workspaceId ?? '(none)';
  if (request.workspaceId) {
    try {
      const status = service.getWorkspaceStatus(request.workspaceId);
      workspaceLine = `${status.name} ${status.id} root=${status.rootPath}`;
    } catch {
      /* keep id */
    }
  }
  output.write(`\n[审批] tool=${request.toolName}\n`);
  output.write(approvalLine(request));
  output.write(`  workspace: ${workspaceLine}\n`);
  output.write(`  shell: ${request.shell ?? service.getTerminalShell()}\n`);
  output.write(`  cwd: . (workspace root; Terminal 非文件系统沙箱)\n`);
  // Application exposes a display snapshot. Escape terminal control sequences.
  if (command !== undefined)
    output.write(
      `  command: ${JSON.stringify(redactCommandForDisplay(command).text)}\n`,
    );
  if (filePath !== undefined)
    output.write(`  path: ${JSON.stringify(filePath)}\n`);
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'command' && key !== 'path')
      output.write(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}\n`);
  }
  output.write(`  argsHash: ${request.argumentsHash}\n`);
  output.write(
    '批准输入 y，拒绝输入 n（写文件/Terminal 不受强文件系统沙箱保护）。\n',
  );
  try {
    const reply = ask ? await ask('批准? [y/N] ', request.id) : '';
    if (reply === undefined) return;
    const answer = reply.trim().toLowerCase();
    const decision = answer === 'y' || answer === 'yes' ? 'approve' : 'reject';
    const record = await (request.sessionId
      ? service.decideApproval(request.sessionId, request.id, decision)
      : service.decideApproval(request.id, decision));
    output.write(
      `审批决定已提交 ${record.id} ${record.status}，工具结果请查看执行记录。\n`,
    );
    if (!ask) error.write('无交互审批通道，已拒绝该工具调用。\n');
  } catch {
    error.write('审批已失效或提交失败。\n');
  }
}

function approvalLine(a: ApprovalRequest) {
  const remaining = a.expiresAt
    ? Math.max(0, Math.ceil((Date.parse(a.expiresAt) - Date.now()) / 1000))
    : '-';
  return `approval=${a.id} execution=${a.executionId} attempt=${a.attemptId ?? '-'} call=${JSON.stringify(a.toolCallId)} tool=${a.toolName} binding=${a.bindingHash ?? '-'} shell=${JSON.stringify(a.shell ?? '-')} status=${a.status} actionable=${a.actionable ?? a.status === 'PENDING'} remaining=${remaining}s workspace=${a.workspaceId ?? '-'} cwd=${JSON.stringify(a.cwd ?? '.')} ${a.reason ?? ''}\n`;
}

export async function approvalCommand(
  command: string,
  sessionId: string,
  service: AgentApplicationService,
  output: Writable,
  error: Writable,
) {
  const [verb, id, extra] = command.split(/\s+/u);
  if (!['/approvals', '/approval', '/approve', '/reject'].includes(verb!))
    return false;
  try {
    if (extra) throw new Error();
    if (verb === '/approvals') {
      const items = service.listPendingApprovals(sessionId, id);
      output.write(
        items.map(approvalLine).join('') || '(当前 Session 无待审批请求)\n',
      );
    } else if (!id) throw new Error();
    else if (verb === '/approval') {
      const item = service.getApproval(sessionId, id);
      if (!item) throw new Error();
      output.write(
        approvalLine(item) +
          `argsHash=${item.argumentsHash} args=${JSON.stringify(item.arguments)} supersedes=${item.supersedesApprovalId ?? '-'}\n`,
      );
    } else {
      const item = await service.decideApproval(
        sessionId,
        id,
        verb === '/approve' ? 'approve' : 'reject',
      );
      output.write(
        `审批决定已提交 ${item.id} ${item.status}，工具结果请查看执行记录。\n`,
      );
    }
  } catch {
    error.write(
      '审批不存在、已失效、决定冲突或提交失败，请核对当前 Session 和完整审批 ID。\n',
    );
  }
  return true;
}

export type { Readable };
