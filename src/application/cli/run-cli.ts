import { readFile } from 'node:fs/promises';
import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  bootstrap,
  BootstrapError,
  loadConfig,
  ConfigurationError,
  type EasyAgentApplication,
  type EasyAgentConfig,
  type LoadConfigOptions,
} from '../../composition/index.ts';
import {
  AgentApplicationError,
  hasMcpManagement,
  hasQueueControl,
  hasSteer,
  hasRecovery,
  hasSessionTree,
  hasSkillManagement,
  type AgentApplicationService,
  type QueueCancelResult,
  type DiscoveredSkillInfo,
  type McpServerInfo,
  type McpServerRegistrationInput,
  type SkillInfo,
  type SkillResourceInfo,
} from '../agent-application-service.ts';
import { SessionTreeError } from '../index.ts';
import type { SessionExecution } from '../../harness/contracts/agent/index.ts';
import type { SkillDiagnostic } from '../../runtime/skill/index.ts';
import { CliArgumentError, help, parseChatArguments } from './arguments.ts';
import {
  approvalCommand,
  renderExecution,
  subscribeApprovalPrompts,
} from './render-execution.ts';

export interface CliSignalSource {
  on(event: 'SIGINT', listener: () => void): unknown;
  off(event: 'SIGINT', listener: () => void): unknown;
}

export interface RunCliOptions {
  input?: Readable;
  output?: Writable;
  error?: Writable;
  env?: Readonly<Record<string, string | undefined>>;
  signals?: CliSignalSource;
  bootstrap?: (config: EasyAgentConfig) => Promise<EasyAgentApplication>;
  loadConfig?: (options: LoadConfigOptions) => Promise<EasyAgentConfig>;
  version?: string;
}

/**
 * Resolve a Session id query: exact match first, otherwise a unique id prefix.
 * Ambiguous prefixes are rejected so the current Session is left unchanged.
 */
export function resolveSessionIdQuery(
  query: string,
  sessions: readonly { sessionId: string }[],
):
  | { ok: true; sessionId: string }
  | { ok: false; reason: 'not_found' | 'ambiguous' } {
  const target = query.trim();
  if (target.length === 0) return { ok: false, reason: 'not_found' };
  const exact = sessions.find((item) => item.sessionId === target);
  if (exact) return { ok: true, sessionId: exact.sessionId };
  const matches = sessions.filter((item) => item.sessionId.startsWith(target));
  if (matches.length === 1) {
    return { ok: true, sessionId: matches[0]!.sessionId };
  }
  if (matches.length === 0) return { ok: false, reason: 'not_found' };
  return { ok: false, reason: 'ambiguous' };
}

const MULTILINE_DELIMS = new Set(['"""', "'''"]);

/** Idle window used to coalesce a TTY paste burst into one user turn. */
export const TTY_PASTE_COALESCE_MS = 40;

function renderCancellation(
  output: Writable,
  targetId: string,
  result: QueueCancelResult,
) {
  const explanation =
    result.status === 'CANCELLED'
      ? '取消终态已持久化。'
      : result.status === 'CANCELLED_IN_MEMORY'
        ? '任务已在内存调度中取消；没有持久化取消终态。'
        : result.status === 'CANCEL_REQUESTED'
          ? '运行中取消请求已接受；最终取消尚未确认。'
          : result.status === 'ALREADY_CANCELLED'
            ? '目标此前已取消。'
            : result.status === 'ALREADY_TERMINAL'
              ? '目标已经结束，历史未改写。'
              : result.status === 'ALREADY_PROCESSED'
                ? 'Steer 已接受或已转交，不能通过 Inbox 取消撤回。'
                : result.status === 'TRANSITIONING_RETRY'
                  ? '目标处于事务过渡期；本次取消未确认，请重试。'
                  : '目标不存在或不属于当前 Session。';
  output.write(
    `${result.target} ${targetId}: ${result.status} — ${explanation}\n`,
  );
}

type LineSource = {
  readonly consumedLines: number;
  next(): Promise<IteratorResult<string, undefined>>;
  nextUntil(
    stop: Promise<void>,
  ): Promise<IteratorResult<string, undefined> | undefined>;
  nextWithin(
    timeoutMs: number,
  ): Promise<IteratorResult<string, undefined> | undefined>;
  unread(line: string): void;
};

export function createLineSource(iterator: AsyncIterator<string>): LineSource {
  const pending: string[] = [];
  let consumedLines = 0;
  let inFlight: Promise<IteratorResult<string, undefined>> | undefined;
  const read = (): Promise<IteratorResult<string, undefined>> => {
    inFlight ??= iterator
      .next()
      .then((result) =>
        result.done
          ? { done: true as const, value: undefined }
          : { done: false as const, value: String(result.value) },
      );
    return inFlight;
  };
  const consume = async (
    operation: Promise<IteratorResult<string, undefined>>,
  ): Promise<IteratorResult<string, undefined>> => {
    const result = await operation;
    if (inFlight === operation) {
      inFlight = undefined;
      if (!result.done) consumedLines++;
    }
    return result;
  };
  return {
    get consumedLines() {
      return consumedLines;
    },
    async next() {
      if (pending.length > 0) {
        return { done: false as const, value: pending.shift()! };
      }
      return consume(read());
    },
    async nextWithin(timeoutMs) {
      if (pending.length > 0) {
        return { done: false as const, value: pending.shift()! };
      }
      const operation = read();
      const raced = await Promise.race([
        operation.then((result) => ({ kind: 'line' as const, result })),
        delay(timeoutMs).then(() => ({ kind: 'idle' as const })),
      ]);
      if (raced.kind === 'idle') return undefined;
      return consume(operation);
    },
    async nextUntil(stop) {
      if (pending.length > 0) {
        return { done: false as const, value: pending.shift()! };
      }
      const operation = read();
      const raced = await Promise.race([
        operation.then(() => 'line' as const),
        stop.then(() => 'stop' as const),
      ]);
      return raced === 'stop' ? undefined : consume(operation);
    },
    unread(line: string) {
      pending.unshift(line);
    },
  };
}

/**
 * Build one user turn from the first readline row.
 * - `"""` / `'''` heredoc until the same delimiter on its own line
 * - trailing `\` continues onto the next line(s)
 * - interactive TTY: coalesce a paste burst (non-command) into one message
 * Slash commands stay single-line. Non-TTY pipes stay line-oriented unless heredoc/`\`.
 */
export async function assembleUserInput(
  firstLine: string,
  source: LineSource,
  options: { coalescePaste: boolean },
): Promise<string> {
  const trimmed = firstLine.trim();
  if (MULTILINE_DELIMS.has(trimmed)) {
    const delim = trimmed;
    const parts: string[] = [];
    for (;;) {
      const next = await source.next();
      if (next.done) break;
      if (next.value.trim() === delim) break;
      parts.push(next.value);
    }
    return parts.join('\n');
  }

  if (trimmed.startsWith('/')) {
    return firstLine;
  }

  let content = firstLine;
  content = await appendBackslashContinuations(content, source);

  if (options.coalescePaste) {
    content = await appendPasteBurst(content, source);
  }

  return content;
}

async function appendBackslashContinuations(
  content: string,
  source: LineSource,
): Promise<string> {
  let result = content;
  while (endsWithSingleBackslash(result)) {
    result = result.slice(0, -1);
    const next = await source.next();
    if (next.done) break;
    result = `${result}\n${next.value}`;
  }
  return result;
}

function endsWithSingleBackslash(value: string): boolean {
  if (!value.endsWith('\\')) return false;
  let count = 0;
  for (let index = value.length - 1; index >= 0; index--) {
    if (value[index] !== '\\') break;
    count++;
  }
  return count % 2 === 1;
}

async function appendPasteBurst(
  content: string,
  source: LineSource,
): Promise<string> {
  let result = content;
  for (;;) {
    const next = await source.nextWithin(TTY_PASTE_COALESCE_MS);
    if (next === undefined || next.done) break;
    const line = next.value;
    // Leave the next slash-command for the main loop.
    if (line.trim().startsWith('/')) {
      source.unread(line);
      break;
    }
    result = `${result}\n${line}`;
    result = await appendBackslashContinuations(result, source);
  }
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function reportFailure(error: unknown, destination: Writable): void {
  if (error instanceof CliArgumentError)
    destination.write(`${error.message}\n`);
  else if (error instanceof ConfigurationError)
    destination.write(`配置错误：${error.message}\n`);
  else if (error instanceof BootstrapError) {
    destination.write(
      error.code === 'initialization_failed'
        ? `应用初始化失败（阶段：${error.stage}）。请检查配置中的模型、workspace.path 与运行环境。\n`
        : '应用清理失败。\n',
    );
  } else if (error instanceof AgentApplicationError) {
    const messages = {
      invalid_input: '输入或会话选项无效。',
      session_not_found: '找不到指定的 Session。',
      mcp_server_not_found: '找不到指定的 MCP Server。',
      skill_not_found: '找不到指定的 Skill。',
      operation_failed: '应用操作失败，请重试。',
      application_disposed: '应用正在关闭。',
    };
    destination.write(`${messages[error.code]}\n`);
  } else destination.write('应用操作失败，请检查配置和运行环境。\n');
}

function renderMcpServer(item: McpServerInfo): string {
  return (
    `${item.serverId} transport=${item.transport} protocol=${item.protocolMode}` +
    ` enabled=${item.enabled} state=${item.state} tools=${item.toolCount}` +
    `${item.protocolEra ? ` era=${item.protocolEra}` : ''}` +
    `${item.negotiatedProtocolVersion ? ` version=${item.negotiatedProtocolVersion}` : ''}` +
    `${item.currentGenerationId ? ` generation=${item.currentGenerationId}` : ''}` +
    `${item.drainingGenerationCount > 0 ? ` draining=${item.drainingGenerationCount}` : ''}` +
    `${item.workspaceId ? ` workspace=${item.workspaceId}` : ''}` +
    `${item.lastError ? ` error=${item.lastError.code}` : ''}`
  );
}

function mcpRegistrationInput(jsonText: string): McpServerRegistrationInput {
  const value: unknown = JSON.parse(jsonText);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentApplicationError('invalid_input');
  }
  const source = value as Record<string, unknown>;
  const wrapped = Object.hasOwn(source, 'config');
  const config = (
    wrapped ? source.config : source
  ) as McpServerRegistrationInput['config'];
  if (wrapped && source.approval !== undefined) {
    return {
      config,
      approval: source.approval as NonNullable<
        McpServerRegistrationInput['approval']
      >,
    };
  }
  return { config };
}

function terminalSafeMcpText(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159)
      ? `\\u${code.toString(16).padStart(4, '0')}`
      : character;
  }).join('');
}

async function handleMcp(
  service: AgentApplicationService,
  command: string,
  output: Writable,
  error: Writable,
): Promise<void> {
  if (!hasMcpManagement(service)) {
    error.write('当前 Application Service 不支持 MCP 管理。\n');
    return;
  }
  const match = /^\/mcp(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(command);
  const action = match?.[1] ?? 'servers';
  const rest = match?.[2]?.trim() ?? '';
  try {
    if (action === 'servers') {
      const servers = service.listMcpServers();
      output.write(
        servers.length === 0
          ? '(no MCP servers)\n'
          : `${servers.map(renderMcpServer).join('\n')}\n`,
      );
      return;
    }
    if (action === 'server') {
      const item = service.getMcpServer(rest);
      if (!item) {
        error.write('MCP Server 不存在。\n');
        return;
      }
      output.write(`${renderMcpServer(item)}\n`);
      return;
    }
    if (action === 'register' || action === 'update') {
      const input = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      if (!input) {
        error.write(`用法：/mcp ${action} <serverId> <json>\n`);
        return;
      }
      const registration = mcpRegistrationInput(input[2]!);
      const item =
        action === 'register'
          ? await service.registerMcpServer(input[1]!, registration)
          : await service.updateMcpServer(input[1]!, registration);
      output.write(`[MCP ${action}ed] ${renderMcpServer(item)}\n`);
      return;
    }
    if (
      action === 'enable' ||
      action === 'disable' ||
      action === 'reconnect' ||
      action === 'refresh'
    ) {
      if (!rest) {
        error.write(`用法：/mcp ${action} <serverId>\n`);
        return;
      }
      const operation = {
        enable: service.enableMcpServer.bind(service),
        disable: service.disableMcpServer.bind(service),
        reconnect: service.reconnectMcpServer.bind(service),
        refresh: service.refreshMcpServerTools.bind(service),
      }[action];
      const item = await operation(rest);
      output.write(`${renderMcpServer(item)}\n`);
      return;
    }
    if (action === 'remove') {
      const [serverId, confirmation] = rest.split(/\s+/);
      if (!serverId || confirmation !== 'confirm') {
        error.write('请使用 /mcp remove <serverId> confirm\n');
        return;
      }
      await service.removeMcpServer(serverId);
      output.write(`[MCP Server ${serverId} removed]\n`);
      return;
    }
    if (action === 'tools') {
      const tools = service.listMcpTools(rest || undefined);
      output.write(
        tools.length === 0
          ? '(no MCP tools)\n'
          : `${tools
              .map(
                (item) =>
                  `${item.registeredName} server=${item.serverId} available=${item.available}` +
                  ` approval=${item.approval} access=${item.workspaceAccess}` +
                  `${item.unavailableReason ? ` reason=${item.unavailableReason}` : ''}`,
              )
              .join('\n')}\n`,
      );
      return;
    }
    if (action === 'tool') {
      const item = service.getMcpTool(rest);
      if (!item) {
        error.write('MCP Tool 不存在。\n');
        return;
      }
      output.write(
        `${item.registeredName} server=${item.serverId} original=${terminalSafeMcpText(item.originalName)}` +
          ` available=${item.available} approval=${item.approval}` +
          ` access=${item.workspaceAccess}\n` +
          `inputSchema=${terminalSafeMcpText(JSON.stringify(item.inputSchema))}\n` +
          `${item.outputSchema ? `outputSchema=${terminalSafeMcpText(JSON.stringify(item.outputSchema))}\n` : ''}`,
      );
      return;
    }
    if (action === 'trace') {
      const traces = service.listMcpToolCallTraces(rest || undefined);
      output.write(
        traces.length === 0
          ? '(no MCP tool calls)\n'
          : `${traces
              .map(
                (item) =>
                  `${item.timestamp} ${item.toolName} call=${item.toolCallId}` +
                  `${item.serverId ? ` server=${item.serverId}` : ''}` +
                  `${item.generationId ? ` generation=${item.generationId}` : ''}` +
                  `${item.toolRevision ? ` revision=${item.toolRevision}` : ''}` +
                  ` result=${item.resultStatus ?? 'missing'} uncertain=${item.uncertain}` +
                  ` outcome=${item.outcome ?? 'unclassified'}` +
                  `${item.errorCode ? ` error=${item.errorCode}` : ''}` +
                  `${item.approvalHistory.length > 0 ? ` approval=${item.approvalHistory.join(',')}` : ''}` +
                  `${item.artifactReferences.length > 0 ? ` artifacts=${item.artifactReferences.map((ref) => ref.id).join(',')}` : ''}`,
              )
              .join('\n')}\n`,
      );
      return;
    }
    error.write(
      '用法：/mcp servers|server|register|update|enable|disable|remove|reconnect|refresh|tools|tool|trace\n',
    );
  } catch (cause) {
    reportFailure(cause, error);
  }
}

function renderSkillFiles(files: readonly SkillResourceInfo[]): string {
  return files.length === 0
    ? '  (no files)'
    : files
        .map(
          (file) =>
            `  - ${file.path} size=${file.size} sha256=${file.sha256} mediaType=${file.mediaType}`,
        )
        .join('\n');
}

function renderDiscoveredSkill(item: DiscoveredSkillInfo): string {
  return (
    `${item.discoveryId} ${item.manifest?.name ?? '(invalid)'}` +
    ` scope=${item.scope}${item.workspaceId ? ` workspace=${item.workspaceId}` : ''}` +
    ` digest=${item.candidateDigest ?? '(unavailable)'}` +
    ` path=${item.sourcePath}` +
    `${item.manifest ? `\ndescription=${item.manifest.description}` : ''}` +
    `${item.files ? `\nfiles:\n${renderSkillFiles(item.files)}` : ''}` +
    `${item.diagnostics.length > 0 ? `\ndiagnostics=${item.diagnostics.map((value) => value.code).join(',')}` : ''}`
  );
}

function renderDiscoveryDiagnostics(
  diagnostics: readonly SkillDiagnostic[],
): string {
  return diagnostics
    .map(
      (item) =>
        `[discovery ${item.severity}] ${item.code}` +
        `${item.path === undefined ? '' : ` path=${item.path}`}: ${item.message}`,
    )
    .join('\n');
}

function renderRefreshPreview(
  current: SkillInfo,
  candidate: DiscoveredSkillInfo & {
    readonly candidateDigest: string;
    readonly files: readonly SkillResourceInfo[];
  },
): string {
  const oldFiles = new Map(current.files.map((file) => [file.path, file]));
  const newFiles = new Map(candidate.files.map((file) => [file.path, file]));
  const paths = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort();
  const changes = paths
    .flatMap((filePath) => {
      const before = oldFiles.get(filePath);
      const after = newFiles.get(filePath);
      if (!before && after) return [`  + ${filePath} ${after.sha256}`];
      if (before && !after) return [`  - ${filePath} ${before.sha256}`];
      if (before?.sha256 !== after?.sha256) {
        return [
          `  ~ ${filePath} ${before?.sha256 ?? '(missing)'} -> ${after?.sha256 ?? '(missing)'}`,
        ];
      }
      return [];
    })
    .join('\n');
  return (
    '[Skill refresh preview]\n' +
    `registration=${current.registrationId} name=${candidate.manifest?.name ?? current.manifest.name}\n` +
    `source=${current.sourcePath}\n` +
    `oldDigest=${current.manifestDigest}\n` +
    `newDigest=${candidate.candidateDigest}\n` +
    `changes:\n${changes || '  (no file changes)'}\n` +
    `complete candidate files:\n${renderSkillFiles(candidate.files)}\n`
  );
}

async function handleSkills(
  service: AgentApplicationService,
  sessionId: string,
  command: string,
  output: Writable,
  error: Writable,
  ask: (question: string) => Promise<string>,
): Promise<void> {
  if (!hasSkillManagement(service)) {
    error.write('当前 Application Service 不支持 Skill 管理。\n');
    return;
  }
  const match = /^\/skills(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(command);
  const action = match?.[1] ?? 'list';
  const rest = match?.[2]?.trim() ?? '';
  try {
    if (action === 'list') {
      const workspaceId = service.getSessionWorkspaceId(sessionId);
      const items = (
        await service.listSkills(
          workspaceId === undefined ? {} : { workspaceId },
        )
      ).filter(
        (item) => item.scope === 'global' || item.workspaceId === workspaceId,
      );
      output.write(
        items.length === 0
          ? '(no Skills)\n'
          : `${items
              .map(
                (item) =>
                  `${item.registrationId} ${item.manifest.name}` +
                  ` scope=${item.scope} enabled=${item.enabled}` +
                  ` trusted=${item.trusted} sourceState=${item.sourceState}` +
                  ` source=${item.sourcePath}` +
                  ` generation=${item.generationId}`,
              )
              .join('\n')}\n`,
      );
      return;
    }
    if (action === 'discover') {
      const [scope, workspaceId] = rest.split(/\s+/).filter(Boolean);
      if (scope !== undefined && scope !== 'global' && scope !== 'workspace') {
        error.write(
          '用法：/skills discover [global|workspace [workspaceId]]\n',
        );
        return;
      }
      const discovery = await service.discoverSkills({
        ...(scope === undefined ? {} : { scope }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      });
      const rendered = [
        discovery.skills.length === 0
          ? '(no discovered Skills)'
          : discovery.skills.map(renderDiscoveredSkill).join('\n'),
        ...(discovery.diagnostics.length === 0
          ? []
          : [renderDiscoveryDiagnostics(discovery.diagnostics)]),
      ];
      output.write(`${rendered.join('\n')}\n`);
      return;
    }
    if (action === 'info') {
      const item = await service.getSkill(rest);
      if (!item) {
        error.write('Skill 不存在。\n');
        return;
      }
      output.write(
        `${item.registrationId} ${item.manifest.name}\n` +
          `description=${item.manifest.description}\n` +
          `scope=${item.scope}${item.workspaceId ? ` workspace=${item.workspaceId}` : ''}\n` +
          `enabled=${item.enabled} trusted=${item.trusted} sourceState=${item.sourceState}\n` +
          `source=${item.sourcePath}\n` +
          `generation=${item.generationId} digest=${item.manifestDigest}\n` +
          `resources=${item.resources.join(',')}\n`,
      );
      return;
    }
    if (action === 'register') {
      const [discoveryId, extra] = rest.split(/\s+/);
      if (!discoveryId || extra) {
        error.write('用法：/skills register <discoveryId>\n');
        return;
      }
      const workspaceId = service.getSessionWorkspaceId(sessionId);
      const visibleDiscoveries = [
        await service.discoverSkills({ scope: 'global' }),
        ...(workspaceId === undefined
          ? []
          : [
              await service.discoverSkills({
                scope: 'workspace',
                workspaceId,
              }),
            ]),
      ];
      const candidate = visibleDiscoveries
        .flatMap((item) => item.skills)
        .find((item) => item.discoveryId === discoveryId);
      if (
        !candidate?.manifest ||
        !candidate.candidateDigest ||
        !candidate.files ||
        candidate.diagnostics.some((item) => item.severity === 'error')
      ) {
        error.write('Skill 候选不存在或无法形成完整可信 Generation。\n');
        return;
      }
      output.write(
        `[Skill registration preview]\n${renderDiscoveredSkill(candidate)}\n`,
      );
      const confirmation = await ask(
        `确认信任并注册以上完整内容（digest=${candidate.candidateDigest}）？[y/N] `,
      );
      if (!/^y(?:es)?$/i.test(confirmation.trim())) {
        output.write('[Skill registration cancelled]\n');
        return;
      }
      const item = await service.registerSkill({
        discoveryId,
        confirmedDigest: candidate.candidateDigest,
      });
      output.write(
        `[Skill registered] ${item.registrationId} ${item.manifest.name}\n`,
      );
      return;
    }
    if (action === 'refresh') {
      const [registrationId, extra] = rest.split(/\s+/);
      if (!registrationId || extra) {
        error.write('用法：/skills refresh <registrationId>\n');
        return;
      }
      const current = await service.getSkill(registrationId);
      if (!current) {
        error.write('Skill 不存在。\n');
        return;
      }
      const candidate = (
        await service.discoverSkills({
          scope: current.scope,
          ...(current.workspaceId === undefined
            ? {}
            : { workspaceId: current.workspaceId }),
        })
      ).skills.find((item) => item.sourcePath === current.sourcePath);
      if (
        !candidate?.manifest ||
        !candidate.candidateDigest ||
        !candidate.files ||
        candidate.diagnostics.some((item) => item.severity === 'error')
      ) {
        error.write('Skill 源无法形成完整可信的 Refresh 候选。\n');
        return;
      }
      output.write(
        renderRefreshPreview(current, {
          ...candidate,
          candidateDigest: candidate.candidateDigest,
          files: candidate.files,
        }),
      );
      const confirmation = await ask(
        `确认信任并发布以上变更（digest=${candidate.candidateDigest}）？[y/N] `,
      );
      if (!/^y(?:es)?$/i.test(confirmation.trim())) {
        output.write('[Skill refresh cancelled]\n');
        return;
      }
      const item = await service.refreshSkill({
        registrationId,
        confirmedDigest: candidate.candidateDigest,
      });
      output.write(
        `[Skill refreshed] ${item.registrationId} generation=${item.generationId}\n`,
      );
      return;
    }
    if (action === 'enable' || action === 'disable') {
      if (!rest) {
        error.write(`用法：/skills ${action} <registrationId>\n`);
        return;
      }
      const item =
        action === 'enable'
          ? await service.enableSkill(rest)
          : await service.disableSkill(rest);
      output.write(`${item.registrationId} enabled=${item.enabled}\n`);
      return;
    }
    if (action === 'remove') {
      const [registrationId, confirmation] = rest.split(/\s+/);
      if (!registrationId || confirmation !== 'confirm') {
        error.write('请使用 /skills remove <registrationId> confirm\n');
        return;
      }
      await service.removeSkill(registrationId);
      output.write(`[Skill removed] ${registrationId}\n`);
      return;
    }
    if (action === 'selected') {
      const selected = service.getSessionSkills(sessionId);
      output.write(
        selected.length === 0
          ? '(no selected Skills)\n'
          : `${selected.join('\n')}\n`,
      );
      return;
    }
    if (action === 'select') {
      const ids = rest
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      await service.setSessionSkills(sessionId, ids);
      output.write(`[Selected Skills] ${ids.join(',') || '(none)'}\n`);
      return;
    }
    if (action === 'unselect') {
      const removeIds = new Set(
        rest
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      );
      if (removeIds.size === 0) {
        error.write('用法：/skills unselect <registrationId,...>\n');
        return;
      }
      const ids = service
        .getSessionSkills(sessionId)
        .filter((registrationId) => !removeIds.has(registrationId));
      await service.setSessionSkills(sessionId, ids);
      output.write(`[Selected Skills] ${ids.join(',') || '(none)'}\n`);
      return;
    }
    error.write(
      '用法：/skills list|discover|info|register|refresh|enable|disable|remove|selected|select|unselect\n',
    );
  } catch (cause) {
    reportFailure(cause, error);
  }
}

async function createBoundSession(
  service: EasyAgentApplication['service'],
  workspaceId: string | undefined,
  allowedNames: string[] | undefined,
): Promise<string> {
  const session = await service.createSession({
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(allowedNames === undefined
      ? {}
      : { config: { tools: { allowedNames } } }),
  });
  return session.sessionId;
}

async function handleWorkspace(
  service: EasyAgentApplication['service'],
  state: {
    sessionId: string;
    workspaceId: string | undefined;
    allowedNames: string[] | undefined;
  },
  command: string,
  output: Writable,
  error: Writable,
): Promise<void> {
  const parts = command.trim().split(/\s+/);
  const action = parts[1] ?? 'status';
  try {
    if (action === 'status') {
      const id = parts[2] ?? service.getSessionWorkspaceId(state.sessionId);
      if (!id) {
        error.write('当前 Session 未绑定 Workspace。\n');
        return;
      }
      const status = service.getWorkspaceStatus(id);
      output.write(
        `${status.name} ${status.id} safety=${status.safety} refs=${status.sessionRefs} root=${status.rootPath}\n`,
      );
      return;
    }
    if (action === 'list') {
      const list = service.listWorkspaces();
      if (list.length === 0) {
        output.write('(no workspaces)\n');
        return;
      }
      for (const item of list) {
        const mark =
          item.id === service.getSessionWorkspaceId(state.sessionId)
            ? '* '
            : '  ';
        output.write(`${mark}${item.name}\t${item.id}\t${item.rootPath}\n`);
      }
      return;
    }
    if (action === 'register') {
      const name = parts[2];
      const path = parts.slice(3).join(' ');
      if (!name || !path) {
        error.write('用法：/workspace register <name> <existing-path>\n');
        return;
      }
      const ws = await service.registerWorkspace(name, path);
      output.write(`[已注册 Workspace ${ws.name} ${ws.id}]\n`);
      return;
    }
    if (action === 'create') {
      const name = parts[2];
      const path = parts.slice(3).join(' ');
      if (!name || !path) {
        error.write('用法：/workspace create <name> <new-path>\n');
        return;
      }
      const ws = await service.createWorkspace(name, path);
      output.write(`[已创建 Workspace ${ws.name} ${ws.id}]\n`);
      return;
    }
    if (action === 'use') {
      const id = parts[2];
      if (!id) {
        error.write('用法：/workspace use <id>\n');
        return;
      }
      service.getWorkspaceStatus(id);
      state.workspaceId = id;
      state.sessionId = await createBoundSession(
        service,
        state.workspaceId,
        state.allowedNames,
      );
      output.write(`[已切换至绑定 Workspace ${id} 的新 Session]\n`);
      return;
    }
    if (action === 'recover') {
      const id = parts[2] ?? service.getSessionWorkspaceId(state.sessionId);
      if (!id) {
        error.write('需要 Workspace ID。\n');
        return;
      }
      if (parts[3] !== 'confirm') {
        error.write('请使用 /workspace recover [id] confirm\n');
        return;
      }
      await service.recoverWorkspace(id);
      output.write(`[Workspace ${id} recovered]\n`);
      return;
    }
    error.write(
      '用法：/workspace status|list|register|create|use|recover [id] confirm\n',
    );
  } catch (cause) {
    reportFailure(cause, error);
  }
}

async function packageVersion(): Promise<string> {
  const data: unknown = JSON.parse(
    await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
  );
  if (
    typeof data !== 'object' ||
    data === null ||
    !('version' in data) ||
    typeof data.version !== 'string'
  )
    throw new Error('Version metadata unavailable.');
  return data.version;
}

/** Local protocol adapter. Bootstrap is the sole entry to underlying components. */
export async function runCli(
  args: readonly string[] = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;
  const signals = options.signals ?? process;
  let application: EasyAgentApplication | undefined;
  let lines: Interface | undefined;
  let active: { sessionId: string; execution: SessionExecution } | undefined;
  let cancelRequested = false;
  let exiting = false;
  let exitCode = 0;
  const interrupt = () => {
    if (active) {
      if (cancelRequested) return;
      cancelRequested = true;
      try {
        if (
          application?.service.cancel(
            active.sessionId,
            active.execution.executionId,
          )
        )
          error.write('取消请求已发送，正在等待任务收尾。\n');
      } catch (cause) {
        reportFailure(cause, error);
      }
    } else {
      exiting = true;
      lines?.close();
    }
  };
  let listening = false;
  try {
    if (args.length === 0 || args.includes('--help')) {
      output.write(help);
      return 0;
    }
    if (args.length === 1 && args[0] === '--version') {
      output.write(
        `easy-agent ${options.version ?? (await packageVersion())}\n`,
      );
      return 0;
    }
    if (args[0] !== 'chat') throw new CliArgumentError();
    const parsed = parseChatArguments(args.slice(1));
    signals.on('SIGINT', interrupt);
    listening = true;
    const config = await (options.loadConfig ?? loadConfig)({
      ...parsed,
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    if (exiting) return 0;
    application = await (options.bootstrap ?? bootstrap)(config);
    if (!exiting) {
      const state: {
        sessionId: string;
        workspaceId: string | undefined;
        allowedNames: string[] | undefined;
      } = {
        sessionId: '',
        workspaceId: undefined,
        allowedNames: undefined,
      };
      const restored = application.service.listSessions();
      if (restored.length > 0) {
        // Continue the most recently listed restored Session (cold-start order).
        const resume = restored[restored.length - 1]!;
        state.sessionId = resume.sessionId;
        output.write(`[已恢复 Session ${state.sessionId}]\n`);
      } else {
        state.sessionId = (await application.service.createSession()).sessionId;
      }
      state.workspaceId = application.service.getSessionWorkspaceId(
        state.sessionId,
      );
      output.write(
        `Easy Agent — OS=${process.platform} shell=${application.service.getTerminalShell()}\n`,
      );
      output.write(
        '会话分支 /session branch <executionId>、/session tree|history [sessionId]、/session switch <id>。\n命令：/approvals、/approval、/approve、/reject、/sessions、/session、/executions、/recover、/recovery、/steer、/queue、/cancel、/model、/workspace、/mcp、/skills、/skill、/tools、/new、/exit；Ctrl+C 取消当前任务。\n',
      );
      if (!state.workspaceId) {
        output.write(
          '提示：未配置默认 Workspace。可用 /workspace register|create 后 /workspace use <id>。\n',
        );
      }
      const terminal = Boolean(
        'isTTY' in input && input.isTTY && 'isTTY' in output && output.isTTY,
      );
      lines = createInterface({ input, output, terminal });
      lines.on('SIGINT', interrupt);
      // readline may buffer several answers while a previous vote is committing.
      // Timestamp their arrival by sequence, before awaiting the async iterator.
      let receivedLines = 0;
      lines.on('line', () => {
        receivedLines++;
      });
      const source = createLineSource(lines[Symbol.asyncIterator]());
      const ask = async (question: string) => {
        output.write(question);
        const answer = await source.next();
        return answer.done ? '' : String(answer.value);
      };
      const executeTurn = async (
        line: string,
        explicitSkillId?: string,
        resumed?: SessionExecution,
      ): Promise<void> => {
        let finishControl!: () => void;
        const controlFinished = new Promise<void>((resolve) => {
          finishControl = resolve;
        });
        let approvalAnswer:
          | {
              id: string;
              after: number;
              resolve(value: string | undefined): void;
            }
          | undefined;
        let inputClosed = false;
        let prompted = false;
        const deferred: string[] = [];
        let promptOpened = Promise.withResolvers<void>();
        const activeAsk = (
          question: string,
          id: string,
        ): Promise<string | undefined> => {
          if (inputClosed) return Promise.resolve('');
          prompted = true;
          approvalAnswer?.resolve(undefined);
          const answer = Promise.withResolvers<string | undefined>();
          approvalAnswer = {
            id,
            after: receivedLines,
            resolve: answer.resolve,
          };
          output.write(question);
          promptOpened.resolve();
          promptOpened = Promise.withResolvers<void>();
          return answer.promise;
        };
        const stopApprovals = subscribeApprovalPrompts(
          application!.service,
          output,
          error,
          activeAsk,
          state.sessionId,
          (id) => {
            if (approvalAnswer?.id === id) {
              approvalAnswer.resolve(undefined);
              approvalAnswer = undefined;
            }
          },
        );
        let controlLoop: Promise<void> | undefined;
        try {
          const service = application!.service;
          const execution =
            resumed ??
            (explicitSkillId === undefined
              ? service.submit(state.sessionId, line)
              : hasSkillManagement(service)
                ? service.submitWithSkill(
                    state.sessionId,
                    explicitSkillId,
                    line,
                  )
                : (() => {
                    throw new AgentApplicationError('operation_failed');
                  })());
          active = { sessionId: state.sessionId, execution };
          cancelRequested = false;
          controlLoop = (async () => {
            for (;;) {
              const next = await source.nextUntil(controlFinished);
              if (next === undefined) return;
              if (next.done) {
                inputClosed = true;
                approvalAnswer?.resolve('');
                approvalAnswer = undefined;
                return;
              }
              const command = next.value.trim();
              if (
                await approvalCommand(
                  command,
                  state.sessionId,
                  service,
                  output,
                  error,
                )
              ) {
                continue;
              }
              if (
                command === '/cancel execution ' + execution.executionId &&
                hasQueueControl(service)
              ) {
                try {
                  renderCancellation(
                    output,
                    execution.executionId,
                    await service.cancelExecution(
                      state.sessionId,
                      execution.executionId,
                    ),
                  );
                } catch {
                  error.write('取消操作失败。\n');
                }
                continue;
              }
              if (command === '/steer' || command.startsWith('/steer ')) {
                if (!hasSteer(service)) {
                  error.write('当前应用不支持 Steer。\n');
                  continue;
                }
                const match = /^\/steer\s+(\S+)\s+([\s\S]+)$/u.exec(command);
                if (!match) {
                  error.write('用法：/steer <executionId> <instruction>。\n');
                  continue;
                }
                try {
                  const receipt = await service.submitSteer(
                    state.sessionId,
                    match[1]!,
                    match[2]!,
                  );
                  output.write(
                    receipt.status === 'REROUTED'
                      ? `STEER ${receipt.inboxItemId} 已可靠转为 Follow-up ${receipt.derivedFollowUpInboxItemId}。\n`
                      : `STEER ${receipt.inboxItemId} 已入队，等待目标 Execution 的下一个 Step 边界。\n`,
                  );
                } catch {
                  error.write(
                    'Steer 提交失败：请确认目标属于当前 Session、正在运行且支持 Steer。\n',
                  );
                }
                continue;
              }
              if (
                approvalAnswer &&
                source.consumedLines > approvalAnswer.after
              ) {
                const pending = approvalAnswer;
                approvalAnswer = undefined;
                pending.resolve(next.value);
                continue;
              }
              // Preserve ordinary next turns without letting a buffered line become
              // consent for a future prompt. Resume reading only when needed.
              const isReply = /^(?:y|yes|n|no)$/iu.test(command);
              if (!approvalAnswer && !(prompted && isReply)) {
                const finished = await Promise.race([
                  controlFinished.then(() => true),
                  promptOpened.promise.then(() => false),
                ]);
                if (finished) {
                  deferred.push(next.value);
                  return;
                }
              }
              if (isReply)
                error.write(
                  '已忽略未对应当前审批提示的回答。请核对请求后重新输入。\n',
                );
              else deferred.push(next.value);
            }
          })();
          const status = await renderExecution(
            execution,
            output,
            error,
            config.cli.stream,
            {
              service,
              approvalSubscriptionActive: true,
            },
          );
          if (status === 'FAILED' || status === 'ERROR') exitCode = 1;
        } finally {
          finishControl();
          approvalAnswer?.resolve(undefined);
          await controlLoop;
          for (const buffered of deferred.reverse()) source.unread(buffered);
          stopApprovals();
          active = undefined;
        }
      };
      while (!exiting) {
        if (terminal) output.write('> ');
        const next = await source.next();
        if (next.done || exiting) break;
        const rawLine = next.value;
        const command = rawLine.trim();
        if (!command) continue;
        if (command === '/exit') break;
        if (
          await approvalCommand(
            command,
            state.sessionId,
            application.service,
            output,
            error,
          )
        )
          continue;
        if (command === '/new' || command.startsWith('/new ')) {
          const id = command === '/new' ? undefined : command.slice(5).trim();
          if (id) {
            try {
              application.service.getWorkspaceStatus(id);
              state.workspaceId = id;
            } catch {
              error.write('Workspace 不存在，Session 未创建。\n');
              continue;
            }
          }
          state.sessionId = await createBoundSession(
            application.service,
            state.workspaceId,
            state.allowedNames,
          );
          output.write(
            `[已切换至新 Session${state.workspaceId ? ` workspace=${state.workspaceId}` : ''}]\n`,
          );
          continue;
        }
        if (command === '/sessions') {
          const sessions = application.service.listSessions();
          if (sessions.length === 0) {
            output.write('(无 Session)\n');
          } else {
            output.write(
              `${sessions
                .map(
                  (item) =>
                    `${item.sessionId === state.sessionId ? '* ' : '  '}${item.sessionId}`,
                )
                .join('\n')}\n`,
            );
          }
          continue;
        }
        if (command.startsWith('/session ')) {
          const args = command.slice('/session '.length).trim().split(/\s+/u);
          const [action, value] = args;
          if (
            action === 'branch' ||
            action === 'tree' ||
            action === 'history'
          ) {
            const service = application.service;
            if (!hasSessionTree(service)) {
              error.write('当前服务不支持会话分支。\n');
              continue;
            }
            if (args.length > 2 || (action === 'branch' && !value)) {
              error.write(
                '用法 /session branch <executionId> 或 /session tree|history [sessionId]\n',
              );
              continue;
            }
            try {
              if (action === 'branch') {
                const child = await service.branchSession(
                  state.sessionId,
                  value!,
                );
                output.write(
                  `[已创建分支 ${child.sessionId}，当前 Session 未改变。共享实时 Workspace，不回滚文件。]\n/session switch ${child.sessionId}\n`,
                );
                continue;
              }
              const target = resolveSessionIdQuery(
                value ?? state.sessionId,
                service.listSessions(),
              );
              if (!target.ok) {
                error.write('Session 不存在或前缀不唯一。\n');
                continue;
              }
              if (action === 'tree') {
                const path = service.getSessionLineage(target.sessionId);
                const children = service.listSessionBranches(target.sessionId);
                for (const node of [...path, ...children]) {
                  const prefix =
                    node.sessionId === target.sessionId
                      ? '*'
                      : children.includes(node)
                        ? 'child'
                        : 'ancestor';
                  output.write(
                    `${prefix} ${node.sessionId}${node.origin ? ` parent=${node.origin.parentSessionId} anchor=${node.origin.anchorSessionId}/${node.origin.branchFromExecutionId}` : ' root'}\n`,
                  );
                }
              } else {
                const history = service.getSessionHistory(target.sessionId);
                if (!history.length) output.write('(无历史)\n');
                for (const turn of history)
                  output.write(
                    `${turn.inherited ? 'inherited' : 'own'} ${turn.executionId} origin=${turn.originSessionId} status=${turn.status} context=${turn.contextCommitted}\n`,
                  );
              }
            } catch (cause) {
              if (cause instanceof SessionTreeError) {
                const hint = {
                  PERSISTENCE_REQUIRED: '请配置 persistence.dataDir。',
                  SESSION_UNAVAILABLE: '来源会话不可用。',
                  ANCHOR_NOT_VISIBLE: '当前会话看不到该执行。',
                  ANCHOR_NOT_COMPLETED: '只能从成功完成的执行分支。',
                  ANCHOR_CONTEXT_UNAVAILABLE: '缺少可验证的完整上下文。',
                  BINDING_UNAVAILABLE:
                    '请检查模型、工具、Skill、Workspace 或自定义 Loop 绑定。',
                  BRANCH_COMMIT_FAILED:
                    '无法确认分支可用，请重启后先查询分支再决定是否重试。',
                };
                error.write(`${cause.code} ${hint[cause.code]}\n`);
              } else reportFailure(cause, error);
            }
            continue;
          }
          const target =
            action === 'switch' ? args.slice(1).join(' ') : args.join(' ');
          const resolved = resolveSessionIdQuery(
            target,
            application.service.listSessions(),
          );
          if (!resolved.ok) {
            error.write(
              resolved.reason === 'ambiguous'
                ? 'Session ID 前缀匹配到多个，请输入更长前缀；当前 Session 未改变。\n'
                : 'Session 不存在，当前 Session 未改变。\n',
            );
            continue;
          }
          try {
            application.service.getSessionModel(resolved.sessionId);
            state.sessionId = resolved.sessionId;
            state.workspaceId = application.service.getSessionWorkspaceId(
              state.sessionId,
            );
            output.write(`[已切换至 Session ${state.sessionId}]\n`);
          } catch {
            error.write('Session 不存在，当前 Session 未改变。\n');
          }
          continue;
        }
        if (command === '/executions' || command.startsWith('/executions ')) {
          const detailId =
            command === '/executions'
              ? undefined
              : command.slice('/executions '.length).trim();
          try {
            if (detailId) {
              const execution = application.service.getExecution(
                state.sessionId,
                detailId,
              );
              if (!execution) {
                error.write('Execution 不存在或不属于当前 Session。\n');
              } else {
                output.write(
                  `${execution.executionId} status=${execution.status}` +
                    `${execution.interrupted ? ' interrupted' : ''}` +
                    `${execution.model ? ` model=${execution.model}` : ''}` +
                    `${execution.recoveryIds ? ' recoveries=' + execution.recoveryIds.join(',') : ''}` +
                    `${execution.input !== undefined ? `\ninput: ${execution.input}` : ''}` +
                    `${execution.result !== undefined ? `\nresult: ${JSON.stringify(execution.result)}` : ''}` +
                    `${execution.error !== undefined ? `\nerror: ${JSON.stringify(execution.error)}` : ''}\n`,
                );
              }
            } else {
              const executions = application.service.listSessionExecutions(
                state.sessionId,
              );
              if (executions.length === 0) {
                output.write('(当前 Session 无已记录 Execution)\n');
              } else {
                output.write(
                  `${executions
                    .map(
                      (item) =>
                        `${item.executionId} ${item.status}` +
                        `${item.interrupted ? ' interrupted' : ''}` +
                        `${item.input !== undefined ? ` ${JSON.stringify(item.input)}` : ''}`,
                    )
                    .join('\n')}\n`,
                );
              }
            }
          } catch {
            error.write('无法查询 Execution 历史。\n');
          }
          continue;
        }
        if (/^\/(recover|recovery)(\s|$)/u.test(command)) {
          const service = application.service;
          const [action, id, operation, extra] = command.split(/\s+/u);
          if (
            !hasRecovery(service) ||
            !id ||
            extra ||
            (operation && (operation !== 'cancel' || action !== '/recovery'))
          ) {
            error.write(
              '用法：/recover <executionId> 或 /recovery <recoveryId> [cancel]。\n',
            );
            continue;
          }
          try {
            if (action === '/recovery') {
              const record = service.getRecovery(id);
              if (!record || record.sessionId !== state.sessionId)
                output.write('NOT_FOUND\n');
              else if (operation)
                output.write(
                  (await service.cancelRecovery(id))
                    ? 'CANCELLED\n'
                    : 'ALREADY_TERMINAL\n',
                );
              else output.write(JSON.stringify(record) + '\n');
              continue;
            }
            const start = await service.recoverExecution(state.sessionId, id);
            if (start.status !== 'CREATED') {
              output.write(start.status + '\n');
              continue;
            }
            output.write(
              'Recovery ' +
                start.recoveryId +
                ' CREATED，输入 /recovery cancel 可取消本次恢复。\n',
            );
            const stop = start.completion.then(
              () => {},
              () => {},
            );
            const commandLine = await source.nextUntil(stop);
            if (commandLine && !commandLine.done) {
              const line = commandLine.value.trim();
              if (
                line === '/recovery cancel' ||
                line === '/recovery ' + start.recoveryId + ' cancel'
              )
                await service.cancelRecovery(start.recoveryId);
              else if (
                line === '/cancel execution ' + id &&
                hasQueueControl(service)
              )
                renderCancellation(
                  output,
                  id,
                  await service.cancelExecution(state.sessionId, id),
                );
              else source.unread(commandLine.value);
            }
            const { recovery, execution } = await start.completion;
            output.write(
              'Recovery ' +
                recovery.state +
                ' ' +
                (recovery.reason ?? recovery.resumePoint ?? '') +
                '\n',
            );
            if (execution) await executeTurn('', undefined, execution);
          } catch (cause) {
            reportFailure(cause, error);
          }
          continue;
        }
        if (command === '/queue') {
          if (!hasQueueControl(application.service)) {
            error.write('当前应用不支持队列查询。\n');
            continue;
          }
          try {
            const queue = application.service.getSessionQueue(state.sessionId);
            output.write(`queue consistency=${queue.consistency}\n`);
            output.write(
              queue.runningExecution
                ? `${queue.runningExecution.state} ${queue.runningExecution.executionId}${queue.runningExecution.sourceInboxItemId ? ` source=${queue.runningExecution.sourceInboxItemId}` : ''}\n`
                : 'RUNNING (无)\n',
            );
            output.write(
              queue.queuedExecutions.length === 0
                ? 'QUEUED (无)\n'
                : `${queue.queuedExecutions
                    .map(
                      (item) =>
                        `QUEUED ${item.executionId}${item.sourceInboxItemId ? ` source=${item.sourceInboxItemId}` : ''}`,
                    )
                    .join('\n')}\n`,
            );
            output.write(
              queue.pendingFollowUps.length === 0
                ? 'PENDING FOLLOW_UP (无)\n'
                : `${queue.pendingFollowUps
                    .map((item) => `PENDING FOLLOW_UP ${item.inboxItemId}`)
                    .join('\n')}\n`,
            );
            output.write(
              queue.claimedFollowUps.length === 0
                ? 'CLAIMED FOLLOW_UP (无)\n'
                : `${queue.claimedFollowUps
                    .map(
                      (item) =>
                        `CLAIMED FOLLOW_UP ${item.inboxItemId}${item.leaseExpiresAt ? ` leaseExpiresAt=${item.leaseExpiresAt}` : ''}`,
                    )
                    .join('\n')}\n`,
            );
            if (queue.transitioningItems.length > 0) {
              output.write(
                `${queue.transitioningItems
                  .map(
                    (item) =>
                      `TRANSITIONING ${item.inboxItemId} execution=${item.executionId} status=${item.executionStatus}`,
                  )
                  .join('\n')}\n`,
              );
            }
            if ((queue.steers?.length ?? 0) > 0) {
              output.write(
                `${queue
                  .steers!.map(
                    (item) =>
                      `${item.status} STEER ${item.inboxItemId} target=${item.targetExecutionId}` +
                      `${item.outcome ? ` outcome=${item.outcome}` : ''}` +
                      `${item.derivedFollowUpInboxItemId ? ` followUp=${item.derivedFollowUpInboxItemId}` : ''}`,
                  )
                  .join('\n')}\n`,
              );
            }
          } catch {
            error.write('无法查询当前 Session 队列。\n');
          }
          continue;
        }
        if (command === '/steer' || command.startsWith('/steer ')) {
          if (!hasSteer(application.service)) {
            error.write('当前应用不支持 Steer。\n');
            continue;
          }
          const match = /^\/steer\s+(\S+)\s+([\s\S]+)$/u.exec(command);
          if (!match) {
            error.write('用法：/steer <executionId> <instruction>。\n');
            continue;
          }
          try {
            const receipt = await application.service.submitSteer(
              state.sessionId,
              match[1]!,
              match[2]!,
            );
            output.write(
              receipt.status === 'REROUTED'
                ? `STEER ${receipt.inboxItemId} 已可靠转为 Follow-up ${receipt.derivedFollowUpInboxItemId}。\n`
                : `STEER ${receipt.inboxItemId} 已入队，等待目标 Execution 的下一个 Step 边界。\n`,
            );
          } catch {
            error.write(
              'Steer 提交失败：请确认目标属于当前 Session、正在运行且支持 Steer。\n',
            );
          }
          continue;
        }
        if (command === '/cancel' || command.startsWith('/cancel ')) {
          if (!hasQueueControl(application.service)) {
            error.write('当前应用不支持队列取消。\n');
            continue;
          }
          const parts = command.split(/\s+/u);
          const target = parts[1];
          const targetId = parts[2];
          if (
            parts.length !== 3 ||
            (target !== 'inbox' && target !== 'execution') ||
            !targetId
          ) {
            error.write(
              '用法：/cancel inbox <inboxItemId> 或 /cancel execution <executionId>。\n',
            );
            continue;
          }
          try {
            const result =
              target === 'inbox'
                ? await application.service.cancelInboxItem(
                    state.sessionId,
                    targetId,
                  )
                : await application.service.cancelExecution(
                    state.sessionId,
                    targetId,
                  );
            renderCancellation(output, targetId, result);
          } catch {
            error.write('取消操作失败。\n');
          }
          continue;
        }
        if (command === '/model') {
          const current = application.service.getSessionModel(state.sessionId);
          output.write(
            `${application.service
              .listModels()
              .map(
                (model) => `${model.id === current ? '* ' : '  '}${model.id}`,
              )
              .join('\n')}\n`,
          );
          continue;
        }
        if (command.startsWith('/model ')) {
          const modelId = command.slice('/model '.length).trim();
          try {
            await application.service.setSessionModel(state.sessionId, modelId);
            output.write(`[当前模型：${modelId}]\n`);
          } catch {
            error.write('模型未注册或标识无效，当前 Session 模型未改变。\n');
          }
          continue;
        }
        if (command === '/tools') {
          output.write(
            state.allowedNames === undefined
              ? '[工具] 使用全部已注册工具（下一次 /new 生效）\n'
              : `[工具] allowedNames=${state.allowedNames.join(',')}\n`,
          );
          continue;
        }
        if (command.startsWith('/tools ')) {
          const raw = command.slice('/tools '.length).trim();
          if (raw === '*' || raw === 'all') {
            state.allowedNames = undefined;
            output.write('[工具] 已清除限制；/new 后使用全部已注册工具。\n');
          } else {
            state.allowedNames = raw
              .split(',')
              .map((name) => name.trim())
              .filter(Boolean);
            output.write(
              `[工具] 下次 /new 将使用：${state.allowedNames.join(', ')}\n`,
            );
          }
          continue;
        }
        if (command === '/workspace' || command.startsWith('/workspace ')) {
          await handleWorkspace(
            application.service,
            state,
            command,
            output,
            error,
          );
          continue;
        }
        if (command === '/mcp' || command.startsWith('/mcp ')) {
          await handleMcp(application.service, command, output, error);
          continue;
        }
        if (command === '/skills' || command.startsWith('/skills ')) {
          await handleSkills(
            application.service,
            state.sessionId,
            command,
            output,
            error,
            ask,
          );
          continue;
        }
        if (command.startsWith('/skill ')) {
          const match = /^\/skill\s+(\S+)\s+([\s\S]+)$/.exec(command);
          if (!match) {
            error.write('用法：/skill <registrationId> <message>\n');
            continue;
          }
          try {
            await executeTurn(match[2]!, match[1]!);
          } catch (cause) {
            reportFailure(cause, error);
            exitCode = 1;
          }
          continue;
        }
        if (command.startsWith('/')) {
          error.write(
            '未知交互命令。可使用 /sessions、/session、/executions、/recover、/recovery、/steer、/queue、/cancel、/model、/workspace、/mcp、/skills、/skill、/tools、/new 或 /exit。\n',
          );
          continue;
        }
        const line = await assembleUserInput(rawLine, source, {
          coalescePaste: terminal,
        });
        if (!line.trim()) continue;
        try {
          await executeTurn(line);
        } catch (cause) {
          reportFailure(cause, error);
          exitCode = 1;
        } finally {
          active = undefined;
        }
      }
    }
  } catch (cause) {
    reportFailure(cause, error);
    exitCode = 1;
  } finally {
    lines?.off('SIGINT', interrupt);
    lines?.close();
    if (listening) signals.off('SIGINT', interrupt);
    if (application) {
      try {
        await application.dispose();
      } catch {
        error.write('应用资源清理失败。\n');
        exitCode = 1;
      }
    }
  }
  return exitCode;
}
