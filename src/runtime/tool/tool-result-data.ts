import type {
  ToolJsonValue,
  ToolResultContentBlock,
  ToolResultData,
} from '../../harness/contracts/tool/index.ts';

const HASH = /^[a-f0-9]{64}$/;

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function json(value: unknown, depth = 0): ToolJsonValue {
  if (depth > 64) throw new Error('Invalid tool result data.');
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value as ToolJsonValue;
  }
  if (Array.isArray(value)) return value.map((item) => json(item, depth + 1));
  if (!record(value)) throw new Error('Invalid tool result data.');
  const result: Record<string, ToolJsonValue> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: json(value[key], depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Invalid tool result data.');
  return value;
}

function artifact(value: unknown) {
  if (!record(value)) throw new Error('Invalid tool result data.');
  const { id, sha256, size, mediaType } = value;
  if (
    typeof sha256 !== 'string' ||
    !HASH.test(sha256) ||
    id !== `sha256:${sha256}` ||
    !Number.isSafeInteger(size) ||
    (size as number) < 0 ||
    typeof mediaType !== 'string' ||
    mediaType.length === 0
  ) {
    throw new Error('Invalid tool result data.');
  }
  return { id: id as string, sha256, size: size as number, mediaType };
}

function metadata(value: unknown) {
  if (value === undefined) return undefined;
  const normalized = json(value);
  if (!record(normalized)) throw new Error('Invalid tool result data.');
  return normalized;
}

function block(value: unknown): ToolResultContentBlock {
  if (!record(value) || typeof value.type !== 'string') {
    throw new Error('Invalid tool result data.');
  }
  const meta = metadata(value.metadata);
  if (value.type === 'text') {
    if (typeof value.text !== 'string') {
      throw new Error('Invalid tool result data.');
    }
    return {
      type: 'text',
      text: value.text,
      ...(meta ? { metadata: meta } : {}),
    };
  }
  if (value.type === 'artifact') {
    if (
      !['text', 'image', 'audio', 'blob'].includes(String(value.sourceType))
    ) {
      throw new Error('Invalid tool result data.');
    }
    return {
      type: 'artifact',
      sourceType: value.sourceType as 'text' | 'image' | 'audio' | 'blob',
      artifact: artifact(value.artifact),
      ...(meta ? { metadata: meta } : {}),
    };
  }
  if (value.type === 'resource_link') {
    if (typeof value.uri !== 'string' || value.uri.length === 0) {
      throw new Error('Invalid tool result data.');
    }
    const size = value.size;
    if (
      size !== undefined &&
      (!Number.isSafeInteger(size) || (size as number) < 0)
    ) {
      throw new Error('Invalid tool result data.');
    }
    const name = optionalText(value.name);
    const description = optionalText(value.description);
    const mediaType = optionalText(value.mediaType);
    return {
      type: 'resource_link',
      uri: value.uri,
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(size === undefined ? {} : { size: size as number }),
      ...(meta ? { metadata: meta } : {}),
    };
  }
  if (value.type === 'embedded_resource') {
    if (typeof value.uri !== 'string' || value.uri.length === 0) {
      throw new Error('Invalid tool result data.');
    }
    const text = optionalText(value.text);
    const ref =
      value.artifact === undefined ? undefined : artifact(value.artifact);
    if ((text === undefined) === (ref === undefined)) {
      throw new Error('Invalid tool result data.');
    }
    const mediaType = optionalText(value.mediaType);
    return {
      type: 'embedded_resource',
      uri: value.uri,
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(text === undefined ? {} : { text }),
      ...(ref === undefined ? {} : { artifact: ref }),
      ...(meta ? { metadata: meta } : {}),
    };
  }
  throw new Error('Invalid tool result data.');
}

export function normalizeToolResultData(value: unknown): ToolResultData {
  if (!record(value) || !Array.isArray(value.content)) {
    throw new Error('Invalid tool result data.');
  }
  return structuredClone({
    content: value.content.map(block),
    ...(value.structuredContent === undefined
      ? {}
      : { structuredContent: json(value.structuredContent) }),
  });
}
