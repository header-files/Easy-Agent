import { createHash } from 'node:crypto';
import type { ResumePoint } from '../recovery/analyze.ts';
import { GuardedToolExecutor } from '../../runtime/tool/guarded-tool-executor.ts';
import {
  bindingProvenance,
  bindingRuntimeMeta,
} from '../../runtime/tool/default-tool-registry.ts';
import { stableStringify } from '../../runtime/persistence/durable-fs.ts';
import type { ToolCatalog } from '../../harness/contracts/tool/index.ts';
import {
  ModelError,
  type ModelClient,
  type ModelResponse,
} from '../../harness/contracts/model/index.ts';
import type {
  ContextManager,
  ModelCapabilities,
  ModelCapabilitiesResolver,
} from '../../harness/contracts/context/index.ts';
import type { SystemMessage } from '../../harness/contracts/model/index.ts';
import type {
  AgentLoop,
  AgentLoopContext,
  AgentLoopEvent,
  AgentLoopResult,
} from '../../harness/contracts/agent-loop/index.ts';
import type {
  ToolExecutor,
  ToolBindingLease,
  ToolRegistry,
} from '../../harness/contracts/tool/index.ts';
import type { PersistenceBridge } from '../../runtime/persistence/index.ts';
import {
  DefaultContextManager,
  TextOnlyModelCapabilitiesResolver,
} from '../../runtime/context/index.ts';
import { toToolResultMessage } from '../../runtime/tool/model-bridge.ts';
import { prepare, type ExecutionToolScope } from './prepare.ts';
import { controlledRun, type LoopControl } from './control.ts';
import { acquireToolBindings } from './tool-bindings.ts';
import {
  copyData,
  copyEvent,
  copyMessage,
  copyResponse,
  copyToolResult,
  invalidResponse,
} from './snapshots.ts';

function contract(tools: ToolCatalog, name: string) {
  const tool = tools.get(name);
  if (!tool) return null;
  if (!bindingRuntimeMeta(tool)?.recoveryRevision && !bindingProvenance(tool))
    return null;
  const definition = {
    spec: tool.spec,
    meta: bindingRuntimeMeta(tool) ?? null,
    binding: bindingProvenance(tool) ?? null,
  };
  return createHash('sha256').update(stableStringify(definition)).digest('hex');
}

function matches(
  tools: ToolCatalog,
  cursor: ResumePoint,
  definitions: readonly { name: string }[],
) {
  const catalog = cursor.toolContracts;
  if (
    catalog &&
    (catalog.length !== definitions.length ||
      definitions.some((tool, i) => catalog[i] !== contract(tools, tool.name)))
  )
    return false;
  const calls = cursor.response?.message.toolCalls ?? [];
  return calls.every((call, index) => {
    if (index < cursor.completedTools.length) return true;
    const tool = tools.get(call.name);
    return (
      tool !== undefined &&
      definitions.some((d) => d.name === call.name) &&
      cursor.contracts[index] === contract(tools, call.name) &&
      (!cursor.retryTool ||
        index !== cursor.completedTools.length ||
        bindingRuntimeMeta(tool)?.recoverySafety === 'RETRYABLE')
    );
  });
}

interface Counts {
  modelCalls: number;
  modelRetries: number;
  toolCalls: number;
}

export interface DefaultAgentLoopDeps {
  persistence?: PersistenceBridge;
  contextManager?: ContextManager;
  modelCapabilities?: ModelCapabilitiesResolver;
  executionContext?: ExecutionContextProvider;
}

export interface ExecutionContextProvider {
  toolScope(context: AgentLoopContext): ExecutionToolScope;
  protectedMessages(context: AgentLoopContext): readonly SystemMessage[];
}

/** Default policy only: reusable capabilities are supplied by the caller. */
export class DefaultAgentLoop implements AgentLoop {
  readonly supportsSteer = true as const;
  private readonly modelClient: ModelClient;
  private readonly toolRegistry: ToolRegistry;
  private readonly toolExecutor: ToolExecutor;
  private readonly persistence: PersistenceBridge | undefined;
  private readonly contextManager: ContextManager;
  private readonly modelCapabilities: ModelCapabilitiesResolver;
  private readonly executionContext: ExecutionContextProvider | undefined;

  constructor(
    modelClient: ModelClient,
    toolRegistry: ToolRegistry,
    toolExecutor: ToolExecutor,
    deps: DefaultAgentLoopDeps = {},
  ) {
    this.modelClient = modelClient;
    this.toolRegistry = toolRegistry;
    this.toolExecutor = toolExecutor;
    this.persistence = deps.persistence;
    this.contextManager = deps.contextManager ?? new DefaultContextManager();
    this.modelCapabilities =
      deps.modelCapabilities ?? new TextOnlyModelCapabilitiesResolver();
    this.executionContext = deps.executionContext;
  }

  run(context: AgentLoopContext): AsyncIterable<AgentLoopEvent> {
    return controlledRun(context, (control) => this.execute(context, control));
  }

  usesJournal(bridge: PersistenceBridge) {
    return (
      this.persistence === bridge &&
      this.toolExecutor instanceof GuardedToolExecutor &&
      this.toolExecutor.usesJournal(bridge)
    );
  }

  /** Same policy and gates, with the committed prefix supplied only by Recovery. */
  async resume(
    cursor: ResumePoint,
    bridge: PersistenceBridge,
    context: AgentLoopContext,
  ) {
    if (!this.usesJournal(bridge)) return undefined;
    // Hold the verified Lease through Journal commit and the resumed stream.
    let lease: ToolBindingLease | undefined;
    if (cursor.finishOnly && !cursor.finalResponse) return undefined;
    if (!cursor.finishOnly) {
      try {
        lease = acquireToolBindings(this.toolRegistry);
        const input = prepare(
          context,
          lease,
          this.executionContext?.toolScope(context),
        );
        if (
          cursor.retriesUsed > input.options.maxModelRetries ||
          !matches(lease, cursor, input.definitions)
        )
          throw new Error('Unverified binding.');
      } catch {
        await lease?.release();
        if (!cursor.finalResponse) return undefined;
        // No new decision is possible with a changed catalog. The ordinary
        // terminal path reroutes unaccepted steers without claiming them here.
        lease = undefined;
      }
    }
    const loop: AgentLoop = {
      supportsSteer: true,
      run: (ctx) =>
        controlledRun(ctx, (control) =>
          this.execute(ctx, control, cursor, lease),
        ),
    };
    return {
      loop,
      release: async () => {
        await lease?.release();
      },
    };
  }

  private async *execute(
    context: AgentLoopContext,
    control: LoopControl,
    cursor?: ResumePoint,
    verified?: ToolBindingLease,
  ): AsyncGenerator<AgentLoopEvent> {
    const persistenceMeta = {
      ...(context.metadata?.sessionId === undefined
        ? {}
        : { sessionId: context.metadata.sessionId }),
      ...(context.metadata?.executionId === undefined
        ? {}
        : { executionId: context.metadata.executionId }),
    };
    let bindings: ToolBindingLease | undefined;
    try {
      control.check();
      // AsyncIterable laziness makes this the actual execution start. Acquire
      // spec, handler and resource generations before the first model request.
      const finishOnly = cursor !== undefined && !verified;
      bindings =
        verified ??
        (finishOnly
          ? { list: () => [], get: () => undefined, release() {} }
          : acquireToolBindings(this.toolRegistry));
      const toolExecutor =
        this.toolExecutor.bind?.(bindings) ?? this.toolExecutor;
      const input = prepare(
        finishOnly
          ? {
              ...context,
              config: { ...context.config, tools: { allowedNames: [] } },
            }
          : context,
        bindings,
        finishOnly ? {} : this.executionContext?.toolScope(context),
      );
      if (cursor) {
        if (!finishOnly && !matches(bindings, cursor, input.definitions))
          throw new Error('Recovery tool binding changed.');
        input.messages.push(
          ...cursor.messages.map((message) => copyMessage(message)),
        );
      }
      const prepared = {
        bindings,
        ...input,
        capabilities: finishOnly
          ? undefined
          : this.modelCapabilities.resolve(input.model),
        signal: control.signal,
        protectedMessages: () =>
          this.executionContext?.protectedMessages(context) ?? [],
      };
      control.check();
      const counts: Counts = { modelCalls: 0, modelRetries: 0, toolCalls: 0 };
      let modelCallIndex = cursor?.modelCallIndex ?? 0;
      let pending = cursor?.response;
      yield { type: 'loop_start' };
      while (true) {
        control.check();
        const prefix = pending ? cursor!.completedTools : [];
        if (!pending) {
          await this.acceptSteers(context, prepared, control);
          modelCallIndex++;
        }
        const response: ModelResponse =
          pending ??
          (yield* this.modelRound(
            prepared,
            modelCallIndex,
            counts,
            control,
            persistenceMeta,
            cursor && modelCallIndex === cursor.modelCallIndex + 1
              ? cursor.retriesUsed
              : 0,
          ));
        pending = undefined;
        const calls = response.message.toolCalls ?? [];
        if (response.finishReason === 'stop' && calls.length === 0) {
          prepared.messages.push(copyMessage(response.message));
          if (
            !finishOnly &&
            (await this.acceptSteers(context, prepared, control)) > 0
          ) {
            continue;
          }
          control.finish();
          yield {
            type: 'loop_end',
            result: this.result(prepared, counts, {
              status: 'completed',
              output: response.message.content ?? '',
            }),
          };
          return;
        }
        if (
          ['length', 'content_filter', 'other'].includes(response.finishReason)
        ) {
          control.finish();
          yield {
            type: 'loop_end',
            result: this.result(prepared, counts, {
              status: 'stopped',
              reason: response.finishReason,
              output: response.message.content ?? '',
            }),
          };
          return;
        }
        if (response.finishReason !== 'tool_calls' || calls.length === 0)
          return invalidResponse();
        const remaining = calls.slice(prefix.length);
        if (remaining.some((call) => !prepared.allowedNames.has(call.name)))
          throw new Error('Model requested a tool outside the allowed scope.');
        prepared.messages.push(copyMessage(response.message));
        prepared.messages.push(
          ...prefix.map((message) => copyMessage(message)),
        );
        for (const call of remaining) {
          control.check();
          control.setPhase('tool');
          yield { type: 'tool_start', modelCallIndex, call: { ...call } };
          control.check();
          counts.toolCalls++;
          const value = await control.wait(() =>
            toolExecutor.execute(
              { ...call },
              {
                signal: prepared.signal,
                ...(prepared.options.toolTimeoutMs === undefined
                  ? {}
                  : { timeoutMs: prepared.options.toolTimeoutMs }),
                ...(context.metadata?.workspaceId === undefined
                  ? {}
                  : { workspaceId: context.metadata.workspaceId }),
                ...(context.metadata?.sessionId === undefined
                  ? {}
                  : { sessionId: context.metadata.sessionId }),
                ...(context.metadata?.executionId === undefined
                  ? {}
                  : { executionId: context.metadata.executionId }),
              },
            ),
          );
          control.check();
          const result = copyToolResult(value, call);
          prepared.messages.push(toToolResultMessage(result));
          yield {
            type: 'tool_result',
            modelCallIndex,
            result: copyToolResult(result, call),
          };
        }
      }
    } finally {
      if (!cursor) await bindings?.release();
      control.dispose();
    }
  }

  private async acceptSteers(
    context: AgentLoopContext,
    prepared: ReturnType<typeof prepare>,
    control: LoopControl,
  ): Promise<number> {
    const hook = context.control.acceptSteers;
    if (hook === undefined) return 0;
    // Do not Promise.race the durable accept against cancel: a losing race would
    // discard committed steers before they enter prepared.messages. Cancel is
    // observed by canAcceptSteer before PREPARED and by check() after apply.
    control.check();
    const inputs = await hook();
    if (!Array.isArray(inputs)) throw new Error('Invalid Steer delivery.');
    const seen = new Set<string>();
    for (const input of inputs) {
      if (
        typeof input !== 'object' ||
        input === null ||
        typeof input.inboxItemId !== 'string' ||
        input.inboxItemId.length === 0 ||
        seen.has(input.inboxItemId) ||
        typeof input.content !== 'string'
      ) {
        throw new Error('Invalid Steer delivery.');
      }
      seen.add(input.inboxItemId);
      prepared.messages.push({ role: 'user', content: input.content });
    }
    control.check();
    return inputs.length;
  }

  private async persistGate(
    type: 'llm/request' | 'llm/response' | 'llm/failed',
    payload: unknown,
    meta: { sessionId?: string; executionId?: string },
  ): Promise<void> {
    if (!this.persistence || !meta.sessionId) return;
    await this.persistence.requireSessionEvents(meta.sessionId, [
      {
        type,
        payload,
        ...(meta.executionId === undefined
          ? {}
          : { executionId: meta.executionId }),
      },
    ]);
  }

  private result(
    prepared: ReturnType<typeof prepare>,
    counts: Counts,
    result: AgentLoopResult,
  ): AgentLoopResult {
    return {
      ...result,
      updatedContext: {
        messages: prepared.messages.map((message) => copyMessage(message)),
        ...(prepared.data === undefined ? {} : { data: prepared.data }),
      },
      details: { ...counts },
    };
  }

  private async *modelRound(
    prepared: ReturnType<typeof prepare> & {
      bindings: ToolCatalog;
      capabilities: ModelCapabilities | undefined;
      protectedMessages: () => readonly SystemMessage[];
    },
    modelCallIndex: number,
    counts: Counts,
    control: LoopControl,
    persistenceMeta: { sessionId?: string; executionId?: string },
    retriesUsed: number,
  ): AsyncGenerator<AgentLoopEvent, ModelResponse> {
    if (!prepared.capabilities) return invalidResponse();
    for (let retry = retriesUsed; ; retry++) {
      control.setPhase('model');
      control.check();
      let requested = false;
      let exposed = false;
      let started = false;
      let response: ModelResponse | undefined;
      counts.modelCalls++;
      try {
        const projection = this.contextManager.project({
          modelId: prepared.model,
          messages: prepared.messages,
          capabilities: prepared.capabilities,
          tokenBudget: {
            maxToolResultTokens: prepared.options.maxToolResultTokens!,
            maxInputTokens: prepared.options.maxInputTokens!,
            safetyMarginTokens: prepared.options.inputSafetyMarginTokens!,
          },
          protectedMessages: prepared.protectedMessages(),
        });
        const request = {
          model: prepared.model,
          messages: projection.messages.map((message) => {
            const snapshot = copyMessage(message);
            return snapshot.role === 'assistant' &&
              snapshot.content === null &&
              !snapshot.toolCalls?.length
              ? { ...snapshot, content: '' }
              : snapshot;
          }),
          tools: prepared.definitions.map((tool) => ({
            ...tool,
            parameters: copyData(tool.parameters) as Record<string, unknown>,
          })),
          ...(prepared.parameters === undefined
            ? {}
            : {
                parameters: copyData(
                  prepared.parameters,
                ) as typeof prepared.parameters,
              }),
        };
        await this.persistGate(
          'llm/request',
          {
            modelCallIndex,
            model: request.model,
            messages: request.messages,
            tools: request.tools,
            ...(this.persistence && this.usesJournal(this.persistence)
              ? {
                  toolContracts: request.tools.map((tool) =>
                    contract(prepared.bindings, tool.name),
                  ),
                }
              : {}),
            ...(request.parameters === undefined
              ? {}
              : { parameters: request.parameters }),
          },
          persistenceMeta,
        );
        requested = true;
        control.check();
        const iterable = this.modelClient.stream(request, {
          signal: prepared.signal,
          ...(prepared.options.modelTimeoutMs === undefined
            ? {}
            : { timeoutMs: prepared.options.modelTimeoutMs }),
        });
        if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function')
          return invalidResponse();
        const iterator = iterable[Symbol.asyncIterator]();
        if (!iterator || typeof iterator.next !== 'function')
          return invalidResponse();
        let done = false;
        try {
          while (true) {
            const step = await control.wait(() => iterator.next());
            if (
              !step ||
              typeof step !== 'object' ||
              (step.done !== undefined && typeof step.done !== 'boolean')
            )
              return invalidResponse();
            if (step.done) {
              done = true;
              break;
            }
            const value = step.value;
            control.check();
            const event = copyEvent(value);
            if (
              response ||
              (!started && event.type !== 'message_start') ||
              (started && event.type === 'message_start')
            )
              return invalidResponse();
            if (event.type === 'message_start') started = true;
            if (event.type === 'message_end')
              response = copyResponse(event.response);
            exposed = true;
            yield {
              type: 'model_event',
              modelCallIndex,
              event: copyEvent(event),
            };
            if (event.type === 'text_delta')
              yield { type: 'output_delta', content: event.text };
          }
        } finally {
          if (!done) {
            try {
              const close = iterator.return;
              if (close) {
                const cleanup = Promise.resolve(close.call(iterator));
                void cleanup.catch(() => {});
                // Exceptional/early exit never waits indefinitely for a noncooperative finalizer.
                // Normal stream completion is confirmed separately by awaiting iterator EOF.
              }
            } catch {
              // Cleanup is best effort: it cannot replace the attempt outcome or create a retry source.
            }
          }
        }
        if (!started || !response) return invalidResponse();
        requested = false;
        await this.persistGate(
          'llm/response',
          {
            modelCallIndex,
            finishReason: response.finishReason,
            ...(this.persistence &&
            response.message.toolCalls &&
            this.usesJournal(this.persistence)
              ? {
                  contracts: response.message.toolCalls.map((call) =>
                    contract(prepared.bindings, call.name),
                  ),
                }
              : {}),
            message: {
              role: 'assistant',
              content:
                typeof response.message.content === 'string'
                  ? response.message.content
                  : null,
              ...(response.message.toolCalls === undefined
                ? {}
                : {
                    toolCalls: response.message.toolCalls.map((call) => ({
                      id: call.id,
                      name: call.name,
                      argumentsJson: call.argumentsJson,
                    })),
                  }),
            },
            ...(response.usage === undefined ? {} : { usage: response.usage }),
          },
          persistenceMeta,
        );
        return response;
      } catch (error) {
        control.check();
        const canRetry =
          error instanceof ModelError &&
          error.code !== 'aborted' &&
          error.retryable &&
          !exposed &&
          retry < prepared.options.maxModelRetries;
        if (requested)
          await this.persistGate(
            'llm/failed',
            { modelCallIndex, retry: canRetry },
            persistenceMeta,
          );
        if (!canRetry) throw error;
        counts.modelRetries++;
      }
    }
  }
}
