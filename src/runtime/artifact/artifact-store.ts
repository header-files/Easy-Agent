import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { ArtifactReference } from '../../harness/contracts/artifact/index.ts';

export type ArtifactStoreErrorCode =
  | 'invalid_input'
  | 'capacity_exceeded'
  | 'io_failed'
  | 'integrity_failed'
  | 'not_found';

export class ArtifactStoreError extends Error {
  readonly code: ArtifactStoreErrorCode;

  constructor(code: ArtifactStoreErrorCode) {
    const messages: Record<ArtifactStoreErrorCode, string> = {
      invalid_input: 'Artifact input is invalid.',
      capacity_exceeded: 'Artifact exceeds the configured capacity.',
      io_failed: 'Artifact storage failed.',
      integrity_failed: 'Artifact integrity verification failed.',
      not_found: 'Artifact was not found.',
    };
    super(messages[code]);
    this.name = 'ArtifactStoreError';
    this.code = code;
  }
}

export interface ArtifactStoreOptions {
  readonly maxArtifactBytes?: number;
}

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const MEDIA_TYPE = /^[\x21-\x7e]{1,255}$/;

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer.`);
  }
  return value;
}

function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await fs.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some platforms do not support directory fsync.
  }
}

/** Content-addressed immutable blobs. Publication is temp+fsync+atomic link. */
export class ArtifactStore {
  readonly root: string;
  private readonly temporaryRoot: string;
  private readonly maxArtifactBytes: number;

  constructor(root: string, options: ArtifactStoreOptions = {}) {
    if (typeof root !== 'string' || root.length === 0) {
      throw new TypeError('Artifact root is required.');
    }
    this.root = path.resolve(root);
    this.temporaryRoot = path.join(this.root, '.tmp');
    this.maxArtifactBytes = positiveInteger(
      options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
      'maxArtifactBytes',
    );
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.temporaryRoot, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700).catch(() => {});
    await fs.chmod(this.temporaryRoot, 0o700).catch(() => {});
  }

  async put(input: Uint8Array, mediaType: string): Promise<ArtifactReference> {
    if (!(input instanceof Uint8Array) || !MEDIA_TYPE.test(mediaType)) {
      throw new ArtifactStoreError('invalid_input');
    }
    if (input.byteLength > this.maxArtifactBytes) {
      throw new ArtifactStoreError('capacity_exceeded');
    }
    await this.initialize();
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const sha256 = hashOf(bytes);
    const target = this.pathForHash(sha256);
    const reference: ArtifactReference = Object.freeze({
      id: `sha256:${sha256}`,
      sha256,
      size: bytes.byteLength,
      mediaType,
    });
    try {
      await this.verify(reference);
      return reference;
    } catch (error) {
      if (
        !(error instanceof ArtifactStoreError) ||
        error.code !== 'not_found'
      ) {
        throw error;
      }
    }

    const temporary = path.join(this.temporaryRoot, `${randomUUID()}.tmp`);
    let handle: FileHandle | undefined;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await fs.link(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await fs.chmod(target, 0o600).catch(() => {});
      await syncDirectory(this.root);
      await this.verify(reference);
      return reference;
    } catch (error) {
      if (error instanceof ArtifactStoreError) throw error;
      throw new ArtifactStoreError('io_failed');
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
  }

  async read(reference: ArtifactReference): Promise<Uint8Array> {
    this.assertReference(reference);
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(this.pathForHash(reference.sha256));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ArtifactStoreError('not_found');
      }
      throw new ArtifactStoreError('io_failed');
    }
    if (
      bytes.byteLength !== reference.size ||
      hashOf(bytes) !== reference.sha256
    ) {
      throw new ArtifactStoreError('integrity_failed');
    }
    return new Uint8Array(bytes);
  }

  async verify(reference: ArtifactReference): Promise<void> {
    await this.read(reference);
  }

  async listOrphans(
    referencedArtifactIds: Iterable<string>,
  ): Promise<readonly ArtifactReference[]> {
    await this.initialize();
    const referenced = new Set(referencedArtifactIds);
    let entries: string[];
    try {
      entries = await fs.readdir(this.root);
    } catch {
      throw new ArtifactStoreError('io_failed');
    }
    const orphans: ArtifactReference[] = [];
    for (const entry of entries.sort()) {
      const match = /^([a-f0-9]{64})\.blob$/.exec(entry);
      if (!match) continue;
      const sha256 = match[1]!;
      const id = `sha256:${sha256}`;
      if (referenced.has(id)) continue;
      let stat;
      try {
        stat = await fs.stat(path.join(this.root, entry));
      } catch {
        throw new ArtifactStoreError('io_failed');
      }
      orphans.push(
        Object.freeze({
          id,
          sha256,
          size: Number(stat.size),
          mediaType: 'application/octet-stream',
        }),
      );
    }
    return Object.freeze(orphans);
  }

  private assertReference(reference: ArtifactReference): void {
    if (
      typeof reference !== 'object' ||
      reference === null ||
      reference.id !== `sha256:${reference.sha256}` ||
      !HASH.test(reference.sha256) ||
      !Number.isSafeInteger(reference.size) ||
      reference.size < 0 ||
      !MEDIA_TYPE.test(reference.mediaType)
    ) {
      throw new ArtifactStoreError('invalid_input');
    }
  }

  private pathForHash(sha256: string): string {
    if (!HASH.test(sha256)) throw new ArtifactStoreError('invalid_input');
    return path.join(this.root, `${sha256}.blob`);
  }
}
