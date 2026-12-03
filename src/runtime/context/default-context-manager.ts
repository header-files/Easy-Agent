import type {
  ContextManager,
  ContextProjection,
  ContextProjectionRequest,
  ModelCapabilities,
  ModelCapabilitiesResolver,
} from '../../harness/contracts/context/index.ts';
import type {
  ModelArtifactInput,
  ModelMessage,
  ToolResultMessage,
} from '../../harness/contracts/model/index.ts';
import type {
  ToolJsonValue,
  ToolResultContentBlock,
  ToolResultData,
} from '../../harness/contracts/tool/index.ts';
import { normalizeToolResultData } from '../tool/tool-result-data.ts';

const DEFAULT_CHARACTERS_PER_TOKEN = 4;
const MAX_BUDGET = 100_000_000;
const TRUNCATED =
  '\n[Tool result truncated for this model request; complete fact is preserved.]';

export const TEXT_ONLY_MODEL_CAPABILITIES: ModelCapabilities = Object.freeze({
  input: Object.freeze({ text: true as const, image: false, audio: false }),
});

/** Capabilities of the currently implemented built-in Provider adapters. */
export class TextOnlyModelCapabilitiesResolver implements ModelCapabilitiesResolver {
  resolve(modelId: string): ModelCapabilities {
    if (typeof modelId !== 'string' || modelId.trim().length === 0) {
      throw new Error('Invalid model identifier for capability resolution.');
    }
    return TEXT_ONLY_MODEL_CAPABILITIES;
  }
}

interface RenderedToolResult {
  content: string;
  artifactInputs: ModelArtifactInput[];
  artifactIds: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCapabilities(value: unknown): ModelCapabilities {
  if (!record(value) || !record(value.input)) {
    throw new Error('Invalid model capabilities.');
  }
  const { text, image, audio } = value.input;
  if (
    text !== true ||
    typeof image !== 'boolean' ||
    typeof audio !== 'boolean'
  ) {
    throw new Error('Invalid model capabilities.');
  }
  return { input: { text: true, image, audio } };
}

function canonicalJson(value: ToolJsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const objectValue = value as { readonly [key: string]: ToolJsonValue };
  return `{${Object.keys(objectValue)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(objectValue[key]!)}`)
    .join(',')}}`;
}

function duplicatesStructuredJson(
  texts: readonly string[],
  structured: ToolJsonValue,
): boolean {
  const expected = canonicalJson(structured);
  return texts.some((text) => {
    try {
      return canonicalJson(JSON.parse(text) as ToolJsonValue) === expected;
    } catch {
      return text.trim() === JSON.stringify(structured);
    }
  });
}

function artifactLabel(
  block: Extract<ToolResultContentBlock, { type: 'artifact' }>,
  capabilities: ModelCapabilities,
  inputs: ModelArtifactInput[],
): string {
  const { artifact, sourceType } = block;
  const facts = `artifact=${artifact.id}; mediaType=${artifact.mediaType}; size=${artifact.size} bytes`;
  if (sourceType === 'image') {
    if (capabilities.input.image) {
      inputs.push({ modality: 'image', artifact: structuredClone(artifact) });
      return `[Image input attached by Artifact reference: ${facts}]`;
    }
    return `[Image not provided to this model: image input is unsupported; ${facts}]`;
  }
  if (sourceType === 'audio') {
    if (capabilities.input.audio) {
      inputs.push({ modality: 'audio', artifact: structuredClone(artifact) });
      return `[Audio input attached by Artifact reference: ${facts}]`;
    }
    return `[Audio not provided to this model: audio input is unsupported; ${facts}]`;
  }
  return `[Artifact content is not inlined: ${facts}]`;
}

function renderBlock(
  block: ToolResultContentBlock,
  capabilities: ModelCapabilities,
  inputs: ModelArtifactInput[],
): string {
  if (block.type === 'text') return block.text;
  if (block.type === 'artifact') {
    return artifactLabel(block, capabilities, inputs);
  }
  if (block.type === 'resource_link') {
    const facts = [
      block.name === undefined ? undefined : `name=${block.name}`,
      `uri=${block.uri}`,
      block.mediaType === undefined
        ? undefined
        : `mediaType=${block.mediaType}`,
      block.size === undefined ? undefined : `size=${block.size} bytes`,
    ].filter((item): item is string => item !== undefined);
    return `[Resource link preserved without fetching: ${facts.join('; ')}]`;
  }
  if (block.text !== undefined) {
    return `[Embedded resource ${block.uri}]\n${block.text}`;
  }
  const artifact = block.artifact!;
  const sourceType = artifact.mediaType.startsWith('image/')
    ? 'image'
    : artifact.mediaType.startsWith('audio/')
      ? 'audio'
      : 'blob';
  return `[Embedded resource ${block.uri}]\n${artifactLabel(
    { type: 'artifact', sourceType, artifact },
    capabilities,
    inputs,
  )}`;
}

function renderData(
  fallback: string,
  data: ToolResultData,
  capabilities: ModelCapabilities,
): RenderedToolResult {
  const inputs: ModelArtifactInput[] = [];
  const textBlocks = data.content
    .filter(
      (block): block is Extract<ToolResultContentBlock, { type: 'text' }> =>
        block.type === 'text',
    )
    .map((block) => block.text);
  const segments = data.content.map((block) =>
    renderBlock(block, capabilities, inputs),
  );
  if (
    data.structuredContent !== undefined &&
    !duplicatesStructuredJson(textBlocks, data.structuredContent)
  ) {
    segments.push(
      `Structured JSON:\n${JSON.stringify(data.structuredContent)}`,
    );
  }
  return {
    content: segments.length === 0 ? fallback : segments.join('\n\n'),
    artifactInputs: inputs,
    artifactIds: data.content.flatMap((block) => {
      if (block.type === 'artifact') return [block.artifact.id];
      if (block.type === 'embedded_resource' && block.artifact) {
        return [block.artifact.id];
      }
      return [];
    }),
  };
}

function fit(
  content: string,
  remaining: number,
): { content: string; used: number; truncated: boolean } {
  if (content.length <= remaining) {
    return { content, used: content.length, truncated: false };
  }
  if (remaining <= TRUNCATED.length) {
    const omitted =
      '[Tool result omitted from this model request; complete fact is preserved.]';
    const marker =
      remaining >= omitted.length
        ? omitted
        : remaining >= '[omitted]'.length
          ? '[omitted]'
          : '';
    return { content: marker, used: marker.length, truncated: true };
  }
  const prefixLength = remaining - TRUNCATED.length;
  return {
    content: `${content.slice(0, prefixLength)}${TRUNCATED}`,
    used: remaining,
    truncated: true,
  };
}

function copyNonToolMessage(message: ModelMessage): ModelMessage {
  return structuredClone(message);
}

export class ContextBudgetError extends Error {
  readonly code = 'context_budget_exceeded';
  constructor() {
    super(
      'Protected context and the current task exceed the configured input budget.',
    );
    this.name = 'ContextBudgetError';
  }
}

function messageCharacters(message: ModelMessage): number {
  let total = typeof message.content === 'string' ? message.content.length : 0;
  if (message.role === 'assistant' && message.toolCalls) {
    total += message.toolCalls.reduce(
      (sum, call) =>
        sum + call.id.length + call.name.length + call.argumentsJson.length,
      0,
    );
  }
  return total;
}

function applyTotalBudget(
  messages: readonly ModelMessage[],
  protectedMessages: readonly ModelMessage[],
  maxCharacters: number | undefined,
): ModelMessage[] {
  const protectedCopies = protectedMessages.map(copyNonToolMessage);
  if (maxCharacters === undefined) return [...protectedCopies, ...messages];
  const protectedCharacters = protectedCopies.reduce(
    (sum, message) => sum + messageCharacters(message),
    0,
  );
  let currentTaskStart = messages.findLastIndex(
    (message) => message.role === 'user',
  );
  if (currentTaskStart < 0 && messages.length > 0) {
    currentTaskStart = messages.length - 1;
    const current = messages[currentTaskStart]!;
    if (current.role === 'tool') {
      for (let index = currentTaskStart - 1; index >= 0; index--) {
        const candidate = messages[index]!;
        if (
          candidate.role === 'assistant' &&
          candidate.toolCalls?.some((call) => call.id === current.toolCallId)
        ) {
          currentTaskStart = index;
          break;
        }
      }
    }
  }
  const requiredCharacters = messages
    .slice(Math.max(0, currentTaskStart))
    .reduce((sum, message) => sum + messageCharacters(message), 0);
  if (protectedCharacters + requiredCharacters > maxCharacters) {
    throw new ContextBudgetError();
  }
  const selected = [...messages];
  let removableCount = Math.max(0, currentTaskStart);
  let total =
    protectedCharacters +
    selected.reduce((sum, message) => sum + messageCharacters(message), 0);
  while (total > maxCharacters && removableCount > 0) {
    const first = selected[0]!;
    let count = 1;
    if (first.role === 'user') {
      const nextUser = selected.findIndex(
        (message, index) =>
          index > 0 && index < removableCount && message.role === 'user',
      );
      count = nextUser < 0 ? removableCount : nextUser;
    } else if (first.role === 'assistant' && first.toolCalls?.length) {
      const ids = new Set(first.toolCalls.map((call) => call.id));
      while (
        count < removableCount &&
        selected[count]?.role === 'tool' &&
        ids.has((selected[count] as ToolResultMessage).toolCallId)
      ) {
        count += 1;
      }
    }
    const removed = selected.splice(0, count);
    removableCount -= count;
    total -= removed.reduce(
      (sum, message) => sum + messageCharacters(message),
      0,
    );
  }
  if (total > maxCharacters) throw new ContextBudgetError();
  return [...protectedCopies, ...selected];
}

/**
 * Minimal Phase 2.5 context implementation. It trims only derived tool-result
 * text and never summarizes or replaces authoritative Session history.
 */
export class DefaultContextManager implements ContextManager {
  project(request: ContextProjectionRequest): ContextProjection {
    if (
      !record(request) ||
      typeof request.modelId !== 'string' ||
      request.modelId.trim().length === 0 ||
      !Array.isArray(request.messages)
    ) {
      throw new Error('Invalid context projection request.');
    }
    const capabilities = validateCapabilities(request.capabilities);
    const budget = request.tokenBudget;
    if (!record(budget)) throw new Error('Invalid context token budget.');
    const maxTokens = budget.maxToolResultTokens;
    const charactersPerToken =
      budget.charactersPerToken ?? DEFAULT_CHARACTERS_PER_TOKEN;
    if (
      !Number.isSafeInteger(maxTokens) ||
      maxTokens <= 0 ||
      maxTokens > MAX_BUDGET ||
      !Number.isSafeInteger(charactersPerToken) ||
      charactersPerToken < 1 ||
      charactersPerToken > 16
    ) {
      throw new Error('Invalid context token budget.');
    }
    const maxInputTokens = budget.maxInputTokens;
    const safetyMarginTokens = budget.safetyMarginTokens ?? 0;
    if (
      (maxInputTokens !== undefined &&
        (!Number.isSafeInteger(maxInputTokens) ||
          maxInputTokens <= 0 ||
          maxInputTokens > MAX_BUDGET)) ||
      !Number.isSafeInteger(safetyMarginTokens) ||
      safetyMarginTokens < 0 ||
      (maxInputTokens !== undefined && safetyMarginTokens >= maxInputTokens)
    ) {
      throw new Error('Invalid context token budget.');
    }
    const protectedMessages = request.protectedMessages ?? [];
    if (
      !Array.isArray(protectedMessages) ||
      protectedMessages.some(
        (message) =>
          message.role !== 'system' || typeof message.content !== 'string',
      )
    ) {
      throw new Error('Invalid protected context messages.');
    }
    let remaining = maxTokens * charactersPerToken;
    let used = 0;
    let truncated = false;
    const messages: ModelMessage[] = new Array(request.messages.length);
    // Prefer the most recent tool facts when a conversation exceeds the budget.
    for (let index = request.messages.length - 1; index >= 0; index--) {
      const message = request.messages[index]!;
      if (message.role !== 'tool') {
        messages[index] = copyNonToolMessage(message);
        continue;
      }
      const normalizedData =
        message.data === undefined
          ? undefined
          : normalizeToolResultData(message.data);
      const rendered =
        normalizedData === undefined
          ? { content: message.content, artifactInputs: [], artifactIds: [] }
          : renderData(message.content, normalizedData, capabilities);
      const fitted = fit(rendered.content, remaining);
      const missingArtifactIds = rendered.artifactIds.filter(
        (id) => !fitted.content.includes(id),
      );
      const artifactSuffix =
        missingArtifactIds.length === 0
          ? ''
          : `\n[Preserved Artifact references: ${missingArtifactIds.join(', ')}]`;
      // Reserve complete reference labels inside the same text budget. When
      // even a reference cannot fit, it remains in the authoritative fact.
      const suffix =
        fitted.truncated && artifactSuffix.length <= remaining
          ? artifactSuffix
          : '';
      const bounded =
        suffix.length === 0
          ? fitted
          : fit(rendered.content, remaining - suffix.length);
      const content = `${bounded.content}${suffix}`;
      remaining -= content.length;
      used += content.length;
      truncated ||= bounded.truncated;
      messages[index] = {
        role: 'tool',
        toolCallId: message.toolCallId,
        content,
        ...(message.isError === undefined ? {} : { isError: message.isError }),
        ...(rendered.artifactInputs.length === 0
          ? {}
          : { artifactInputs: rendered.artifactInputs }),
      } satisfies ToolResultMessage;
    }
    const maxCharacters =
      maxInputTokens === undefined
        ? undefined
        : (maxInputTokens - safetyMarginTokens) * charactersPerToken;
    const projected = applyTotalBudget(
      messages,
      protectedMessages,
      maxCharacters,
    );
    return {
      messages: projected,
      estimatedToolResultTokens: Math.ceil(used / charactersPerToken),
      ...(maxInputTokens === undefined
        ? {}
        : {
            estimatedInputTokens: Math.ceil(
              projected.reduce(
                (sum, message) => sum + messageCharacters(message),
                0,
              ) / charactersPerToken,
            ),
          }),
      truncated,
    };
  }
}
