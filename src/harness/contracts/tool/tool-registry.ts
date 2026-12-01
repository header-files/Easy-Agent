import type { ToolHandler } from './tool-handler.ts';
import type { ToolSpec } from './tool-spec.ts';

export interface RegisteredTool {
  spec: ToolSpec;
  handler: ToolHandler;
}

/** Read-only tool view used by one execution after capability binding. */
export interface ToolCatalog {
  get(name: string): RegisteredTool | undefined;
  list(): ToolSpec[];
}

/**
 * An execution-scoped, immutable tool view. release() drops any resource
 * leases acquired atomically with the snapshot.
 */
export interface ToolBindingLease extends ToolCatalog {
  release(): void | Promise<void>;
}

/** Reusable registry whose exposed declarations cannot mutate internal state. */
export interface ToolRegistry extends ToolCatalog {
  /** Validate the declaration and reject duplicate names instead of replacing them. */
  register(spec: ToolSpec, handler: ToolHandler): void;
  /** Removal does not interrupt a call that already captured this registration. */
  unregister(name: string): boolean;
  /** Optional capability used by execution-aware registries. */
  acquireBindings?(): ToolBindingLease;
}
