import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { stableStringify } from '../persistence/durable-fs.ts';
import { parseSkillMarkdown } from './parser.ts';
import type {
  SkillGeneration,
  SkillGenerationFile,
  SkillGenerationLimits,
  SkillGenerationManifest,
} from './types.ts';

export const DEFAULT_SKILL_GENERATION_LIMITS: SkillGenerationLimits =
  Object.freeze({
    maxFiles: 1024,
    maxDepth: 16,
    maxFileBytes: 16 * 1024 * 1024,
    maxTotalBytes: 64 * 1024 * 1024,
  });

export type SkillGenerationErrorCode =
  | 'invalid_source'
  | 'capacity_exceeded'
  | 'source_changed'
  | 'io_failed'
  | 'integrity_failed'
  | 'not_found';

export class SkillGenerationError extends Error {
  readonly code: SkillGenerationErrorCode;
  constructor(code: SkillGenerationErrorCode) {
    super(
      {
        invalid_source: 'Skill source contains invalid or unsafe content.',
        capacity_exceeded: 'Skill source exceeds configured generation limits.',
        source_changed: 'Skill source changed while the snapshot was created.',
        io_failed: 'Skill generation storage failed.',
        integrity_failed: 'Skill generation integrity verification failed.',
        not_found: 'Skill generation was not found.',
      }[code],
    );
    this.name = 'SkillGenerationError';
    this.code = code;
  }
}

interface SourceFile extends SkillGenerationFile {
  readonly absolute: string;
  readonly bytes: Uint8Array;
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

function resolveLimits(
  value: Partial<SkillGenerationLimits> | undefined,
): SkillGenerationLimits {
  return Object.freeze({
    maxFiles: positive(
      value?.maxFiles ?? DEFAULT_SKILL_GENERATION_LIMITS.maxFiles,
      'maxFiles',
    ),
    maxDepth: positive(
      value?.maxDepth ?? DEFAULT_SKILL_GENERATION_LIMITS.maxDepth,
      'maxDepth',
    ),
    maxFileBytes: positive(
      value?.maxFileBytes ?? DEFAULT_SKILL_GENERATION_LIMITS.maxFileBytes,
      'maxFileBytes',
    ),
    maxTotalBytes: positive(
      value?.maxTotalBytes ?? DEFAULT_SKILL_GENERATION_LIMITS.maxTotalBytes,
      'maxTotalBytes',
    ),
  });
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function mediaType(relative: string): string {
  const extension = path.extname(relative).toLowerCase();
  if (
    [
      '.md',
      '.txt',
      '.py',
      '.js',
      '.ts',
      '.sh',
      '.json',
      '.yaml',
      '.yml',
    ].includes(extension)
  ) {
    return extension === '.json'
      ? 'application/json'
      : 'text/plain;charset=utf-8';
  }
  if (extension === '.png') return 'image/png';
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

function safeRelative(value: string): boolean {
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

async function readStableFile(
  absolute: string,
  maxBytes: number,
  expected?: { readonly dev: number; readonly ino: number },
): Promise<{ bytes: Uint8Array; size: number }> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.size > maxBytes ||
      (expected !== undefined &&
        (before.dev !== expected.dev || before.ino !== expected.ino))
    ) {
      throw new SkillGenerationError(
        before.size > maxBytes ? 'capacity_exceeded' : 'invalid_source',
      );
    }
    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    if (
      offset !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      throw new SkillGenerationError('source_changed');
    }
    return { bytes: new Uint8Array(buffer), size: buffer.length };
  } catch (error) {
    if (error instanceof SkillGenerationError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new SkillGenerationError('invalid_source');
    }
    throw new SkillGenerationError('io_failed');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function collect(
  sourcePath: string,
  limits: SkillGenerationLimits,
): Promise<readonly SourceFile[]> {
  const root = path.resolve(sourcePath);
  const rootBefore = await fs.lstat(root).catch(() => undefined);
  if (!rootBefore?.isDirectory() || rootBefore.isSymbolicLink()) {
    throw new SkillGenerationError('invalid_source');
  }
  const files: SourceFile[] = [];
  const folded = new Set<string>();
  let total = 0;
  const walk = async (
    absolute: string,
    relative: string,
    depth: number,
  ): Promise<void> => {
    if (depth > limits.maxDepth)
      throw new SkillGenerationError('capacity_exceeded');
    const entries = await fs.readdir(absolute, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        entry.name.length === 0 ||
        entry.name === '.' ||
        entry.name === '..' ||
        entry.name.includes('/') ||
        entry.name.includes('\\') ||
        entry.name.includes('\0')
      ) {
        throw new SkillGenerationError('invalid_source');
      }
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (!safeRelative(childRelative))
        throw new SkillGenerationError('invalid_source');
      const key = childRelative.normalize('NFC').toLocaleLowerCase('en-US');
      if (folded.has(key)) throw new SkillGenerationError('invalid_source');
      folded.add(key);
      const child = path.join(absolute, entry.name);
      const stat = await fs.lstat(child);
      if (stat.isSymbolicLink())
        throw new SkillGenerationError('invalid_source');
      if (stat.isDirectory()) {
        await walk(child, childRelative, depth + 1);
        continue;
      }
      if (!stat.isFile()) throw new SkillGenerationError('invalid_source');
      if (files.length >= limits.maxFiles) {
        throw new SkillGenerationError('capacity_exceeded');
      }
      const { bytes, size } = await readStableFile(
        child,
        limits.maxFileBytes,
        stat,
      );
      total += size;
      if (total > limits.maxTotalBytes) {
        throw new SkillGenerationError('capacity_exceeded');
      }
      files.push({
        path: childRelative,
        absolute: child,
        size,
        sha256: hash(bytes),
        mediaType: mediaType(childRelative),
        bytes,
      });
    }
  };
  await walk(root, '', 0);
  const rootAfter = await fs.lstat(root).catch(() => undefined);
  if (
    !rootAfter?.isDirectory() ||
    rootAfter.isSymbolicLink() ||
    rootBefore.dev !== rootAfter.dev ||
    rootBefore.ino !== rootAfter.ino
  ) {
    throw new SkillGenerationError('source_changed');
  }
  if (!files.some((file) => file.path === 'SKILL.md')) {
    throw new SkillGenerationError('invalid_source');
  }
  return Object.freeze(files.sort((a, b) => a.path.localeCompare(b.path)));
}

function buildManifest(
  files: readonly SourceFile[],
  expectedDirectoryName: string,
): SkillGenerationManifest {
  const skillFile = files.find((file) => file.path === 'SKILL.md')!;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(skillFile.bytes);
  } catch {
    throw new SkillGenerationError('invalid_source');
  }
  const parsed = parseSkillMarkdown(content, { expectedDirectoryName });
  if (!parsed.valid || !parsed.skill)
    throw new SkillGenerationError('invalid_source');
  const publicFiles = files.map(
    ({ path: filePath, size, sha256, mediaType: type }) =>
      Object.freeze({ path: filePath, size, sha256, mediaType: type }),
  );
  const digest = hash(
    Buffer.from(
      stableStringify({
        schemaVersion: 1,
        skill: parsed.skill.manifest,
        files: publicFiles,
      }),
      'utf8',
    ),
  );
  return Object.freeze({
    schemaVersion: 1,
    generationId: `sha256:${digest}`,
    digest,
    skill: parsed.skill.manifest,
    files: Object.freeze(publicFiles),
  });
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r').catch(() => undefined);
  try {
    await handle?.sync();
  } catch {
    // Directory fsync is not available on every platform.
  } finally {
    await handle?.close().catch(() => {});
  }
}

export class SkillGenerationStore {
  readonly root: string;
  private readonly temporaryRoot: string;
  private readonly limits: SkillGenerationLimits;
  private readonly leases = new Map<string, number>();

  constructor(root: string, limits?: Partial<SkillGenerationLimits>) {
    if (typeof root !== 'string' || root.length === 0) {
      throw new TypeError('Skill generation root is required.');
    }
    this.root = path.resolve(root);
    this.temporaryRoot = path.join(this.root, '.tmp');
    this.limits = resolveLimits(limits);
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.temporaryRoot, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700).catch(() => {});
  }

  async inspectSource(sourcePath: string): Promise<SkillGenerationManifest> {
    return buildManifest(
      await collect(sourcePath, this.limits),
      path.basename(path.resolve(sourcePath)),
    );
  }

  async publish(sourcePath: string): Promise<SkillGeneration> {
    await this.initialize();
    const files = await collect(sourcePath, this.limits);
    const manifest = buildManifest(
      files,
      path.basename(path.resolve(sourcePath)),
    );
    const target = path.join(this.root, manifest.digest);
    try {
      const existing = await this.get(manifest.generationId);
      return existing;
    } catch (error) {
      if (
        !(error instanceof SkillGenerationError) ||
        error.code !== 'not_found'
      )
        throw error;
    }
    const temporary = path.join(this.temporaryRoot, randomUUID());
    try {
      await fs.mkdir(temporary, { mode: 0o700 });
      for (const file of files) {
        const destination = path.join(temporary, ...file.path.split('/'));
        await fs.mkdir(path.dirname(destination), {
          recursive: true,
          mode: 0o700,
        });
        const handle = await fs.open(destination, 'wx', 0o600);
        try {
          await handle.writeFile(file.bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      const manifestFile = path.join(temporary, 'manifest.json');
      const handle = await fs.open(manifestFile, 'wx', 0o600);
      try {
        await handle.writeFile(`${stableStringify(manifest)}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirectory(temporary);
      try {
        await fs.rename(temporary, target);
      } catch (error) {
        if (
          !['EEXIST', 'ENOTEMPTY'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        ) {
          throw error;
        }
      }
      await syncDirectory(this.root);
      return await this.get(manifest.generationId);
    } catch (error) {
      if (error instanceof SkillGenerationError) throw error;
      throw new SkillGenerationError('io_failed');
    } finally {
      await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }

  async get(generationId: string): Promise<SkillGeneration> {
    const digest = generationId.startsWith('sha256:')
      ? generationId.slice(7)
      : '';
    if (!/^[a-f0-9]{64}$/.test(digest))
      throw new SkillGenerationError('not_found');
    const root = path.join(this.root, digest);
    let manifest: SkillGenerationManifest;
    try {
      const bytes = await fs.readFile(path.join(root, 'manifest.json'));
      manifest = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ) as SkillGenerationManifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new SkillGenerationError('not_found');
      }
      throw new SkillGenerationError('integrity_failed');
    }
    if (
      manifest.schemaVersion !== 1 ||
      manifest.generationId !== generationId ||
      manifest.digest !== digest ||
      !Array.isArray(manifest.files)
    ) {
      throw new SkillGenerationError('integrity_failed');
    }
    const canonical = hash(
      Buffer.from(
        stableStringify({
          schemaVersion: 1,
          skill: manifest.skill,
          files: manifest.files,
        }),
        'utf8',
      ),
    );
    if (canonical !== digest)
      throw new SkillGenerationError('integrity_failed');
    const folded = new Set<string>();
    for (const file of manifest.files) {
      if (
        !file ||
        typeof file.path !== 'string' ||
        !safeRelative(file.path) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        typeof file.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        typeof file.mediaType !== 'string' ||
        file.mediaType.length === 0
      ) {
        throw new SkillGenerationError('integrity_failed');
      }
      const key = file.path.normalize('NFC').toLocaleLowerCase('en-US');
      if (folded.has(key)) throw new SkillGenerationError('integrity_failed');
      folded.add(key);
      const bytes = await this.readFileUnchecked(root, file);
      if (bytes.byteLength !== file.size || hash(bytes) !== file.sha256) {
        throw new SkillGenerationError('integrity_failed');
      }
    }
    return Object.freeze({
      generationId,
      digest,
      manifest: structuredClone(manifest),
    });
  }

  async readFile(
    generationId: string,
    relativePath: string,
  ): Promise<Uint8Array> {
    const generation = await this.get(generationId);
    const file = generation.manifest.files.find(
      (item) => item.path === relativePath,
    );
    if (!file || !safeRelative(relativePath))
      throw new SkillGenerationError('not_found');
    return this.readFileUnchecked(
      path.join(this.root, generation.digest),
      file,
    );
  }

  acquire(generationId: string): { release(): void } {
    this.leases.set(generationId, (this.leases.get(generationId) ?? 0) + 1);
    let released = false;
    return Object.freeze({
      release: () => {
        if (released) return;
        released = true;
        const count = (this.leases.get(generationId) ?? 1) - 1;
        if (count <= 0) this.leases.delete(generationId);
        else this.leases.set(generationId, count);
      },
    });
  }

  activeLeaseCount(generationId: string): number {
    return this.leases.get(generationId) ?? 0;
  }

  private async readFileUnchecked(
    root: string,
    file: SkillGenerationFile,
  ): Promise<Uint8Array> {
    try {
      const absolute = path.join(root, ...file.path.split('/'));
      const relative = path.relative(root, absolute);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new SkillGenerationError('integrity_failed');
      }
      const result = await readStableFile(absolute, this.limits.maxFileBytes);
      return result.bytes;
    } catch (error) {
      if (error instanceof SkillGenerationError) {
        throw error.code === 'capacity_exceeded'
          ? new SkillGenerationError('integrity_failed')
          : error;
      }
      throw new SkillGenerationError('integrity_failed');
    }
  }
}
