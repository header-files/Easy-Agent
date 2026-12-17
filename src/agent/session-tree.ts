import { copyHistory } from '../execution/loops/snapshots.ts';
import {
  inheritedLimits,
  type ProjectionState,
  type SessionProjection,
  type ExecutionProjection,
  visibleAnchor,
  type PersistenceBridge,
  type SessionEventDraft,
} from '../runtime/persistence/index.ts';
import { contextSnapshot } from './session-protocol.ts';

export type SessionTreeErrorCode =
  | 'PERSISTENCE_REQUIRED'
  | 'SESSION_UNAVAILABLE'
  | 'ANCHOR_NOT_VISIBLE'
  | 'ANCHOR_NOT_COMPLETED'
  | 'ANCHOR_CONTEXT_UNAVAILABLE'
  | 'BINDING_UNAVAILABLE'
  | 'BRANCH_COMMIT_FAILED';

export class SessionTreeError extends Error {
  readonly code: SessionTreeErrorCode;
  constructor(code: SessionTreeErrorCode) {
    super(code);
    this.name = 'SessionTreeError';
    this.code = code;
  }
}

export interface BranchBinding {
  readonly model?: string;
  readonly skillIds: readonly string[];
  readonly workspaceId?: string;
  readonly allowedNames?: readonly string[];
  readonly requestTools?: ExecutionProjection['requestTools'];
}

/** Called under the source lifecycle lock. Never read the live Session context. */
export async function prepareBranch(
  store: PersistenceBridge,
  parentSessionId: string,
  executionId: string,
  validate: (binding: BranchBinding) => Promise<void>,
  loopKind: 'default' | 'custom',
  conditionalToolNames: readonly string[] = [],
): Promise<SessionEventDraft[]> {
  const base = await store.readBranchBase(executionId);
  const state = store.projections;
  const parent = state.sessions.get(parentSessionId);
  if (!parent || parent.removed)
    throw new SessionTreeError('SESSION_UNAVAILABLE');
  const anchor = state.executions.get(executionId);
  if (!anchor || !visibleAnchor(state, parent, anchor))
    throw new SessionTreeError('ANCHOR_NOT_VISIBLE');
  if (anchor.status !== 'COMPLETED' || anchor.activeRecoveryId)
    throw new SessionTreeError('ANCHOR_NOT_COMPLETED');
  if (anchor.loopKind && anchor.loopKind !== loopKind)
    throw new SessionTreeError('BINDING_UNAVAILABLE');
  if (!base || !anchor.contextCommit)
    throw new SessionTreeError('ANCHOR_CONTEXT_UNAVAILABLE');
  try {
    copyHistory(contextSnapshot(base).messages);
  } catch {
    throw new SessionTreeError('ANCHOR_CONTEXT_UNAVAILABLE');
  }
  const { skillIds } = anchor.contextCommit;
  // An explicit selection is durable. A request catalog can omit temporarily
  // hidden controls, so preserve those without adding newly registered tools.
  const selected =
    anchor.allowedNames ??
    (anchor.requestTools && [
      ...new Set([
        ...anchor.requestTools.map((tool) => tool.name),
        ...(skillIds.length === 0 ? conditionalToolNames : []),
      ]),
    ]);
  // Rebranching from an ancestor cannot widen a restricted immediate parent.
  const allowedNames =
    parent.allowedNames === undefined
      ? selected
      : parent.allowedNames.filter(
          (name) => selected === undefined || selected.includes(name),
        );
  const model = anchor.model ?? anchor.sessionModelAtCreation;
  if (loopKind === 'default' && !model)
    throw new SessionTreeError('BINDING_UNAVAILABLE');
  const config = {
    ...(model === undefined ? {} : { model }),
    ...(allowedNames === undefined ? {} : { allowedNames }),
    ...(parent.workspaceId === undefined
      ? {}
      : { workspaceId: parent.workspaceId }),
  };
  await validate({ ...config, skillIds, requestTools: anchor.requestTools });
  const drafts: SessionEventDraft[] = [
    {
      type: 'session/created',
      payload: {
        ...config,
        origin: {
          parentSessionId,
          branchFromExecutionId: executionId,
          anchorSessionId: anchor.sessionId,
          anchorContextCommitId: anchor.contextCommit.id,
        },
      },
    },
  ];
  if (skillIds.length)
    drafts.push({ type: 'skill/selection_changed', payload: { skillIds } });
  return drafts;
}

/** Inherited turns follow commit order. Own records retain local creation order. */
export function sessionHistory(
  state: ProjectionState,
  session: SessionProjection,
) {
  const limits = inheritedLimits(state, session);
  const groups = new Map<string, ExecutionProjection[]>();
  const own: ExecutionProjection[] = [];
  for (const item of state.executions.values()) {
    if (item.sessionId === session.sessionId) own.push(item);
    else if (
      item.status === 'COMPLETED' &&
      item.historySequence !== undefined &&
      item.historySequence <= (limits.get(item.sessionId) ?? -1)
    ) {
      const list = groups.get(item.sessionId) ?? [];
      list.push(item);
      groups.set(item.sessionId, list);
    }
  }
  const ancestors = [...limits.keys()]
    .reverse()
    .flatMap((id) =>
      (groups.get(id) ?? []).sort(
        (a, b) => a.historySequence! - b.historySequence!,
      ),
    );
  return Object.freeze(
    [...ancestors, ...own].map((item) =>
      Object.freeze({
        originSessionId: item.sessionId,
        executionId: item.executionId,
        status: item.status,
        inherited: item.sessionId !== session.sessionId,
        contextCommitted: item.contextCommit !== undefined,
      }),
    ),
  );
}
