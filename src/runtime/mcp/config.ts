import { setOwn } from './dictionary.ts';
export type McpProtocolMode = 'legacy' | 'auto' | 'modern';
export type McpProtocolEra = 'legacy' | 'modern';

export interface McpProtocolConfig {
  mode: McpProtocolMode;
}

/** A credential source, never the resolved credential value. */
export interface McpEnvironmentReference {
  kind: 'environment';
  name: string;
  prefix?: 'Bearer ';
}

export type McpWorkspaceAccess = 'read' | 'write';

export interface McpWorkspaceConfig {
  id: string;
  defaultAccess: McpWorkspaceAccess;
  toolAccess: Readonly<Record<string, McpWorkspaceAccess>>;
}

export type McpApprovalPolicy = 'always' | 'never';

export interface McpApprovalConfig {
  default: McpApprovalPolicy;
  tools: Readonly<Record<string, McpApprovalPolicy>>;
}

interface McpServerConfigBase {
  enabled: boolean;
  protocol: McpProtocolConfig;
  connectTimeoutMs: number;
  workspace?: McpWorkspaceConfig;
}

export interface McpStdioServerConfig extends McpServerConfigBase {
  transport: 'stdio';
  command: string;
  args: readonly string[];
  cwd?: string;
  env: Readonly<Record<string, McpEnvironmentReference>>;
  maxBufferSize: number;
}

export interface McpStreamableHttpServerConfig extends McpServerConfigBase {
  transport: 'streamable-http';
  url: string;
  headers: Readonly<Record<string, McpEnvironmentReference>>;
  /** Decompressed HTTP body / SSE event byte limit, enforced before SDK parsing. */
  maxResponseBytes?: number;
}

export type McpServerConfig =
  McpStdioServerConfig | McpStreamableHttpServerConfig;

export interface McpConfig {
  servers: Readonly<Record<string, McpServerConfig>>;
  approval: McpApprovalConfig;
}

export interface McpConfigInput {
  servers?: Readonly<Record<string, unknown>>;
  approval?: unknown;
}

export class McpConfigurationError extends Error {
  readonly code = 'invalid_mcp_configuration';

  constructor(field: string) {
    super(`Invalid MCP configuration: ${field}.`);
    this.name = 'McpConfigurationError';
  }
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_STDIO_MAX_BUFFER_SIZE = 10 * 1024 * 1024;
const SERVER_ID = /^[A-Za-z0-9_-]{1,32}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'mcp-protocol-version',
  'mcp-session-id',
]);

function fail(field: string): never {
  throw new McpConfigurationError(field);
}

export function assertMcpServerId(serverId: string): void {
  if (!SERVER_ID.test(serverId)) fail('server ID');
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(field);
  }
  return value as Record<string, unknown>;
}

function strictRecord(
  value: unknown,
  field: string,
  keys: readonly string[],
): Record<string, unknown> {
  const result = record(value, field);
  if (Object.keys(result).some((key) => !keys.includes(key))) fail(field);
  return result;
}

function nonEmptyText(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.includes('\0')
  ) {
    fail(field);
  }
  return value;
}

function positiveInteger(
  value: unknown,
  field: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(field);
  }
  return value;
}

function protocol(
  value: unknown,
  fallback: McpProtocolMode,
): McpProtocolConfig {
  if (value === undefined) return { mode: fallback };
  const input = strictRecord(value, 'servers.protocol', ['mode']);
  const mode = input.mode ?? fallback;
  if (!['legacy', 'auto', 'modern'].includes(String(mode))) {
    fail('servers.protocol.mode');
  }
  return { mode: mode as McpProtocolMode };
}

function environmentReference(
  value: unknown,
  field: string,
  allowBearerPrefix = false,
): McpEnvironmentReference {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const normalized = strictRecord(value, field, ['kind', 'name', 'prefix']);
    if (
      normalized.kind !== 'environment' ||
      typeof normalized.name !== 'string' ||
      !ENVIRONMENT_NAME.test(normalized.name) ||
      (normalized.prefix !== undefined && normalized.prefix !== 'Bearer ') ||
      (normalized.prefix !== undefined && !allowBearerPrefix)
    ) {
      fail(field);
    }
    return {
      kind: 'environment',
      name: normalized.name,
      ...(normalized.prefix === undefined ? {} : { prefix: 'Bearer ' }),
    };
  }
  if (typeof value !== 'string') fail(field);
  const match = /^(Bearer )?\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  const prefix = match?.[1];
  const name = match?.[2];
  if (prefix !== undefined && !allowBearerPrefix) fail(field);
  if (!name || !ENVIRONMENT_NAME.test(name)) fail(field);
  return {
    kind: 'environment',
    name,
    ...(prefix === undefined ? {} : { prefix: 'Bearer ' }),
  };
}

function environmentMap(
  value: unknown,
  field: string,
  validateName: (name: string) => boolean,
  allowBearerPrefix = false,
): Record<string, McpEnvironmentReference> {
  if (value === undefined) return {};
  const input = record(value, field);
  if (Object.keys(input).length > 64) fail(field);
  const entries: Array<[string, McpEnvironmentReference]> = [];
  for (const [name, source] of Object.entries(input)) {
    if (!validateName(name)) fail(field);
    entries.push([
      name,
      environmentReference(source, field, allowBearerPrefix),
    ]);
  }
  return Object.fromEntries(entries);
}

function isLoopbackHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const hostname = url.hostname.toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

function common(
  input: Record<string, unknown>,
  defaultMode: McpProtocolMode,
): McpServerConfigBase {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    fail('servers.enabled');
  }
  return {
    enabled: input.enabled ?? true,
    protocol: protocol(input.protocol, defaultMode),
    connectTimeoutMs: positiveInteger(
      input.connectTimeoutMs,
      'servers.connectTimeoutMs',
      DEFAULT_CONNECT_TIMEOUT_MS,
    ),
    ...(input.workspace === undefined
      ? {}
      : { workspace: workspace(input.workspace) }),
  };
}

function workspace(value: unknown): McpWorkspaceConfig {
  const input = strictRecord(value, 'servers.workspace', [
    'id',
    'defaultAccess',
    'toolAccess',
  ]);
  const id = nonEmptyText(input.id, 'servers.workspace.id');
  const defaultAccess = input.defaultAccess ?? 'write';
  if (defaultAccess !== 'read' && defaultAccess !== 'write') {
    fail('servers.workspace.defaultAccess');
  }
  const toolsInput =
    input.toolAccess === undefined
      ? {}
      : record(input.toolAccess, 'servers.workspace.toolAccess');
  const toolAccess: Record<string, McpWorkspaceAccess> = {};
  for (const [name, access] of Object.entries(toolsInput)) {
    nonEmptyText(name, 'servers.workspace.toolAccess');
    if (access !== 'read' && access !== 'write') {
      fail('servers.workspace.toolAccess');
    }
    setOwn(toolAccess, name, access);
  }
  return { id, defaultAccess, toolAccess };
}

function approval(value: unknown): McpApprovalConfig {
  if (value === undefined) return { default: 'always', tools: {} };
  const input = strictRecord(value, 'approval', ['default', 'tools']);
  const defaultPolicy = input.default ?? 'always';
  if (defaultPolicy !== 'always' && defaultPolicy !== 'never') {
    fail('approval.default');
  }
  const toolsInput =
    input.tools === undefined ? {} : record(input.tools, 'approval.tools');
  const tools: Record<string, McpApprovalPolicy> = {};
  for (const [name, policy] of Object.entries(toolsInput)) {
    nonEmptyText(name, 'approval.tools');
    if (policy !== 'always' && policy !== 'never') fail('approval.tools');
    setOwn(tools, name, policy);
  }
  return { default: defaultPolicy, tools };
}

function stdioServer(value: unknown): McpStdioServerConfig {
  const input = strictRecord(value, 'servers', [
    'transport',
    'enabled',
    'protocol',
    'connectTimeoutMs',
    'command',
    'args',
    'cwd',
    'env',
    'maxBufferSize',
    'workspace',
  ]);
  if (input.transport !== 'stdio') fail('servers.transport');
  if (input.args !== undefined && !Array.isArray(input.args)) {
    fail('servers.args');
  }
  const args = (input.args ?? []).map((argument) =>
    nonEmptyText(argument, 'servers.args'),
  );
  if (args.length > 128) fail('servers.args');
  const cwd =
    input.cwd === undefined
      ? undefined
      : nonEmptyText(input.cwd, 'servers.cwd');
  return {
    ...common(input, 'legacy'),
    transport: 'stdio',
    command: nonEmptyText(input.command, 'servers.command'),
    args,
    ...(cwd === undefined ? {} : { cwd }),
    env: environmentMap(input.env, 'servers.env', (name) =>
      ENVIRONMENT_NAME.test(name),
    ),
    maxBufferSize: positiveInteger(
      input.maxBufferSize,
      'servers.maxBufferSize',
      DEFAULT_STDIO_MAX_BUFFER_SIZE,
    ),
  };
}

function httpServer(value: unknown): McpStreamableHttpServerConfig {
  const input = strictRecord(value, 'servers', [
    'transport',
    'enabled',
    'protocol',
    'connectTimeoutMs',
    'url',
    'headers',
    'maxResponseBytes',
    'workspace',
  ]);
  if (input.transport !== 'streamable-http') fail('servers.transport');
  const url = nonEmptyText(input.url, 'servers.url');
  if (!isLoopbackHttpUrl(url)) fail('servers.url');
  return {
    ...common(input, 'auto'),
    transport: 'streamable-http',
    url,
    maxResponseBytes: positiveInteger(
      input.maxResponseBytes,
      'servers.maxResponseBytes',
      64 * 1024 * 1024,
    ),
    headers: environmentMap(
      input.headers,
      'servers.headers',
      (name) =>
        HEADER_NAME.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase()),
      true,
    ),
  };
}

export function parseMcpConfig(value: unknown): McpConfig {
  const root = strictRecord(value, 'mcp', ['servers', 'approval']);
  const serversInput =
    root.servers === undefined ? {} : record(root.servers, 'servers');
  if (Object.keys(serversInput).length > 128) fail('servers');
  const serverEntries: Array<[string, McpServerConfig]> = [];
  for (const [serverId, input] of Object.entries(serversInput)) {
    assertMcpServerId(serverId);
    const candidate = record(input, 'servers');
    switch (candidate.transport) {
      case 'stdio':
        serverEntries.push([serverId, stdioServer(input)]);
        break;
      case 'streamable-http':
        serverEntries.push([serverId, httpServer(input)]);
        break;
      default:
        fail('servers.transport');
    }
  }
  return {
    servers: Object.fromEntries(serverEntries),
    approval: approval(root.approval),
  };
}

/** Validate a durable, already-normalized config without resolving credentials. */
export function parseStoredMcpServerConfig(value: unknown): McpServerConfig {
  const input = record(structuredClone(value), 'stored server');
  const transport = input.transport;
  const referenceMap = transport === 'stdio' ? input.env : input.headers;
  if (referenceMap !== undefined) {
    const entries = record(referenceMap, 'stored credentials');
    for (const [name, raw] of Object.entries(entries)) {
      const ref = strictRecord(raw, 'stored credential reference', [
        'kind',
        'name',
        'prefix',
      ]);
      if (
        ref.kind !== 'environment' ||
        typeof ref.name !== 'string' ||
        !ENVIRONMENT_NAME.test(ref.name) ||
        (ref.prefix !== undefined && ref.prefix !== 'Bearer ')
      ) {
        fail('stored credential reference');
      }
      setOwn(entries, name, `${ref.prefix ?? ''}\${${ref.name}}`);
    }
  }
  return parseMcpConfig({ servers: { stored: input } }).servers.stored!;
}

export function parseStoredMcpApprovalConfig(
  value: unknown,
): McpApprovalConfig {
  return approval(value);
}
