import { toolContract } from '../runtime/tool/tool-contract.ts';
import {
  DefaultAgentApplicationService,
  type AgentApplicationService,
  type McpManagementApplicationService,
  type SkillManagementApplicationService,
  type FollowUpApplicationService,
  type QueueControlApplicationService,
  type RecoveryApplicationService,
  type SessionTreeApplicationService,
} from '../application/index.ts';
import {
  DefaultAgentManager,
  FollowUpConsumer,
  InboxService,
} from '../agent/index.ts';
import { DefaultExecutionEngine } from '../execution/engine/index.ts';
import { DefaultAgentLoop } from '../execution/loops/index.ts';
import {
  hasFollowUpScheduler,
  type AgentManager,
} from '../harness/contracts/agent/index.ts';
import type { AgentLoop } from '../harness/contracts/agent-loop/index.ts';
import type { ExecutionEngine } from '../harness/contracts/execution/index.ts';
import type { ModelClient } from '../harness/contracts/model/index.ts';
import type { RegisteredTool } from '../harness/contracts/tool/index.ts';
import {
  DefaultContextManager,
  TextOnlyModelCapabilitiesResolver,
} from '../runtime/context/index.ts';
import { createLogger, type Logger } from '../runtime/logging/index.ts';
import {
  DefaultModelRegistry,
  ModelRouter,
  OpenAICompatibleModelClient,
  OpenAIResponsesModelClient,
} from '../runtime/model/index.ts';
import { ApprovalService } from '../runtime/approval/index.ts';
import {
  DefaultToolRegistry,
  GuardedToolExecutor,
  registerBuiltinTools,
  TerminalExecutor,
} from '../runtime/tool/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../runtime/persistence/index.ts';
import {
  initializeMcpRegistry,
  McpClientManager,
  McpRegistry,
  McpToolAdapter,
  mcpConfigFromRegistry,
  type McpConfig,
} from '../runtime/mcp/index.ts';
import {
  normalizeIdentity,
  WorkspaceAccessCoordinator,
  WorkspaceManager,
} from '../runtime/workspace/index.ts';
import {
  createSkillTools,
  SkillExecutionRuntime,
  SkillGenerationStore,
  SkillRegistry,
  type SkillDiscoveryRoot,
} from '../runtime/skill/index.ts';
import {
  resolveConfig,
  type EasyAgentConfig,
  type ProviderConfig,
  type ProviderType,
} from './config.ts';
import { manageLifecycle } from './lifecycle.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

type Awaitable<T> = T | Promise<T>;
export interface OwnedModelClient {
  client: ModelClient;
  dispose?: () => Awaitable<void>;
}
export interface ProviderFactoryConfig extends ProviderConfig {
  providerId: string;
}
export type ProviderFactory = (
  config: ProviderFactoryConfig,
  logger: Logger,
) => Awaitable<OwnedModelClient>;

export interface BootstrapOptions {
  loop?: AgentLoop;
  engine?: ExecutionEngine;
  manager?: AgentManager;
  logger?: Logger;
  /** Overrides static built-in factories by provider type; Provider IDs never select implementations. */
  providerFactories?: Partial<Record<ProviderType, ProviderFactory>>;
  /** Additional explicitly registered tools; the default add tool stays available. */
  tools?: readonly (RegisteredTool & {
    readonly approval?: 'always' | 'never';
  })[];
}
export interface EasyAgentApplication {
  readonly service: AgentApplicationService;
  dispose(): Promise<void>;
}
export class BootstrapError extends Error {
  readonly code: 'initialization_failed' | 'cleanup_failed';
  readonly stage: string;
  constructor(code: 'initialization_failed' | 'cleanup_failed', stage: string) {
    super(
      code === 'initialization_failed'
        ? `Application initialization failed (${stage}).`
        : 'Application cleanup failed.',
    );
    this.name = 'BootstrapError';
    this.code = code;
    this.stage = stage;
  }
}

const builtInFactories: Record<ProviderType, ProviderFactory> = {
  'openai-compatible': (config, logger) => ({
    client: new OpenAICompatibleModelClient({
      logger,
      baseURL: config.baseURL,
      ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    }),
  }),
  'openai-responses': (config, logger) => ({
    client: new OpenAIResponsesModelClient({
      logger,
      baseURL: config.baseURL,
      ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
    }),
  }),
};

function validClient(client: ModelClient): boolean {
  return (
    client !== null &&
    typeof client === 'object' &&
    typeof client.generate === 'function' &&
    typeof client.stream === 'function'
  );
}

/** Static provider factories create immutable startup instances; runtime mutation is unsupported. */
export async function bootstrap(
  input: EasyAgentConfig,
  options: BootstrapOptions = {},
): Promise<
  EasyAgentApplication & {
    readonly service: McpManagementApplicationService &
      SkillManagementApplicationService &
      FollowUpApplicationService &
      QueueControlApplicationService &
      RecoveryApplicationService &
      SessionTreeApplicationService;
  }
> {
  const config = resolveConfig({ fileConfig: input });
  const releases: (() => Awaitable<void>)[] = [];
  let stage = 'options';
  async function releaseAll(): Promise<boolean> {
    let failed = false;
    for (const release of releases.splice(0).reverse()) {
      try {
        await release();
      } catch {
        failed = true;
      }
    }
    return failed;
  }
  try {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    ) {
      throw new Error();
    }
    const customFactories = options.providerFactories ?? {};
    for (const factory of Object.values(customFactories)) {
      if (typeof factory !== 'function') throw new Error();
    }
    stage = 'logging';
    const secrets = Object.values(config.providers)
      .map((provider) => provider.apiKey)
      .filter((value): value is string => Boolean(value));
    const logger =
      options.logger ??
      createLogger({
        module: 'composition.bootstrap',
        level: config.logging.level,
        env: {},
        redactValues: secrets,
      });
    stage = 'providers';
    const clients = new Map<string, ModelClient>();
    for (const [providerId, provider] of Object.entries(config.providers)) {
      const factory =
        customFactories[provider.type] ?? builtInFactories[provider.type];
      const owned = await factory({ providerId, ...provider }, logger);
      if (!owned) throw new Error();
      // Capture dispose before validating the client so invalid returns still roll back.
      const release = owned.dispose;
      if (release !== undefined) {
        if (typeof release !== 'function') throw new Error();
        releases.push(() => release.call(owned));
      }
      if (!validClient(owned.client)) throw new Error();
      clients.set(providerId, owned.client);
    }
    stage = 'model-registry';
    const modelRegistry = new DefaultModelRegistry(clients, config.models);
    const router = new ModelRouter(modelRegistry);

    stage = 'persistence';
    let persistence: PersistenceBridge | undefined;
    if (config.persistence?.dataDir) {
      // Same ~/ expansion as workspace.path — bare "~" must not resolve under cwd.
      const expanded = expandUserPath(config.persistence.dataDir);
      const dataDir = path.isAbsolute(expanded)
        ? expanded
        : path.resolve(process.cwd(), expanded);
      const runtime = await openPersistenceRuntime(dataDir);
      persistence = new PersistenceBridge(runtime);
      releases.push(() => persistence!.dispose());
      // Durable-ize cold-start INTERRUPTED upgrades before any other commits
      // (e.g. default Workspace registration) refresh projections.
      await flushColdStartInterrupts(persistence);
    }

    stage = 'workspace';
    const coordinator = new WorkspaceAccessCoordinator();
    const workspaces = new WorkspaceManager({ coordinator });
    const approval = new ApprovalService(persistence);
    await approval.reconcile();
    let defaultWorkspaceId: string | undefined;

    if (persistence) {
      for (const projection of persistence.projections.workspaces.values()) {
        if (projection.removed || !projection.rootPath) continue;
        workspaces.restore({
          id: projection.workspaceId,
          name: projection.name ?? projection.workspaceId,
          rootPath: projection.rootPath,
        });
        if (projection.safety === 'UNSAFE') {
          coordinator.markUnsafe(projection.workspaceId);
        }
        if (defaultWorkspaceId === undefined) {
          defaultWorkspaceId = projection.workspaceId;
          workspaces.setDefault(projection.workspaceId);
        }
      }
    }

    if (config.workspace?.path) {
      const expandedWorkspacePath = expandUserPath(config.workspace.path);
      const workspacePath = path.isAbsolute(expandedWorkspacePath)
        ? path.normalize(expandedWorkspacePath)
        : path.resolve(process.cwd(), expandedWorkspacePath);
      const configuredIdentity = normalizeIdentity(workspacePath);
      const restoredAtConfiguredPath = workspaces
        .list()
        .find((item) => item.rootPath === configuredIdentity);
      try {
        await fs.access(workspacePath);
        const physicalPath = normalizeIdentity(
          await fs.realpath(workspacePath),
        );
        const existing = workspaces
          .list()
          .find((item) => item.rootPath === physicalPath);
        if (existing) {
          defaultWorkspaceId = existing.id;
          workspaces.setDefault(existing.id);
        } else {
          const registered = await workspaces.register(
            'default',
            workspacePath,
          );
          defaultWorkspaceId = registered.id;
          workspaces.setDefault(registered.id);
          if (persistence) {
            await persistence.requireWorkspaceRecords([
              {
                type: 'workspace/registered',
                payload: {
                  workspaceId: registered.id,
                  name: registered.name,
                  rootPath: registered.rootPath,
                },
              },
            ]);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        let restoredMissingWorkspace = restoredAtConfiguredPath;
        if (!restoredMissingWorkspace) {
          try {
            const physicalMissingPath = normalizeIdentity(
              path.join(
                await fs.realpath(path.dirname(workspacePath)),
                path.basename(workspacePath),
              ),
            );
            restoredMissingWorkspace = workspaces
              .list()
              .find((item) => item.rootPath === physicalMissingPath);
          } catch {
            // A missing parent has no additional physical identity to compare.
          }
        }
        if (restoredMissingWorkspace) {
          // Preserve the durable registration and history. A missing Workspace
          // remains unavailable to tools; Bootstrap must not create a replacement.
          defaultWorkspaceId = restoredMissingWorkspace.id;
          workspaces.setDefault(restoredMissingWorkspace.id);
        } else {
          // create() uses non-recursive mkdir; ensure parent exists for ~/… paths.
          await fs.mkdir(path.dirname(workspacePath), { recursive: true });
          const created = await workspaces.create('default', workspacePath);
          defaultWorkspaceId = created.id;
          workspaces.setDefault(created.id);
          if (persistence) {
            await persistence.requireWorkspaceRecords([
              {
                type: 'workspace/registered',
                payload: {
                  workspaceId: created.id,
                  name: created.name,
                  rootPath: created.rootPath,
                },
              },
            ]);
          }
        }
      }
    }

    stage = 'skill-registry';
    const contextManager = new DefaultContextManager();
    const modelCapabilities = new TextOnlyModelCapabilitiesResolver();
    let skillRegistry: SkillRegistry | undefined;
    let skillExecution: SkillExecutionRuntime | undefined;
    const skillDiscoveryRoots: SkillDiscoveryRoot[] = [
      {
        scope: 'global',
        rootPath: path.join(os.homedir(), '.easy-agent', 'skills'),
      },
      {
        scope: 'global',
        rootPath: path.join(os.homedir(), '.agents', 'skills'),
      },
    ];
    if (persistence) {
      const generations = new SkillGenerationStore(
        persistence.layout.skillGenerationsDir,
      );
      await generations.initialize();
      skillRegistry = new SkillRegistry(persistence, generations);
      await skillRegistry.verifyPublishedGenerations();
      skillExecution = new SkillExecutionRuntime(skillRegistry, persistence, {
        contextManager,
        modelCapabilities,
      });
    }

    stage = 'mcp-registry';
    let mcpManager: McpClientManager | undefined;
    let mcpRegistry: McpRegistry | undefined;
    let durableMcpConfig: McpConfig | undefined;
    if (config.mcp !== undefined && persistence === undefined) {
      // Formal MCP startup is strictly persistent; parsing remains available
      // without dataDir, but Bootstrap will not create an unprotected runtime.
      throw new Error('MCP requires persistence.dataDir.');
    }
    if (persistence) {
      await initializeMcpRegistry(
        persistence,
        config.mcp ?? {
          servers: {},
          approval: { default: 'always', tools: {} },
        },
      );
      stage = 'mcp-client-manager';
      durableMcpConfig = mcpConfigFromRegistry(persistence);
      const startedMcpManager = new McpClientManager(durableMcpConfig, {
        logger,
        generationResourceFactory: (_serverId, serverConfig) => {
          const workspaceId = serverConfig.workspace?.id;
          return workspaceId === undefined
            ? undefined
            : persistence!.lifecycle.acquireSharedLease(workspaceId);
        },
      });
      mcpManager = startedMcpManager;
      releases.push(() => startedMcpManager.close());
      await startedMcpManager.start();
      mcpRegistry = new McpRegistry(persistence, startedMcpManager);
    }
    const terminal = new TerminalExecutor(
      config.terminal?.shell === undefined
        ? {}
        : { shell: config.terminal.shell },
    );

    let manager = options.manager;
    let matchesTool: ((name: string, contract?: string) => boolean) | undefined;
    let mcpToolApproval:
      ((name: string) => 'always' | 'never' | undefined) | undefined;
    if (manager === undefined) {
      let loop = options.loop;
      if (loop === undefined) {
        stage = 'tools';
        const registry = new DefaultToolRegistry();
        matchesTool = (name, contract) =>
          contract === undefined
            ? registry.get(name) !== undefined
            : toolContract(registry, name) === contract;
        mcpToolApproval = (name) => registry.getMeta(name)?.approval;
        registerBuiltinTools(registry, {
          manager: workspaces,
          coordinator,
          terminal,
          ...(persistence === undefined ? {} : { persistence }),
        });
        if (skillRegistry && skillExecution && persistence) {
          registry.replaceOwned(
            skillRegistry,
            createSkillTools({
              runtime: skillExecution,
              registry: skillRegistry,
              artifacts: persistence.artifacts,
              persistence,
              workspaces,
              coordinator,
            }),
          );
        }
        if (mcpManager && durableMcpConfig && persistence) {
          const mcpTools = new McpToolAdapter(mcpManager, {
            defaultApproval: durableMcpConfig.approval.default,
            approval: durableMcpConfig.approval.tools,
            serverConfigs: durableMcpConfig.servers,
            configurationProvider: (serverId) => {
              const registration = mcpRegistry?.get(serverId);
              return registration === undefined
                ? undefined
                : {
                    config: registration.config,
                    approval: registration.approval,
                    authorizationId: registration.authorizationId,
                  };
            },
            persistence,
            coordinator,
            artifactStore: persistence.artifacts,
          });
          releases.push(mcpTools.attach(registry));
        }
        for (const { spec, handler, approval } of options.tools ?? []) {
          registry.register(spec, handler, {
            approval: approval ?? 'always',
            workspaceAccess: 'none',
          });
        }
        const executor = new GuardedToolExecutor(registry, {
          logger,
          approval,
          coordinator,
          ...(config.workspace?.approvalTimeoutMs === undefined
            ? {}
            : { approvalTimeoutMs: config.workspace.approvalTimeoutMs }),
          ...(persistence === undefined ? {} : { persistence }),
        });
        stage = 'loop';
        loop = new DefaultAgentLoop(router, registry, executor, {
          contextManager,
          modelCapabilities,
          ...(persistence === undefined ? {} : { persistence }),
          ...(skillExecution === undefined
            ? {}
            : { executionContext: skillExecution }),
        });
      }
      stage = 'engine';
      const engine = options.engine ?? new DefaultExecutionEngine({ logger });
      stage = 'agent';
      manager = new DefaultAgentManager(engine, loop, {
        logger,
        ...(persistence === undefined ? {} : { persistence }),
        ...(skillExecution === undefined
          ? {}
          : { executionPreparation: skillExecution }),
      });
      if (persistence && manager instanceof DefaultAgentManager) {
        for (const session of persistence.projections.sessions.values()) {
          if (session.removed) continue;
          const messages =
            persistence.projections.messagesBySession.get(session.sessionId) ??
            [];
          const restored = manager.restoreSession({
            projection: session,
            messages,
          });
          if (session.workspaceId) {
            // Projection integrity already checked; bind must succeed for writable mode.
            if (
              !workspaces.bindSession(session.workspaceId, restored.sessionId)
            ) {
              throw new BootstrapError('initialization_failed', 'persistence');
            }
          }
        }
        // Idempotent: early flush already wrote these when open succeeded.
        await flushColdStartInterrupts(persistence);
      }
    }
    stage = 'inbox';
    let followUp: FollowUpConsumer | undefined;
    if (persistence && hasFollowUpScheduler(manager)) {
      const inbox = new InboxService(persistence, manager, {
        ...(manager instanceof DefaultAgentManager
          ? { steerTargets: manager }
          : {}),
      });
      followUp = new FollowUpConsumer(inbox, manager, { logger });
      if (manager instanceof DefaultAgentManager) {
        manager.attachSteerController(followUp);
      }
      releases.push(() => followUp!.dispose());
      followUp.start();
    }
    stage = 'application';
    const delegate = new DefaultAgentApplicationService(manager, {
      ...(matchesTool ? { matchesTool } : {}),
      ...(mcpToolApproval === undefined ? {} : { mcpToolApproval }),
      modelCatalog: modelRegistry,
      workspaces,
      coordinator,
      approval,
      terminalShell: terminal.getShell(),
      ...(defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId }),
      ...(persistence === undefined ? {} : { persistence }),
      ...(mcpRegistry === undefined || mcpManager === undefined
        ? {}
        : { mcpRegistry, mcpManager }),
      ...(skillRegistry === undefined
        ? {}
        : { skillRegistry, skillDiscoveryRoots }),
      ...(followUp === undefined ? {} : { followUp }),
      defaultSessionOptions: {
        config: {
          model: { name: config.defaultModel },
          extensions: {
            defaultAgentLoop: {
              maxModelRetries: config.agent.maxModelRetries,
              maxToolResultTokens: config.agent.maxToolResultTokens,
              maxInputTokens: config.agent.maxInputTokens ?? 32_768,
              inputSafetyMarginTokens:
                config.agent.inputSafetyMarginTokens ?? 1_024,
            },
          },
        },
        ...(defaultWorkspaceId === undefined
          ? {}
          : { workspaceId: defaultWorkspaceId }),
      },
    });
    const lifecycle = manageLifecycle(delegate);
    let disposing: Promise<void> | undefined;
    return Object.freeze({
      service: lifecycle.service,
      dispose() {
        lifecycle.close();
        disposing ??= Promise.resolve().then(async () => {
          let failed = false;
          try {
            await lifecycle.stop();
          } catch {
            failed = true;
          }
          if (await releaseAll()) failed = true;
          if (failed) throw new BootstrapError('cleanup_failed', 'shutdown');
        });
        return disposing;
      },
    });
  } catch {
    const cleanupFailed = await releaseAll();
    const error = new BootstrapError('initialization_failed', stage);
    if (cleanupFailed) {
      Object.defineProperty(error, 'cleanupFailed', {
        value: true,
        enumerable: true,
      });
    }
    throw error;
  }
}

/** Persist cold-start INTERRUPTED upgrades as interrupted_detected (idempotent). */
async function flushColdStartInterrupts(
  persistence: PersistenceBridge,
): Promise<void> {
  const bySession = new Map<string, string[]>();
  for (const execution of persistence.projections.executions.values()) {
    if (!execution.needsInterruptPersist) continue;
    const list = bySession.get(execution.sessionId) ?? [];
    list.push(execution.executionId);
    bySession.set(execution.sessionId, list);
  }
  for (const [sessionId, ids] of bySession) {
    await persistence.requireSessionEvents(
      sessionId,
      ids.map((executionId) => ({
        type: 'execution/interrupted_detected',
        payload: { executionId },
        executionId,
      })),
    );
  }
}

/** Expand leading `~` / `~/` to the current user home; leave other paths unchanged. */
export function expandUserPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~' + path.sep)) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}
