import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isCollection, parseDocument, visit } from 'yaml';
import {
  DEFAULT_SKILL_PARSER_LIMITS,
  type ParsedSkill,
  type SkillDiagnostic,
  type SkillDirectoryValidationOptions,
  type SkillManifest,
  type SkillParserLimits,
  type SkillParserOptions,
  type SkillValidationResult,
} from './types.ts';

const SKILL_FILE = 'SKILL.md';
const OPTIONAL_RESOURCE_DIRECTORIES = [
  'scripts',
  'references',
  'assets',
] as const;
const ALLOWED_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);
const NAME = /^(?!-)(?!.*--)[a-z0-9-]+(?<!-)$/;

function diagnostic(
  input: Omit<SkillDiagnostic, 'severity'> & {
    readonly severity?: SkillDiagnostic['severity'];
  },
): SkillDiagnostic {
  return Object.freeze({
    ...input,
    severity: input.severity ?? 'error',
  });
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer.`);
  }
  return value;
}

function resolveLimits(
  limits: Partial<SkillParserLimits> | undefined,
): SkillParserLimits {
  return Object.freeze({
    maxSkillFileBytes: positiveInteger(
      limits?.maxSkillFileBytes ??
        DEFAULT_SKILL_PARSER_LIMITS.maxSkillFileBytes,
      'maxSkillFileBytes',
    ),
    maxFrontmatterBytes: positiveInteger(
      limits?.maxFrontmatterBytes ??
        DEFAULT_SKILL_PARSER_LIMITS.maxFrontmatterBytes,
      'maxFrontmatterBytes',
    ),
    maxYamlDepth: positiveInteger(
      limits?.maxYamlDepth ?? DEFAULT_SKILL_PARSER_LIMITS.maxYamlDepth,
      'maxYamlDepth',
    ),
    maxMetadataEntries: positiveInteger(
      limits?.maxMetadataEntries ??
        DEFAULT_SKILL_PARSER_LIMITS.maxMetadataEntries,
      'maxMetadataEntries',
    ),
  });
}

function invalid(
  diagnostics: readonly SkillDiagnostic[],
): SkillValidationResult {
  return Object.freeze({
    valid: false,
    diagnostics: Object.freeze([...diagnostics]),
  });
}

function complete(
  skill: ParsedSkill,
  diagnostics: readonly SkillDiagnostic[],
): SkillValidationResult {
  return Object.freeze({
    valid: !diagnostics.some((item) => item.severity === 'error'),
    skill,
    diagnostics: Object.freeze([...diagnostics]),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function stringField(
  record: Record<string, unknown>,
  field: string,
  diagnostics: SkillDiagnostic[],
  options: { required: boolean; maxLength?: number; nonEmpty?: boolean },
): string | undefined {
  const value = record[field];
  if (value === undefined) {
    if (options.required) {
      diagnostics.push(
        diagnostic({
          code: 'missing_field',
          message: `Required frontmatter field '${field}' is missing.`,
          field,
          path: SKILL_FILE,
        }),
      );
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    diagnostics.push(
      diagnostic({
        code: 'invalid_field_type',
        message: `Frontmatter field '${field}' must be a string.`,
        field,
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  if (options.nonEmpty !== false && value.trim().length === 0) {
    diagnostics.push(
      diagnostic({
        code: 'invalid_field_type',
        message: `Frontmatter field '${field}' must be a non-empty string.`,
        field,
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  if (
    options.maxLength !== undefined &&
    charLength(value) > options.maxLength
  ) {
    diagnostics.push(
      diagnostic({
        code: 'field_too_long',
        message: `Frontmatter field '${field}' exceeds ${options.maxLength} characters.`,
        field,
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  return value;
}

function metadataField(
  value: unknown,
  limits: SkillParserLimits,
  diagnostics: SkillDiagnostic[],
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    diagnostics.push(
      diagnostic({
        code: 'invalid_field_type',
        message:
          "Frontmatter field 'metadata' must be a string-to-string mapping.",
        field: 'metadata',
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length > limits.maxMetadataEntries) {
    diagnostics.push(
      diagnostic({
        code: 'metadata_too_large',
        message: `Frontmatter metadata exceeds ${limits.maxMetadataEntries} entries.`,
        field: 'metadata',
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  if (
    entries.some(([key, item]) => key.length === 0 || typeof item !== 'string')
  ) {
    diagnostics.push(
      diagnostic({
        code: 'invalid_field_type',
        message:
          "Frontmatter field 'metadata' must contain only non-empty string keys and string values.",
        field: 'metadata',
        path: SKILL_FILE,
      }),
    );
    return undefined;
  }
  return Object.freeze(Object.fromEntries(entries) as Record<string, string>);
}

function manifestFrom(
  value: Record<string, unknown>,
  expectedDirectoryName: string | undefined,
  limits: SkillParserLimits,
  diagnostics: SkillDiagnostic[],
): SkillManifest | undefined {
  for (const field of Object.keys(value).sort()) {
    if (!ALLOWED_FIELDS.has(field)) {
      diagnostics.push(
        diagnostic({
          code: 'unknown_field',
          message: `Frontmatter field '${field}' is not defined by the Agent Skills specification.`,
          field,
          path: SKILL_FILE,
        }),
      );
    }
  }

  const name = stringField(value, 'name', diagnostics, {
    required: true,
    maxLength: 64,
  });
  const description = stringField(value, 'description', diagnostics, {
    required: true,
    maxLength: 1024,
  });
  const license = stringField(value, 'license', diagnostics, {
    required: false,
  });
  const compatibility = stringField(value, 'compatibility', diagnostics, {
    required: false,
    maxLength: 500,
  });
  const allowedTools = stringField(value, 'allowed-tools', diagnostics, {
    required: false,
  });
  const metadata = metadataField(value.metadata, limits, diagnostics);

  if (name !== undefined && !NAME.test(name)) {
    diagnostics.push(
      diagnostic({
        code: 'invalid_name',
        message:
          'Skill name must use lowercase ASCII letters, numbers, and single hyphens, without a leading or trailing hyphen.',
        field: 'name',
        path: SKILL_FILE,
      }),
    );
  }
  if (
    name !== undefined &&
    expectedDirectoryName !== undefined &&
    name !== expectedDirectoryName
  ) {
    diagnostics.push(
      diagnostic({
        code: 'name_directory_mismatch',
        message: 'Skill name must exactly match its parent directory name.',
        field: 'name',
        path: SKILL_FILE,
      }),
    );
  }
  if (allowedTools !== undefined) {
    diagnostics.push(
      diagnostic({
        code: 'allowed_tools_not_authoritative',
        severity: 'warning',
        message:
          "The experimental 'allowed-tools' field is retained as metadata and does not bypass Easy Agent tool approval or workspace policy.",
        field: 'allowed-tools',
        path: SKILL_FILE,
      }),
    );
  }

  if (
    name === undefined ||
    description === undefined ||
    diagnostics.some((item) => item.severity === 'error')
  ) {
    return undefined;
  }
  return Object.freeze({
    name,
    description,
    ...(license === undefined ? {} : { license }),
    ...(compatibility === undefined ? {} : { compatibility }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
  });
}

function splitFrontmatter(
  content: string,
  limits: SkillParserLimits,
):
  | { readonly frontmatter: string; readonly body: string }
  | { readonly diagnostics: readonly SkillDiagnostic[] } {
  if (content.includes('\0')) {
    return {
      diagnostics: [
        diagnostic({
          code: 'invalid_content',
          message: 'SKILL.md must not contain NUL characters.',
          path: SKILL_FILE,
        }),
      ],
    };
  }
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---') {
    return {
      diagnostics: [
        diagnostic({
          code: 'missing_frontmatter',
          message: 'SKILL.md must start with a YAML frontmatter delimiter.',
          path: SKILL_FILE,
          location: { line: 1, column: 1 },
        }),
      ],
    };
  }
  const closing = lines.findIndex((line, index) => index > 0 && line === '---');
  if (closing < 0) {
    return {
      diagnostics: [
        diagnostic({
          code: 'unclosed_frontmatter',
          message: 'SKILL.md YAML frontmatter must end with a delimiter line.',
          path: SKILL_FILE,
        }),
      ],
    };
  }
  const frontmatter = lines.slice(1, closing).join('\n');
  if (Buffer.byteLength(frontmatter, 'utf8') > limits.maxFrontmatterBytes) {
    return {
      diagnostics: [
        diagnostic({
          code: 'frontmatter_too_large',
          message: `SKILL.md frontmatter exceeds ${limits.maxFrontmatterBytes} bytes.`,
          path: SKILL_FILE,
        }),
      ],
    };
  }
  return {
    frontmatter,
    body: lines.slice(closing + 1).join('\n'),
  };
}

export function parseSkillMarkdown(
  content: string,
  options: SkillParserOptions = {},
): SkillValidationResult {
  if (typeof content !== 'string') {
    throw new TypeError('Skill content must be a string.');
  }
  const limits = resolveLimits(options.limits);
  if (Buffer.byteLength(content, 'utf8') > limits.maxSkillFileBytes) {
    return invalid([
      diagnostic({
        code: 'skill_file_too_large',
        message: `SKILL.md exceeds ${limits.maxSkillFileBytes} bytes.`,
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  const split = splitFrontmatter(content, limits);
  if ('diagnostics' in split) return invalid(split.diagnostics);

  let document;
  try {
    document = parseDocument(split.frontmatter, {
      prettyErrors: false,
      strict: true,
      stringKeys: true,
      uniqueKeys: true,
      version: '1.2',
    });
  } catch {
    return invalid([
      diagnostic({
        code: 'invalid_yaml',
        message: 'SKILL.md frontmatter contains invalid YAML.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  if (document.errors.length > 0) {
    const first = document.errors[0];
    const start = first?.linePos?.[0];
    return invalid([
      diagnostic({
        code: 'invalid_yaml',
        message: 'SKILL.md frontmatter contains invalid YAML.',
        path: options.sourcePath ?? SKILL_FILE,
        ...(start === undefined
          ? {}
          : { location: { line: start.line + 1, column: start.col } }),
      }),
    ]);
  }

  if (document.warnings.length > 0) {
    return invalid([
      diagnostic({
        code: 'invalid_yaml',
        message: 'SKILL.md frontmatter uses unsupported YAML syntax.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }

  let hasAlias = false;
  let exceedsDepth = false;
  try {
    visit(document, {
      Alias: () => {
        hasAlias = true;
        return visit.BREAK;
      },
      Collection: (_key, _node, ancestors) => {
        const depth =
          1 +
          ancestors.reduce((sum, item) => sum + Number(isCollection(item)), 0);
        if (depth > limits.maxYamlDepth) {
          exceedsDepth = true;
          return visit.BREAK;
        }
      },
    });
  } catch {
    return invalid([
      diagnostic({
        code: 'invalid_yaml',
        message: 'SKILL.md frontmatter could not be inspected safely.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  if (hasAlias) {
    return invalid([
      diagnostic({
        code: 'yaml_alias_not_allowed',
        message: 'YAML anchors and aliases are not allowed in SKILL.md.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  if (exceedsDepth) {
    return invalid([
      diagnostic({
        code: 'yaml_depth_exceeded',
        message: `SKILL.md frontmatter exceeds YAML depth ${limits.maxYamlDepth}.`,
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }

  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    return invalid([
      diagnostic({
        code: 'invalid_yaml',
        message: 'SKILL.md frontmatter could not be converted safely.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  if (!isRecord(value)) {
    return invalid([
      diagnostic({
        code: 'frontmatter_not_mapping',
        message: 'SKILL.md frontmatter must be a YAML mapping.',
        path: options.sourcePath ?? SKILL_FILE,
      }),
    ]);
  }
  const diagnostics: SkillDiagnostic[] = [];
  const manifest = manifestFrom(
    value,
    options.expectedDirectoryName,
    limits,
    diagnostics,
  );
  if (manifest === undefined) return invalid(diagnostics);
  return complete(
    Object.freeze({ manifest, instructions: split.body }),
    diagnostics,
  );
}

async function readBoundedSkillFile(
  skillFile: string,
  limits: SkillParserLimits,
): Promise<string | SkillDiagnostic> {
  let handle: fs.FileHandle | undefined;
  try {
    const initial = await fs.lstat(skillFile);
    if (!initial.isFile() || initial.isSymbolicLink()) {
      return diagnostic({
        code: 'skill_file_unsafe',
        message:
          'SKILL.md must be a regular file and must not be a symbolic link.',
        path: SKILL_FILE,
      });
    }
    handle = await fs.open(
      skillFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.dev !== initial.dev ||
      before.ino !== initial.ino
    ) {
      return diagnostic({
        code: 'skill_file_unsafe',
        message:
          'SKILL.md must be a regular file and must not be a symbolic link.',
        path: SKILL_FILE,
      });
    }
    if (before.size > limits.maxSkillFileBytes) {
      return diagnostic({
        code: 'skill_file_too_large',
        message: `SKILL.md exceeds ${limits.maxSkillFileBytes} bytes.`,
        path: SKILL_FILE,
      });
    }
    const bytes = Buffer.allocUnsafe(limits.maxSkillFileBytes + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > limits.maxSkillFileBytes) {
      return diagnostic({
        code: 'skill_file_too_large',
        message: `SKILL.md exceeds ${limits.maxSkillFileBytes} bytes.`,
        path: SKILL_FILE,
      });
    }
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      after.size !== offset
    ) {
      return diagnostic({
        code: 'skill_file_changed',
        message: 'SKILL.md changed while it was being read.',
        path: SKILL_FILE,
      });
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(0, offset),
      );
    } catch {
      return diagnostic({
        code: 'invalid_utf8',
        message: 'SKILL.md must contain valid UTF-8 text.',
        path: SKILL_FILE,
      });
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return diagnostic({
      code: code === 'ENOENT' ? 'skill_file_missing' : 'skill_file_unsafe',
      message:
        code === 'ENOENT'
          ? 'Skill directory must contain SKILL.md.'
          : 'SKILL.md could not be opened as a safe regular file.',
      path: SKILL_FILE,
    });
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function validateOptionalDirectories(
  skillDirectory: string,
): Promise<readonly SkillDiagnostic[]> {
  const diagnostics: SkillDiagnostic[] = [];
  for (const name of OPTIONAL_RESOURCE_DIRECTORIES) {
    try {
      const entry = await fs.lstat(path.join(skillDirectory, name));
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        diagnostics.push(
          diagnostic({
            code: 'resource_directory_unsafe',
            message: `Optional resource path '${name}' must be a real directory, not a link or special file.`,
            path: name,
          }),
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        diagnostics.push(
          diagnostic({
            code: 'resource_directory_unsafe',
            message: `Optional resource path '${name}' could not be inspected safely.`,
            path: name,
          }),
        );
      }
    }
  }
  return diagnostics;
}

export async function validateSkillDirectory(
  skillDirectory: string,
  options: SkillDirectoryValidationOptions = {},
): Promise<SkillValidationResult> {
  if (
    typeof skillDirectory !== 'string' ||
    skillDirectory.length === 0 ||
    skillDirectory.includes('\0')
  ) {
    return invalid([
      diagnostic({
        code: 'invalid_path',
        message: 'Skill directory path is invalid.',
      }),
    ]);
  }
  const limits = resolveLimits(options.limits);
  const resolved = path.resolve(skillDirectory);
  let directoryEntry: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    directoryEntry = await fs.lstat(resolved);
  } catch (error) {
    return invalid([
      diagnostic({
        code:
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'skill_directory_not_found'
            : 'skill_directory_unsafe',
        message:
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'Skill directory does not exist.'
            : 'Skill directory could not be inspected safely.',
      }),
    ]);
  }
  if (!directoryEntry.isDirectory() || directoryEntry.isSymbolicLink()) {
    return invalid([
      diagnostic({
        code: 'skill_directory_unsafe',
        message:
          'Skill path must be a real directory, not a link or special file.',
      }),
    ]);
  }

  const content = await readBoundedSkillFile(
    path.join(resolved, SKILL_FILE),
    limits,
  );
  if (typeof content !== 'string') return invalid([content]);
  const parsed = parseSkillMarkdown(content, {
    expectedDirectoryName: path.basename(resolved),
    sourcePath: SKILL_FILE,
    limits,
  });
  const directoryDiagnostics = await validateOptionalDirectories(resolved);
  let directoryChanged: boolean;
  try {
    const current = await fs.lstat(resolved);
    directoryChanged =
      current.dev !== directoryEntry.dev ||
      current.ino !== directoryEntry.ino ||
      !current.isDirectory() ||
      current.isSymbolicLink();
  } catch {
    directoryChanged = true;
  }
  if (directoryChanged) {
    return invalid([
      ...parsed.diagnostics,
      diagnostic({
        code: 'skill_directory_unsafe',
        message: 'Skill directory changed while it was being validated.',
      }),
    ]);
  }
  if (directoryDiagnostics.length === 0) return parsed;
  return invalid([...parsed.diagnostics, ...directoryDiagnostics]);
}
