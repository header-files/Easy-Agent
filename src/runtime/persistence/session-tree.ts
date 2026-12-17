import { PersistenceError } from './errors.ts';
import type {
  ExecutionProjection,
  ProjectionState,
  SessionProjection,
} from './projections.ts';

export interface SessionBranchOrigin {
  readonly parentSessionId: string;
  readonly branchFromExecutionId: string;
  readonly anchorSessionId: string;
  readonly anchorContextCommitId: string;
  readonly createdAt: string;
}

export function parseOrigin(
  value: unknown,
  createdAt: string,
): SessionBranchOrigin {
  const {
    parentSessionId,
    branchFromExecutionId,
    anchorSessionId,
    anchorContextCommitId,
  } = (value ?? {}) as Record<string, unknown>;
  if (
    typeof parentSessionId !== 'string' ||
    !parentSessionId ||
    typeof branchFromExecutionId !== 'string' ||
    !branchFromExecutionId ||
    typeof anchorSessionId !== 'string' ||
    !anchorSessionId ||
    typeof anchorContextCommitId !== 'string' ||
    !anchorContextCommitId
  )
    throw new PersistenceError('invalid_record');
  return Object.freeze({
    parentSessionId,
    branchFromExecutionId,
    anchorSessionId,
    anchorContextCommitId,
    createdAt,
  });
}

/** Path of ownership. A branch off inherited history still has its immediate parent. */
export function sessionLineage(
  state: ProjectionState,
  id: string,
): SessionProjection[] {
  const path: SessionProjection[] = [];
  const seen = new Set<string>();
  for (;;) {
    const node = state.sessions.get(id);
    if (!node || node.removed || seen.has(id))
      throw new PersistenceError('corrupt_store');
    path.push(node);
    seen.add(id);
    if (!node.origin) return path.reverse();
    id = node.origin.parentSessionId;
  }
}

/** Effective history jumps directly to the owner, skipping discarded parent turns. */
export function inheritedLimits(
  state: ProjectionState,
  session: SessionProjection,
): Map<string, number> {
  const limits = new Map<string, number>();
  let origin = session.origin;
  while (origin) {
    const owner = state.sessions.get(origin.anchorSessionId);
    const anchor = state.executions.get(origin.branchFromExecutionId);
    if (
      !owner ||
      owner.removed ||
      limits.has(owner.sessionId) ||
      anchor?.sessionId !== owner.sessionId ||
      anchor.status !== 'COMPLETED' ||
      anchor.contextCommit?.id !== origin.anchorContextCommitId
    )
      throw new PersistenceError('corrupt_store');
    limits.set(owner.sessionId, anchor.contextCommit.sequence);
    origin = owner.origin;
  }
  return limits;
}

export function visibleAnchor(
  state: ProjectionState,
  parent: SessionProjection,
  execution: ExecutionProjection,
): boolean {
  if (execution.sessionId === parent.sessionId) return true;
  const limit = inheritedLimits(state, parent).get(execution.sessionId);
  return (
    limit !== undefined &&
    execution.historySequence !== undefined &&
    execution.historySequence <= limit
  );
}

export type ContextBase = NonNullable<SessionProjection['initialContext']>;

/** Resolve after all Session logs, independently of directory enumeration order. */
export function resolveBranchBases(
  state: ProjectionState,
  bases: ReadonlyMap<string, ContextBase>,
) {
  for (const child of state.sessions.values()) {
    const origin = child.origin;
    if (!origin || child.removed) continue;
    const parent = sessionLineage(state, child.sessionId).at(-2);
    const anchor = state.executions.get(origin.branchFromExecutionId);
    const base = bases.get(origin.branchFromExecutionId);
    if (
      !parent ||
      parent.workspaceId !== child.workspaceId ||
      !base ||
      anchor?.sessionId !== origin.anchorSessionId ||
      anchor.status !== 'COMPLETED' ||
      anchor.contextCommit?.id !== origin.anchorContextCommitId ||
      !visibleAnchor(state, parent, anchor)
    )
      throw new PersistenceError('corrupt_store');
    child.initialContext = structuredClone(base);
    // Keep opaque execution options in the original committed fact only.
    if (anchor.modelParameters)
      child.modelParameters = structuredClone(anchor.modelParameters);
    if (anchor.extensions)
      child.extensions = structuredClone(anchor.extensions);
  }
}
