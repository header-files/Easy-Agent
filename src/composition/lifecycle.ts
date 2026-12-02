import {
  AgentApplicationError,
  hasMcpManagement,
  type AgentApplicationService,
  type McpManagementApplicationService,
} from '../application/index.ts';
import type { SessionExecution } from '../harness/contracts/agent/index.ts';

/** Only outstanding handles for shutdown, never Session context, FIFO or scheduling. */
interface ManagedLifecycle<T> {
  service: T;
  close(): void;
  stop(): Promise<void>;
}

export function manageLifecycle(
  delegate: McpManagementApplicationService,
): ManagedLifecycle<McpManagementApplicationService>;
export function manageLifecycle(
  delegate: AgentApplicationService,
): ManagedLifecycle<AgentApplicationService>;
export function manageLifecycle(
  delegate: AgentApplicationService,
): ManagedLifecycle<AgentApplicationService> {
  let closing = false;
  const active = new Map<SessionExecution, string>();
  const operations = new Set<Promise<unknown>>();
  function check() {
    if (closing) throw new AgentApplicationError('application_disposed');
  }
  function track<T>(operation: Promise<T>): Promise<T> {
    operations.add(operation);
    void operation.then(
      () => operations.delete(operation),
      () => operations.delete(operation),
    );
    return operation;
  }
  const service: AgentApplicationService = {
    createSession(options) {
      check();
      return track(Promise.resolve(delegate.createSession(options)));
    },
    listModels() {
      check();
      return delegate.listModels();
    },
    getSessionModel(id) {
      check();
      return delegate.getSessionModel(id);
    },
    setSessionModel(id, modelId) {
      check();
      return track(Promise.resolve(delegate.setSessionModel(id, modelId)));
    },
    listSessions() {
      check();
      return delegate.listSessions();
    },
    async deleteSession(id) {
      check();
      return track(Promise.resolve(delegate.deleteSession(id)));
    },
    listSessionExecutions(id) {
      check();
      return delegate.listSessionExecutions(id);
    },
    getExecution(sessionId, executionId) {
      check();
      return delegate.getExecution(sessionId, executionId);
    },
    submit(id, input, options) {
      check();
      const execution = delegate.submit(id, input, options);
      active.set(execution, id);
      void execution.result.then(
        () => {
          active.delete(execution);
        },
        () => {
          active.delete(execution);
        },
      );
      return execution;
    },
    cancel(id, executionId) {
      check();
      return delegate.cancel(id, executionId);
    },
    registerWorkspace(name, path) {
      check();
      return track(Promise.resolve(delegate.registerWorkspace(name, path)));
    },
    createWorkspace(name, path) {
      check();
      return track(Promise.resolve(delegate.createWorkspace(name, path)));
    },
    listWorkspaces() {
      check();
      return delegate.listWorkspaces();
    },
    getWorkspaceStatus(id) {
      check();
      return delegate.getWorkspaceStatus(id);
    },
    recoverWorkspace(id) {
      check();
      return track(Promise.resolve(delegate.recoverWorkspace(id)));
    },
    removeWorkspace(id) {
      check();
      return track(Promise.resolve(delegate.removeWorkspace(id)));
    },
    getSessionWorkspaceId(id) {
      check();
      return delegate.getSessionWorkspaceId(id);
    },
    getTerminalShell() {
      check();
      return delegate.getTerminalShell();
    },
    listPendingApprovals() {
      check();
      return delegate.listPendingApprovals();
    },
    decideApproval(id, decision) {
      check();
      return delegate.decideApproval(id, decision);
    },
    subscribeApprovals(listener) {
      check();
      return delegate.subscribeApprovals(listener);
    },
  };
  if (hasMcpManagement(delegate)) {
    const management: Omit<
      McpManagementApplicationService,
      keyof AgentApplicationService
    > = {
      listMcpServers() {
        check();
        return delegate.listMcpServers();
      },
      getMcpServer(id) {
        check();
        return delegate.getMcpServer(id);
      },
      registerMcpServer(id, input) {
        check();
        return track(Promise.resolve(delegate.registerMcpServer(id, input)));
      },
      updateMcpServer(id, input) {
        check();
        return track(Promise.resolve(delegate.updateMcpServer(id, input)));
      },
      enableMcpServer(id) {
        check();
        return track(Promise.resolve(delegate.enableMcpServer(id)));
      },
      disableMcpServer(id) {
        check();
        return track(Promise.resolve(delegate.disableMcpServer(id)));
      },
      removeMcpServer(id) {
        check();
        return track(Promise.resolve(delegate.removeMcpServer(id)));
      },
      reconnectMcpServer(id) {
        check();
        return track(Promise.resolve(delegate.reconnectMcpServer(id)));
      },
      refreshMcpServerTools(id) {
        check();
        return track(Promise.resolve(delegate.refreshMcpServerTools(id)));
      },
      listMcpTools(id) {
        check();
        return delegate.listMcpTools(id);
      },
      getMcpTool(name) {
        check();
        return delegate.getMcpTool(name);
      },
      listMcpToolCallTraces(id) {
        check();
        return delegate.listMcpToolCallTraces(id);
      },
    };
    Object.assign(service, management);
  }
  return {
    service,
    close() {
      closing = true;
    },
    async stop() {
      closing = true;
      const pending = [...active.entries()];
      let failed = false;
      for (const [execution, sessionId] of pending) {
        try {
          delegate.cancel(sessionId, execution.executionId);
        } catch {
          failed = true;
        }
      }
      const results = await Promise.allSettled(
        pending.map(([execution]) => execution.result),
      );
      // Operations admitted before close may still be committing persistence.
      // Wait for their own public promises before releasing owned resources.
      await Promise.allSettled([...operations]);
      if (failed || results.some((result) => result.status === 'rejected'))
        throw new Error('Application shutdown could not complete cleanly.');
    },
  };
}
