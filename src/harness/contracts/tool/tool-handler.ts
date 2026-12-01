import type { ToolResultData } from './tool-result.ts';

export interface ToolExecutionContext {
  toolCallId: string;
  /** Cooperative cancellation; it does not imply side effects were rolled back. */
  signal: AbortSignal;
  workspaceId?: string;
  sessionId?: string;
  executionId?: string;
}

export interface ToolHandlerOutput {
  content: string;
  /** Full reliable result fact; model projection remains `content`. */
  data?: ToolResultData;
  /** Confirmed business error, e.g. a remote tool's `isError: true`. */
  isError?: boolean;
  /** Stable business error reported by a bound tool resource. */
  error?: {
    code: 'tool_unavailable' | 'tool_contract_changed';
    message: string;
  };
}

/** Receives parsed, schema-validated object arguments from the ToolExecutor. */
export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolExecutionContext,
) => ToolHandlerOutput | Promise<ToolHandlerOutput>;
