import { createHash, randomUUID } from 'node:crypto';
import { createLogger, type Logger } from '../logging/index.ts';
import {
  assertMcpServerId,
  type McpConfig,
  type McpServerConfig,
} from './config.ts';
import {
  mapMcpConnectionError,
  McpConnectionError,
  type McpConnectionErrorCode,
} from './errors.ts';
import {
  connectMcpServer,
  type ConnectMcpServerOptions,
  type McpConnection,
} from './sdk-adapter.ts';
import {
  normalizeMcpToolDefinitions,
  type McpToolDefinition,
} from './tool-definition.ts';
import type { McpToolCallInput, McpToolCallResult } from './tool-call.ts';

export type McpServerConnectionState =
  'CONNECTING' | 'CONNECTED' | 'UNAVAILABLE' | 'RECONNECTING' | 'CLOSED';

export interface McpSafeErrorSnapshot {
  readonly code: McpConnectionErrorCode;
  readonly status?: number;
  readonly sdkCode?: string;
}

export interface McpServerSnapshot {
  readonly serverId: string;
  readonly transport: McpServerConfig['transport'];
  readonly protocolMode: McpServerConfig['protocol']['mode'];
  readonly state: McpServerConnectionState;
  readonly negotiatedProtocolVersion?: string;
  readonly protocolEra?: McpConnection['protocolEra'];
  readonly lastError?: McpSafeErrorSnapshot;
  readonly reconnectAttempt: number;
  readonly nextReconnectAt?: number;
  /** Last fully validated definitions, retained for diagnostics only. */
  readonly lastKnownTools: readonly McpToolDefinition[];
  readonly currentGenerationId?: string;
  readonly drainingGenerationCount: number;
}

export interface McpServerToolDirectory {
  readonly serverId: string;
  readonly protocolEra: McpConnection['protocolEra'];
  readonly negotiatedProtocolVersion: string;
  readonly generationId: string;
  readonly toolRevisions: Readonly<Record<string, string>>;
  readonly tools: readonly McpToolDefinition[];
}

export interface McpToolDirectorySnapshot {
  readonly revision: number;
  readonly servers: Readonly<Record<string, McpServerToolDirectory>>;
}

export interface McpClientManagerOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
  readonly maxConcurrentConnections?: number;
  readonly maxReconnectAttempts?: number;
  readonly reconnectInitialDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly reconnectMultiplier?: number;
  readonly reconnectJitterRatio?: number;
  readonly maxListPages?: number;
  readonly maxToolsPerServer?: number;
  readonly maxSchemaBytes?: number;
  readonly maxDefinitionBytes?: number;
  readonly random?: () => number;
  readonly now?: () => number;
  readonly connector?: McpServerConnector;
  readonly generationDrainTimeoutMs?: number;
  readonly generationIdFactory?: () => string;
  /** Optional non-MCP resource reference held until a Generation fully closes. */
  readonly generationResourceFactory?: McpGenerationResourceFactory;
}

export interface McpGenerationResourceLease {
  release(): void | Promise<void>;
}

export type McpGenerationResourceFactory = (
  serverId: string,
  config: McpServerConfig,
) =>
  | McpGenerationResourceLease
  | undefined
  | Promise<McpGenerationResourceLease | undefined>;

export interface McpGenerationLease {
  readonly generationId: string;
  release(): Promise<void>;
}

export type McpDirectoryPublisher = (
  directory: McpToolDirectorySnapshot,
) => void;

export type McpServerConnector = (
  serverId: string,
  config: McpServerConfig,
  options: ConnectMcpServerOptions,
) => Promise<McpConnection>;

interface MutableServer {
  readonly serverId: string;
  config: McpServerConfig;
  state: McpServerConnectionState;
  connection: McpConnection | undefined;
  unsubscribeTools: (() => void) | undefined;
  unsubscribeUnavailable: (() => void) | undefined;
  lastKnownTools: readonly McpToolDefinition[];
  lastError: McpConnectionError | undefined;
  reconnectAttempt: number;
  nextReconnectAt: number | undefined;
  retryTimer: NodeJS.Timeout | undefined;
  attemptAbort: AbortController | undefined;
  inFlight: Promise<void> | undefined;
  refresh: Promise<boolean> | undefined;
  refreshRequested: boolean;
  epoch: number;
  generationId: string | undefined;
}

interface McpGeneration {
  readonly generationId: string;
  readonly serverId: string;
  readonly connection: McpConnection;
  state: 'PUBLISHED' | 'DRAINING' | 'CLOSED' | 'CLOSE_FAILED';
  references: number;
  closePromise: Promise<boolean> | undefined;
  readonly resourceLease: McpGenerationResourceLease | undefined;
}

const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 4;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_RECONNECT_MULTIPLIER = 2;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;
const DEFAULT_MAX_LIST_PAGES = 64;
const DEFAULT_MAX_TOOLS = 1_024;
const DEFAULT_MAX_SCHEMA_BYTES = 256 * 1024;
const DEFAULT_GENERATION_DRAIN_TIMEOUT_MS = 30_000;

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer.`);
  }
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer.`);
  }
  return value;
}

function safeLogger(logger: Logger | undefined): Logger | undefined {
  try {
    return logger === undefined
      ? createLogger({ module: 'runtime.mcp.client-manager' })
      : logger.child('runtime.mcp.client-manager');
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
    // Diagnostics cannot alter lifecycle outcomes.
  }
}

function safeError(error: McpConnectionError): McpSafeErrorSnapshot {
  return Object.freeze({
    code: error.code,
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.sdkCode === undefined ? {} : { sdkCode: error.sdkCode }),
  });
}

function isRetryable(error: McpConnectionError): boolean {
  return [
    'connection_timeout',
    'connection_closed',
    'tool_discovery_failed',
    'transport_failed',
  ].includes(error.code);
}

class ConcurrencyGate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await operation();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

function freezeDirectoryServer(
  server: McpServerToolDirectory,
): McpServerToolDirectory {
  return Object.freeze(server);
}

function toolRevision(tool: McpToolDefinition): string {
  return createHash('sha256')
    .update(JSON.stringify(tool))
    .digest('hex')
    .slice(0, 24);
}

export class McpClientManager {
  private readonly servers = new Map<string, MutableServer>();
  private readonly generations = new Map<string, McpGeneration>();
  private readonly connector: McpServerConnector;
  private readonly environment: Readonly<Record<string, string | undefined>>;
  private readonly logger: Logger | undefined;
  private readonly gate: ConcurrencyGate;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectInitialDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectMultiplier: number;
  private readonly reconnectJitterRatio: number;
  private readonly maxListPages: number;
  private readonly maxTools: number;
  private readonly maxSchemaBytes: number;
  private readonly maxDefinitionBytes: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly generationDrainTimeoutMs: number;
  private readonly generationIdFactory: () => string;
  private readonly generationResourceFactory:
    McpGenerationResourceFactory | undefined;
  private directoryPublisher: McpDirectoryPublisher | undefined;
  private directory: McpToolDirectorySnapshot = Object.freeze({
    revision: 0,
    servers: Object.freeze({}),
  });
  private started = false;
  private startPromise: Promise<void> | undefined;
  private closed = false;
  private closing = false;
  private cleanupFailed = false;
  private closePromise: Promise<void> | undefined;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(config: McpConfig, options: McpClientManagerOptions = {}) {
    this.connector = options.connector ?? connectMcpServer;
    this.environment = options.environment ?? process.env;
    this.logger = safeLogger(options.logger);
    const concurrency = positiveInteger(
      options.maxConcurrentConnections ?? DEFAULT_MAX_CONCURRENT_CONNECTIONS,
      'maxConcurrentConnections',
    );
    this.gate = new ConcurrencyGate(concurrency);
    this.maxReconnectAttempts = nonNegativeInteger(
      options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
      'maxReconnectAttempts',
    );
    this.reconnectInitialDelayMs = positiveInteger(
      options.reconnectInitialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS,
      'reconnectInitialDelayMs',
    );
    this.reconnectMaxDelayMs = positiveInteger(
      options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS,
      'reconnectMaxDelayMs',
    );
    this.reconnectMultiplier =
      options.reconnectMultiplier ?? DEFAULT_RECONNECT_MULTIPLIER;
    if (
      !Number.isFinite(this.reconnectMultiplier) ||
      this.reconnectMultiplier < 1
    ) {
      throw new TypeError('reconnectMultiplier must be at least 1.');
    }
    this.reconnectJitterRatio =
      options.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO;
    if (
      !Number.isFinite(this.reconnectJitterRatio) ||
      this.reconnectJitterRatio < 0 ||
      this.reconnectJitterRatio > 1
    ) {
      throw new TypeError('reconnectJitterRatio must be between 0 and 1.');
    }
    this.maxListPages = positiveInteger(
      options.maxListPages ?? DEFAULT_MAX_LIST_PAGES,
      'maxListPages',
    );
    this.maxTools = positiveInteger(
      options.maxToolsPerServer ?? DEFAULT_MAX_TOOLS,
      'maxToolsPerServer',
    );
    this.maxSchemaBytes = positiveInteger(
      options.maxSchemaBytes ?? DEFAULT_MAX_SCHEMA_BYTES,
      'maxSchemaBytes',
    );
    this.maxDefinitionBytes = positiveInteger(
      options.maxDefinitionBytes ?? 2 * this.maxSchemaBytes + 64 * 1024,
      'maxDefinitionBytes',
    );
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.generationDrainTimeoutMs = positiveInteger(
      options.generationDrainTimeoutMs ?? DEFAULT_GENERATION_DRAIN_TIMEOUT_MS,
      'generationDrainTimeoutMs',
    );
    this.generationIdFactory = options.generationIdFactory ?? randomUUID;
    this.generationResourceFactory = options.generationResourceFactory;

    for (const [serverId, serverConfig] of Object.entries(config.servers)) {
      this.servers.set(serverId, {
        serverId,
        config: serverConfig,
        state: serverConfig.enabled ? 'CONNECTING' : 'CLOSED',
        connection: undefined,
        unsubscribeTools: undefined,
        unsubscribeUnavailable: undefined,
        lastKnownTools: Object.freeze([]),
        lastError: undefined,
        reconnectAttempt: 0,
        nextReconnectAt: undefined,
        retryTimer: undefined,
        attemptAbort: undefined,
        inFlight: undefined,
        refresh: undefined,
        refreshRequested: false,
        epoch: 0,
        generationId: undefined,
      });
    }
  }

  start(): Promise<void> {
    if (this.startPromise !== undefined) return this.startPromise;
    this.startPromise = this.mutate(() => this.startOnce());
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    if (this.closed || this.closing)
      throw new Error('MCP client manager is closed.');
    this.started = true;
    await Promise.all(
      [...this.servers.values()]
        .filter((server) => server.config.enabled)
        .map((server) => this.beginAttempt(server, false)),
    );
  }

  getDirectory(): McpToolDirectorySnapshot {
    return this.directory;
  }

  /** One atomic publication sink; used by the MCP-to-ToolRegistry adapter. */
  setDirectoryPublisher(publisher: McpDirectoryPublisher): () => void {
    if (this.directoryPublisher !== undefined) {
      throw new Error('MCP directory publisher is already attached.');
    }
    publisher(this.directory);
    this.directoryPublisher = publisher;
    return () => {
      if (this.directoryPublisher === publisher)
        this.directoryPublisher = undefined;
    };
  }

  /** Executes exactly once on the current connection; it never reconnects or retries a call. */
  async callTool(
    serverId: string,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult> {
    const server = this.servers.get(serverId);
    if (
      this.closed ||
      server === undefined ||
      server.state !== 'CONNECTED' ||
      server.connection === undefined
    ) {
      throw new McpConnectionError('connection_closed');
    }
    return server.connection.callTool(input);
  }

  async callGenerationTool(
    generationId: string,
    input: McpToolCallInput,
  ): Promise<McpToolCallResult> {
    const generation = this.generations.get(generationId);
    if (
      generation === undefined ||
      (generation.state !== 'PUBLISHED' && generation.state !== 'DRAINING')
    ) {
      throw new McpConnectionError('tool_unavailable');
    }
    // Once the request is handed to the connection, preserve disconnect as an
    // outcome-unknown failure. Only the preflight generation check above may
    // report tool_unavailable.
    return generation.connection.callTool(input);
  }

  acquireGeneration(generationId: string): McpGenerationLease {
    const generation = this.generations.get(generationId);
    if (generation === undefined || generation.state !== 'PUBLISHED') {
      throw new McpConnectionError('tool_unavailable');
    }
    generation.references += 1;
    let released = false;
    return Object.freeze({
      generationId,
      release: async () => {
        if (released) return;
        released = true;
        generation.references -= 1;
        if (generation.references === 0 && generation.state === 'DRAINING') {
          const closed = await this.closeGeneration(generation);
          if (!closed) throw new McpConnectionError('cleanup_failed');
        }
      },
    });
  }

  getServer(serverId: string): McpServerSnapshot | undefined {
    const server = this.servers.get(serverId);
    return server === undefined ? undefined : this.snapshot(server);
  }

  listServers(): readonly McpServerSnapshot[] {
    return Object.freeze(
      [...this.servers.values()].map((server) => this.snapshot(server)),
    );
  }

  async refreshTools(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (
      server === undefined ||
      server.state !== 'CONNECTED' ||
      server.connection === undefined ||
      this.closed
    ) {
      return false;
    }
    if (server.refresh !== undefined) {
      server.refreshRequested = true;
      return server.refresh;
    }
    const connection = server.connection;
    const epoch = server.epoch;
    server.refresh = this.refreshUntilSettled(
      server,
      connection,
      epoch,
    ).finally(() => {
      server.refresh = undefined;
    });
    return server.refresh;
  }

  async reconnect(serverId: string): Promise<boolean> {
    return this.mutate(() => this.reconnectOnce(serverId));
  }

  private async reconnectOnce(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (
      server === undefined ||
      !server.config.enabled ||
      !this.started ||
      this.closed
    ) {
      return false;
    }
    this.cancelRetry(server);
    server.reconnectAttempt = 0;
    server.epoch += 1;
    server.attemptAbort?.abort();
    const previous = server.inFlight;
    if (previous !== undefined) await previous;
    const cleaned = await this.removeConnection(server, true);
    if (!cleaned) {
      this.markUnavailable(server, new McpConnectionError('cleanup_failed'));
      return false;
    }
    server.state = 'RECONNECTING';
    await this.beginAttempt(server, true);
    return this.snapshot(server).state === 'CONNECTED';
  }

  async addServer(serverId: string, config: McpServerConfig): Promise<boolean> {
    return this.mutate(() => this.addServerOnce(serverId, config));
  }

  private async addServerOnce(
    serverId: string,
    config: McpServerConfig,
  ): Promise<boolean> {
    assertMcpServerId(serverId);
    if (this.closed || this.servers.has(serverId)) return false;
    const server: MutableServer = {
      serverId,
      config,
      state: config.enabled ? 'CONNECTING' : 'CLOSED',
      connection: undefined,
      unsubscribeTools: undefined,
      unsubscribeUnavailable: undefined,
      lastKnownTools: Object.freeze([]),
      lastError: undefined,
      reconnectAttempt: 0,
      nextReconnectAt: undefined,
      retryTimer: undefined,
      attemptAbort: undefined,
      inFlight: undefined,
      refresh: undefined,
      refreshRequested: false,
      epoch: 0,
      generationId: undefined,
    };
    this.servers.set(serverId, server);
    if (this.started && config.enabled) await this.beginAttempt(server, false);
    return true;
  }

  async updateServer(
    serverId: string,
    config: McpServerConfig,
  ): Promise<boolean> {
    return this.mutate(() => this.updateServerOnce(serverId, config));
  }

  private async updateServerOnce(
    serverId: string,
    config: McpServerConfig,
  ): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (server === undefined || this.closed) return false;
    await this.stopServer(server);
    server.config = config;
    server.state = config.enabled ? 'CONNECTING' : 'CLOSED';
    server.lastError = undefined;
    server.reconnectAttempt = 0;
    if (this.started && config.enabled) await this.beginAttempt(server, false);
    return true;
  }

  async enableServer(serverId: string): Promise<boolean> {
    return this.mutate(() => this.enableServerOnce(serverId));
  }

  private async enableServerOnce(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (server === undefined || this.closed || server.config.enabled)
      return false;
    server.config = { ...server.config, enabled: true };
    server.state = 'CONNECTING';
    if (this.started) await this.beginAttempt(server, false);
    return true;
  }

  async disableServer(serverId: string): Promise<boolean> {
    return this.mutate(() => this.disableServerOnce(serverId));
  }

  private async disableServerOnce(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (server === undefined || this.closed || !server.config.enabled)
      return false;
    server.config = { ...server.config, enabled: false };
    await this.stopServer(server);
    server.state = 'CLOSED';
    return true;
  }

  async removeServer(serverId: string): Promise<boolean> {
    return this.mutate(() => this.removeServerOnce(serverId));
  }

  private async removeServerOnce(serverId: string): Promise<boolean> {
    const server = this.servers.get(serverId);
    if (server === undefined || this.closed) return false;
    await this.stopServer(server);
    this.servers.delete(serverId);
    return true;
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    this.closePromise = this.mutate(() => this.closeOnce());
    return this.closePromise;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private snapshot(server: MutableServer): McpServerSnapshot {
    const connection = server.connection;
    return Object.freeze({
      serverId: server.serverId,
      transport: server.config.transport,
      protocolMode: server.config.protocol.mode,
      state: server.state,
      ...(connection === undefined
        ? {}
        : {
            negotiatedProtocolVersion: connection.negotiatedProtocolVersion,
            protocolEra: connection.protocolEra,
          }),
      ...(server.lastError === undefined
        ? {}
        : { lastError: safeError(server.lastError) }),
      reconnectAttempt: server.reconnectAttempt,
      ...(server.nextReconnectAt === undefined
        ? {}
        : { nextReconnectAt: server.nextReconnectAt }),
      lastKnownTools: server.lastKnownTools,
      ...(server.generationId === undefined
        ? {}
        : { currentGenerationId: server.generationId }),
      drainingGenerationCount: [...this.generations.values()].filter(
        (generation) =>
          generation.serverId === server.serverId &&
          generation.state === 'DRAINING',
      ).length,
    });
  }

  private beginAttempt(
    server: MutableServer,
    reconnecting: boolean,
  ): Promise<void> {
    if (server.inFlight !== undefined) return server.inFlight;
    server.state = reconnecting ? 'RECONNECTING' : 'CONNECTING';
    const operation = this.gate
      .run(() => this.attemptConnection(server))
      .finally(() => {
        server.inFlight = undefined;
      });
    server.inFlight = operation;
    return operation;
  }

  private async attemptConnection(server: MutableServer): Promise<void> {
    if (this.closed || !server.config.enabled) return;
    const epoch = ++server.epoch;
    const controller = new AbortController();
    server.attemptAbort = controller;
    let connection: McpConnection | undefined;
    try {
      if (!(await this.removeConnection(server, false))) {
        throw new McpConnectionError('cleanup_failed');
      }
      if (this.closed || epoch !== server.epoch) return;
      connection = await this.connector(server.serverId, server.config, {
        environment: this.environment,
        ...(this.logger === undefined ? {} : { logger: this.logger }),
        signal: controller.signal,
        listMaxPages: this.maxListPages,
      });
      const connected = connection;
      const discovered = await connected.listTools();
      const tools = normalizeMcpToolDefinitions(discovered, {
        maxTools: this.maxTools,
        maxSchemaBytes: this.maxSchemaBytes,
        maxDefinitionBytes: this.maxDefinitionBytes,
      });
      if (this.closed || epoch !== server.epoch) {
        await this.closeConnection(connected, server.serverId);
        return;
      }

      let published = false;
      let unavailableDuringSetup: McpConnectionError | undefined;
      let toolsChangedDuringSetup = false;
      let toolsChangedErrorDuringSetup: McpConnectionError | undefined;
      server.connection = connected;
      const generationId = this.generationIdFactory();
      if (generationId.length === 0 || this.generations.has(generationId)) {
        throw new McpConnectionError('transport_failed');
      }
      const generation: McpGeneration = {
        generationId,
        serverId: server.serverId,
        connection: connected,
        state: 'PUBLISHED',
        references: 0,
        closePromise: undefined,
        resourceLease: await this.generationResourceFactory?.(
          server.serverId,
          server.config,
        ),
      };
      this.generations.set(generationId, generation);
      server.generationId = generationId;
      server.unsubscribeUnavailable = connected.onUnavailable((error) => {
        if (!published) {
          unavailableDuringSetup = error;
          return;
        }
        void this.connectionUnavailable(server, connected, error);
      });
      server.unsubscribeTools = connected.onToolsChanged((error) => {
        if (!published) {
          toolsChangedDuringSetup = true;
          if (error !== undefined) toolsChangedErrorDuringSetup = error;
          return;
        }
        if (error !== undefined) {
          void this.connectionUnavailable(server, connected, error);
          return;
        }
        void this.refreshTools(server.serverId);
      });
      if (unavailableDuringSetup !== undefined) throw unavailableDuringSetup;
      if (toolsChangedErrorDuringSetup !== undefined) {
        throw toolsChangedErrorDuringSetup;
      }

      server.lastKnownTools = tools;
      server.lastError = undefined;
      server.reconnectAttempt = 0;
      server.nextReconnectAt = undefined;
      server.state = 'CONNECTED';
      this.publishServer(server, connected, tools);
      published = true;
      if (toolsChangedDuringSetup) void this.refreshTools(server.serverId);
      log(this.logger, 'info', 'MCP server tools published', {
        event: 'mcp.manager.server_connected',
        serverId: server.serverId,
        transport: server.config.transport,
        protocolEra: connected.protocolEra,
        negotiatedProtocolVersion: connected.negotiatedProtocolVersion,
        toolCount: tools.length,
      });
    } catch (error) {
      let mapped = mapMcpConnectionError(error);
      if (connection !== undefined) {
        const cleaned =
          server.connection === connection
            ? await this.removeConnection(server, false)
            : await this.closeConnection(connection, server.serverId);
        if (!cleaned) mapped = new McpConnectionError('cleanup_failed');
      }
      if (this.closed || epoch !== server.epoch) return;
      this.markUnavailable(server, mapped);
      this.scheduleReconnect(server, mapped);
    } finally {
      if (server.attemptAbort === controller) server.attemptAbort = undefined;
    }
  }

  private async refreshConnected(
    server: MutableServer,
    connection: McpConnection,
    epoch: number,
  ): Promise<boolean> {
    try {
      const discovered = await connection.listTools();
      const tools = normalizeMcpToolDefinitions(discovered, {
        maxTools: this.maxTools,
        maxSchemaBytes: this.maxSchemaBytes,
        maxDefinitionBytes: this.maxDefinitionBytes,
      });
      if (
        this.closed ||
        server.connection !== connection ||
        server.state !== 'CONNECTED' ||
        server.epoch !== epoch
      ) {
        return false;
      }
      server.lastKnownTools = tools;
      this.publishServer(server, connection, tools);
      log(this.logger, 'info', 'MCP server tools refreshed', {
        event: 'mcp.manager.tools_refreshed',
        serverId: server.serverId,
        toolCount: tools.length,
      });
      return true;
    } catch (error) {
      await this.connectionUnavailable(
        server,
        connection,
        mapMcpConnectionError(error),
      );
      return false;
    }
  }

  private async refreshUntilSettled(
    server: MutableServer,
    connection: McpConnection,
    epoch: number,
  ): Promise<boolean> {
    for (;;) {
      server.refreshRequested = false;
      const refreshed = await this.refreshConnected(server, connection, epoch);
      if (
        !refreshed ||
        !server.refreshRequested ||
        this.closed ||
        server.connection !== connection ||
        server.epoch !== epoch
      ) {
        return refreshed;
      }
    }
  }

  private async connectionUnavailable(
    server: MutableServer,
    connection: McpConnection,
    error: McpConnectionError,
  ): Promise<void> {
    if (this.closed || server.connection !== connection) return;
    server.epoch += 1;
    const cleanup = this.removeConnection(server, true);
    this.markUnavailable(server, error);
    const cleaned = await cleanup;
    const finalError = cleaned
      ? error
      : new McpConnectionError('cleanup_failed');
    if (!cleaned) this.markUnavailable(server, finalError);
    this.scheduleReconnect(server, finalError);
  }

  private markUnavailable(
    server: MutableServer,
    error: McpConnectionError,
  ): void {
    server.state = 'UNAVAILABLE';
    server.lastError = error;
    this.unpublishServer(server.serverId);
    log(this.logger, 'warn', 'MCP server unavailable', {
      event: 'mcp.manager.server_unavailable',
      serverId: server.serverId,
      transport: server.config.transport,
      code: error.code,
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.sdkCode === undefined ? {} : { sdkCode: error.sdkCode }),
    });
  }

  private scheduleReconnect(
    server: MutableServer,
    error: McpConnectionError,
  ): void {
    if (
      this.closed ||
      !server.config.enabled ||
      !isRetryable(error) ||
      server.reconnectAttempt >= this.maxReconnectAttempts
    ) {
      return;
    }
    server.reconnectAttempt += 1;
    const exponent = server.reconnectAttempt - 1;
    const base = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectInitialDelayMs *
        Math.pow(this.reconnectMultiplier, exponent),
    );
    const randomValue = this.random();
    const random = Number.isFinite(randomValue)
      ? Math.min(1, Math.max(0, randomValue))
      : 0.5;
    const jitter = 1 + (random * 2 - 1) * this.reconnectJitterRatio;
    const delay = Math.max(
      1,
      Math.min(this.reconnectMaxDelayMs, Math.round(base * jitter)),
    );
    server.nextReconnectAt = this.now() + delay;
    server.retryTimer = setTimeout(() => {
      server.retryTimer = undefined;
      server.nextReconnectAt = undefined;
      if (this.closed || server.state !== 'UNAVAILABLE') return;
      void this.beginAttempt(server, true);
    }, delay);
    server.retryTimer.unref();
    log(this.logger, 'debug', 'MCP server reconnect scheduled', {
      event: 'mcp.manager.reconnect_scheduled',
      serverId: server.serverId,
      attempt: server.reconnectAttempt,
      delayMs: delay,
    });
  }

  private cancelRetry(server: MutableServer): void {
    if (server.retryTimer !== undefined) clearTimeout(server.retryTimer);
    server.retryTimer = undefined;
    server.nextReconnectAt = undefined;
  }

  private async removeConnection(
    server: MutableServer,
    unpublish: boolean,
  ): Promise<boolean> {
    server.unsubscribeTools?.();
    server.unsubscribeUnavailable?.();
    server.unsubscribeTools = undefined;
    server.unsubscribeUnavailable = undefined;
    const connection = server.connection;
    server.connection = undefined;
    if (unpublish) this.unpublishServer(server.serverId);
    const generationId = server.generationId;
    server.generationId = undefined;
    if (generationId !== undefined) {
      const generation = this.generations.get(generationId);
      if (generation !== undefined) {
        generation.state = 'DRAINING';
        if (generation.references === 0)
          return this.closeGeneration(generation);
        return true;
      }
    }
    if (connection !== undefined) {
      return this.closeConnection(connection, server.serverId);
    }
    return true;
  }

  private async closeConnection(
    connection: McpConnection,
    serverId: string,
  ): Promise<boolean> {
    try {
      await connection.close();
      return true;
    } catch (error) {
      const mapped = mapMcpConnectionError(error);
      this.cleanupFailed = true;
      log(this.logger, 'error', 'MCP server connection cleanup failed', {
        event: 'mcp.manager.cleanup_failed',
        serverId,
        code: mapped.code,
      });
      return false;
    }
  }

  private publishServer(
    server: MutableServer,
    connection: McpConnection,
    tools: readonly McpToolDefinition[],
  ): void {
    const generationId = server.generationId;
    if (generationId === undefined)
      throw new McpConnectionError('transport_failed');
    const toolRevisions = Object.freeze(
      Object.fromEntries(tools.map((tool) => [tool.name, toolRevision(tool)])),
    );
    const servers = {
      ...this.directory.servers,
      [server.serverId]: freezeDirectoryServer({
        serverId: server.serverId,
        protocolEra: connection.protocolEra,
        negotiatedProtocolVersion: connection.negotiatedProtocolVersion,
        generationId,
        toolRevisions,
        tools,
      }),
    };
    this.commitDirectory(
      Object.freeze({
        revision: this.directory.revision + 1,
        servers: Object.freeze(servers),
      }),
    );
  }

  private unpublishServer(serverId: string): void {
    if (!Object.hasOwn(this.directory.servers, serverId)) return;
    const servers = { ...this.directory.servers };
    delete servers[serverId];
    this.commitDirectory(
      Object.freeze({
        revision: this.directory.revision + 1,
        servers: Object.freeze(servers),
      }),
    );
  }

  private commitDirectory(directory: McpToolDirectorySnapshot): void {
    // Publisher validation/publication happens first. A throwing publisher
    // leaves both directory and ToolRegistry on the previous generation.
    this.directoryPublisher?.(directory);
    this.directory = directory;
  }

  private closeGeneration(generation: McpGeneration): Promise<boolean> {
    if (generation.closePromise !== undefined) return generation.closePromise;
    generation.closePromise = (async () => {
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      const closing = this.closeConnection(
        generation.connection,
        generation.serverId,
      );
      const closed = await Promise.race([
        closing,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(false);
          }, this.generationDrainTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        this.cleanupFailed = true;
        log(this.logger, 'error', 'MCP generation cleanup timed out', {
          event: 'mcp.manager.generation_cleanup_timeout',
          serverId: generation.serverId,
        });
      }
      generation.state = closed ? 'CLOSED' : 'CLOSE_FAILED';
      if (!closed) return false;
      try {
        await generation.resourceLease?.release();
      } catch {
        generation.state = 'CLOSE_FAILED';
        this.cleanupFailed = true;
        return false;
      }
      this.generations.delete(generation.generationId);
      return true;
    })();
    return generation.closePromise;
  }

  private async stopServer(server: MutableServer): Promise<void> {
    this.cancelRetry(server);
    server.epoch += 1;
    server.attemptAbort?.abort();
    const active = server.inFlight;
    if (active !== undefined) await active;
    const cleaned = await this.removeConnection(server, true);
    if (!cleaned) throw new McpConnectionError('cleanup_failed');
    server.nextReconnectAt = undefined;
  }

  private async closeOnce(): Promise<void> {
    this.closed = true;
    for (const server of this.servers.values()) {
      this.cancelRetry(server);
      server.epoch += 1;
      server.attemptAbort?.abort();
      server.state = 'CLOSED';
    }
    const active = [...this.servers.values()]
      .map((server) => server.inFlight)
      .filter((value): value is Promise<void> => value !== undefined);
    await Promise.all(active);
    const cleaned = await Promise.all(
      [...this.servers.values()].map(async (server) => {
        const result = await this.removeConnection(server, true);
        server.state = 'CLOSED';
        server.nextReconnectAt = undefined;
        return result;
      }),
    );
    const draining = [...this.generations.values()].map((generation) =>
      generation.references === 0
        ? this.closeGeneration(generation)
        : (generation.closePromise ??
          new Promise<boolean>((resolve) => {
            const poll = setInterval(() => {
              if (generation.closePromise !== undefined) {
                clearInterval(poll);
                void generation.closePromise.then(resolve);
              }
            }, 5);
            poll.unref();
          })),
    );
    let drainTimedOut = false;
    let drainFailed = false;
    if (draining.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      const completed = Promise.all(draining).then((results) => {
        drainFailed = results.some((result) => !result);
      });
      await Promise.race([
        completed,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            drainTimedOut = true;
            resolve();
          }, this.generationDrainTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    if (
      drainTimedOut ||
      drainFailed ||
      this.cleanupFailed ||
      cleaned.some((result) => !result)
    ) {
      throw new McpConnectionError('cleanup_failed');
    }
  }
}
