import type {
  ModelMessage,
  ModelResponse,
} from '../../harness/contracts/model/index.ts';
import type {
  ExecutionProjection,
  ProjectionState,
} from '../../runtime/persistence/index.ts';
import { copyResponse, copyMessage, copyHistory } from '../loops/snapshots.ts';

export interface ResumePoint {
  readonly messages: ModelMessage[];
  readonly modelCallIndex: number;
  readonly response?: ModelResponse;
  readonly completedTools: ModelMessage[];
  readonly contracts: readonly unknown[];
  readonly retryTool: boolean;
  readonly retriesUsed: number;
  readonly toolContracts?: readonly string[];
  readonly finishOnly: boolean;
  readonly finalResponse: boolean;
}

export function eligibility(
  execution: ExecutionProjection | undefined,
  sessionId: string,
) {
  if (!execution || execution.sessionId !== sessionId) return 'NOT_FOUND';
  if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(execution.status))
    return 'ALREADY_TERMINAL';
  if (!['INTERRUPTED', 'RECOVERING'].includes(execution.status))
    return 'SESSION_BUSY';
  return undefined;
}

export function analyze(
  state: ProjectionState,
  execution: ExecutionProjection,
) {
  if (execution.cancelRequested) return 'CANCEL_REQUESTED';
  const session = state.sessions.get(execution.sessionId);
  if (!session || session.removed) return 'NOT_FOUND';
  if ((session.contextSequence ?? 0) > execution.baseSequence)
    return 'SESSION_HISTORY_ADVANCED';
  if (
    session.workspaceId &&
    state.workspaces.get(session.workspaceId)?.safety !== 'NORMAL'
  )
    return 'WORKSPACE_UNSAFE';
  const facts = execution.facts;
  if (
    state.skillActivations.some(
      (a) =>
        a.sessionId === execution.sessionId &&
        a.executionId === execution.executionId,
    ) ||
    facts[0]?.payload.explicitActivationId !== undefined ||
    state.sessionSkillSelections.get(execution.sessionId)?.length
  )
    return 'SKILL_BINDING_REQUIRED';
  if (
    !execution.model ||
    execution.input === undefined ||
    facts[0]?.payload.loop !== 'default' ||
    facts.some(
      (f) => f.type === 'execution/started' && f.payload.loop !== 'default',
    )
  )
    return 'UNSUPPORTED_LOOP';
  let approval: string | undefined;
  for (const { type, payload } of facts) {
    if (type === 'approval/requested') {
      if (approval !== undefined || typeof payload.toolCallId !== 'string')
        return 'APPROVAL_RECOVERY_REQUIRED';
      approval = payload.toolCallId;
    }
    if (type === 'approval/resolved') {
      if (
        !approval ||
        payload.toolCallId !== approval ||
        ![
          'APPROVED',
          'rejected',
          'expired',
          'cancelled',
          'unavailable',
          'invalid_request',
        ].includes(String(payload.status))
      )
        return 'APPROVAL_RECOVERY_REQUIRED';
      approval = undefined;
    }
  }
  if (approval !== undefined) return 'APPROVAL_RECOVERY_REQUIRED';
  return undefined;
}

/** Fold one Execution in sequence order. A provider may reuse toolCallId across rounds. */
export function planRecovery(
  state: ProjectionState,
  execution: ExecutionProjection,
  modelAvailable: boolean,
) {
  const messages: ModelMessage[] = [];
  let modelCallIndex = 0;
  let response: ModelResponse | undefined;
  let contracts: readonly unknown[] = [];
  let completedTools: ModelMessage[] = [];
  let requesting = false;
  let retryTool = false;
  let calling = false;
  let notInvoked = false;
  let retriesUsed = 0;
  let toolContracts: readonly string[] | undefined;
  let invalidCatalog = false;
  let lastFailure = false;
  const incomplete = 'INCOMPLETE_FACTS';
  try {
    for (const { type, id, payload } of execution.facts) {
      const call = response?.message.toolCalls?.[completedTools.length];
      switch (type) {
        case 'llm/request': {
          if (
            lastFailure ||
            response ||
            calling ||
            payload.model !== execution.model ||
            payload.modelCallIndex !== modelCallIndex + 1
          )
            return incomplete;
          const catalog = payload.toolContracts;
          const previous = toolContracts;
          if (
            !Array.isArray(catalog) ||
            catalog.length !== payload.toolCount ||
            !catalog.every(
              (item) => typeof item === 'string' && /^[0-9a-f]{64}$/.test(item),
            ) ||
            (previous &&
              (catalog.length !== previous.length ||
                catalog.some((item, i) => item !== previous[i])))
          )
            invalidCatalog = true;
          else toolContracts = catalog;
          requesting = true;
          lastFailure = false;
          break;
        }
        case 'llm/failed':
          if (!requesting || payload.modelCallIndex !== modelCallIndex + 1)
            return incomplete;
          requesting = false;
          lastFailure = payload.retry !== true;
          if (!lastFailure) retriesUsed++;
          break;
        case 'llm/response':
          if (!requesting || payload.modelCallIndex !== modelCallIndex + 1)
            return incomplete;
          requesting = false;
          modelCallIndex++;
          retriesUsed = 0;
          response = copyResponse({ ...payload, model: execution.model });
          contracts = Array.isArray(payload.contracts) ? payload.contracts : [];
          if (
            (response.finishReason === 'tool_calls') !==
            Boolean(response.message.toolCalls?.length)
          )
            return incomplete;
          break;
        case 'tool/call':
          if (
            !call ||
            payload.toolCallId !== call.id ||
            payload.name !== call.name ||
            (calling && !retryTool && !notInvoked)
          )
            return incomplete;
          calling = true;
          notInvoked =
            payload.invocationPhase === 'prepared' &&
            payload.invocationOutcome === 'not_invoked';
          retryTool =
            payload.recoverySafety === 'RETRYABLE' &&
            payload.binding === undefined;
          break;
        case 'tool/invocation':
          notInvoked = false;
          if (!calling || !call || call.id !== payload.toolCallId)
            return incomplete;
          break;
        case 'approval/requested':
        case 'approval/resolved':
          // Never bypass a decision (including a rejection) by starting over.
          notInvoked = false;
          if (!calling || !call || call.id !== payload.toolCallId)
            return incomplete;
          break;
        case 'tool/result': {
          const result = state.toolResults.get(id);
          if (
            !call ||
            !result ||
            result.toolCallId !== call.id ||
            result.name !== call.name ||
            !response
          )
            return incomplete;
          if (payload.invocationOutcome === 'outcome_unknown' && !retryTool)
            return 'UNSAFE_UNKNOWN';
          completedTools.push(
            copyMessage({
              role: 'tool',
              content: result.content,
              toolCallId: call.id,
              isError: result.status === 'error',
              ...(result.data ? { data: result.data } : {}),
            }),
          );
          calling = false;
          notInvoked = false;
          retryTool = false;
          if (completedTools.length === response.message.toolCalls!.length) {
            messages.push(response.message, ...completedTools);
            completedTools = [];
            response = undefined;
          }
          break;
        }
        case 'steer/accepted':
          if (
            calling ||
            typeof payload.content !== 'string' ||
            (response && response.finishReason !== 'stop')
          )
            return incomplete;
          if (response) messages.push(response.message);
          response = undefined;
          messages.push({ role: 'user', content: payload.content });
          break;
      }
    }
    if (lastFailure) return 'MODEL_FAILED';
    if (calling && !retryTool && !notInvoked) return 'UNSAFE_UNKNOWN';
    const finalResponse =
      response !== undefined && response.finishReason !== 'tool_calls';
    if (!modelAvailable && !finalResponse) return 'MODEL_UNAVAILABLE';
    if (invalidCatalog && !finalResponse) return 'UNVERIFIED_BINDING';
    copyHistory(messages);
    const session = state.sessions.get(execution.sessionId)!;
    const history = copyHistory(
      session.committedMessages ?? [
        ...(session.initialContext?.messages ?? []),
        ...(state.messagesBySession.get(execution.sessionId) ?? []),
      ],
    );
    const cursor: ResumePoint = {
      messages,
      modelCallIndex,
      completedTools,
      contracts,
      retryTool: retryTool && !notInvoked,
      retriesUsed,
      finalResponse,
      finishOnly: invalidCatalog || !modelAvailable,
      ...(toolContracts ? { toolContracts } : {}),
      ...(response ? { response } : {}),
    };
    const resumePoint = response
      ? response.finishReason === 'tool_calls'
        ? cursor.retryTool
          ? 'RETRY_SAFE_TOOL'
          : 'NEXT_TOOL'
        : 'FINISH_RESPONSE'
      : requesting || retriesUsed > 0
        ? 'RETRY_MODEL'
        : 'NEXT_MODEL';
    const data = session.messagesAuthoritative
      ? session.committedContextData
      : session.initialContext?.data;
    return {
      cursor,
      resumePoint,
      context: { messages: history, ...(data === undefined ? {} : { data }) },
    };
  } catch {
    return incomplete;
  }
}
