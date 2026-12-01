import { McpConnectionError } from './errors.ts';

/** SDK-independent MCP tool shape retained by the runtime directory. */
export interface McpToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<Record<string, unknown>>;
  readonly execution?: Readonly<Record<string, unknown>>;
  readonly icons?: readonly Readonly<Record<string, unknown>>[];
  readonly _meta?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export type McpToolDiscoveryErrorCode =
  | 'duplicate_tool_name'
  | 'invalid_tool_definition'
  | 'schema_limit_exceeded'
  | 'tool_limit_exceeded';

export class McpToolDiscoveryError extends McpConnectionError {
  readonly discoveryCode: McpToolDiscoveryErrorCode;

  constructor(discoveryCode: McpToolDiscoveryErrorCode) {
    super('tool_discovery_failed');
    this.name = 'McpToolDiscoveryError';
    this.discoveryCode = discoveryCode;
  }
}

export interface McpToolDiscoveryLimits {
  readonly maxTools: number;
  readonly maxSchemaBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonBytes(value: unknown): number {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  if (serialized === undefined) {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  return Buffer.byteLength(serialized, 'utf8');
}

function assertJsonValue(value: unknown, ancestors = new Set<object>()): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object') {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  if (ancestors.has(value)) {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  if (!Array.isArray(value)) {
    if (!isRecord(value)) {
      throw new McpToolDiscoveryError('invalid_tool_definition');
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new McpToolDiscoveryError('invalid_tool_definition');
    }
  }
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string')) {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  ancestors.add(value);
  for (const nested of Array.isArray(value) ? value : Object.values(value)) {
    assertJsonValue(nested, ancestors);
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

function cloneTool(value: unknown): McpToolDefinition {
  let clone: unknown;
  try {
    clone = structuredClone(value);
  } catch {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  if (!isRecord(clone)) {
    throw new McpToolDiscoveryError('invalid_tool_definition');
  }
  deepFreeze(clone);
  return clone as McpToolDefinition;
}

export function normalizeMcpToolDefinitions(
  values: readonly unknown[],
  limits: McpToolDiscoveryLimits,
): readonly McpToolDefinition[] {
  if (values.length > limits.maxTools) {
    throw new McpToolDiscoveryError('tool_limit_exceeded');
  }

  const names = new Set<string>();
  const tools: McpToolDefinition[] = [];
  for (const value of values) {
    if (!isRecord(value)) {
      throw new McpToolDiscoveryError('invalid_tool_definition');
    }
    const { name, inputSchema, outputSchema } = value;
    if (
      typeof name !== 'string' ||
      name.trim().length === 0 ||
      name.includes('\0') ||
      !isRecord(inputSchema) ||
      (outputSchema !== undefined && !isRecord(outputSchema))
    ) {
      throw new McpToolDiscoveryError('invalid_tool_definition');
    }
    if (names.has(name)) {
      throw new McpToolDiscoveryError('duplicate_tool_name');
    }
    names.add(name);
    if (
      jsonBytes(inputSchema) > limits.maxSchemaBytes ||
      (outputSchema !== undefined &&
        jsonBytes(outputSchema) > limits.maxSchemaBytes)
    ) {
      throw new McpToolDiscoveryError('schema_limit_exceeded');
    }
    assertJsonValue(value);
    jsonBytes(value);
    tools.push(cloneTool(value));
  }

  return Object.freeze(tools);
}
