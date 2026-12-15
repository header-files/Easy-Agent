import type { WorkspaceAccess } from '../workspace/types.ts';

export type ToolApprovalPolicy = 'always' | 'never';

export interface ToolRuntimeMeta {
  /** Explicit cross-restart implementation revision for static bindings. */
  readonly recoveryRevision?: string;
  readonly recoverySafety?: 'RETRYABLE';
  readonly approval: ToolApprovalPolicy;
  readonly workspaceAccess: WorkspaceAccess;
  /** Optional trusted binding. A call from any other Workspace is rejected. */
  readonly fixedWorkspaceId?: string;
  /** Handler reports its precise external-call boundary through a Runtime hook. */
  readonly invocationTracking?: 'handler';
}

export const DEFAULT_TOOL_META: ToolRuntimeMeta = Object.freeze({
  approval: 'always',
  workspaceAccess: 'none',
});

export function normalizeToolMeta(
  meta?: Partial<ToolRuntimeMeta>,
): ToolRuntimeMeta {
  const approval = meta?.approval ?? DEFAULT_TOOL_META.approval;
  const workspaceAccess =
    meta?.workspaceAccess ?? DEFAULT_TOOL_META.workspaceAccess;
  if (approval !== 'always' && approval !== 'never') {
    throw new Error('Invalid tool approval policy.');
  }
  if (
    workspaceAccess !== 'none' &&
    workspaceAccess !== 'read' &&
    workspaceAccess !== 'write'
  ) {
    throw new Error('Invalid tool workspace access.');
  }
  const fixedWorkspaceId = meta?.fixedWorkspaceId;
  if (
    meta?.invocationTracking !== undefined &&
    meta.invocationTracking !== 'handler'
  )
    throw new Error('Invalid invocation tracking mode.');
  if (
    fixedWorkspaceId !== undefined &&
    (typeof fixedWorkspaceId !== 'string' || fixedWorkspaceId.length === 0)
  ) {
    throw new Error('Invalid fixed Workspace identity.');
  }
  if (fixedWorkspaceId !== undefined && workspaceAccess === 'none') {
    throw new Error('A fixed Workspace requires read or write access.');
  }
  if (
    meta?.recoverySafety !== undefined &&
    (meta.recoverySafety !== 'RETRYABLE' ||
      workspaceAccess !== 'read' ||
      approval !== 'never' ||
      meta.invocationTracking !== undefined)
  )
    throw new Error('Invalid recovery safety declaration.');
  if (
    meta?.recoveryRevision !== undefined &&
    (typeof meta.recoveryRevision !== 'string' || !meta.recoveryRevision.trim())
  )
    throw new Error('Invalid recovery revision.');
  return Object.freeze({
    ...(meta?.recoveryRevision
      ? { recoveryRevision: meta.recoveryRevision }
      : {}),
    ...(meta?.recoverySafety === undefined
      ? {}
      : { recoverySafety: meta.recoverySafety }),
    approval,
    workspaceAccess,
    ...(meta?.invocationTracking === undefined
      ? {}
      : { invocationTracking: meta.invocationTracking }),
    ...(fixedWorkspaceId === undefined ? {} : { fixedWorkspaceId }),
  });
}
