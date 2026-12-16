import { WorkspaceError } from './errors.ts';
import type { WorkspaceAccess, WorkspaceSafety } from './types.ts';

interface Waiter {
  readonly access: 'read' | 'write';
  readonly resolve: () => void;
  readonly reject: (error: WorkspaceError) => void;
  readonly onAbort: () => void;
}

interface Gate {
  readers: number;
  writer: boolean;
  safety: WorkspaceSafety;
  queue: Waiter[];
}

export interface RunAccessOptions<T> {
  workspaceId: string;
  access: WorkspaceAccess;
  signal?: AbortSignal;
  task: () => Promise<T> | T;
}

/** Per-workspace read/write lock with write preference and UNSAFE gating. */
export class WorkspaceAccessCoordinator {
  private readonly gates = new Map<string, Gate>();
  /** In-process Terminal activities from intent preparation until settlement. */
  private readonly liveTerminalActivities = new Map<string, Set<string>>();
  /** In-process MCP write activities from intent preparation through result commit. */
  private readonly liveMcpActivities = new Map<string, Set<string>>();

  private readonly liveSkillStages = new Map<string, Set<string>>();

  beginSkillStage(workspaceId: string, activityId: string) {
    this.beginActivity(this.liveSkillStages, workspaceId, activityId);
  }

  endSkillStage(workspaceId: string, activityId: string) {
    this.endActivity(this.liveSkillStages, workspaceId, activityId);
  }

  /** An open journal intent alone cannot distinguish a live writer from a crash. */
  ownsOpenIntents(workspaceId: string, ids: ReadonlySet<string>): boolean {
    const gate = this.gates.get(workspaceId);
    if (!gate?.writer || gate.safety !== 'NORMAL' || !ids.size) return false;
    return [...ids].every(
      (id) =>
        this.liveTerminalActivities.get(workspaceId)?.has(id) ||
        this.liveMcpActivities.get(workspaceId)?.has(id) ||
        this.liveSkillStages.get(workspaceId)?.has(id),
    );
  }

  safety(workspaceId: string): WorkspaceSafety {
    return this.gate(workspaceId).safety;
  }

  /** Recovery guard: true while a Handler currently holds read/write access. */
  hasActiveAccess(workspaceId: string): boolean {
    const gate = this.gates.get(workspaceId);
    return gate !== undefined && (gate.writer || gate.readers > 0);
  }

  markUnsafe(workspaceId: string): void {
    this.gate(workspaceId).safety = 'UNSAFE';
    this.rejectQueued(workspaceId, new WorkspaceError('unsafe'));
  }

  recover(workspaceId: string): void {
    const gate = this.gate(workspaceId);
    if (gate.safety !== 'UNSAFE') return;
    gate.safety = 'NORMAL';
  }

  /** Claim the activity before intent I/O, until settlement or failure. */
  beginTerminalActivity(workspaceId: string, activityId: string): void {
    if (
      typeof workspaceId !== 'string' ||
      workspaceId.length === 0 ||
      typeof activityId !== 'string' ||
      activityId.length === 0
    ) {
      throw new WorkspaceError('invalid_request');
    }
    const set =
      this.liveTerminalActivities.get(workspaceId) ?? new Set<string>();
    set.add(activityId);
    this.liveTerminalActivities.set(workspaceId, set);
  }

  /** Clear live mark when the Terminal handler finishes (settled or aborted). */
  endTerminalActivity(workspaceId: string, activityId: string): void {
    const set = this.liveTerminalActivities.get(workspaceId);
    if (!set) return;
    set.delete(activityId);
    if (set.size === 0) this.liveTerminalActivities.delete(workspaceId);
  }

  listLiveTerminalActivities(workspaceId: string): readonly string[] {
    const set = this.liveTerminalActivities.get(workspaceId);
    return set === undefined ? [] : [...set];
  }

  beginMcpActivity(workspaceId: string, activityId: string): void {
    this.beginActivity(this.liveMcpActivities, workspaceId, activityId);
  }

  endMcpActivity(workspaceId: string, activityId: string): void {
    this.endActivity(this.liveMcpActivities, workspaceId, activityId);
  }

  listLiveMcpActivities(workspaceId: string): readonly string[] {
    const set = this.liveMcpActivities.get(workspaceId);
    return set === undefined ? [] : [...set];
  }

  forget(workspaceId: string): void {
    const gate = this.gates.get(workspaceId);
    if (!gate) return;
    this.rejectQueued(
      workspaceId,
      new WorkspaceError('not_found', 'Workspace was removed.'),
    );
    this.gates.delete(workspaceId);
    this.liveTerminalActivities.delete(workspaceId);
    this.liveMcpActivities.delete(workspaceId);
    this.liveSkillStages.delete(workspaceId);
  }

  private beginActivity(
    activities: Map<string, Set<string>>,
    workspaceId: string,
    activityId: string,
  ): void {
    if (
      typeof workspaceId !== 'string' ||
      workspaceId.length === 0 ||
      typeof activityId !== 'string' ||
      activityId.length === 0
    ) {
      throw new WorkspaceError('invalid_request');
    }
    const set = activities.get(workspaceId) ?? new Set<string>();
    set.add(activityId);
    activities.set(workspaceId, set);
  }

  private endActivity(
    activities: Map<string, Set<string>>,
    workspaceId: string,
    activityId: string,
  ): void {
    const set = activities.get(workspaceId);
    if (!set) return;
    set.delete(activityId);
    if (set.size === 0) activities.delete(workspaceId);
  }

  async run<T>(options: RunAccessOptions<T>): Promise<T> {
    const { workspaceId, access, signal, task } = options;
    if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
      throw new WorkspaceError('invalid_request');
    }
    if (access !== 'none' && access !== 'read' && access !== 'write') {
      throw new WorkspaceError('invalid_request');
    }
    if (typeof task !== 'function') throw new WorkspaceError('invalid_request');
    if (signal?.aborted) throw new WorkspaceError('cancelled');

    if (access === 'none') {
      this.assertSafe(workspaceId);
      return await task();
    }

    await this.acquire(workspaceId, access, signal);
    try {
      this.assertSafe(workspaceId);
      if (signal?.aborted) throw new WorkspaceError('cancelled');
      return await task();
    } finally {
      this.release(workspaceId, access);
    }
  }

  private assertSafe(workspaceId: string): void {
    if (this.gate(workspaceId).safety === 'UNSAFE') {
      throw new WorkspaceError('unsafe');
    }
  }

  private gate(workspaceId: string): Gate {
    let gate = this.gates.get(workspaceId);
    if (!gate) {
      gate = { readers: 0, writer: false, safety: 'NORMAL', queue: [] };
      this.gates.set(workspaceId, gate);
    }
    return gate;
  }

  private async acquire(
    workspaceId: string,
    access: 'read' | 'write',
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const gate = this.gate(workspaceId);
    if (gate.safety === 'UNSAFE') throw new WorkspaceError('unsafe');
    if (signal?.aborted) throw new WorkspaceError('cancelled');

    if (this.tryEnter(gate, access)) return;

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        access,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        onAbort: () => {
          const index = gate.queue.indexOf(waiter);
          if (index >= 0) gate.queue.splice(index, 1);
          waiter.reject(new WorkspaceError('cancelled'));
        },
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', waiter.onAbort);
      };
      if (signal?.aborted) {
        reject(new WorkspaceError('cancelled'));
        return;
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      gate.queue.push(waiter);
    });
  }

  private tryEnter(gate: Gate, access: 'read' | 'write'): boolean {
    if (!this.canEnter(gate, access)) return false;
    if (access === 'write') gate.writer = true;
    else gate.readers += 1;
    return true;
  }

  private canEnter(gate: Gate, access: 'read' | 'write'): boolean {
    if (access === 'write') return gate.readers === 0 && !gate.writer;
    const writerWaiting = gate.queue.some((item) => item.access === 'write');
    return !gate.writer && !writerWaiting;
  }

  private release(workspaceId: string, access: 'read' | 'write'): void {
    const gate = this.gates.get(workspaceId);
    if (!gate) return;
    if (access === 'write') gate.writer = false;
    else if (gate.readers > 0) gate.readers -= 1;
    this.pump(gate);
  }

  private pump(gate: Gate): void {
    for (;;) {
      const next = gate.queue[0];
      if (!next) return;
      if (!this.canEnter(gate, next.access)) return;
      gate.queue.shift();
      if (next.access === 'write') gate.writer = true;
      else gate.readers += 1;
      next.resolve();
      if (next.access === 'write') return;
    }
  }

  private rejectQueued(workspaceId: string, error: WorkspaceError): void {
    const gate = this.gates.get(workspaceId);
    if (!gate) return;
    const pending = gate.queue.splice(0);
    for (const waiter of pending) waiter.reject(error);
  }
}
