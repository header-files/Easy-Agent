import type {
  RegisteredTool,
  ToolBindingLease,
  ToolExecutionContext,
  ToolHandler,
  ToolRegistry,
  ToolResult,
  ToolSpec,
} from '../../harness/contracts/tool/index.ts';
import type {
  SessionEventDraft,
  WorkspaceRecordDraft,
} from '../persistence/index.ts';
import { compileToolSchema, copyToolSpec } from './tool-validator.ts';
import { normalizeToolMeta, type ToolRuntimeMeta } from './tool-meta.ts';

export interface ToolResourceLease {
  release(): void | Promise<void>;
}

/** Durable identity of a dynamic binding, independent of any tool protocol. */
export interface ToolBindingProvenance {
  readonly source: string;
  readonly sourceId: string;
  readonly originalName: string;
  readonly generationId: string;
  readonly toolRevision: string;
}

export function copyBindingProvenance(
  value: ToolBindingProvenance,
): ToolBindingProvenance {
  const { source, sourceId, originalName, generationId, toolRevision } = value;
  if (
    [source, sourceId, originalName, generationId, toolRevision].some(
      (item) => typeof item !== 'string' || item.length === 0,
    )
  ) {
    throw new Error('Invalid tool binding provenance.');
  }
  return Object.freeze({
    source,
    sourceId,
    originalName,
    generationId,
    toolRevision,
  });
}

/** Resource lifetime shared by every tool backed by the same generation. */
export interface ToolBindingLifecycle {
  readonly key: unknown;
  acquire(): ToolResourceLease;
}

export type ToolResultCommitContext = Omit<ToolExecutionContext, 'signal'>;

/** Runtime-only reliable result hook; generic Tool contracts stay persistence-agnostic. */
export interface ToolResultCommitHook {
  sessionEvents?(
    context: ToolResultCommitContext,
    result: ToolResult,
  ): readonly SessionEventDraft[];
  workspaceRecords(
    context: ToolResultCommitContext,
    result: ToolResult,
  ): readonly WorkspaceRecordDraft[];
  committed(context: ToolResultCommitContext): void | Promise<void>;
  commitFailed(context: ToolResultCommitContext): void | Promise<void>;
  abandoned(context: ToolResultCommitContext): void | Promise<void>;
}

export interface DefaultToolRegistration {
  readonly spec: ToolSpec;
  readonly handler: ToolHandler;
  readonly runtimeMeta?: Partial<ToolRuntimeMeta> | undefined;
  readonly lifecycle?: ToolBindingLifecycle | undefined;
  readonly resultCommit?: ToolResultCommitHook | undefined;
  readonly provenance?: ToolBindingProvenance | undefined;
}

interface StoredTool {
  readonly spec: ToolSpec;
  readonly handler: ToolHandler;
  readonly runtimeMeta: ToolRuntimeMeta;
  readonly owner: unknown;
  readonly lifecycle: ToolBindingLifecycle | undefined;
  readonly resultCommit: ToolResultCommitHook | undefined;
  readonly provenance: ToolBindingProvenance | undefined;
}

const DEFAULT_OWNER = Symbol('default-tool-owner');
const RUNTIME_META = Symbol('tool-runtime-meta');
const RESULT_COMMIT = Symbol('tool-result-commit');
const PROVENANCE = Symbol('tool-binding-provenance');

interface RuntimeBinding extends RegisteredTool {
  readonly [PROVENANCE]?: ToolBindingProvenance;
  readonly [RUNTIME_META]: ToolRuntimeMeta;
  readonly [RESULT_COMMIT]?: ToolResultCommitHook;
}

function copyBinding(tool: StoredTool): RuntimeBinding {
  return Object.freeze({
    spec: copyToolSpec(tool.spec),
    handler: tool.handler,
    ...(tool.provenance === undefined ? {} : { [PROVENANCE]: tool.provenance }),
    [RUNTIME_META]: tool.runtimeMeta,
    ...(tool.resultCommit === undefined
      ? {}
      : { [RESULT_COMMIT]: tool.resultCommit }),
  });
}

export function bindingRuntimeMeta(
  tool: RegisteredTool,
): ToolRuntimeMeta | undefined {
  return (tool as RuntimeBinding)[RUNTIME_META];
}

export function bindingResultCommit(
  tool: RegisteredTool,
): ToolResultCommitHook | undefined {
  return (tool as RuntimeBinding)[RESULT_COMMIT];
}

export function bindingProvenance(
  tool: RegisteredTool,
): ToolBindingProvenance | undefined {
  return (tool as RuntimeBinding)[PROVENANCE];
}

function prepareRegistration(
  registration: DefaultToolRegistration,
  owner: unknown,
): StoredTool {
  const spec = copyToolSpec(registration.spec);
  if (typeof registration.handler !== 'function') {
    throw new Error('Invalid tool handler.');
  }
  if (
    registration.resultCommit !== undefined &&
    (typeof registration.resultCommit !== 'object' ||
      registration.resultCommit === null ||
      typeof registration.resultCommit.workspaceRecords !== 'function' ||
      (registration.resultCommit.sessionEvents !== undefined &&
        typeof registration.resultCommit.sessionEvents !== 'function') ||
      typeof registration.resultCommit.committed !== 'function' ||
      typeof registration.resultCommit.commitFailed !== 'function' ||
      typeof registration.resultCommit.abandoned !== 'function')
  ) {
    throw new Error('Invalid tool result commit hook.');
  }
  compileToolSchema(spec.parameters);
  return Object.freeze({
    spec,
    handler: registration.handler,
    runtimeMeta: normalizeToolMeta(registration.runtimeMeta),
    owner,
    lifecycle: registration.lifecycle,
    resultCommit: registration.resultCommit,
    provenance:
      registration.provenance === undefined
        ? undefined
        : copyBindingProvenance(registration.provenance),
  });
}

class DefaultToolBindingLease implements ToolBindingLease {
  private readonly tools: ReadonlyMap<string, RuntimeBinding>;
  private readonly resources: readonly ToolResourceLease[];
  private released = false;

  constructor(
    tools: ReadonlyMap<string, RuntimeBinding>,
    resources: readonly ToolResourceLease[],
  ) {
    this.tools = tools;
    this.resources = resources;
  }

  get(name: string): RegisteredTool | undefined {
    const tool = this.tools.get(name);
    return tool === undefined
      ? undefined
      : Object.freeze({
          spec: copyToolSpec(tool.spec),
          handler: tool.handler,
          ...(tool[PROVENANCE] === undefined
            ? {}
            : { [PROVENANCE]: tool[PROVENANCE] }),
          [RUNTIME_META]: tool[RUNTIME_META],
          ...(tool[RESULT_COMMIT] === undefined
            ? {}
            : { [RESULT_COMMIT]: tool[RESULT_COMMIT] }),
        });
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => copyToolSpec(tool.spec));
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    let failed = false;
    for (const resource of [...this.resources].reverse()) {
      try {
        await resource.release();
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error('Tool binding release failed.');
  }
}

/** Process-local registry with atomic owner publication and execution snapshots. */
export class DefaultToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, StoredTool>();

  register(
    spec: ToolSpec,
    handler: ToolHandler,
    runtimeMeta?: Partial<ToolRuntimeMeta>,
    lifecycle?: ToolBindingLifecycle,
  ): void {
    const candidate = prepareRegistration(
      { spec, handler, runtimeMeta, lifecycle },
      DEFAULT_OWNER,
    );
    if (this.tools.has(candidate.spec.name)) {
      throw new Error('Tool name is already registered.');
    }
    this.tools.set(candidate.spec.name, candidate);
  }

  /** Validate a complete publication before atomically replacing one owner's tools. */
  replaceOwned(
    owner: unknown,
    registrations: readonly DefaultToolRegistration[],
  ): void {
    if (owner === undefined || owner === null || owner === DEFAULT_OWNER) {
      throw new Error('Invalid tool registration owner.');
    }
    const candidates = registrations.map((entry) =>
      prepareRegistration(entry, owner),
    );
    const names = new Set<string>();
    for (const candidate of candidates) {
      if (names.has(candidate.spec.name)) {
        throw new Error('Tool name is already registered.');
      }
      names.add(candidate.spec.name);
      const existing = this.tools.get(candidate.spec.name);
      if (existing !== undefined && existing.owner !== owner) {
        throw new Error('Tool name is already registered.');
      }
    }
    for (const [name, tool] of this.tools) {
      if (tool.owner === owner) this.tools.delete(name);
    }
    for (const candidate of candidates) {
      this.tools.set(candidate.spec.name, candidate);
    }
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    const tool = this.tools.get(name);
    return tool === undefined ? undefined : copyBinding(tool);
  }

  getMeta(name: string): ToolRuntimeMeta | undefined {
    return this.tools.get(name)?.runtimeMeta;
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => copyToolSpec(tool.spec));
  }

  acquireBindings(): ToolBindingLease {
    const snapshot = [...this.tools.entries()];
    const resources: ToolResourceLease[] = [];
    const acquired = new Set<unknown>();
    try {
      for (const [, tool] of snapshot) {
        const lifecycle = tool.lifecycle;
        if (lifecycle === undefined || acquired.has(lifecycle.key)) continue;
        resources.push(lifecycle.acquire());
        acquired.add(lifecycle.key);
      }
    } catch (error) {
      for (const resource of resources.reverse()) {
        try {
          const cleanup = resource.release();
          if (cleanup !== undefined)
            void Promise.resolve(cleanup).catch(() => {});
        } catch {
          // Preserve the atomic acquisition failure.
        }
      }
      throw error;
    }
    const bindings = new Map<string, RuntimeBinding>();
    for (const [name, tool] of snapshot) {
      bindings.set(name, copyBinding(tool));
    }
    return new DefaultToolBindingLease(bindings, resources);
  }
}
