import type { ArtifactReference } from '../artifact/index.ts';

export type ToolErrorCode =
  | 'tool_not_found'
  | 'invalid_arguments'
  | 'tool_unavailable'
  | 'tool_contract_changed'
  | 'execution_failed';

export interface ToolErrorInfo {
  code: ToolErrorCode;
  message: string;
}

export type ToolJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly ToolJsonValue[]
  | { readonly [key: string]: ToolJsonValue };

export type ToolResultContentBlock =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly metadata?: Readonly<Record<string, ToolJsonValue>>;
    }
  | {
      readonly type: 'artifact';
      readonly sourceType: 'text' | 'image' | 'audio' | 'blob';
      readonly artifact: ArtifactReference;
      readonly metadata?: Readonly<Record<string, ToolJsonValue>>;
    }
  | {
      readonly type: 'resource_link';
      readonly uri: string;
      readonly name?: string;
      readonly description?: string;
      readonly mediaType?: string;
      readonly size?: number;
      readonly metadata?: Readonly<Record<string, ToolJsonValue>>;
    }
  | {
      readonly type: 'embedded_resource';
      readonly uri: string;
      readonly mediaType?: string;
      readonly text?: string;
      readonly artifact?: ArtifactReference;
      readonly metadata?: Readonly<Record<string, ToolJsonValue>>;
    };

/** Full reliable tool fact; `content` on ToolResult remains the model-safe projection. */
export interface ToolResultData {
  readonly content: readonly ToolResultContentBlock[];
  readonly structuredContent?: ToolJsonValue;
}

interface ToolResultBase {
  toolCallId: string;
  name: string;
  content: string;
  data?: ToolResultData;
}

export type ToolResult =
  | (ToolResultBase & {
      status: 'success';
    })
  | (ToolResultBase & {
      status: 'error';
      error: ToolErrorInfo;
    });
