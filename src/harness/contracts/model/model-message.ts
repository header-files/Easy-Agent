import type { ModelToolCall } from './model-tool.ts';
import type { ArtifactReference } from '../artifact/index.ts';
import type { ToolResultData } from '../tool/index.ts';

/** Provider-neutral media input prepared by Context Manager. */
export interface ModelArtifactInput {
  readonly modality: 'image' | 'audio';
  readonly artifact: ArtifactReference;
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  toolCalls?: ModelToolCall[];
}

export interface ToolResultMessage {
  role: 'tool';
  toolCallId: string;
  content: string;
  /** A tool execution failure, rather than a failed model request. */
  isError?: boolean;
  /** Authoritative tool fact retained in Session history; adapters never receive it directly. */
  data?: ToolResultData;
  /** Derived inputs for a Provider that explicitly supports the modality. */
  artifactInputs?: readonly ModelArtifactInput[];
}

export type ModelMessage =
  SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;
