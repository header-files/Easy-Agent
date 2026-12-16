/** Keyed shared/exclusive lifecycle gate, separate from file access locking. */
class KeyedLifecycleCoordinator {
  private readonly shared = new Map<string, number>();
  private readonly exclusive = new Set<string>();
  private readonly waiters: Array<() => void> = [];

  async withShared<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    await this.acquire(workspaceId, 'shared');
    try {
      return await work();
    } finally {
      this.release(workspaceId, 'shared');
    }
  }

  /** Long-lived reference lease, used by DRAINING MCP Generations. */
  async acquireSharedLease(workspaceId: string): Promise<{ release(): void }> {
    await this.acquire(workspaceId, 'shared');
    let released = false;
    return Object.freeze({
      release: () => {
        if (released) return;
        released = true;
        this.release(workspaceId, 'shared');
      },
    });
  }

  /** Acquire multiple Workspace reference locks in stable order. */
  async withSharedMany<T>(
    workspaceIds: readonly string[],
    work: () => Promise<T>,
  ): Promise<T> {
    const ids = [...new Set(workspaceIds)].sort();
    const run = (index: number): Promise<T> =>
      index >= ids.length
        ? work()
        : this.withShared(ids[index]!, () => run(index + 1));
    return run(0);
  }

  async withExclusive<T>(
    workspaceId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    await this.acquire(workspaceId, 'exclusive');
    try {
      return await work();
    } finally {
      this.release(workspaceId, 'exclusive');
    }
  }

  private async acquire(
    workspaceId: string,
    mode: 'shared' | 'exclusive',
  ): Promise<void> {
    for (;;) {
      if (mode === 'shared') {
        if (!this.exclusive.has(workspaceId)) {
          this.shared.set(workspaceId, (this.shared.get(workspaceId) ?? 0) + 1);
          return;
        }
      } else if (
        !this.exclusive.has(workspaceId) &&
        (this.shared.get(workspaceId) ?? 0) === 0
      ) {
        this.exclusive.add(workspaceId);
        return;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private release(workspaceId: string, mode: 'shared' | 'exclusive'): void {
    if (mode === 'shared') {
      const count = (this.shared.get(workspaceId) ?? 1) - 1;
      if (count <= 0) this.shared.delete(workspaceId);
      else this.shared.set(workspaceId, count);
    } else {
      this.exclusive.delete(workspaceId);
    }
    const pending = this.waiters.splice(0);
    for (const wake of pending) wake();
  }
}

/** Workspace reference lifecycle used by Session/MCP/Skill ownership changes. */
export class WorkspaceLifecycleCoordinator extends KeyedLifecycleCoordinator {}

/**
 * Session lifecycle gate shared by Inbox state transitions and Session delete.
 * The whole read/validate/commit/enqueue operation must run while held.
 */
export class SessionLifecycleCoordinator extends KeyedLifecycleCoordinator {
  // Shared across bridges, just like the Session lock. A failed post-commit
  // refresh invalidates the evidence used for all subsequent approval votes.
  private readonly staleApprovals = new Set<string>();

  invalidateApprovals(sessionId: string): void {
    this.staleApprovals.add(sessionId);
  }

  requiresApprovalVerification(sessionId: string): boolean {
    return this.staleApprovals.has(sessionId);
  }

  async verifyApprovals(
    sessionId: string,
    verify: () => Promise<void>,
  ): Promise<void> {
    if (!this.requiresApprovalVerification(sessionId)) return;
    await verify();
    this.staleApprovals.delete(sessionId);
  }
}
