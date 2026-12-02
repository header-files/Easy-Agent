import {
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/client/stdio';
import type { McpEnvironmentReference, McpServerConfig } from './config.ts';
import { McpConnectionError } from './errors.ts';
import { createBoundedMcpFetch } from './bounded-http-fetch.ts';

export interface McpTransportHandle {
  readonly transport: Transport;
  readonly processId: () => number | undefined;
  close(): Promise<void>;
}

function resolveReference(
  reference: McpEnvironmentReference,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const value = Object.hasOwn(environment, reference.name)
    ? environment[reference.name]
    : undefined;
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
    throw new McpConnectionError('credential_unavailable');
  }
  return `${reference.prefix ?? ''}${value}`;
}

function resolveMap(
  references: Readonly<Record<string, McpEnvironmentReference>>,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(references).map(([name, reference]) => [
      name,
      resolveReference(reference, environment),
    ]),
  );
}

export function createMcpTransport(
  config: McpServerConfig,
  environment: Readonly<Record<string, string | undefined>>,
): McpTransportHandle {
  if (config.transport === 'stdio') {
    const transport = new StdioClientTransport({
      command: config.command,
      args: [...config.args],
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      env: {
        ...getDefaultEnvironment(),
        ...resolveMap(config.env, environment),
      },
      stderr: 'ignore',
      maxBufferSize: config.maxBufferSize,
    });
    return {
      transport,
      processId: () => transport.pid ?? undefined,
      close: () => transport.close(),
    };
  }

  const headers = new Headers(resolveMap(config.headers, environment));
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    fetch: createBoundedMcpFetch(
      config.maxResponseBytes ?? 64 * 1024 * 1024,
      globalThis.fetch,
      () => {
        // Closing also rejects pending SDK requests when a long-lived SSE stream
        // is cut before its JSON-RPC response arrives. Never reconnect/replay here.
        void transport.close().catch(() => {});
      },
    ),
    requestInit: { headers },
    redirectPolicy: 'same-origin',
    onInsufficientScope: 'throw',
    maxStepUpRetries: 0,
    // Server-level reconnect policy belongs to the Phase 2.5.2 Client Manager.
    reconnectionOptions: {
      maxReconnectionDelay: 30_000,
      initialReconnectionDelay: 1_000,
      reconnectionDelayGrowFactor: 1.5,
      maxRetries: 0,
    },
  });
  return {
    transport,
    processId: () => undefined,
    close: () => transport.close(),
  };
}
