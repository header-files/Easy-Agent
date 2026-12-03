import type { ModelMessage, SystemMessage } from '../model/index.ts';

/** Provider/model input abilities used by context projection. */
export interface ModelCapabilities {
  readonly input: {
    readonly text: true;
    readonly image: boolean;
    readonly audio: boolean;
  };
}

/** Resolves capabilities for the exact model selected by an Execution. */
export interface ModelCapabilitiesResolver {
  resolve(modelId: string): ModelCapabilities;
}

/** A conservative budget for model-visible tool result content. */
export interface ContextTokenBudget {
  readonly maxToolResultTokens: number;
  readonly maxInputTokens?: number;
  readonly safetyMarginTokens?: number;
  /** Deterministic estimate only; no Provider tokenizer is implied. */
  readonly charactersPerToken?: number;
}

export interface ContextProjectionRequest {
  readonly modelId: string;
  readonly messages: readonly ModelMessage[];
  readonly capabilities: ModelCapabilities;
  readonly tokenBudget: ContextTokenBudget;
  readonly protectedMessages?: readonly SystemMessage[];
}

export interface ContextProjection {
  readonly messages: readonly ModelMessage[];
  readonly estimatedToolResultTokens: number;
  readonly estimatedInputTokens?: number;
  readonly truncated: boolean;
}

/** Builds a per-request derived view without changing authoritative history. */
export interface ContextManager {
  project(request: ContextProjectionRequest): ContextProjection;
}
