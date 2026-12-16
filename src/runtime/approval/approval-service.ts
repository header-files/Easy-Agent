import { publicApproval } from './display.ts';
import type { PersistenceBridge } from '../persistence/index.ts';
import {
  requestDurable,
  resolveDurable,
  expired,
  active,
  resolution,
  type ApprovalBinding,
  type FinalStatus,
} from './durable.ts';
import { hashArgs } from './arguments.ts';
import { randomUUID } from 'node:crypto';
import { ApprovalError } from './errors.ts';
import type { ApprovalDecision, ApprovalRequest } from './types.ts';

export interface RequireApprovalInput {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  executionId: string;
  workspaceId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  sessionId?: string;
  shell?: string;
  binding?: ApprovalBinding;
}

interface Pending {
  request: ApprovalRequest;
  resolve: () => void;
  binding?: ApprovalBinding;
  signal?: AbortSignal;
  reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
}

export type ApprovalListener = (request: ApprovalRequest) => void;

/** Waiters are process-local. Durable decisions are read from the committed projection. */
export class ApprovalService {
  private readonly pending = new Map<string, Pending>();
  private readonly history = new Map<string, ApprovalRequest>();
  private readonly listeners = new Set<ApprovalListener>();
  private channelOpen = true;

  private readonly store: PersistenceBridge | undefined;
  constructor(store?: PersistenceBridge) {
    this.store = store;
  }

  async reconcile() {
    const store = this.store;
    if (!store) return;
    for (const request of [...store.projections.approvalById.values()]) {
      if (request.status !== 'PENDING') continue;
      const execution = store.projections.executions.get(request.executionId);
      const closed =
        execution?.cancelRequested ||
        execution?.status === 'CANCELLED' ||
        execution?.status === 'FAILED' ||
        execution?.status === 'COMPLETED';
      if (closed || expired(request))
        await store.requireSessionEvents(request.sessionId, [
          resolution(request, closed ? 'CANCELLED' : 'EXPIRED'),
        ]);
    }
  }

  setChannelOpen(open: boolean): void {
    this.channelOpen = open;
  }

  /** True when at least one decision listener is registered. */
  hasDecisionChannel(): boolean {
    return this.channelOpen && this.listeners.size > 0;
  }

  subscribe(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    // Replay in-flight requests so CLI can subscribe slightly after submit.
    for (const entry of this.pending.values()) {
      try {
        listener(entry.request);
      } catch {
        /* Listeners must not break approval flow. */
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  listPending(
    sessionId?: string,
    executionId?: string,
  ): readonly ApprovalRequest[] {
    const all: Map<string, ApprovalRequest> = new Map(
      this.store?.projections.approvalById,
    );
    for (const [id, entry] of this.pending)
      if (!all.has(id)) all.set(id, entry.request);
    return [...all.values()]
      .filter(
        (a) =>
          a.status === 'PENDING' &&
          (!sessionId || a.sessionId === sessionId) &&
          (!executionId || a.executionId === executionId),
      )
      .map((a) => this.get(a.id)!);
  }

  get(id: string, sessionId?: string): ApprovalRequest | undefined {
    const entry = this.pending.get(id);
    const durable = this.store?.projections.approvalById.get(id);
    const request =
      durable ?? (entry ? publicApproval(entry.request) : this.history.get(id));
    if (
      !request ||
      (sessionId !== undefined && request.sessionId !== sessionId)
    )
      return;
    const actionable =
      !!entry &&
      request.status === 'PENDING' &&
      !expired(request) &&
      !entry.signal?.aborted &&
      (entry.binding?.valid() ?? true) &&
      (!durable || active(this.store!.projections, durable));
    return Object.freeze({
      ...request,
      actionable,
      ...(!actionable && request.status === 'PENDING'
        ? { reason: expired(request) ? 'EXPIRED' : 'EXECUTION_INTERRUPTED' }
        : {}),
    });
  }

  async require(input: RequireApprovalInput): Promise<ApprovalRequest> {
    const binding = input.binding;
    if (
      typeof input.toolCallId !== 'string' ||
      input.toolCallId.length === 0 ||
      typeof input.toolName !== 'string' ||
      input.toolName.length === 0 ||
      typeof input.executionId !== 'string' ||
      input.executionId.length === 0 ||
      typeof input.args !== 'object' ||
      input.args === null ||
      Array.isArray(input.args)
    ) {
      throw new ApprovalError('invalid_request');
    }
    if (binding && this.store && binding.store !== this.store)
      throw new ApprovalError('invalid_request');
    if (input.signal?.aborted) throw new ApprovalError('cancelled');
    // Fail closed: without a decision listener the request would hang or be invisible.
    if (!binding && !this.hasDecisionChannel()) {
      throw new ApprovalError('unavailable');
    }
    if (
      input.timeoutMs !== undefined &&
      (typeof input.timeoutMs !== 'number' ||
        !Number.isSafeInteger(input.timeoutMs) ||
        input.timeoutMs > 8640000000000000 - Date.now() ||
        input.timeoutMs <= 0)
    ) {
      throw new ApprovalError('invalid_request');
    }

    const id = randomUUID();
    const now = Date.now();
    // Deep clone + deep freeze so listeners cannot mutate nested values before decide.
    const frozenArgs = deepFreeze(structuredClone(input.args)) as Record<
      string,
      unknown
    >;
    let request: ApprovalRequest = Object.freeze({
      ...(input.shell ? { shell: input.shell } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.timeoutMs
        ? { expiresAt: new Date(now + input.timeoutMs).toISOString() }
        : {}),
      id,
      executionId: input.executionId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      arguments: frozenArgs,
      argumentsHash: hashArgs(frozenArgs),
      ...(input.workspaceId === undefined
        ? {}
        : { workspaceId: input.workspaceId }),
      status: 'PENDING' as const,
      createdAt: new Date(now).toISOString(),
    });

    if (binding) {
      const record = await requestDurable(binding, request);
      request = Object.freeze({ ...record, arguments: frozenArgs });
    }
    await new Promise<void>((resolve, reject) => {
      const entry: Pending = {
        request,
        ...(binding ? { binding } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.onAbort && input.signal) {
          input.signal.removeEventListener('abort', entry.onAbort);
        }
      };
      const settle = (status: FinalStatus) => {
        if (binding)
          void this.commit(entry, status).catch(() => {
            /* waiter also receives commit failures */
          });
        else this.finalize(id, status);
      };
      const arm = () => {
        if (!request.expiresAt) return;
        if (expired(request)) {
          settle('EXPIRED');
          return;
        }
        entry.timer = setTimeout(
          arm,
          Math.min(2147483647, Date.parse(request.expiresAt) - Date.now()),
        );
      };
      entry.onAbort = () => settle('CANCELLED');
      this.pending.set(id, entry);
      if (
        input.signal?.aborted ||
        (binding &&
          binding.store.projections.approvalById.get(id)?.status !== 'PENDING')
      )
        return entry.onAbort();
      input.signal?.addEventListener('abort', entry.onAbort, { once: true });
      if (!this.hasDecisionChannel()) return settle('REJECTED');
      if (expired(request)) return settle('EXPIRED');
      arm();
      this.emit(request);
    });

    return Object.freeze({ ...request, status: 'APPROVED' });
  }

  decide(
    id: string,
    decision: ApprovalDecision,
    sessionId?: string,
  ): ApprovalRequest | Promise<ApprovalRequest> {
    if (decision !== 'approve' && decision !== 'reject')
      throw new ApprovalError('invalid_request');
    const request = this.get(id, sessionId);
    if (!request) throw new ApprovalError('not_found');
    const wanted = decision === 'approve' ? 'APPROVED' : 'REJECTED';
    if (request.status === wanted) return request;
    const entry = this.pending.get(id);
    if (!entry) throw new ApprovalError('not_pending');
    if (entry.binding) {
      const result = this.commit(entry, wanted);
      // Compatibility with event subscribers that ignore the return value.
      void result.catch(() => {});
      return result;
    }
    this.finalize(id, expired(request) ? 'EXPIRED' : wanted);
    const result = this.history.get(id)!;
    if (result.status !== wanted) throw new ApprovalError('not_pending');
    return result;
  }

  cancel(id: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    if (entry.binding) void this.commit(entry, 'CANCELLED').catch(() => {});
    else this.finalize(id, 'CANCELLED');
    return true;
  }

  private async commit(entry: Pending, status: FinalStatus) {
    const { request } = entry;
    let record;
    try {
      record = await resolveDurable(
        entry.binding!,
        request,
        status,
        entry.signal,
      );
    } catch (error) {
      if (this.pending.delete(request.id)) entry.reject(error);
      throw error;
    }
    if (record.status === 'PENDING') {
      const error = new ApprovalError('not_pending');
      if (this.pending.delete(request.id)) entry.reject(error);
      throw error;
    }
    this.finalize(request.id, record.status);
    if (status !== record.status) throw new ApprovalError('not_pending');
    return record;
  }

  private finalize(id: string, status: FinalStatus) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const finished = Object.freeze({ ...entry.request, status });
    if (!entry.binding || !this.store)
      this.history.set(id, publicApproval(finished));
    this.emit(finished);
    if (status === 'APPROVED') entry.resolve();
    else
      entry.reject(
        new ApprovalError(
          status === 'EXPIRED'
            ? 'expired'
            : status === 'CANCELLED'
              ? 'cancelled'
              : 'rejected',
        ),
      );
  }

  private emit(request: ApprovalRequest): void {
    for (const listener of this.listeners) {
      try {
        listener(request);
      } catch {
        /* Listeners must not break approval flow. */
      }
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const key of Reflect.ownKeys(value as object)) {
      const record = value as Record<string | symbol, unknown>;
      deepFreeze(record[key]);
    }
  }
  return Object.freeze(value);
}
