import { createHash } from 'node:crypto';
import { stableStringify } from '../persistence/durable-fs.ts';

export function hashArgs(args: Record<string, unknown>) {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

/** Retain only a consistency check in recovery facts, never a second raw copy. */
export function matchesArguments(json: unknown, hash: unknown) {
  if (typeof json !== 'string') return false;
  try {
    const args = JSON.parse(json) as Record<string, unknown>;
    return (
      !!args &&
      typeof args === 'object' &&
      !Array.isArray(args) &&
      hashArgs(args) === hash
    );
  } catch {
    return false;
  }
}
