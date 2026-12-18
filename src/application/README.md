# Application — 应用接入层

> 模块级现行说明。只描述本模块的职责、现状、约束与相关计划；全局架构请见 [`docs/architecture.md`](../../docs/architecture.md)。

## 模块定位

向用户和开发者提供 CLI、SDK、HTTP API、Web UI 等入口，并将输入、输出和执行事件适配为各入口需要的形式。

## 负责的内容

- 用户输入、执行控制指令的接收和对外呈现
- 入口协议与用户体验适配（CLI、HTTP 等）
- 在不同入口复用同一套 Agent 核心能力

## 不负责的内容

- 自行决定模型调用、工具调用或任务执行策略
- 复制 Agent 层的任务协调与 Execution 的执行逻辑

## 当前实现状态

Phase 1.6 已实现统一的 `AgentApplicationService`；Phase 2 接入模型、Workspace、Persistence、MCP 与 Skill。Phase 3.1 新增可选 Follow-up 扩展；Phase 3.2 新增可选 `QueueControlApplicationService`；Phase 3.3 新增向后兼容的 `SteerApplicationService` / `hasSteer()`，提供 `submitSteer(sessionId, targetExecutionId, content)` 与 `getSteer()`。Queue View 的 `steers` 展示各 Item 及 accepted/rerouted 结果。默认实现支持这些扩展，旧自定义 Service/Fake 无需增加方法。HTTP、独立 SDK 和 Web UI 仍未实现。

公共入口为 [`index.ts`](index.ts)：

- [`agent-application-service.ts`](agent-application-service.ts)：Service 契约、只读 `SessionInfo`、模型列表/切换与稳定应用错误。
- [`default-agent-application-service.ts`](default-agent-application-service.ts)：依赖 Harness `AgentManager` / `SessionAgent` 与只读 `ModelCatalog`，不创建 Model/Tool/Loop/Engine。
- [`cli/index.ts`](cli/index.ts)：可注入 IO、信号、配置加载和 Bootstrap 的 `runCli`；[`cli/bin.ts`](cli/bin.ts) 是无导入执行副作用的命令入口。完整交互与输出规则见 [CLI README](cli/README.md)。

```typescript
import { DefaultAgentApplicationService } from './src/application/index.ts';

// manager / modelCatalog 由 Composition 创建；service 本身不创建 Model/Tool/Loop/Engine。
const service = new DefaultAgentApplicationService(manager, {
  modelCatalog,
  defaultSessionOptions: {
    config: {
      model: { name: 'local/example-model' },
      extensions: { defaultAgentLoop: { maxModelRetries: 2 } },
    },
  },
});
const { sessionId } = await service.createSession();
service.listModels();
await service.setSessionModel(sessionId, 'local/example-model');
const execution = service.submit(sessionId, '你好');
const result = await execution.result;
// execution.events 可独立观察；不观察也会由 Agent 内部执行。
```

`createSession()` 只返回冻结的身份对象，不向传输适配器暴露 SessionAgent。`submit()` 原样返回 SessionExecution，不存储第二份上下文、队列、事件缓存或执行状态。输入必须为非空白字符串；这一限制属于交互入口，不改变自定义 Loop 可以通过底层 Session 提交空串的契约。启用 Persistence 时，`listSessionExecutions` / `getExecution` 从 Projection 查询历史 Execution；CLI 可用 `/sessions`、`/session <id>`、`/executions` 继续已恢复会话。

`submitFollowUp(sessionId, input, options?)` 仅在正式 Inbox/Persistence 装配后可用，异步返回 `{ sessionId, inboxItemId }`，不承诺此时已经分配 ExecutionId。它复用与 `submit` 相同的输入和模型校验；输入生命周期、Claim/Lease、FIFO 和原子消费由 Agent Inbox 负责。Execution 历史查询会返回可选 `sourceInboxItemId`。

`getSessionQueue()` 组合 Agent Scheduler Snapshot、Inbox Projection 与 Execution Projection：Running/Queued 保持既有逻辑 FIFO 权威顺序，submit 已返回但仍为 `PENDING_PERSIST` 的项也立即可见；Pending/Claimed 保持 Inbox 追加顺序，以 `sourceInboxItemId` 去重。跨内存/存储无法形成全局原子快照，因此显式返回 `consistency: 'WEAK'`，不提供伪精确全局 position。已消费并已创建、但尚未出现在 Scheduler 的项只显示为 `transitioningItems`。

`cancelInboxItem()` 与 `cancelExecution()` 使用明确目标类型。结果区分 durable `CANCELLED`、`CANCELLED_IN_MEMORY`、`CANCEL_REQUESTED`、`ALREADY_CANCELLED`、`ALREADY_TERMINAL`、`NOT_FOUND` 与 `TRANSITIONING_RETRY`。Pending/Claimed Inbox 以 `CANCELLED` 事实 COMMITTED 为成功；CONSUMED Inbox 保持原状态并转发关联 Execution；已创建的 Queued Execution 等 durable terminal 后确认，创建前取消不写创建事实并返回可幂等重复的 `CANCELLED_IN_MEMORY`；Running 只确认协作式请求已接受。所有可选 `reason` 都先做运行时字符串/非空校验，非法值统一为 `invalid_input`。

构造必须提供 `modelCatalog`。`defaultSessionOptions` 由 Bootstrap 持有，服务生命周期内不应变更。创建 Session 时，显式 loop/context 覆盖默认值；模型名覆盖、模型参数按键合并、工具 `allowedNames` 整组替换（包括 `[]`）、extensions 按命名空间整体替换，不做递归深合并。默认模型、创建覆盖与 Execution 覆盖均需已注册；无效切换在改写 Session 前拒绝。最终合法性和 Session 快照仍由 Manager 负责；每轮覆盖直接交给既有 Session.submit 处理，由 Session 在提交时固化。

`AgentApplicationError.code` 是应用层稳定分类：`invalid_input`、`session_not_found`、`mcp_server_not_found`、`operation_failed`、`application_disposed`。消息固定，不拼接输入、配置或底层异常，也不附带原始 cause。

MCP 管理构造依赖必须成对提供 `mcpRegistry` / `mcpManager`。Server 视图只包含 ID、Transport、协议、enabled、连接状态、安全错误、Generation/工具计数与 Workspace ID；不返回 command、args、URL、Header、env 或解析后的凭据。Tool 视图的 `configuredApproval` 表示持久化策略，`approval` 从 Composition 注入的 `mcpToolApproval` 读取当前发布 Binding 的实际策略；没有实际策略来源或工具不可用时保守显示 always。Schema/来源变化撤销豁免后，管理员以显式携带 approval 的 update 重新授权；省略 approval 的更新不重新授权。Trace 包含调用时固定的 Server/原始工具名/Generation/toolRevision，兼容没有版本信息的旧日志，不从当前目录猜历史身份；参数与结果正文不进入 Trace。

Service 无终端、HTTP、环境读取或资源释放逻辑。应用关闭及资源所有权由 Composition 管理；单独实例化的默认 Service 不自行维护 disposed 状态。

Trace 的 outcome 来自已提交调用阶段：not_invoked、confirmed、outcome_unknown；不以结果是否存在判断。断连/结果转换失败可以同时存在错误 ToolResult 与 uncertain=true；审批持久化失败且未发送请求则 not_invoked/uncertain=false。旧日志没有阶段时显示 unclassified 并保守 uncertain=true，不能追补历史事实。

## 本地 CLI

```bash
npm run chat -- --config easy-agent.config.example.json
node src/application/cli/bin.ts --help
npm run build
node dist/application/cli/bin.js chat --config easy-agent.config.example.json
```

CLI 支持多轮输入、模型/Workspace/Session 管理、`/queue`、`/cancel inbox|execution <id>` 及 `/mcp` 管理族。Queue/Cancel 只调用 Application 扩展，不直接访问 Store/Scheduler/Engine；运行中取消输出明确说明最终终态尚未确认。

Phase 2.6 增加可选 `SkillManagementApplicationService` 与 `hasSkillManagement()`：发现、查询、精确摘要确认注册/Refresh、启停、删除、Session Selection 和显式 `submitWithSkill`。基础 `AgentApplicationService` 保持兼容；正式 Skill 管理缺少 Persistence 时 fail-closed。`discoverSkills()` 原子返回 `{ skills, diagnostics }`：候选诊断留在各 Skill，根路径不安全、读取失败或扫描超时等无法归属候选的诊断保留在顶层，CLI 即使候选为空也展示原因。Global 根由 Composition 配置；Workspace 根在每次发现与注册时从当前 WorkspaceManager 动态生成，因此 Bootstrap 后登记/删除的 Workspace 立即生效。注册按 Runtime 的 `maxRoots` 将当前根分为有界批次重新定位精确 `discoveryId`，合法 Workspace 数量超过单次发现上限时不会把已展示候选误报为不存在。返回视图包含 Source 路径、来源状态、Generation/digest 以及完整文件路径/大小/哈希/媒体类型，不返回物理 Generation 存储路径；来源无法完成不可变快照时返回明确 `source_snapshot_failed` 诊断，不静默省略 digest。

仅打印 `output_delta` 作为实时正文，模型原始 text_delta 不重印；模型工具往返按 message_start 划分预览，最终回答一致时不重复打印、缺少后缀时补足。非一致最终结果明确标为替换预览。配置统一由 [Composition](../composition/README.md) 解析，Provider 密钥不进入 Session config 或错误输出。

## 验证

`node --test tests/agent-application-service.test.ts` 覆盖共享非 CLI 调用、句柄透传、FIFO 与最新上下文、跨 Session 取消隔离、忙碌删除、应用错误安全、默认配置覆盖及模型优先级/固化。Phase 3.1 的 Application 提交/删除故障门控位于 `tests/phase-3.1-inbox.test.ts`：Default Manager 在共享 Session 生命周期锁内复核 Inbox，避免提交检查后并发删除。测试使用离线协作，无网络或密钥依赖。

`node --test tests/cli.test.ts` 覆盖参数映射、帮助/版本、`/model`、顺序输入、新 Session、实时输出与模型往返去重、权威结果补足、观察错误、最终结果拒绝、Ctrl+C、初始化退出和清理。

`node --test tests/phase-2.2-application.test.ts` 覆盖 Workspace 绑定、写文件批准/拒绝与 CLI `/workspace` + 审批交互。完整工程与端到端实测见 [Phase 2.2](../../docs/phase-2/phase-2.2.md)。

`tests/mcp-application.test.ts` 覆盖脱敏管理视图、全部动态操作、工具目录、错误分类与不保存参数/正文的 Trace；`tests/mcp-cli.test.ts` 覆盖纯 CLI 动态注册 → 选择 → 审批 → 调用 → Trace → 重启 → 再调用。

`tests/skill-runtime.test.ts` 覆盖 Application Skill 管理、根级 Discovery 诊断、Workspace 注册/删除竞态和完整执行链；`tests/cli.test.ts` 验证空候选时仍展示根级错误以及信任/Refresh 交互确认。

## 后续实现范围

HTTP API、SDK、SSE、Web UI 不属于本阶段，后续需单独授权。

## 协作与边界

通过 Agent 公共契约协调任务，订阅或接收执行结果；不直接绑定具体 Provider SDK。Agent 层负责 Inbox/FIFO 和上下文提交；启用 Persistence 时另有 Session Event/Inbox Log 事实。ExecutionEvent 仍为内存实时通知；观察中断不代表执行取消。

## Coding Agent 开发须知

1. 开发前先阅读仓库根目录 `AGENTS.md`、[`docs/AGENT.md`](../../docs/AGENT.md)、本文件及本目录 [`changes.md`](changes.md)，并按需查阅相邻模块说明。
2. 仅在用户授权的阶段实现功能。当前 MCP 基线见 [`docs/phase-2/phase-2.5.md`](../../docs/phase-2/phase-2.5.md)；Phase 2.3 HTTP/SSE 仍暂缓。
3. 功能落地时，更新本文件的真实实现状态、入口/关键文件、使用及测试方式；不猜测未来接口签名。
4. 本模块发生实质性设计或实现变化时，先更新本文件，再追加本目录 `changes.md`；跨模块/全局变化同时更新受影响模块及 [`docs/changes.md`](../../docs/changes.md)（如涉及全局决策）。

## 相关资料

- [全局架构](../../docs/architecture.md)
- [工程与文档规范](../../docs/conventions.md)
- [当前阶段范围](../../docs/phase-2/phase-2.5.md)
- [本模块变更时间线](changes.md)

## Phase 3.4 显式恢复

可选 RecoveryApplicationService 通过 hasRecovery 检测。recoverExecution(sessionId, executionId) 返回 CREATED 和 recoveryId 或拒绝原因。等待 completion 得到 recovery 及交接成功后的 execution，另行等待 execution.result 获取最终结果。getRecovery(recoveryId) 查询单次记录，cancelRecovery(recoveryId) 仅取消该次恢复。cancelExecution(sessionId, executionId) 可终止整个恢复目标。getExecution 返回 attempts 与 recoveryIds。

允许调用方分别观察恢复状态和 Execution 终态，兼容旧 Service。

getSessionQueue 的 runningExecution.state 在恢复占槽时为 RECOVERING。需要继续决策而原模型不在目录中时返回 BLOCKED 和 MODEL_UNAVAILABLE。MCP Trace 通过已投影的调用事件关联审批、结果和 Artifact。

## Phase 3.5 Approval / HITL

listPendingApprovals(sessionId?, executionId?)、getApproval(sessionId, id) 返回脱敏视图。await decideApproval(sessionId, id, decision) 获取最终决定。保留可信本地订阅者的双参数调用形式，返回值同样改为 Promise。错误会拒绝 Promise。

审批通知和详情使用相同的展示规则，过滤已知 Basic 和 Bearer 凭据，展示 Skill 暂存路径。其他 Session 的活动写锁不影响当前请求的可操作性，批准后仍需排队。

[审批验收与限制](../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

默认服务提供可选 `SessionTreeApplicationService`，可用 `hasSessionTree(service)` 检测。启用持久化后，`await branchSession(sourceId, executionId)` 返回含 sessionId 的对象。创建时检查模型、Workspace、工具及当前可信 Skill。查询用 getSessionLineage、listSessionBranches、getSessionHistory，均只返回来源与状态摘要。listSessionExecutions 和 getExecution 保持原归属。若出现 BRANCH_COMMIT_FAILED，先重启查树，避免重复发起独立创建。deleteSession 对有子分支的节点返回 false。

[核查、专项测试与限制](../../docs/phase-3/phase-3.6-acceptance.md)

`getSessionHistory` 的 `inherited` 标识来源归属，`contextCommitted` 表示是否有完整上下文提交。祖先的旧增量消息可返回 `inherited=true` 和 `contextCommitted=false`，从这类记录创建分支会返回 `ANCHOR_CONTEXT_UNAVAILABLE`。
