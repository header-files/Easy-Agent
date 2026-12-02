import { measureMcpJson, McpJsonCapacityError } from './json-capacity.ts';
/** SDK-independent input for a single MCP tools/call request. */
export interface McpToolCallInput {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** A validated MCP result content block retained without SDK types. */
export type McpToolResultContent = Readonly<Record<string, unknown>>;

/** SDK-independent tools/call result retained before generic materialization. */
export interface McpToolCallResult {
  readonly content: readonly McpToolResultContent[];
  readonly structuredContent?: unknown;
  readonly isError: boolean;
}

export type McpToolResultProjectionErrorCode =
  'invalid_result' | 'rich_content_unsupported' | 'capacity_exceeded';

export class McpToolResultProjectionError extends Error {
  readonly code: McpToolResultProjectionErrorCode;

  constructor(code: McpToolResultProjectionErrorCode) {
    super(
      code === 'rich_content_unsupported'
        ? 'MCP rich tool results require Artifact Store support.'
        : code === 'capacity_exceeded'
          ? 'MCP tool result exceeds configured capacity.'
          : 'MCP tool returned an invalid result.',
    );
    this.name = 'McpToolResultProjectionError';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertJson(value: unknown, ancestors = new Set<object>()): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  if (
    !Array.isArray(value) &&
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  ancestors.add(value);
  for (const nested of Array.isArray(value) ? value : Object.values(value)) {
    assertJson(nested, ancestors);
  }
  ancestors.delete(value);
}

function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return;
  }
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
}

export function normalizeMcpToolCallResult(value: unknown): McpToolCallResult {
  let clone: unknown;
  try {
    if (!isRecord(value) || !Array.isArray(value.content))
      throw new McpToolResultProjectionError('invalid_result');
    if (value.content.length > 128)
      throw new McpToolResultProjectionError('capacity_exceeded');
    if (value.structuredContent !== undefined)
      measureMcpJson(value.structuredContent, 1024 * 1024);
    measureMcpJson(value, 64 * 1024 * 1024);
    clone = structuredClone(value);
  } catch (error) {
    if (error instanceof McpToolResultProjectionError) throw error;
    if (error instanceof McpJsonCapacityError && error.kind === 'capacity')
      throw new McpToolResultProjectionError('capacity_exceeded');
    throw new McpToolResultProjectionError('invalid_result');
  }
  if (!isRecord(clone) || !Array.isArray(clone.content)) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  const isError = clone.isError ?? false;
  if (typeof isError !== 'boolean' || !clone.content.every(isRecord)) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  assertJson(clone.content);
  if (clone.structuredContent !== undefined) {
    assertJson(clone.structuredContent);
  }
  const result: McpToolCallResult = {
    content: clone.content as McpToolResultContent[],
    isError,
    ...(clone.structuredContent === undefined
      ? {}
      : { structuredContent: clone.structuredContent }),
  };
  deepFreeze(result);
  return result;
}

/**
 * Temporary string projection for the existing ToolResult contract.
 * Non-text blocks fail explicitly instead of leaking base64 or pretending data was kept.
 */
export function projectMcpToolResultToText(result: McpToolCallResult): string {
  const text: string[] = [];
  for (const block of result.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') {
      throw new McpToolResultProjectionError('rich_content_unsupported');
    }
    text.push(block.text);
  }
  const plain = text.join('\n');
  if (result.structuredContent === undefined) return plain;
  let structured: string;
  try {
    structured = JSON.stringify(result.structuredContent);
  } catch {
    throw new McpToolResultProjectionError('invalid_result');
  }
  if (structured === undefined) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  return plain.length === 0
    ? structured
    : `${plain}\n\n[Structured content]\n${structured}`;
}
