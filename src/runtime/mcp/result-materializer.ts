import { Buffer } from 'node:buffer';
import type { ArtifactReference } from '../../harness/contracts/artifact/index.ts';
import type {
  ToolJsonValue,
  ToolResultContentBlock,
  ToolResultData,
} from '../../harness/contracts/tool/index.ts';
import { McpToolResultProjectionError } from './tool-call.ts';
import type { McpToolCallResult } from './tool-call.ts';

export interface McpArtifactWriter {
  put(input: Uint8Array, mediaType: string): Promise<ArtifactReference>;
}

export interface McpResultMaterializerOptions {
  readonly artifactStore?: McpArtifactWriter;
  readonly maxBlocks?: number;
  readonly maxTotalBytes?: number;
  readonly maxStructuredBytes?: number;
  readonly maxInlineTextBytes?: number;
  readonly maxJsonDepth?: number;
}

export interface MaterializedMcpToolResult {
  readonly content: string;
  readonly data: ToolResultData;
  readonly isError: boolean;
}

const DEFAULT_MAX_BLOCKS = 128;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_STRUCTURED_BYTES = 1024 * 1024;
const DEFAULT_MAX_INLINE_TEXT_BYTES = 64 * 1024;
const DEFAULT_MAX_JSON_DEPTH = 64;
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function limit(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new TypeError(
      'MCP result materializer limits must be positive integers.',
    );
  }
  return result;
}

function json(value: unknown, maxDepth: number, depth = 0): ToolJsonValue {
  if (depth > maxDepth)
    throw new McpToolResultProjectionError('invalid_result');
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value as ToolJsonValue;
  }
  if (Array.isArray(value)) {
    return value.map((item) => json(item, maxDepth, depth + 1));
  }
  if (!record(value)) throw new McpToolResultProjectionError('invalid_result');
  const result: Record<string, ToolJsonValue> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: json(value[key], maxDepth, depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

function metadata(
  source: Record<string, unknown>,
  omitted: readonly string[],
  maxDepth: number,
): Readonly<Record<string, ToolJsonValue>> | undefined {
  const result: Record<string, ToolJsonValue> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!omitted.includes(key))
      Object.defineProperty(result, key, {
        value: json(value, maxDepth),
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function text(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new McpToolResultProjectionError('invalid_result');
  }
  return value;
}

function nonEmptyText(value: unknown): string {
  const result = text(value);
  if (result === undefined || result.length === 0) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  return result;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function decodeBase64(value: unknown, maxDecodedBytes: number): Uint8Array {
  if (typeof value === 'string') {
    const decodedBytes =
      (value.length / 4) * 3 -
      (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0);
    if (decodedBytes > maxDecodedBytes)
      throw new McpToolResultProjectionError('capacity_exceeded');
  }
  if (
    typeof value !== 'string' ||
    value.length % 4 !== 0 ||
    !BASE64.test(value)
  ) {
    throw new McpToolResultProjectionError('invalid_result');
  }
  return Buffer.from(value, 'base64');
}

function requireStore(store: McpArtifactWriter | undefined): McpArtifactWriter {
  if (!store) {
    throw new McpToolResultProjectionError('rich_content_unsupported');
  }
  return store;
}

/**
 * Convert SDK-independent MCP content into a reliable generic ToolResult fact.
 * Binary/large payloads become immutable Artifacts; `content` stays a safe text
 * projection until capability-aware Context projection lands in Phase 2.5.8.
 */
export async function materializeMcpToolResult(
  result: McpToolCallResult,
  options: McpResultMaterializerOptions = {},
): Promise<MaterializedMcpToolResult> {
  const maxBlocks = limit(options.maxBlocks, DEFAULT_MAX_BLOCKS);
  const maxTotalBytes = limit(options.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
  const maxStructuredBytes = limit(
    options.maxStructuredBytes,
    DEFAULT_MAX_STRUCTURED_BYTES,
  );
  const maxInlineTextBytes = limit(
    options.maxInlineTextBytes,
    DEFAULT_MAX_INLINE_TEXT_BYTES,
  );
  const maxJsonDepth = limit(options.maxJsonDepth, DEFAULT_MAX_JSON_DEPTH);
  if (result.content.length > maxBlocks) {
    throw new McpToolResultProjectionError('capacity_exceeded');
  }

  let consumedBytes = 0;
  const account = (size: number): void => {
    consumedBytes += size;
    if (consumedBytes > maxTotalBytes) {
      throw new McpToolResultProjectionError('capacity_exceeded');
    }
  };
  const accountJson = (value: unknown): void => {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new McpToolResultProjectionError('invalid_result');
    }
    account(byteLength(serialized));
  };
  const blocks: ToolResultContentBlock[] = [];
  const projection: string[] = [];

  for (const raw of result.content) {
    if (!record(raw) || typeof raw.type !== 'string') {
      throw new McpToolResultProjectionError('invalid_result');
    }
    if (raw.type === 'text') {
      const value = text(raw.text);
      if (value === undefined) {
        throw new McpToolResultProjectionError('invalid_result');
      }
      account(byteLength(value));
      const bytes = Buffer.from(value, 'utf8');
      const meta = metadata(raw, ['type', 'text'], maxJsonDepth);
      if (meta) accountJson(meta);
      if (bytes.byteLength <= maxInlineTextBytes) {
        blocks.push({
          type: 'text',
          text: value,
          ...(meta === undefined ? {} : { metadata: meta }),
        });
        projection.push(value);
      } else {
        const artifact = await requireStore(options.artifactStore).put(
          bytes,
          'text/plain;charset=utf-8',
        );
        blocks.push({
          type: 'artifact',
          sourceType: 'text',
          artifact,
          ...(meta === undefined ? {} : { metadata: meta }),
        });
        projection.push(
          `[Text artifact ${artifact.id}, ${artifact.size} bytes]`,
        );
      }
      continue;
    }
    if (raw.type === 'image' || raw.type === 'audio') {
      const mediaType = nonEmptyText(raw.mimeType);
      const bytes = decodeBase64(raw.data, maxTotalBytes - consumedBytes);
      account(bytes.byteLength);
      const artifact = await requireStore(options.artifactStore).put(
        bytes,
        mediaType,
      );
      const meta = metadata(raw, ['type', 'data', 'mimeType'], maxJsonDepth);
      account(byteLength(mediaType));
      if (meta) accountJson(meta);
      blocks.push({
        type: 'artifact',
        sourceType: raw.type,
        artifact,
        ...(meta === undefined ? {} : { metadata: meta }),
      });
      projection.push(
        `[${raw.type === 'image' ? 'Image' : 'Audio'} artifact ${artifact.id}, ${mediaType}, ${artifact.size} bytes]`,
      );
      continue;
    }
    if (raw.type === 'resource_link') {
      const uri = nonEmptyText(raw.uri);
      const name = text(raw.name);
      const description = text(raw.description);
      const mediaType = text(raw.mimeType);
      if (
        raw.size !== undefined &&
        (!Number.isSafeInteger(raw.size) || (raw.size as number) < 0)
      ) {
        throw new McpToolResultProjectionError('invalid_result');
      }
      const meta = metadata(
        raw,
        ['type', 'uri', 'name', 'description', 'mimeType', 'size'],
        maxJsonDepth,
      );
      const block: ToolResultContentBlock = {
        type: 'resource_link',
        uri,
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        ...(mediaType === undefined ? {} : { mediaType }),
        ...(raw.size === undefined ? {} : { size: raw.size as number }),
        ...(meta === undefined ? {} : { metadata: meta }),
      };
      accountJson(block);
      blocks.push(block);
      projection.push(`[Resource link ${name ?? uri}: ${uri}]`);
      continue;
    }
    if (raw.type === 'resource') {
      if (!record(raw.resource)) {
        throw new McpToolResultProjectionError('invalid_result');
      }
      const resource = raw.resource;
      const uri = nonEmptyText(resource.uri);
      const mediaType = text(resource.mimeType);
      const resourceText = text(resource.text);
      const hasBlob = resource.blob !== undefined;
      if ((resourceText === undefined) === !hasBlob) {
        throw new McpToolResultProjectionError('invalid_result');
      }
      const resourceMetadata = metadata(
        resource,
        ['uri', 'mimeType', 'text', 'blob'],
        maxJsonDepth,
      );
      const blockMetadata = metadata(raw, ['type', 'resource'], maxJsonDepth);
      const meta: Record<string, ToolJsonValue> = {
        ...(resourceMetadata === undefined
          ? {}
          : { resource: resourceMetadata }),
        ...(blockMetadata === undefined ? {} : { block: blockMetadata }),
      };
      account(byteLength(uri));
      if (mediaType) account(byteLength(mediaType));
      if (Object.keys(meta).length > 0) accountJson(meta);
      if (resourceText !== undefined) {
        account(byteLength(resourceText));
        const bytes = Buffer.from(resourceText, 'utf8');
        if (bytes.byteLength <= maxInlineTextBytes) {
          blocks.push({
            type: 'embedded_resource',
            uri,
            ...(mediaType === undefined ? {} : { mediaType }),
            text: resourceText,
            ...(Object.keys(meta).length === 0 ? {} : { metadata: meta }),
          });
        } else {
          const artifact = await requireStore(options.artifactStore).put(
            bytes,
            mediaType ?? 'text/plain;charset=utf-8',
          );
          blocks.push({
            type: 'embedded_resource',
            uri,
            ...(mediaType === undefined ? {} : { mediaType }),
            artifact,
            ...(Object.keys(meta).length === 0 ? {} : { metadata: meta }),
          });
        }
        projection.push(`[Embedded resource ${uri}]`);
      } else {
        const bytes = decodeBase64(
          resource.blob,
          maxTotalBytes - consumedBytes,
        );
        account(bytes.byteLength);
        const artifact = await requireStore(options.artifactStore).put(
          bytes,
          mediaType ?? 'application/octet-stream',
        );
        blocks.push({
          type: 'embedded_resource',
          uri,
          ...(mediaType === undefined ? {} : { mediaType }),
          artifact,
          ...(Object.keys(meta).length === 0 ? {} : { metadata: meta }),
        });
        projection.push(`[Embedded resource ${uri}, artifact ${artifact.id}]`);
      }
      continue;
    }
    throw new McpToolResultProjectionError('invalid_result');
  }

  let structuredContent: ToolJsonValue | undefined;
  if (result.structuredContent !== undefined) {
    structuredContent = json(result.structuredContent, maxJsonDepth);
    const serialized = JSON.stringify(structuredContent);
    if (
      serialized === undefined ||
      byteLength(serialized) > maxStructuredBytes
    ) {
      throw new McpToolResultProjectionError('capacity_exceeded');
    }
    account(byteLength(serialized));
    projection.push(`[Structured content]\n${serialized}`);
  }

  const data: ToolResultData = Object.freeze({
    content: Object.freeze(blocks),
    ...(structuredContent === undefined ? {} : { structuredContent }),
  });
  return Object.freeze({
    content: projection.join('\n\n'),
    data,
    isError: result.isError,
  });
}
