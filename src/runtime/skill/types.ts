export type SkillDiagnosticSeverity = 'error' | 'warning';

export type SkillDiagnosticCode =
  | 'invalid_path'
  | 'skill_directory_not_found'
  | 'skill_directory_unsafe'
  | 'skill_file_missing'
  | 'skill_file_unsafe'
  | 'skill_file_too_large'
  | 'skill_file_changed'
  | 'invalid_utf8'
  | 'invalid_content'
  | 'missing_frontmatter'
  | 'unclosed_frontmatter'
  | 'frontmatter_too_large'
  | 'invalid_yaml'
  | 'yaml_alias_not_allowed'
  | 'yaml_depth_exceeded'
  | 'frontmatter_not_mapping'
  | 'unknown_field'
  | 'missing_field'
  | 'invalid_field_type'
  | 'invalid_name'
  | 'name_conflict'
  | 'name_directory_mismatch'
  | 'field_too_long'
  | 'metadata_too_large'
  | 'resource_directory_unsafe'
  | 'source_snapshot_failed'
  | 'allowed_tools_not_authoritative';

export interface SkillDiagnosticLocation {
  readonly line: number;
  readonly column: number;
}

export interface SkillDiagnostic {
  readonly code: SkillDiagnosticCode;
  readonly severity: SkillDiagnosticSeverity;
  readonly message: string;
  readonly path?: string;
  readonly field?: string;
  readonly location?: SkillDiagnosticLocation;
}

export interface SkillManifest {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly allowedTools?: string;
}

export interface ParsedSkill {
  readonly manifest: SkillManifest;
  readonly instructions: string;
}

export interface SkillValidationResult {
  readonly valid: boolean;
  readonly skill?: ParsedSkill;
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface SkillParserLimits {
  readonly maxSkillFileBytes: number;
  readonly maxFrontmatterBytes: number;
  readonly maxYamlDepth: number;
  readonly maxMetadataEntries: number;
}

export interface SkillParserOptions {
  readonly expectedDirectoryName?: string;
  readonly sourcePath?: string;
  readonly limits?: Partial<SkillParserLimits>;
}

export interface SkillDirectoryValidationOptions {
  readonly limits?: Partial<SkillParserLimits>;
}

export type SkillScope = 'global' | 'workspace';

export interface SkillDiscoveryRoot {
  readonly scope: SkillScope;
  readonly rootPath: string;
  readonly workspaceId?: string;
}

export interface SkillDiscoveryLimits {
  readonly maxRoots: number;
  readonly maxDirectoriesPerRoot: number;
  readonly timeoutMs: number;
}

export interface DiscoveredSkill {
  readonly discoveryId: string;
  readonly scope: SkillScope;
  readonly workspaceId?: string;
  readonly sourcePath: string;
  readonly skill?: ParsedSkill;
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface SkillDiscoveryResult {
  readonly skills: readonly DiscoveredSkill[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface SkillGenerationFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly mediaType: string;
}

export interface SkillGenerationManifest {
  readonly schemaVersion: 1;
  readonly generationId: string;
  readonly digest: string;
  readonly skill: SkillManifest;
  readonly files: readonly SkillGenerationFile[];
}

export interface SkillGeneration {
  readonly generationId: string;
  readonly digest: string;
  readonly manifest: SkillGenerationManifest;
}

export interface SkillGenerationLimits {
  readonly maxFiles: number;
  readonly maxDepth: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

export type SkillSourceState =
  'READY' | 'SOURCE_MODIFIED' | 'SOURCE_MISSING' | 'SOURCE_INVALID';

export interface SkillRegistration {
  readonly registrationId: string;
  readonly scope: SkillScope;
  readonly workspaceId?: string;
  readonly sourcePath: string;
  readonly manifest: SkillManifest;
  readonly generationId: string;
  readonly manifestDigest: string;
  readonly enabled: boolean;
  readonly trusted: boolean;
  readonly removed: boolean;
}

export interface SkillBinding {
  readonly registrationId: string;
  readonly generationId: string;
  readonly manifestDigest: string;
  readonly name: string;
  readonly description: string;
}

export interface SkillBindingLease {
  readonly bindings: readonly SkillBinding[];
  release(): void | Promise<void>;
}

export const DEFAULT_SKILL_PARSER_LIMITS: SkillParserLimits = Object.freeze({
  maxSkillFileBytes: 1024 * 1024,
  maxFrontmatterBytes: 64 * 1024,
  maxYamlDepth: 8,
  maxMetadataEntries: 64,
});
