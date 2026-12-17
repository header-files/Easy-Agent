import {
  AgentApplicationError,
  hasMcpManagement,
  hasSkillManagement,
  hasFollowUp,
  hasQueueControl,
  hasSteer,
  hasRecovery,
  hasSessionTree,
  type SessionTreeApplicationService,
  type RecoveryApplicationService,
  type AgentApplicationService,
  type McpManagementApplicationService,
  type SkillManagementApplicationService,
  type FollowUpApplicationService,
  type QueueControlApplicationService,
  type SteerApplicationService,
} from '../application/index.ts';
import type { SessionExecution } from '../harness/contracts/agent/index.ts';

/** Only outstanding handles for shutdown, never Session context, FIFO or scheduling. */
interface ManagedLifecycle<T> {
  service: T;
  close(): void;
  stop(): Promise<void>;
}

export function manageLifecycle(
  delegate: McpManagementApplicationService &
    SkillManagementApplicationService &
    FollowUpApplicationService &
    QueueControlApplicationService &
    SteerApplicationService &
    RecoveryApplicationService &
    SessionTreeApplicationService,
): ManagedLifecycle<
  McpManagementApplicationService &
    SkillManagementApplicationService &
    FollowUpApplicationService &
    QueueControlApplicationService &
    SteerApplicationService &
    RecoveryApplicationService &
    SessionTreeApplicationService
>;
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
    listPendingApprovals(sessionId, executionId) {
      check();
      return delegate.listPendingApprovals(sessionId, executionId);
    },
    getApproval(sessionId, id) {
      check();
      return delegate.getApproval(sessionId, id);
    },
    decideApproval(...args) {
      check();
      return track(delegate.decideApproval(...args));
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
  if (hasSkillManagement(delegate)) {
    const management: Omit<
      SkillManagementApplicationService,
      keyof AgentApplicationService
    > = {
      discoverSkills(query) {
        check();
        return track(Promise.resolve(delegate.discoverSkills(query)));
      },
      listSkills(query) {
        check();
        return track(Promise.resolve(delegate.listSkills(query)));
      },
      getSkill(id) {
        check();
        return track(Promise.resolve(delegate.getSkill(id)));
      },
      registerSkill(input) {
        check();
        return track(Promise.resolve(delegate.registerSkill(input)));
      },
      enableSkill(id) {
        check();
        return track(Promise.resolve(delegate.enableSkill(id)));
      },
      disableSkill(id) {
        check();
        return track(Promise.resolve(delegate.disableSkill(id)));
      },
      refreshSkill(input) {
        check();
        return track(Promise.resolve(delegate.refreshSkill(input)));
      },
      removeSkill(id) {
        check();
        return track(Promise.resolve(delegate.removeSkill(id)));
      },
      setSessionSkills(sessionId, registrationIds) {
        check();
        return track(
          Promise.resolve(
            delegate.setSessionSkills(sessionId, registrationIds),
          ),
        );
      },
      getSessionSkills(sessionId) {
        check();
        return delegate.getSessionSkills(sessionId);
      },
      submitWithSkill(sessionId, registrationId, input, options) {
        check();
        const execution = delegate.submitWithSkill(
          sessionId,
          registrationId,
          input,
          options,
        );
        active.set(execution, sessionId);
        void execution.result.finally(() => active.delete(execution));
        return execution;
      },
    };
    Object.assign(service, management);
  }
  if (hasFollowUp(delegate)) {
    const followUp: Omit<
      FollowUpApplicationService,
      keyof AgentApplicationService
    > = {
      submitFollowUp(sessionId, input, options) {
        check();
        return track(
          Promise.resolve(delegate.submitFollowUp(sessionId, input, options)),
        );
      },
    };
    Object.assign(service, followUp);
  }
  if (hasQueueControl(delegate)) {
    const queueControl: Omit<
      QueueControlApplicationService,
      keyof AgentApplicationService
    > = {
      getSessionQueue(sessionId) {
        check();
        return delegate.getSessionQueue(sessionId);
      },
      cancelInboxItem(sessionId, inboxItemId, reason) {
        check();
        return track(
          Promise.resolve(
            delegate.cancelInboxItem(sessionId, inboxItemId, reason),
          ),
        );
      },
      cancelExecution(sessionId, executionId) {
        check();
        return track(
          Promise.resolve(delegate.cancelExecution(sessionId, executionId)),
        );
      },
    };
    Object.assign(service, queueControl);
  }
  if (hasSessionTree(delegate)) {
    const tree: Omit<
      SessionTreeApplicationService,
      keyof AgentApplicationService
    > = {
      branchSession(source, anchor) {
        check();
        return track(delegate.branchSession(source, anchor));
      },
      getSessionLineage(id) {
        check();
        return delegate.getSessionLineage(id);
      },
      getSessionHistory(id) {
        check();
        return delegate.getSessionHistory(id);
      },
      listSessionBranches(id) {
        check();
        return delegate.listSessionBranches(id);
      },
    };
    Object.assign(service, tree);
  }
  if (hasRecovery(delegate)) {
    const recovery: Omit<
      RecoveryApplicationService,
      keyof AgentApplicationService
    > = {
      getRecovery(id) {
        check();
        return delegate.getRecovery(id);
      },
      cancelRecovery(id) {
        check();
        return track(delegate.cancelRecovery(id));
      },
      recoverExecution(sessionId, executionId) {
        check();
        return track(
          delegate.recoverExecution(sessionId, executionId).then((start) => {
            if (start.status === 'CREATED') {
              track(
                start.completion.then(async ({ execution }) => {
                  if (!execution) return;
                  if (closing) {
                    delegate.cancel(sessionId, executionId);
                    await execution.result;
                  } else {
                    active.set(execution, sessionId);
                    void execution.result.then(() => active.delete(execution));
                  }
                }),
              );
            }
            return start;
          }),
        );
      },
    };
    Object.assign(service, recovery);
  }
  if (hasSteer(delegate)) {
    const steer: Omit<SteerApplicationService, keyof AgentApplicationService> =
      {
        submitSteer(sessionId, targetExecutionId, content) {
          check();
          return track(
            Promise.resolve(
              delegate.submitSteer(sessionId, targetExecutionId, content),
            ),
          );
        },
        getSteer(sessionId, inboxItemId) {
          check();
          return delegate.getSteer(sessionId, inboxItemId);
        },
      };
    Object.assign(service, steer);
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
      while (operations.size) await Promise.allSettled([...operations]);
      if (failed || results.some((result) => result.status === 'rejected'))
        throw new Error('Application shutdown could not complete cleanly.');
    },
  };
}
