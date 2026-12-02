/** Durable external invocation facts; absence of a result does not classify outcome. */
export type ToolInvocationPhase = 'prepared' | 'dispatching' | 'finished';
export type ToolInvocationOutcome =
  'not_invoked' | 'confirmed' | 'outcome_unknown';

import type { ToolExecutionContext } from '../../harness/contracts/tool/index.ts';

/** Runtime-only hook; generic Harness ToolHandler remains protocol-independent. */
export const TOOL_INVOCATION_OBSERVER = Symbol('tool-invocation-observer');
export type ToolInvocationObserver = (
  phase: 'dispatching' | 'finished',
  outcome: ToolInvocationOutcome,
) => Promise<void>;
export function invocationObserver(
  context: ToolExecutionContext,
): ToolInvocationObserver | undefined {
  return (
    context as ToolExecutionContext & {
      [TOOL_INVOCATION_OBSERVER]?: ToolInvocationObserver;
    }
  )[TOOL_INVOCATION_OBSERVER];
}
