import { PersistenceError } from '../persistence/errors.ts';
import { setOwn } from './dictionary.ts';
import type { PersistenceBridge } from '../persistence/bridge.ts';
import {
  assertMcpServerId,
  parseStoredMcpApprovalConfig,
  parseStoredMcpServerConfig,
  type McpApprovalConfig,
  type McpConfig,
  type McpServerConfig,
} from './config.ts';

export interface McpRegistryManager {
  addServer(serverId: string, config: McpServerConfig): Promise<boolean>;
  updateServer(serverId: string, config: McpServerConfig): Promise<boolean>;
  enableServer(serverId: string): Promise<boolean>;
  disableServer(serverId: string): Promise<boolean>;
  removeServer(serverId: string): Promise<boolean>;
}

export interface McpRegisteredServer {
  readonly serverId: string;
  readonly config: McpServerConfig;
  readonly approval: McpApprovalConfig;
  readonly authorizationId?: string;
}

export type McpRegistryErrorCode =
  'already_exists' | 'not_found' | 'invalid_workspace' | 'runtime_sync_failed';

export class McpRegistryError extends Error {
  readonly code: McpRegistryErrorCode;

  constructor(code: McpRegistryErrorCode) {
    super(`MCP Registry operation failed: ${code}.`);
    this.name = 'McpRegistryError';
    this.code = code;
  }
}

function workspaceId(config: McpServerConfig): string | undefined {
  return config.workspace?.id;
}

function cloneRegistration(
  serverId: string,
  config: unknown,
  approval: unknown,
  authorizationId?: string,
): McpRegisteredServer {
  assertMcpServerId(serverId);
  return Object.freeze({
    serverId,
    config: parseStoredMcpServerConfig(config),
    approval: parseStoredMcpApprovalConfig(approval),
    ...(authorizationId === undefined ? {} : { authorizationId }),
  });
}

function assertWorkspace(
  persistence: PersistenceBridge,
  id: string | undefined,
): void {
  if (id === undefined) return;
  const workspace = persistence.projections.workspaces.get(id);
  if (!workspace || workspace.removed || !workspace.rootPath) {
    throw new McpRegistryError('invalid_workspace');
  }
}

/**
 * Import startup JSON exactly once. The initialization marker is committed even
 * for an empty config so later edits cannot silently become dynamic truth.
 */
export async function initializeMcpRegistry(
  persistence: PersistenceBridge,
  initial: McpConfig,
): Promise<void> {
  if (persistence.projections.mcpRegistryInitialized) return;
  const ids = Object.values(initial.servers)
    .map(workspaceId)
    .filter((id): id is string => id !== undefined);
  await persistence.lifecycle.withSharedMany(ids, async () => {
    if (persistence.projections.mcpRegistryInitialized) return;
    for (const id of ids) assertWorkspace(persistence, id);
    await persistence.requireMcpRecords([
      {
        type: 'mcp/registry_initialized',
        payload: { approval: initial.approval },
      },
      ...Object.entries(initial.servers).map(([serverId, config]) => ({
        type: 'mcp/server_registered',
        payload: {
          serverId,
          config,
          approval: initial.approval,
        },
      })),
    ]);
  });
}

/** Strictly-persistent management surface; no operation mutates Manager first. */
export class McpRegistry {
  private readonly persistence: PersistenceBridge;
  private readonly manager: McpRegistryManager;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(persistence: PersistenceBridge, manager: McpRegistryManager) {
    this.persistence = persistence;
    this.manager = manager;
    if (!persistence.projections.mcpRegistryInitialized) {
      throw new PersistenceError('unavailable');
    }
    // Parse all durable records at the MCP boundary before management opens.
    this.list();
  }

  list(): readonly McpRegisteredServer[] {
    return Object.freeze(
      [...this.persistence.projections.mcpServers.values()]
        .filter((item) => !item.removed)
        .sort((a, b) => a.serverId.localeCompare(b.serverId))
        .map((item) =>
          cloneRegistration(
            item.serverId,
            item.config,
            item.approval,
            item.authorizationId,
          ),
        ),
    );
  }

  get(serverId: string): McpRegisteredServer | undefined {
    assertMcpServerId(serverId);
    const item = this.persistence.projections.mcpServers.get(serverId);
    return !item || item.removed
      ? undefined
      : cloneRegistration(
          item.serverId,
          item.config,
          item.approval,
          item.authorizationId,
        );
  }

  register(
    serverId: string,
    config: McpServerConfig,
    approval: McpApprovalConfig,
  ): Promise<void> {
    return this.mutate(async () => {
      assertMcpServerId(serverId);
      const registration = cloneRegistration(serverId, config, approval);
      const id = workspaceId(registration.config);
      await this.persistence.lifecycle.withSharedMany(
        id === undefined ? [] : [id],
        async () => {
          if (this.get(serverId)) throw new McpRegistryError('already_exists');
          assertWorkspace(this.persistence, id);
          await this.persistence.requireMcpRecords([
            {
              type: 'mcp/server_registered',
              payload: registration,
            },
          ]);
          if (!(await this.manager.addServer(serverId, registration.config))) {
            throw new McpRegistryError('runtime_sync_failed');
          }
        },
      );
    });
  }

  update(
    serverId: string,
    config: McpServerConfig,
    approval: McpApprovalConfig,
    reauthorizeApproval = true,
  ): Promise<void> {
    return this.mutate(async () => {
      const next = cloneRegistration(serverId, config, approval);
      const current = this.get(serverId);
      if (!current) throw new McpRegistryError('not_found');
      const ids = [
        workspaceId(current.config),
        workspaceId(next.config),
      ].filter((id): id is string => id !== undefined);
      await this.persistence.lifecycle.withSharedMany(ids, async () => {
        if (!this.get(serverId)) throw new McpRegistryError('not_found');
        assertWorkspace(this.persistence, workspaceId(next.config));
        await this.persistence.requireMcpRecords([
          {
            type: 'mcp/server_updated',
            payload: { ...next, reauthorizeApproval },
          },
        ]);
        if (!(await this.manager.updateServer(serverId, next.config))) {
          throw new McpRegistryError('runtime_sync_failed');
        }
      });
    });
  }

  enable(serverId: string): Promise<void> {
    return this.changeEnabled(serverId, true);
  }

  disable(serverId: string): Promise<void> {
    return this.changeEnabled(serverId, false);
  }

  remove(serverId: string): Promise<void> {
    return this.mutate(async () => {
      const current = this.get(serverId);
      if (!current) throw new McpRegistryError('not_found');
      const id = workspaceId(current.config);
      await this.persistence.lifecycle.withSharedMany(
        id === undefined ? [] : [id],
        async () => {
          await this.persistence.requireMcpRecords([
            { type: 'mcp/server_removed', payload: { serverId } },
          ]);
          if (!(await this.manager.removeServer(serverId))) {
            throw new McpRegistryError('runtime_sync_failed');
          }
        },
      );
    });
  }

  private changeEnabled(serverId: string, enabled: boolean): Promise<void> {
    return this.mutate(async () => {
      const current = this.get(serverId);
      if (!current) throw new McpRegistryError('not_found');
      if (current.config.enabled === enabled) return;
      const id = workspaceId(current.config);
      await this.persistence.lifecycle.withSharedMany(
        id === undefined ? [] : [id],
        async () => {
          await this.persistence.requireMcpRecords([
            {
              type: enabled ? 'mcp/server_enabled' : 'mcp/server_disabled',
              payload: { serverId },
            },
          ]);
          const changed = enabled
            ? await this.manager.enableServer(serverId)
            : await this.manager.disableServer(serverId);
          if (!changed) throw new McpRegistryError('runtime_sync_failed');
        },
      );
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export function mcpConfigFromRegistry(
  persistence: PersistenceBridge,
): McpConfig {
  const servers: Record<string, McpServerConfig> = {};
  const approval = parseStoredMcpApprovalConfig(
    persistence.projections.mcpApproval ?? {
      default: 'always',
      tools: {},
    },
  );
  for (const item of [...persistence.projections.mcpServers.values()].sort(
    (a, b) => a.serverId.localeCompare(b.serverId),
  )) {
    if (item.removed) continue;
    const restored = cloneRegistration(
      item.serverId,
      item.config,
      item.approval,
    );
    setOwn(servers, item.serverId, restored.config);
  }
  return { servers, approval };
}
