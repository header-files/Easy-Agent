import type { ModelMessage, ModelParameters } from '../model/index.ts';

export interface AgentLoopSteerInput {
  readonly inboxItemId: string;
  readonly content: string;
}

/** Algorithm-neutral input; model and tools are optional for custom loops. */
export interface AgentLoopContext {
  input: {
    content: string;
  };
  context: {
    messages: readonly ModelMessage[];
    data?: Readonly<Record<string, unknown>>;
  };
  config: {
    model?: {
      name: string;
      parameters?: ModelParameters;
    };
    tools?: {
      allowedNames?: readonly string[];
    };
    extensions?: Readonly<Record<string, unknown>>;
  };
  control: {
    signal: AbortSignal;
    /**
     * Optional Phase 3.3 safe-point hook. A Loop must call this only when it
     * can use every returned input in a subsequent decision.
     */
    acceptSteers?: () => Promise<readonly AgentLoopSteerInput[]>;
  };
  metadata?: {
    sessionId?: string;
    executionId?: string;
    workspaceId?: string;
    /** Durable source when this Execution was created from an Inbox Follow-up. */
    sourceInboxItemId?: string;
  };
}
