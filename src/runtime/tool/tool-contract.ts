import { createHash } from 'node:crypto';
import type {
  ToolCatalog,
  RegisteredTool,
} from '../../harness/contracts/tool/index.ts';
import {
  bindingRuntimeMeta,
  bindingProvenance,
} from './default-tool-registry.ts';
import { stableStringify } from '../persistence/durable-fs.ts';
export function toolContract(tools: ToolCatalog, name: string) {
  const tool = tools.get(name);
  if (!tool) return null;
  if (!bindingRuntimeMeta(tool)?.recoveryRevision && !bindingProvenance(tool))
    return null;
  return bindingDigest(tool);
}

export function bindingDigest(tool: RegisteredTool, localId?: string) {
  const definition = {
    ...(localId ? { localId } : {}),
    spec: tool.spec,
    meta: bindingRuntimeMeta(tool) ?? null,
    binding: bindingProvenance(tool) ?? null,
  };
  return createHash('sha256').update(stableStringify(definition)).digest('hex');
}
