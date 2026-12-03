import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateSkillDirectory } from './parser.ts';
import type {
  DiscoveredSkill,
  SkillDiagnostic,
  SkillDiscoveryLimits,
  SkillDiscoveryResult,
  SkillDiscoveryRoot,
  SkillParserLimits,
} from './types.ts';

export const DEFAULT_SKILL_DISCOVERY_LIMITS: SkillDiscoveryLimits =
  Object.freeze({
    maxRoots: 16,
    maxDirectoriesPerRoot: 256,
    timeoutMs: 5_000,
  });

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

function limits(
  value: Partial<SkillDiscoveryLimits> | undefined,
): SkillDiscoveryLimits {
  return Object.freeze({
    maxRoots: positive(
      value?.maxRoots ?? DEFAULT_SKILL_DISCOVERY_LIMITS.maxRoots,
      'maxRoots',
    ),
    maxDirectoriesPerRoot: positive(
      value?.maxDirectoriesPerRoot ??
        DEFAULT_SKILL_DISCOVERY_LIMITS.maxDirectoriesPerRoot,
      'maxDirectoriesPerRoot',
    ),
    timeoutMs: positive(
      value?.timeoutMs ?? DEFAULT_SKILL_DISCOVERY_LIMITS.timeoutMs,
      'timeoutMs',
    ),
  });
}

function issue(
  code: SkillDiagnostic['code'],
  message: string,
  sourcePath?: string,
): SkillDiagnostic {
  return Object.freeze({
    code,
    severity: 'error',
    message,
    ...(sourcePath === undefined ? {} : { path: sourcePath }),
  });
}

function conflict(sourcePath: string): SkillDiagnostic {
  return Object.freeze({
    code: 'name_conflict',
    severity: 'warning',
    message:
      'Multiple discovered Skills in the same scope use this name; register an exact discovery id.',
    path: sourcePath,
  });
}

function discoveryId(root: SkillDiscoveryRoot, sourcePath: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        root.scope,
        root.workspaceId ?? null,
        path.resolve(sourcePath),
      ]),
    )
    .digest('hex');
}

function validateRoot(root: SkillDiscoveryRoot): void {
  if (
    (root.scope !== 'global' && root.scope !== 'workspace') ||
    typeof root.rootPath !== 'string' ||
    root.rootPath.length === 0 ||
    root.rootPath.includes('\0') ||
    (root.scope === 'workspace' &&
      (typeof root.workspaceId !== 'string' ||
        root.workspaceId.length === 0)) ||
    (root.scope === 'global' && root.workspaceId !== undefined)
  ) {
    throw new TypeError('Invalid Skill discovery root.');
  }
}

export async function discoverSkills(
  roots: readonly SkillDiscoveryRoot[],
  options: {
    readonly limits?: Partial<SkillDiscoveryLimits>;
    readonly parserLimits?: Partial<SkillParserLimits>;
  } = {},
): Promise<SkillDiscoveryResult> {
  if (!Array.isArray(roots))
    throw new TypeError('Discovery roots are required.');
  const configured = limits(options.limits);
  if (roots.length > configured.maxRoots) {
    return Object.freeze({
      skills: Object.freeze([]),
      diagnostics: Object.freeze([
        issue(
          'invalid_path',
          'Skill discovery root count exceeds the configured limit.',
        ),
      ]),
    });
  }
  roots.forEach(validateRoot);
  const deadline = Date.now() + configured.timeoutMs;
  const found: DiscoveredSkill[] = [];
  const rootDiagnostics: SkillDiagnostic[] = [];

  for (const root of roots) {
    if (Date.now() > deadline) {
      rootDiagnostics.push(
        issue(
          'invalid_path',
          'Skill discovery exceeded the configured time limit.',
        ),
      );
      break;
    }
    const rootPath = path.resolve(root.rootPath);
    let entries: Dirent<string>[];
    try {
      const stat = await fs.lstat(rootPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        rootDiagnostics.push(
          issue(
            'skill_directory_unsafe',
            'Skill discovery root must be a real directory.',
            rootPath,
          ),
        );
        continue;
      }
      entries = await fs.readdir(rootPath, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      rootDiagnostics.push(
        issue(
          'skill_directory_unsafe',
          'Skill discovery root could not be read safely.',
          rootPath,
        ),
      );
      continue;
    }
    const candidates = entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    if (candidates.length > configured.maxDirectoriesPerRoot) {
      rootDiagnostics.push(
        issue(
          'skill_directory_unsafe',
          'Skill discovery directory count exceeds the configured limit.',
          rootPath,
        ),
      );
    }
    for (const entry of candidates.slice(0, configured.maxDirectoriesPerRoot)) {
      if (Date.now() > deadline) break;
      const sourcePath = path.join(rootPath, entry.name);
      const validation = await validateSkillDirectory(sourcePath, {
        ...(options.parserLimits === undefined
          ? {}
          : { limits: options.parserLimits }),
      });
      found.push(
        Object.freeze({
          discoveryId: discoveryId(root, sourcePath),
          scope: root.scope,
          ...(root.workspaceId === undefined
            ? {}
            : { workspaceId: root.workspaceId }),
          sourcePath,
          ...(validation.skill === undefined
            ? {}
            : { skill: validation.skill }),
          diagnostics: validation.diagnostics,
        }),
      );
    }
  }

  const byScopeName = new Map<string, DiscoveredSkill[]>();
  for (const item of found) {
    const name = item.skill?.manifest.name;
    if (name === undefined) continue;
    const key = `${item.scope}\0${item.workspaceId ?? ''}\0${name}`;
    const values = byScopeName.get(key) ?? [];
    values.push(item);
    byScopeName.set(key, values);
  }
  const conflicts = new Set<string>();
  for (const values of byScopeName.values()) {
    if (values.length > 1)
      values.forEach((item) => conflicts.add(item.discoveryId));
  }
  const skills = found.map((item) =>
    conflicts.has(item.discoveryId)
      ? Object.freeze({
          ...item,
          diagnostics: Object.freeze([
            ...item.diagnostics,
            conflict(item.sourcePath),
          ]),
        })
      : item,
  );
  return Object.freeze({
    skills: Object.freeze(skills),
    diagnostics: Object.freeze(rootDiagnostics),
  });
}
