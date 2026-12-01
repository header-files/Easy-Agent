import type {
  RegisteredTool,
  ToolBindingLease,
  ToolRegistry,
  ToolSpec,
} from '../../harness/contracts/tool/index.ts';
import { copyToolSpec } from '../../runtime/tool/tool-validator.ts';

class StaticToolBindingLease implements ToolBindingLease {
  private readonly tools: ReadonlyMap<string, RegisteredTool>;

  constructor(registry: ToolRegistry) {
    const tools = new Map<string, RegisteredTool>();
    for (const spec of registry.list()) {
      const registered = registry.get(spec.name);
      const snapshot = registered ?? {
        spec,
        handler: () => {
          throw new Error('Tool handler is unavailable.');
        },
      };
      if (snapshot.spec.name !== spec.name)
        throw new Error('Tool registry changed while acquiring bindings.');
      tools.set(spec.name, {
        spec: copyToolSpec(snapshot.spec),
        handler: snapshot.handler,
      });
    }
    this.tools = tools;
  }

  get(name: string): RegisteredTool | undefined {
    const tool = this.tools.get(name);
    return tool === undefined
      ? undefined
      : { spec: copyToolSpec(tool.spec), handler: tool.handler };
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => copyToolSpec(tool.spec));
  }

  release(): void {}
}

/** Compatibility fallback for external registries without resource leases. */
export function acquireToolBindings(registry: ToolRegistry): ToolBindingLease {
  return registry.acquireBindings?.() ?? new StaticToolBindingLease(registry);
}
