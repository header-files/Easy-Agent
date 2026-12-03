import {
  Client,
  type CacheableRequestOptions,
  type CallToolRequest,
  type CallToolRequestOptions,
  type CallToolResult,
  type ClientOptions,
  type ConnectOptions,
  type Implementation,
  type ListToolsRequest,
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  type Transport,
  type VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import { createLogger, type Logger } from '../logging/index.ts';
import {
  assertMcpServerId,
  type McpProtocolEra,
  type McpProtocolMode,
  type McpServerConfig,
} from './config.ts';
import { mapMcpConnectionError, McpConnectionError } from './errors.ts';
import type { McpToolDefinition } from './tool-definition.ts';
import {
  normalizeMcpToolCallResult,
  type McpToolCallInput,
  type McpToolCallResult,
} from './tool-call.ts';
import {
  createMcpTransport,
  type McpTransportHandle,
} from './transport-factory.ts';

export const MODERN_MCP_PROTOCOL_VERSION = '2026-07-28';

const CLIENT_INFO: Implementation = {
  name: 'easy-agent',
  version: '0.2.0',
};

export interface McpConnection {
  readonly serverId: string;
  readonly transport: McpServerConfig['transport'];
  readonly requestedProtocolMode: McpProtocolMode;
  readonly protocolEra: McpProtocolEra;
  readonly negotiatedProtocolVersion: string;
  readonly processId: number | undefined;
  listTools(): Promise<readonly McpToolDefinition[]>;
  callTool(input: McpToolCallInput): Promise<McpToolCallResult>;
  onToolsChanged(listener: McpToolsChangedListener): () => void;
  onUnavailable(listener: McpUnavailableListener): () => void;
  close(): Promise<void>;
}

export type McpToolsChangedListener = (
  error: McpConnectionError | undefined,
) => void;
export type McpUnavailableListener = (error: McpConnectionError) => void;

export interface ConnectMcpServerOptions {
  environment?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  signal?: AbortSignal;
  listMaxPages?: number;
}

interface McpSdkClient {
  onclose?: () => void;
  connect(transport: Transport, options?: ConnectOptions): Promise<void>;
  close(): Promise<void>;
  listTools(
    params?: ListToolsRequest['params'],
    options?: CacheableRequestOptions,
  ): Promise<ListToolsResult>;
  callTool(
    params: CallToolRequest['params'],
    options?: CallToolRequestOptions,
  ): Promise<CallToolResult>;
  getProtocolEra(): McpProtocolEra | undefined;
  getNegotiatedProtocolVersion(): string | undefined;
}

export interface McpSdkAdapterBindings {
  createClient(info: Implementation, options: ClientOptions): McpSdkClient;
  createTransport(
    config: McpServerConfig,
    environment: Readonly<Record<string, string | undefined>>,
  ): McpTransportHandle;
}

const DEFAULT_BINDINGS: McpSdkAdapterBindings = {
  createClient: (info, options) => new Client(info, options),
  createTransport: createMcpTransport,
};

export function versionNegotiation(
  mode: McpProtocolMode,
): VersionNegotiationOptions {
  switch (mode) {
    case 'legacy':
      return { mode: 'legacy' };
    case 'auto':
      return { mode: 'auto' };
    case 'modern':
      return { mode: { pin: MODERN_MCP_PROTOCOL_VERSION } };
  }
}

export function clientOptions(
  mode: McpProtocolMode,
  options: {
    listMaxPages?: number;
    onToolsChanged?: McpToolsChangedListener;
  } = {},
): ClientOptions {
  return {
    capabilities: {},
    enforceStrictCapabilities: true,
    versionNegotiation: versionNegotiation(mode),
    inputRequired: { autoFulfill: false },
    ...(options.listMaxPages === undefined
      ? {}
      : { listMaxPages: options.listMaxPages }),
    ...(options.onToolsChanged === undefined
      ? {}
      : {
          listChanged: {
            tools: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: (error: Error | null) =>
                options.onToolsChanged?.(
                  error === null ? undefined : mapMcpConnectionError(error),
                ),
            },
          },
        }),
  };
}

function safeLogger(logger: Logger | undefined): Logger | undefined {
  try {
    return logger === undefined
      ? createLogger({ module: 'runtime.mcp.connection' })
      : logger.child('runtime.mcp.connection');
  } catch {
    return undefined;
  }
}

function log(
  logger: Logger | undefined,
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  try {
    logger?.[level](message, fields);
  } catch {
    // Diagnostics cannot change connection or cleanup outcomes.
  }
}

class DefaultMcpConnection implements McpConnection {
  readonly serverId: string;
  readonly transport: McpServerConfig['transport'];
  readonly requestedProtocolMode: McpProtocolMode;
  readonly protocolEra: McpProtocolEra;
  readonly negotiatedProtocolVersion: string;
  readonly processId: number | undefined;
  private readonly client: McpSdkClient;
  private readonly transportHandle: McpTransportHandle;
  private readonly logger: Logger | undefined;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private unavailable = false;
  private toolsChangePending = false;
  private pendingToolsChangeError: McpConnectionError | undefined;
  private readonly toolsChangedListeners = new Set<McpToolsChangedListener>();
  private readonly unavailableListeners = new Set<McpUnavailableListener>();

  constructor(
    serverId: string,
    transport: McpServerConfig['transport'],
    requestedProtocolMode: McpProtocolMode,
    protocolEra: McpProtocolEra,
    negotiatedProtocolVersion: string,
    processId: number | undefined,
    client: McpSdkClient,
    transportHandle: McpTransportHandle,
    logger: Logger | undefined,
  ) {
    this.serverId = serverId;
    this.transport = transport;
    this.requestedProtocolMode = requestedProtocolMode;
    this.protocolEra = protocolEra;
    this.negotiatedProtocolVersion = negotiatedProtocolVersion;
    this.processId = processId;
    this.client = client;
    this.transportHandle = transportHandle;
    this.logger = logger;
  }

  async listTools(): Promise<readonly McpToolDefinition[]> {
    try {
      const result = await this.client.listTools(undefined, {
        cacheMode: 'bypass',
      });
      // Manager validates whole-definition capacity before creating snapshots.
      return result.tools as readonly McpToolDefinition[];
    } catch (error) {
      throw mapMcpConnectionError(error);
    }
  }

  async callTool(input: McpToolCallInput): Promise<McpToolCallResult> {
    if (this.closed || this.unavailable) {
      throw new McpConnectionError('connection_closed');
    }
    try {
      const result = await this.client.callTool(
        { name: input.name, arguments: { ...input.arguments } },
        input.signal === undefined ? undefined : { signal: input.signal },
      );
      return normalizeMcpToolCallResult(result);
    } catch (error) {
      if (
        error instanceof ProtocolError &&
        (error.code === ProtocolErrorCode.InvalidParams ||
          error.code === ProtocolErrorCode.MethodNotFound)
      ) {
        throw new McpConnectionError('tool_contract_changed');
      }
      throw mapMcpConnectionError(error);
    }
  }

  onToolsChanged(listener: McpToolsChangedListener): () => void {
    this.toolsChangedListeners.add(listener);
    if (this.toolsChangePending) {
      this.toolsChangePending = false;
      const error = this.pendingToolsChangeError;
      this.pendingToolsChangeError = undefined;
      listener(error);
    }
    return () => this.toolsChangedListeners.delete(listener);
  }

  onUnavailable(listener: McpUnavailableListener): () => void {
    this.unavailableListeners.add(listener);
    if (this.unavailable) listener(new McpConnectionError('connection_closed'));
    return () => this.unavailableListeners.delete(listener);
  }

  toolsChanged(error: McpConnectionError | undefined): void {
    if (this.closed) return;
    if (this.toolsChangedListeners.size === 0) {
      this.toolsChangePending = true;
      if (error !== undefined) this.pendingToolsChangeError = error;
      return;
    }
    for (const listener of this.toolsChangedListeners) listener(error);
  }

  connectionClosed(): void {
    if (this.closed || this.unavailable) return;
    this.unavailable = true;
    const error = new McpConnectionError('connection_closed');
    for (const listener of this.unavailableListeners) listener(error);
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.toolsChangedListeners.clear();
    this.unavailableListeners.clear();
    const failures: unknown[] = [];
    try {
      await this.client.close();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.transportHandle.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      log(this.logger, 'error', 'MCP connection cleanup failed', {
        event: 'mcp.connection.cleanup_failed',
        serverId: this.serverId,
        transport: this.transport,
      });
      throw new McpConnectionError('cleanup_failed');
    }
    log(this.logger, 'info', 'MCP connection closed', {
      event: 'mcp.connection.closed',
      serverId: this.serverId,
      transport: this.transport,
    });
  }
}

async function cleanupFailedConnection(
  client: McpSdkClient,
  transport: McpTransportHandle,
): Promise<boolean> {
  let failed = false;
  try {
    await client.close();
  } catch {
    failed = true;
  }
  try {
    await transport.close();
  } catch {
    failed = true;
  }
  return failed;
}

export async function connectMcpServerWithBindings(
  serverId: string,
  config: McpServerConfig,
  options: ConnectMcpServerOptions = {},
  bindings: McpSdkAdapterBindings = DEFAULT_BINDINGS,
): Promise<McpConnection> {
  assertMcpServerId(serverId);
  const logger = safeLogger(options.logger);
  const environment = options.environment ?? process.env;
  const mode = config.protocol.mode;
  let connection: DefaultMcpConnection | undefined;
  let closedBeforeConnection = false;
  let toolsChangedBeforeConnection = false;
  let toolsChangedBeforeConnectionError: McpConnectionError | undefined;
  let transportHandle: McpTransportHandle;
  try {
    transportHandle = bindings.createTransport(config, environment);
  } catch (error) {
    throw mapMcpConnectionError(error);
  }
  let client: McpSdkClient;
  try {
    client = bindings.createClient(
      CLIENT_INFO,
      clientOptions(mode, {
        ...(options.listMaxPages === undefined
          ? {}
          : { listMaxPages: options.listMaxPages }),
        onToolsChanged: (error) => {
          if (connection === undefined) {
            toolsChangedBeforeConnection = true;
            if (error !== undefined) toolsChangedBeforeConnectionError = error;
          } else {
            connection.toolsChanged(error);
          }
        },
      }),
    );
    client.onclose = () => {
      if (connection === undefined) {
        closedBeforeConnection = true;
      } else {
        connection.connectionClosed();
      }
    };
  } catch (error) {
    try {
      await transportHandle.close();
    } catch {
      // The stable connection error remains authoritative.
    }
    throw mapMcpConnectionError(error);
  }
  log(logger, 'debug', 'MCP connection started', {
    event: 'mcp.connection.started',
    serverId,
    transport: config.transport,
    protocolMode: mode,
  });
  try {
    await client.connect(transportHandle.transport, {
      timeout: config.connectTimeoutMs,
      maxTotalTimeout: config.connectTimeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const protocolEra = client.getProtocolEra();
    const negotiatedProtocolVersion = client.getNegotiatedProtocolVersion();
    if (protocolEra === undefined || negotiatedProtocolVersion === undefined) {
      throw new McpConnectionError('protocol_incompatible');
    }
    connection = new DefaultMcpConnection(
      serverId,
      config.transport,
      mode,
      protocolEra,
      negotiatedProtocolVersion,
      transportHandle.processId(),
      client,
      transportHandle,
      logger,
    );
    if (closedBeforeConnection) connection.connectionClosed();
    if (toolsChangedBeforeConnection) {
      connection.toolsChanged(toolsChangedBeforeConnectionError);
    }
    log(logger, 'info', 'MCP connection established', {
      event: 'mcp.connection.connected',
      serverId,
      transport: config.transport,
      protocolMode: mode,
      protocolEra,
      negotiatedProtocolVersion,
    });
    return connection;
  } catch (error) {
    const mapped = mapMcpConnectionError(error);
    const cleanupFailed = await cleanupFailedConnection(
      client,
      transportHandle,
    );
    log(logger, 'error', 'MCP connection failed', {
      event: 'mcp.connection.failed',
      serverId,
      transport: config.transport,
      protocolMode: mode,
      code: mapped.code,
      ...(mapped.status === undefined ? {} : { status: mapped.status }),
      ...(mapped.sdkCode === undefined ? {} : { sdkCode: mapped.sdkCode }),
      cleanupFailed,
    });
    throw mapped;
  }
}

export function connectMcpServer(
  serverId: string,
  config: McpServerConfig,
  options: ConnectMcpServerOptions = {},
): Promise<McpConnection> {
  return connectMcpServerWithBindings(serverId, config, options);
}
