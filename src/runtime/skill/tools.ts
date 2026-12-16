import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolHandlerOutput } from '../../harness/contracts/tool/index.ts';
import type { ArtifactStore } from '../artifact/index.ts';
import type {
  PersistenceBridge,
  WorkspaceRecordDraft,
} from '../persistence/index.ts';
import type {
  DefaultToolRegistration,
  ToolResultCommitContext,
  ToolResultCommitHook,
} from '../tool/default-tool-registry.ts';
import { writeFileBytesExclusive } from '../tool/builtins/safe-fs.ts';
import type {
  WorkspaceAccessCoordinator,
  WorkspaceManager,
} from '../workspace/index.ts';
import type { SkillExecutionRuntime } from './execution-runtime.ts';
import { SkillGenerationError } from './generation-store.ts';
import type { SkillRegistry } from './registry.ts';

const MAX_INLINE_TEXT_BYTES = 256 * 1024;
const MAX_STAGE_FILES = 32;
const MAX_STAGE_BYTES = 32 * 1024 * 1024;

function safeResourcePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('\\') &&
    !path.posix.isAbsolute(value) &&
    value
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function textMediaType(mediaType: string): boolean {
  return mediaType.startsWith('text/') || mediaType === 'application/json';
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

async function ensureDirectoryChain(
  root: string,
  relative: string,
): Promise<void> {
  let current = root;
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('Staging directory is unsafe.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fs.mkdir(current, { mode: 0o700 });
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('Staging directory is unsafe.', { cause: error });
      }
    }
  }
}

interface StageActivity {
  readonly activityId: string;
  readonly workspaceId: string;
}

class StageCommitHook implements ToolResultCommitHook {
  private readonly activities = new Map<string, StageActivity>();
  private readonly coordinator: WorkspaceAccessCoordinator;
  private readonly persistence: PersistenceBridge;
  constructor(
    coordinator: WorkspaceAccessCoordinator,
    persistence: PersistenceBridge,
  ) {
    this.coordinator = coordinator;
    this.persistence = persistence;
  }

  key(
    context: Pick<ToolResultCommitContext, 'executionId' | 'toolCallId'>,
  ): string {
    return `${context.executionId ?? ''}\0${context.toolCallId}`;
  }

  begin(
    context: Pick<ToolResultCommitContext, 'executionId' | 'toolCallId'>,
    activity: StageActivity,
  ): void {
    this.coordinator.beginSkillStage(activity.workspaceId, activity.activityId);
    this.activities.set(this.key(context), activity);
  }

  workspaceRecords(
    context: ToolResultCommitContext,
  ): readonly WorkspaceRecordDraft[] {
    const activity = this.activities.get(this.key(context));
    return activity === undefined
      ? []
      : [
          {
            type: 'workspace/skill_stage_settled',
            payload: {
              workspaceId: activity.workspaceId,
              activityId: activity.activityId,
            },
          },
        ];
  }

  committed(context: ToolResultCommitContext): void {
    const activity = this.activities.get(this.key(context));
    if (activity)
      this.coordinator.endSkillStage(activity.workspaceId, activity.activityId);
    this.activities.delete(this.key(context));
  }

  async commitFailed(context: ToolResultCommitContext): Promise<void> {
    await this.failClosed(context);
  }

  async abandoned(context: ToolResultCommitContext): Promise<void> {
    await this.failClosed(context);
  }

  private async failClosed(context: ToolResultCommitContext): Promise<void> {
    const activity = this.activities.get(this.key(context));
    if (!activity) return;
    this.committed(context);
    this.coordinator.markUnsafe(activity.workspaceId);
    await this.persistence
      .requireWorkspaceRecords([
        {
          type: 'workspace/unsafe',
          payload: { workspaceId: activity.workspaceId },
        },
      ])
      .catch(() => {});
  }
}

export interface SkillToolOptions {
  readonly runtime: SkillExecutionRuntime;
  readonly registry: SkillRegistry;
  readonly artifacts: ArtifactStore;
  readonly persistence: PersistenceBridge;
  readonly workspaces: WorkspaceManager;
  readonly coordinator: WorkspaceAccessCoordinator;
}

export function createSkillTools(
  options: SkillToolOptions,
): readonly DefaultToolRegistration[] {
  const stageCommit = new StageCommitHook(
    options.coordinator,
    options.persistence,
  );

  const activate: DefaultToolRegistration = {
    spec: {
      name: 'activate_skill',
      description:
        'Activate one selected local Agent Skill for this execution using its exact id.',
      parameters: {
        type: 'object',
        properties: { skillId: { type: 'string', minLength: 1 } },
        required: ['skillId'],
        additionalProperties: false,
      },
    },
    handler: (args, context) => {
      if (!context.executionId)
        throw new Error('Execution identity is required.');
      return options.runtime.prepareModelActivation(
        context.executionId,
        context.toolCallId,
        String(args.skillId),
      );
    },
    runtimeMeta: { approval: 'never', workspaceAccess: 'none' },
    resultCommit: options.runtime.activationCommitHook,
  };

  const read: DefaultToolRegistration = {
    spec: {
      name: 'read_skill_resource',
      description:
        'Read one manifest-listed resource from an activated, execution-bound Skill.',
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'string', minLength: 1 },
          path: { type: 'string', minLength: 1 },
        },
        required: ['skillId', 'path'],
        additionalProperties: false,
      },
    },
    handler: async (args, context): Promise<ToolHandlerOutput> => {
      if (!context.executionId)
        throw new Error('Execution identity is required.');
      const skillId = String(args.skillId);
      const resourcePath = String(args.path);
      if (!safeResourcePath(resourcePath) || resourcePath === 'SKILL.md') {
        throw new Error('Resource path is invalid.');
      }
      if (!options.runtime.isActivated(context.executionId, skillId)) {
        throw new Error('Skill must be activated before reading resources.');
      }
      const binding = options.runtime.binding(context.executionId, skillId);
      const generation = await options.registry.generations.get(
        binding.generationId,
      );
      const file = generation.manifest.files.find(
        (item) => item.path === resourcePath,
      );
      if (!file)
        throw new Error('Resource is not listed in the Skill manifest.');
      const bytes = await options.registry.generations.readFile(
        binding.generationId,
        resourcePath,
      );
      if (
        textMediaType(file.mediaType) &&
        bytes.byteLength <= MAX_INLINE_TEXT_BYTES
      ) {
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new Error('Text resource is not valid UTF-8.');
        }
        return {
          content: text,
          data: {
            content: [
              {
                type: 'embedded_resource',
                uri: `skill://${skillId}/${resourcePath}`,
                mediaType: file.mediaType,
                text,
                metadata: {
                  generationId: binding.generationId,
                  sha256: file.sha256,
                },
              },
            ],
          },
        };
      }
      const artifact = await options.artifacts.put(bytes, file.mediaType);
      return {
        content: `Skill resource stored as Artifact ${artifact.id}.`,
        data: {
          content: [
            {
              type: 'embedded_resource',
              uri: `skill://${skillId}/${resourcePath}`,
              mediaType: file.mediaType,
              artifact,
              metadata: {
                generationId: binding.generationId,
                sha256: file.sha256,
              },
            },
          ],
        },
      };
    },
    runtimeMeta: { approval: 'never', workspaceAccess: 'none' },
  };

  const stage: DefaultToolRegistration = {
    spec: {
      name: 'prepare_skill_script',
      description:
        'Copy one activated Skill script and listed resources into an execution-specific workspace directory. This does not run it.',
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'string', minLength: 1 },
          scriptPath: { type: 'string', minLength: 1 },
          includePaths: {
            type: 'array',
            maxItems: MAX_STAGE_FILES - 1,
            items: { type: 'string', minLength: 1 },
          },
        },
        required: ['skillId', 'scriptPath'],
        additionalProperties: false,
      },
    },
    handler: async (args, context) => {
      if (!context.executionId || !context.workspaceId) {
        throw new Error('Execution and Workspace identities are required.');
      }
      const skillId = String(args.skillId);
      const scriptPath = String(args.scriptPath);
      const includes = Array.isArray(args.includePaths)
        ? args.includePaths.map(String)
        : [];
      const paths = [scriptPath, ...includes];
      if (
        !scriptPath.startsWith('scripts/') ||
        new Set(paths).size !== paths.length ||
        paths.some((item) => !safeResourcePath(item))
      ) {
        throw new Error('Staging paths are invalid.');
      }
      if (!options.runtime.isActivated(context.executionId, skillId)) {
        throw new Error('Skill must be activated before staging scripts.');
      }
      const workspace = options.workspaces.get(context.workspaceId);
      if (!workspace) throw new Error('Workspace was not found.');
      const binding = options.runtime.binding(context.executionId, skillId);
      const generation = await options.registry.generations.get(
        binding.generationId,
      );
      const entries = paths.map((item) => {
        const entry = generation.manifest.files.find(
          (file) => file.path === item,
        );
        if (!entry)
          throw new Error('Staging path is not listed in the Skill manifest.');
        return entry;
      });
      if (entries.reduce((sum, item) => sum + item.size, 0) > MAX_STAGE_BYTES) {
        throw new Error('Staging content exceeds the configured capacity.');
      }
      const activityId = randomUUID();
      // Register before the durable intent I/O so timeout/abort cannot race an
      // untracked staging activity. A pre-commit failure is conservatively
      // UNSAFE; recovery remains the explicit authority for clearing it.
      stageCommit.begin(context, {
        activityId,
        workspaceId: context.workspaceId,
      });
      context.signal.throwIfAborted();
      await options.persistence.requireWorkspaceRecords([
        {
          type: 'workspace/skill_stage_intent',
          payload: {
            workspaceId: context.workspaceId,
            activityId,
            executionId: context.executionId,
            registrationId: skillId,
            generationId: binding.generationId,
          },
        },
      ]);
      context.signal.throwIfAborted();
      const executionDirectory = digest(context.executionId);
      const relativeRoot = `.easy-agent/runs/${executionDirectory}/skills/${digest(skillId)}`;
      const absoluteRoot = path.join(
        workspace.rootPath,
        ...relativeRoot.split('/'),
      );
      const parentRoot = path.dirname(absoluteRoot);
      const temporaryRoot = path.join(
        parentRoot,
        `.stage-${digest(skillId)}-${randomUUID()}`,
      );
      let temporaryCreated = false;
      let publishedRoot = false;
      try {
        await ensureDirectoryChain(
          workspace.rootPath,
          `.easy-agent/runs/${executionDirectory}/skills`,
        );
        try {
          await fs.lstat(absoluteRoot);
          throw new Error('Skill staging destination already exists.');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await fs.mkdir(temporaryRoot, { mode: 0o700 });
        temporaryCreated = true;
        for (const entry of entries) {
          context.signal.throwIfAborted();
          const destination = path.join(
            temporaryRoot,
            ...entry.path.split('/'),
          );
          await ensureDirectoryChain(
            temporaryRoot,
            entry.path.split('/').slice(0, -1).join('/'),
          );
          const bytes = await options.registry.generations.readFile(
            binding.generationId,
            entry.path,
          );
          context.signal.throwIfAborted();
          await writeFileBytesExclusive(destination, bytes, workspace.rootPath);
          if (
            createHash('sha256').update(bytes).digest('hex') !== entry.sha256
          ) {
            throw new SkillGenerationError('integrity_failed');
          }
        }
        context.signal.throwIfAborted();
        await fs.rename(temporaryRoot, absoluteRoot);
        temporaryCreated = false;
        publishedRoot = true;
        const published = await fs.lstat(absoluteRoot);
        if (!published.isDirectory() || published.isSymbolicLink()) {
          throw new Error('Published Skill staging directory is unsafe.');
        }
        context.signal.throwIfAborted();
      } catch (error) {
        let cleanupUncertain = publishedRoot;
        if (temporaryCreated) {
          try {
            await fs.rm(temporaryRoot, { recursive: true, force: true });
          } catch {
            cleanupUncertain = true;
          }
        }
        if (cleanupUncertain) {
          options.coordinator.markUnsafe(context.workspaceId);
          await options.persistence
            .requireWorkspaceRecords([
              {
                type: 'workspace/unsafe',
                payload: { workspaceId: context.workspaceId },
              },
            ])
            .catch(() => {});
        }
        throw error;
      }
      const stagedScript = `${relativeRoot}/${scriptPath}`;
      return {
        content: JSON.stringify({
          staged: true,
          executed: false,
          path: stagedScript,
          generationId: binding.generationId,
          sha256: entries[0]!.sha256,
        }),
      };
    },
    runtimeMeta: { approval: 'always', workspaceAccess: 'write' },
    resultCommit: stageCommit,
  };

  return Object.freeze([activate, read, stage]);
}
