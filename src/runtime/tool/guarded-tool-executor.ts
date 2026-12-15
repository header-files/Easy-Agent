import { randomUUID } from 'node:crypto';
import {
  ToolExecutionError,
  type ToolCall,
  type ToolErrorCode,
  type ToolExecutor,
  type ToolExecutionOptions,
  type ToolCatalog,
  type ToolResult,
} from '../../harness/contracts/tool/index.ts';
import { ApprovalError, type ApprovalService } from '../approval/index.ts';
import { createLogger, type Logger, type LogLevel } from '../logging/index.ts';
import { safeFields } from '../logging/redact.ts';
import {
  isPersistenceFailure,
  PersistenceError,
  type PersistenceBridge,
} from '../persistence/index.ts';
import {
  WorkspaceError,
  type WorkspaceAccessCoordinator,
} from '../workspace/index.ts';
import type { DefaultToolRegistry } from './default-tool-registry.ts';
import {
  bindingResultCommit,
  bindingProvenance,
  bindingRuntimeMeta,
  type ToolResultCommitContext,
} from './default-tool-registry.ts';
import { ExecutionControl, copyOptions } from './execution-control.ts';
import { DEFAULT_TOOL_META } from './tool-meta.ts';
import { normalizeToolResultData } from './tool-result-data.ts';
import {
  TOOL_INVOCATION_OBSERVER,
  type ToolInvocationObserver,
  type ToolInvocationPhase,
  type ToolInvocationOutcome,
} from './tool-invocation.ts';
import {
  argumentObject,
  compileToolSchema,
  copyToolSpec,
  validToolName,
} from './tool-validator.ts';

export interface GuardedToolExecutorOptions {
  logger?: Logger;
  approval?: ApprovalService;
  coordinator?: WorkspaceAccessCoordinator;
  /** Default approval wait when options omit approvalTimeoutMs. */
  approvalTimeoutMs?: number;
  /** After timeout/abort, wait this long for the handler before marking UNSAFE. */
  handlerSettleGraceMs?: number;
  persistence?: PersistenceBridge;
}

const errorMessages: Record<ToolErrorCode, string> = {
  tool_not_found: 'Tool was not found.',
  invalid_arguments: 'Tool arguments or execution options are invalid.',
  tool_unavailable: 'Tool is no longer available.',
  tool_contract_changed: 'Tool contract changed after binding.',
  execution_failed: 'Tool execution failed.',
};

function errorResult(
  toolCallId: string,
  name: string,
  code: ToolErrorCode,
  message = errorMessages[code],
): ToolResult {
  return {
    toolCallId,
    name,
    status: 'error',
    content: message,
    error: { code, message },
  };
}

/**
 * Validate → approve (no lock / no tool timeout) → workspace lock → handler
 * with a fresh tool timeout. Terminal cleanup/UNSAFE is owned by handlers.
 */
export class GuardedToolExecutor implements ToolExecutor {
  private readonly registry: DefaultToolRegistry;
  private readonly approval: ApprovalService | undefined;
  private readonly coordinator: WorkspaceAccessCoordinator | undefined;
  private readonly defaultApprovalTimeoutMs: number | undefined;
  private readonly handlerSettleGraceMs: number;
  private readonly logger: Logger | undefined;
  private readonly persistence: PersistenceBridge | undefined;

  constructor(
    registry: DefaultToolRegistry,
    options: GuardedToolExecutorOptions = {},
  ) {
    this.registry = registry;
    this.approval = options.approval;
    this.coordinator = options.coordinator;
    this.defaultApprovalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    this.handlerSettleGraceMs = options.handlerSettleGraceMs ?? 5_000;
    this.persistence = options.persistence;
    try {
      this.logger =
        options.logger === undefined
          ? createLogger({ module: 'runtime.tool.guarded' })
          : options.logger.child('runtime.tool.guarded');
    } catch {
      this.logger = undefined;
    }
  }

  usesJournal(bridge: PersistenceBridge): boolean {
    return this.persistence === bridge;
  }

  private async persistSession(
    sessionId: string | undefined,
    executionId: string | undefined,
    type: string,
    payload: unknown,
  ): Promise<void> {
    if (!this.persistence || !sessionId) return;
    await this.persistence.requireSessionEvents(sessionId, [
      {
        type,
        payload,
        ...(executionId === undefined ? {} : { executionId }),
      },
    ]);
  }

  private async persistUnsafe(workspaceId: string): Promise<void> {
    if (!this.persistence) return;
    try {
      await this.persistence.requireWorkspaceRecords([
        {
          type: 'workspace/unsafe',
          payload: { workspaceId },
        },
      ]);
    } catch {
      /* In-memory UNSAFE already applied; keep fail-closed process state. */
    }
  }

  async execute(
    call: ToolCall,
    options?: ToolExecutionOptions,
  ): Promise<ToolResult> {
    return this.executeFrom(this.registry, call, options);
  }

  bind(tools: ToolCatalog): ToolExecutor {
    return Object.freeze({
      execute: (call: ToolCall, options?: ToolExecutionOptions) =>
        this.executeFrom(tools, call, options),
    });
  }

  private async executeFrom(
    tools: ToolCatalog,
    call: ToolCall,
    options?: ToolExecutionOptions,
  ): Promise<ToolResult> {
    const invocationId = randomUUID();
    const started = performance.now();
    let toolCallId = '';
    let name = '';
    let result: ToolResult | undefined;
    const log = (
      level: LogLevel,
      event: string,
      fields: Record<string, unknown> = {},
    ): void => {
      try {
        const outcome: unknown = this.logger?.[level](
          'Guarded tool execution lifecycle',
          safeFields({
            executionId: invocationId,
            event,
            ...(validToolName(name) ? { name } : {}),
            ...fields,
          }),
        );
        if (outcome !== undefined)
          void Promise.resolve(outcome).catch(() => {});
      } catch {
        /* Diagnostics cannot determine the execution outcome. */
      }
    };
    log('debug', 'tool.execution.started');
    try {
      let argumentsJson: unknown;
      try {
        if (argumentObject(call)) {
          const id: unknown = call.id;
          const toolName: unknown = call.name;
          argumentsJson = call.argumentsJson;
          if (typeof id === 'string') toolCallId = id;
          if (typeof toolName === 'string') name = toolName;
        }
      } catch {
        result = errorResult(toolCallId, name, 'invalid_arguments');
        return result;
      }
      const executionOptions = copyOptions(options);
      if (
        !argumentObject(call) ||
        toolCallId.trim().length === 0 ||
        !validToolName(name) ||
        typeof argumentsJson !== 'string' ||
        executionOptions === undefined
      ) {
        result = errorResult(toolCallId, name, 'invalid_arguments');
        return result;
      }
      if (executionOptions.signal?.aborted) {
        throw new ToolExecutionError('aborted', 'Tool execution was aborted.');
      }
      // A validation error also consumes one entry in the serial tool batch.
      const rejected = async (value: ToolResult) => {
        await this.persistSession(
          executionOptions.sessionId,
          executionOptions.executionId,
          'tool/result',
          {
            ...value,
            invocationId,
            invocationOutcome: 'not_invoked',
            invocationPhase: 'finished',
          },
        );
        return value;
      };
      const registered = tools.get(name);
      if (registered === undefined) {
        result = errorResult(toolCallId, name, 'tool_not_found');
        return await rejected(result);
      }
      const spec = copyToolSpec(registered.spec);
      const handler = registered.handler;
      const meta = bindingRuntimeMeta(registered) ?? DEFAULT_TOOL_META;
      const resultCommit = bindingResultCommit(registered);
      const binding = bindingProvenance(registered);
      if (typeof handler !== 'function' || spec.name !== name)
        throw new Error();
      const validate = compileToolSchema(spec.parameters);
      let args: unknown;
      try {
        args = JSON.parse(argumentsJson) as unknown;
      } catch {
        result = errorResult(toolCallId, name, 'invalid_arguments');
        return await rejected(result);
      }
      if (!argumentObject(args) || !validate(args)) {
        result = errorResult(toolCallId, name, 'invalid_arguments');
        return await rejected(result);
      }

      try {
        await this.persistSession(
          executionOptions.sessionId,
          executionOptions.executionId,
          'tool/call',
          {
            toolCallId,
            name,
            invocationId,
            argumentsJson,
            ...(meta.recoverySafety === 'RETRYABLE' && !binding
              ? { recoverySafety: meta.recoverySafety }
              : {}),
            invocationPhase: 'prepared',
            invocationOutcome: 'not_invoked',
            ...(binding === undefined ? {} : { binding }),
          },
        );
      } catch (error) {
        if (isPersistenceFailure(error)) throw error;
        throw error;
      }

      const commitContext: ToolResultCommitContext = {
        toolCallId,
        ...(executionOptions.workspaceId === undefined
          ? {}
          : { workspaceId: executionOptions.workspaceId }),
        ...(executionOptions.sessionId === undefined
          ? {}
          : { sessionId: executionOptions.sessionId }),
        executionId: executionOptions.executionId ?? invocationId,
      };

      let handlerConfirmed = false;
      let invocationPhase: ToolInvocationPhase = 'prepared';
      let recordedOutcome: ToolInvocationOutcome = 'not_invoked';
      const finishWithResult = async (
        value: ToolResult,
      ): Promise<ToolResult> => {
        const invocationOutcome =
          handlerConfirmed && invocationPhase === 'dispatching'
            ? 'confirmed'
            : recordedOutcome;
        const event = {
          type: 'tool/result',
          payload: {
            toolCallId,
            name,
            invocationId,
            status: value.status,
            content: value.content,
            ...(invocationOutcome === undefined
              ? {}
              : { invocationOutcome, invocationPhase: 'finished' }),
            ...(value.data === undefined
              ? {}
              : { data: structuredClone(value.data) }),
            ...(value.status === 'error'
              ? {
                  error: {
                    code: value.error.code,
                    message: value.error.message,
                  },
                }
              : {}),
          },
          ...(executionOptions.executionId === undefined
            ? {}
            : { executionId: executionOptions.executionId }),
        };
        let workspaceRecords;
        let sessionEvents;
        try {
          sessionEvents =
            resultCommit?.sessionEvents?.(commitContext, value) ?? [];
          workspaceRecords = resultCommit?.workspaceRecords(
            commitContext,
            value,
          );
          if (
            (workspaceRecords && workspaceRecords.length > 0) ||
            sessionEvents.length > 0
          ) {
            if (!this.persistence) {
              throw new PersistenceError(
                'unavailable',
                'Reliable tool result commit requires persistence.',
              );
            }
            if (executionOptions.sessionId) {
              if (workspaceRecords && workspaceRecords.length > 0) {
                await this.persistence.requireSessionAndWorkspace(
                  executionOptions.sessionId,
                  [event, ...sessionEvents],
                  workspaceRecords ?? [],
                );
              } else {
                await this.persistence.requireSessionEvents(
                  executionOptions.sessionId,
                  [event, ...sessionEvents],
                );
              }
            } else {
              if (sessionEvents.length > 0) {
                throw new PersistenceError(
                  'unavailable',
                  'Reliable tool result commit requires a Session.',
                );
              }
              // Direct ToolExecutor calls have no Session Event Log. They still
              // require a durable settled record before returning the result.
              await this.persistence.requireWorkspaceRecords(
                workspaceRecords ?? [],
              );
            }
          } else {
            await this.persistSession(
              executionOptions.sessionId,
              executionOptions.executionId,
              event.type,
              event.payload,
            );
          }
        } catch (error) {
          // Tool side effects may already have happened; fail closed without retry.
          try {
            await resultCommit?.commitFailed(commitContext);
          } catch {
            // Preserve the original persistence / contract failure.
          }
          if (isPersistenceFailure(error)) throw error;
          throw error;
        }
        await resultCommit?.committed(commitContext);
        return value;
      };

      if (
        meta.fixedWorkspaceId !== undefined &&
        executionOptions.workspaceId !== meta.fixedWorkspaceId
      ) {
        result = await finishWithResult(
          errorResult(
            toolCallId,
            name,
            'execution_failed',
            'Tool is bound to a different Workspace.',
          ),
        );
        return result;
      }

      if (meta.approval === 'always') {
        if (this.approval === undefined) {
          result = await finishWithResult(
            errorResult(
              toolCallId,
              name,
              'execution_failed',
              'No approval channel is available.',
            ),
          );
          return result;
        }
        const approvalTimeout =
          executionOptions.approvalTimeoutMs ?? this.defaultApprovalTimeoutMs;
        try {
          await this.persistSession(
            executionOptions.sessionId,
            executionOptions.executionId,
            'approval/requested',
            { invocationId, toolCallId, toolName: name },
          );
          const approved = await this.approval.require({
            toolCallId,
            toolName: name,
            args,
            executionId: executionOptions.executionId ?? invocationId,
            ...(executionOptions.workspaceId === undefined
              ? {}
              : { workspaceId: executionOptions.workspaceId }),
            ...(executionOptions.signal === undefined
              ? {}
              : { signal: executionOptions.signal }),
            ...(approvalTimeout === undefined
              ? {}
              : { timeoutMs: approvalTimeout }),
          });
          await this.persistSession(
            executionOptions.sessionId,
            executionOptions.executionId,
            'approval/resolved',
            {
              invocationId,
              approvalId: approved.id,
              toolCallId,
              status: approved.status,
            },
          );
          // Handler must use the frozen approved snapshot, not the mutable parse object.
          args = approved.arguments as Record<string, unknown>;
        } catch (error) {
          if (error instanceof ApprovalError) {
            if (error.code === 'cancelled') {
              await this.persistSession(
                executionOptions.sessionId,
                executionOptions.executionId,
                'approval/resolved',
                { invocationId, toolCallId, status: error.code },
              );
              throw new ToolExecutionError(
                'aborted',
                'Tool execution was aborted.',
              );
            }
            // Reject/timeout must be durably recorded before returning a tool error;
            // persistence failure stops the execution (strict commit gate).
            await this.persistSession(
              executionOptions.sessionId,
              executionOptions.executionId,
              'approval/resolved',
              { invocationId, toolCallId, status: error.code },
            );
            result = await finishWithResult(
              errorResult(toolCallId, name, 'execution_failed', error.message),
            );
            return result;
          }
          throw error;
        }
      }

      if (executionOptions.signal?.aborted) {
        throw new ToolExecutionError('aborted', 'Tool execution was aborted.');
      }

      const holdsWorkspace =
        meta.workspaceAccess !== 'none' &&
        this.coordinator !== undefined &&
        executionOptions.workspaceId !== undefined;

      const reportInvocation: ToolInvocationObserver = async (
        phase,
        outcome,
      ) => {
        await this.persistSession(
          executionOptions.sessionId,
          executionOptions.executionId,
          'tool/invocation',
          { toolCallId, invocationId, phase, outcome },
        );
        invocationPhase = phase;
        recordedOutcome = outcome;
      };

      const runHandler = async (): Promise<ToolResult> => {
        const control = new ExecutionControl({
          ...(executionOptions.signal === undefined
            ? {}
            : { signal: executionOptions.signal }),
          ...(executionOptions.timeoutMs === undefined
            ? {}
            : { timeoutMs: executionOptions.timeoutMs }),
        });
        let abandoned = false;
        try {
          control.check();
          const context = {
            ...commitContext,
            signal: control.signal,
            [TOOL_INVOCATION_OBSERVER]: reportInvocation,
          };
          // Hold the Workspace lock until the handler settles (or grace+UNSAFE).
          // Plain Promise.race would release the lock while Terminal/FS may still run.
          const output: unknown = await control.runUntilSettled(
            async () => {
              if (meta.invocationTracking !== 'handler')
                await reportInvocation('dispatching', 'outcome_unknown');
              control.check();
              return handler(args as Record<string, unknown>, context);
            },
            {
              graceMs: this.handlerSettleGraceMs,
              onAbandoned: () => {
                abandoned = true;
                void Promise.resolve(
                  resultCommit?.abandoned(commitContext),
                ).catch(() => {});
                if (
                  holdsWorkspace &&
                  executionOptions.workspaceId !== undefined &&
                  this.coordinator !== undefined
                ) {
                  this.coordinator.markUnsafe(executionOptions.workspaceId);
                  void this.persistUnsafe(executionOptions.workspaceId);
                }
              },
            },
          );
          const content: unknown = argumentObject(output)
            ? output.content
            : undefined;
          if (typeof content !== 'string') throw new Error();
          const rawData = argumentObject(output) ? output.data : undefined;
          const data =
            rawData === undefined
              ? undefined
              : normalizeToolResultData(rawData);
          const isError = argumentObject(output) ? output.isError : undefined;
          if (isError !== undefined && typeof isError !== 'boolean') {
            throw new Error();
          }
          control.check();
          const reported = argumentObject(output) ? output.error : undefined;
          if (reported !== undefined) {
            if (
              !argumentObject(reported) ||
              (reported.code !== 'tool_unavailable' &&
                reported.code !== 'tool_contract_changed') ||
              typeof reported.message !== 'string' ||
              reported.message.length === 0
            ) {
              throw new Error();
            }
            handlerConfirmed = true;
            return {
              ...errorResult(toolCallId, name, reported.code),
              ...(data === undefined ? {} : { data }),
            };
          }
          if (isError === true) {
            handlerConfirmed = true;
            return {
              toolCallId,
              name,
              status: 'error',
              content,
              ...(data === undefined ? {} : { data }),
              error: {
                code: 'execution_failed',
                message: errorMessages.execution_failed,
              },
            };
          }
          handlerConfirmed = true;
          return {
            toolCallId,
            name,
            status: 'success',
            content,
            ...(data === undefined ? {} : { data }),
          };
        } catch (error) {
          const interruption = control.interruption();
          if (interruption) {
            if (!abandoned) {
              try {
                await resultCommit?.commitFailed(commitContext);
              } catch {
                // Preserve the cancellation/timeout result.
              }
            }
            throw interruption;
          }
          if (error instanceof ToolExecutionError) throw error;
          if (isPersistenceFailure(error)) throw error;
          if (!abandoned) {
            try {
              await resultCommit?.commitFailed(commitContext);
            } catch {
              // The generic failure result remains authoritative.
            }
          }
          return errorResult(toolCallId, name, 'execution_failed');
        } finally {
          control.dispose();
        }
      };

      if (meta.workspaceAccess === 'none' || this.coordinator === undefined) {
        if (meta.workspaceAccess !== 'none' && this.coordinator === undefined) {
          result = await finishWithResult(
            errorResult(
              toolCallId,
              name,
              'execution_failed',
              'Workspace coordinator is unavailable.',
            ),
          );
          return result;
        }
        if (
          meta.workspaceAccess !== 'none' &&
          executionOptions.workspaceId === undefined
        ) {
          result = await finishWithResult(
            errorResult(
              toolCallId,
              name,
              'execution_failed',
              'Workspace is required for this tool.',
            ),
          );
          return result;
        }
        result = await finishWithResult(await runHandler());
        return result;
      }

      if (executionOptions.workspaceId === undefined) {
        result = await finishWithResult(
          errorResult(
            toolCallId,
            name,
            'execution_failed',
            'Workspace is required for this tool.',
          ),
        );
        return result;
      }

      try {
        result = await finishWithResult(
          await this.coordinator.run({
            workspaceId: executionOptions.workspaceId,
            access: meta.workspaceAccess,
            ...(executionOptions.signal === undefined
              ? {}
              : { signal: executionOptions.signal }),
            task: runHandler,
          }),
        );
        return result;
      } catch (error) {
        if (error instanceof WorkspaceError) {
          if (error.code === 'cancelled') {
            throw new ToolExecutionError(
              'aborted',
              'Tool execution was aborted.',
            );
          }
          if (error.code === 'unsafe') {
            void this.persistUnsafe(executionOptions.workspaceId);
          }
          result = await finishWithResult(
            errorResult(toolCallId, name, 'execution_failed', error.message),
          );
          return result;
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof ToolExecutionError) {
        log('warn', 'tool.execution.cancelled', {
          code: error.code,
          durationMs: Math.max(0, performance.now() - started),
        });
        throw error;
      }
      if (isPersistenceFailure(error)) throw error;
      result = errorResult(toolCallId, name, 'execution_failed');
      return result;
    } finally {
      if (result) {
        log(
          result.status === 'success'
            ? 'info'
            : result.error.code === 'execution_failed'
              ? 'error'
              : 'warn',
          'tool.execution.completed',
          {
            status: result.status,
            durationMs: Math.max(0, performance.now() - started),
            ...(result.status === 'error' ? { code: result.error.code } : {}),
          },
        );
      }
    }
  }
}
