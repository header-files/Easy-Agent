import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { PersistenceBridge } from '../persistence/index.ts';
import { isDurableCommittedFailure } from '../persistence/index.ts';
import { SkillGenerationError } from './generation-store.ts';
import type { SkillGenerationStore } from './generation-store.ts';
import type {
  DiscoveredSkill,
  SkillBinding,
  SkillBindingLease,
  SkillRegistration,
  SkillSourceState,
} from './types.ts';
import type { SkillRecordDraft } from '../persistence/index.ts';

export type SkillRegistryErrorCode =
  | 'not_found'
  | 'conflict'
  | 'invalid_candidate'
  | 'trust_digest_mismatch'
  | 'disabled'
  | 'untrusted'
  | 'scope_mismatch'
  | 'source_missing'
  | 'generation_unavailable'
  | 'persistence_failed';

export class SkillRegistryError extends Error {
  readonly code: SkillRegistryErrorCode;
  constructor(code: SkillRegistryErrorCode) {
    super(
      {
        not_found: 'Skill registration was not found.',
        conflict: 'Skill registration conflicts with existing state.',
        invalid_candidate: 'Discovered Skill is not valid for registration.',
        trust_digest_mismatch:
          'Confirmed Skill digest does not match the candidate generation.',
        disabled: 'Skill registration is disabled.',
        untrusted: 'Skill generation is not trusted.',
        scope_mismatch:
          'Skill registration is outside the Session workspace scope.',
        source_missing: 'Skill source is unavailable for a new Execution.',
        generation_unavailable: 'Skill generation is missing or corrupt.',
        persistence_failed: 'Skill registry transaction failed.',
      }[code],
    );
    this.name = 'SkillRegistryError';
    this.code = code;
  }
}

function copyRegistration(value: SkillRegistration): SkillRegistration {
  return Object.freeze(structuredClone(value));
}

export class SkillRegistry {
  private readonly persistence: PersistenceBridge;
  readonly generations: SkillGenerationStore;
  private tail: Promise<void> = Promise.resolve();
  private projectionBlocked = false;

  constructor(
    persistence: PersistenceBridge,
    generations: SkillGenerationStore,
  ) {
    this.persistence = persistence;
    this.generations = generations;
  }

  list(): readonly SkillRegistration[] {
    this.assertProjectionReady();
    return Object.freeze(
      [...this.persistence.projections.skills.values()]
        .filter((item) => !item.removed)
        .sort((a, b) => a.registrationId.localeCompare(b.registrationId))
        .map(copyRegistration),
    );
  }

  get(registrationId: string): SkillRegistration | undefined {
    this.assertProjectionReady();
    const value = this.persistence.projections.skills.get(registrationId);
    return value === undefined || value.removed
      ? undefined
      : copyRegistration(value);
  }

  async verifyPublishedGenerations(): Promise<void> {
    for (const item of this.list()) {
      try {
        const generation = await this.generations.get(item.generationId);
        if (generation.digest !== item.manifestDigest) throw new Error();
      } catch {
        throw new SkillRegistryError('generation_unavailable');
      }
    }
  }

  async register(
    candidate: DiscoveredSkill,
    confirmedDigest: string,
  ): Promise<SkillRegistration> {
    return this.serial(async () => {
      if (
        !candidate.skill ||
        candidate.diagnostics.some((item) => item.severity === 'error')
      ) {
        throw new SkillRegistryError('invalid_candidate');
      }
      if (
        this.list().some(
          (item) =>
            item.scope === candidate.scope &&
            item.workspaceId === candidate.workspaceId &&
            item.sourcePath === candidate.sourcePath,
        )
      ) {
        throw new SkillRegistryError('conflict');
      }
      const publish = async (): Promise<SkillRegistration> => {
        const generation = await this.generations.publish(candidate.sourcePath);
        if (generation.digest !== confirmedDigest) {
          throw new SkillRegistryError('trust_digest_mismatch');
        }
        const registrationId = randomUUID();
        const payload = {
          registrationId,
          scope: candidate.scope,
          ...(candidate.workspaceId === undefined
            ? {}
            : { workspaceId: candidate.workspaceId }),
          sourcePath: candidate.sourcePath,
          manifest: generation.manifest.skill,
          generationId: generation.generationId,
          manifestDigest: generation.digest,
        };
        await this.commit([
          { type: 'skill/registered', payload },
          {
            type: 'skill/generation_trusted',
            payload: {
              registrationId,
              generationId: generation.generationId,
              manifestDigest: generation.digest,
            },
          },
          { type: 'skill/enabled', payload: { registrationId } },
        ]);
        return this.required(registrationId);
      };
      if (candidate.workspaceId !== undefined) {
        const workspace = this.persistence.projections.workspaces.get(
          candidate.workspaceId,
        );
        if (!workspace || workspace.removed) {
          throw new SkillRegistryError('scope_mismatch');
        }
        return this.persistence.lifecycle.withShared(
          candidate.workspaceId,
          publish,
        );
      }
      return publish();
    });
  }

  async refresh(
    registrationId: string,
    confirmedDigest: string,
  ): Promise<SkillRegistration> {
    return this.serial(async () => {
      const current = this.required(registrationId);
      const generation = await this.generations.publish(current.sourcePath);
      if (generation.digest !== confirmedDigest) {
        throw new SkillRegistryError('trust_digest_mismatch');
      }
      await this.commit([
        {
          type: 'skill/refreshed',
          payload: {
            registrationId,
            generationId: generation.generationId,
            manifestDigest: generation.digest,
            manifest: generation.manifest.skill,
          },
        },
        {
          type: 'skill/generation_trusted',
          payload: {
            registrationId,
            generationId: generation.generationId,
            manifestDigest: generation.digest,
          },
        },
      ]);
      return this.required(registrationId);
    });
  }

  enable(registrationId: string): Promise<SkillRegistration> {
    return this.change(registrationId, true);
  }

  disable(registrationId: string): Promise<SkillRegistration> {
    return this.change(registrationId, false);
  }

  async remove(registrationId: string): Promise<void> {
    await this.serial(async () => {
      this.required(registrationId);
      await this.commit([
        { type: 'skill/removed', payload: { registrationId } },
      ]);
    });
  }

  async sourceState(registrationId: string): Promise<SkillSourceState> {
    await this.ensureProjectionReady();
    const current = this.required(registrationId);
    try {
      const stat = await fs.lstat(current.sourcePath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return 'SOURCE_INVALID';
      const manifest = await this.generations.inspectSource(current.sourcePath);
      return manifest.digest === current.manifestDigest
        ? 'READY'
        : 'SOURCE_MODIFIED';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return 'SOURCE_MISSING';
      if (error instanceof SkillGenerationError) {
        return error.code === 'io_failed' ? 'SOURCE_MISSING' : 'SOURCE_INVALID';
      }
      return 'SOURCE_INVALID';
    }
  }

  async acquireBindings(
    registrationIds: readonly string[],
    workspaceId: string | undefined,
  ): Promise<SkillBindingLease> {
    return this.serial(async () => {
      const ids = [...new Set(registrationIds)];
      if (ids.length !== registrationIds.length) {
        throw new SkillRegistryError('conflict');
      }
      const bindings: SkillBinding[] = [];
      const resources: Array<{ release(): void }> = [];
      try {
        for (const id of ids) {
          const item = this.required(id);
          if (!item.enabled) throw new SkillRegistryError('disabled');
          if (!item.trusted) throw new SkillRegistryError('untrusted');
          if (item.scope === 'workspace' && item.workspaceId !== workspaceId) {
            throw new SkillRegistryError('scope_mismatch');
          }
          const sourceState = await this.sourceState(id);
          if (
            sourceState === 'SOURCE_MISSING' ||
            sourceState === 'SOURCE_INVALID'
          ) {
            throw new SkillRegistryError('source_missing');
          }
          let generation;
          try {
            generation = await this.generations.get(item.generationId);
          } catch {
            throw new SkillRegistryError('generation_unavailable');
          }
          if (generation.digest !== item.manifestDigest) {
            throw new SkillRegistryError('generation_unavailable');
          }
          resources.push(this.generations.acquire(item.generationId));
          bindings.push(
            Object.freeze({
              registrationId: item.registrationId,
              generationId: item.generationId,
              manifestDigest: item.manifestDigest,
              name: item.manifest.name,
              description: item.manifest.description,
            }),
          );
        }
      } catch (error) {
        resources.reverse().forEach((resource) => resource.release());
        throw error;
      }
      let released = false;
      return Object.freeze({
        bindings: Object.freeze(bindings),
        release: () => {
          if (released) return;
          released = true;
          resources.reverse().forEach((resource) => resource.release());
        },
      });
    });
  }

  /** Freeze all Registry reads/bindings until durable projections replay. */
  async recoverCommittedProjection(): Promise<void> {
    this.projectionBlocked = true;
    await this.ensureProjectionReady();
  }

  private required(registrationId: string): SkillRegistration {
    const item = this.get(registrationId);
    if (!item) throw new SkillRegistryError('not_found');
    return item;
  }

  private change(
    registrationId: string,
    enabled: boolean,
  ): Promise<SkillRegistration> {
    return this.serial(async () => {
      const current = this.required(registrationId);
      if (enabled && !current.trusted)
        throw new SkillRegistryError('untrusted');
      await this.commit([
        {
          type: enabled ? 'skill/enabled' : 'skill/disabled',
          payload: { registrationId },
        },
      ]);
      return this.required(registrationId);
    });
  }

  private async commit(records: readonly SkillRecordDraft[]): Promise<void> {
    try {
      await this.persistence.requireSkillRecords(records);
    } catch (error) {
      if (!isDurableCommittedFailure(error)) {
        throw new SkillRegistryError('persistence_failed');
      }
      await this.recoverCommittedProjection();
    }
  }

  private assertProjectionReady(): void {
    if (this.projectionBlocked) {
      throw new SkillRegistryError('persistence_failed');
    }
  }

  private async ensureProjectionReady(): Promise<void> {
    if (!this.projectionBlocked) return;
    try {
      await this.persistence.refreshProjections();
      this.projectionBlocked = false;
    } catch {
      throw new SkillRegistryError('persistence_failed');
    }
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const guarded = async () => {
      await this.ensureProjectionReady();
      return work();
    };
    const run = this.tail.then(guarded, guarded);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
