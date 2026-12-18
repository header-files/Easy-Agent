# Application — 应用接入层 — 变更记录

> 本文件仅记录 **`src/application/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`application.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

### 2026-12-09 — Phase 3.3 Steer 提交、查询与 Queue View

- 主题 ID：`application.steer.phase-3.3`
- 变更前：统一 Service 只能提交新 Execution/Follow-up 和查询/取消队列，无法指定运行目标发送控制输入。
- 变更后：新增向后兼容的 `SteerApplicationService` / `hasSteer()`；默认实现提供提交和按 Inbox ID 查询，Queue View 展示 PENDING/CLAIMED/ACCEPTED/REROUTED/CANCELLED。取消已接受或已转交的 Steer 返回 `ALREADY_PROCESSED`，不取消旧目标。
- 修改原因：Application 需要只报告持久化可验证状态，并把类型分流隐藏在统一入口后。
- 影响范围：公共 Application 扩展、默认 Service、Lifecycle 和 CLI；旧 Fake/自定义 Service 仍兼容。
- 验证：Phase 3.3 Application/Queue/Cancel 专项与 CLI 回归。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Queue Control 取消结果与输入错误归一修复

- 主题 ID：`application.queue-control.phase-3.2`
- 变更前：Application 会把 PENDING_PERSIST 的内存取消透传成 durable `CANCELLED`；`cancelInboxItem` 对非字符串 reason 直接调用 `.trim()`，可泄漏原生 TypeError。
- 变更后：透传可重复查询的 `CANCELLED_IN_MEMORY`，Queue View 同步显示刚提交的 Execution；reason 在任何字符串方法前验证类型，非法值稳定返回 `AgentApplicationError('invalid_input')`。
- 修改原因：持久性语义和应用错误分类必须可由非 TypeScript 调用方可靠判断。
- 影响范围：Queue Control 公共结果、默认 Application 和 CLI；不改变 Inbox/Journal 协议。
- 验证：Phase 3.2 PENDING_PERSIST、非法 reason 与 CLI 文案回归。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 Queue View 与显式目标统一取消

- 主题 ID：`application.queue-control.phase-3.2`
- 变更前：Application 只有布尔 Execution cancel 和历史查询，没有 Inbox 取消、真实 FIFO 视图或可区分的取消结果。
- 变更后：新增向后兼容的 QueueControlApplicationService；默认实现按 sourceInboxItemId 组合/去重 Scheduler、Inbox、Execution，显式标注弱一致；取消结果区分 durable 终态、运行中请求受理、终态/重复、未找到和需重试过渡态。
- 修改原因：为 CLI 及未来适配器提供统一业务入口，同时防止把 `cancel() === true` 误报为 Execution 已终止。
- 影响范围：Application 契约/默认实现、Lifecycle 包装和 CLI；不增加 HTTP API 或第二份队列。
- 验证：`tests/phase-3.2-queue-cancel.test.ts`、`tests/cli.test.ts` 及 Application/Persistence 回归。
- 现行说明：[README.md](README.md)

### 2026-12-04 — Follow-up 提交与删除一致性修复

- 主题 ID：`application.follow-up.phase-3.1`
- 变更前：Service 在调用 Manager 删除前只读取一次 Inbox，可能与尚未提交 CREATED 的 Follow-up 交错。
- 变更后：Default Manager 在 Persistence 共享 Session 生命周期锁内复核未消费 Inbox；Application 的快速检查不再是唯一安全边界，提交先获得锁则删除返回 `false`，删除先获得锁则提交返回 Session 不存在。
- 修改原因：防止 Service 已接受的 Follow-up 在 Session 删除后创建为无法入队的 Execution。
- 影响范围：默认 Application/Manager/Inbox 组合；公共删除返回类型不变。
- 验证：`tests/phase-3.1-inbox.test.ts` 确定性故障门控。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Follow-up 应用入口

- 主题 ID：`application.follow-up.phase-3.1`
- 变更前：应用入口只能直接 `submit` 并立即取得 Execution 句柄。
- 变更后：新增向后兼容的 `FollowUpApplicationService` / `hasFollowUp` 和异步 `submitFollowUp`；返回 Inbox 身份，Execution 查询暴露可选 `sourceInboxItemId`。Lifecycle 包装会跟踪已受理的异步提交。
- 修改原因：传输入口需要可靠接收运行期间的后续输入，但不能保存第二份 Inbox/Scheduler 状态。
- 影响范围：Application 契约、默认 Service 与 Composition 生命周期；CLI 未增加 Phase 3.2 队列控制或 Steer 命令。
- 验证：`tests/phase-3.1-inbox.test.ts` 的缺失 Session、正常提交与消费链路。
- 现行说明：[README.md](README.md)

Phase 0 创建说明文档建立初始基线；以下随实际功能落地追加演进记录。

### 2026-12-01 — Workspace 恢复拒绝 live MCP 写活动

- 主题 ID：`application.mcp-workspace-recovery.phase-2.5.6`
- 变更前：人工恢复只拒绝本进程 live Terminal intent。
- 变更后：同时检查 live MCP write activity；活动返回前不能用 recovered 记录覆盖其 intent。
- 修改原因：防止不确定外部写仍在运行时错误解除 UNSAFE。
- 影响范围：默认 Application Service recoverWorkspace；公共契约不变。
- 验证：MCP activity/恢复测试与 Phase 2.4 Terminal 回归。

### 2026-12-01 — Workspace 删除检查 MCP Registry 引用

- 主题 ID：`application.mcp-workspace-reference.phase-2.5.5`
- 变更前：持久化 Workspace 删除只检查 Session Projection 引用。
- 变更后：同一 lifecycle 独占锁内同时检查 `workspaceSessionRefs` 与 `workspaceMcpRefs`；已禁用但未移除/改绑的 Server 仍阻止删除。
- 修改原因：避免 MCP 配置在重启后指向已删除 Workspace。
- 影响范围：DefaultAgentApplicationService；不新增 MCP 管理公共契约或 CLI 命令。
- 验证：`tests/mcp-registry.test.ts` 禁用引用用例。

### 2026-11-24 — Phase 1.6-A 统一应用服务

- 主题 ID：`application.shared-service`
- 变更前：Application 只有职责说明，没有 CLI 与后续 HTTP 可复用的共享交互入口。
- 变更后：定义 AgentApplicationService、最小只读 SessionInfo 和 AgentApplicationError，默认实现委托 Harness AgentManager/SessionAgent，透传 SessionExecution。构造时可提供 Bootstrap 持有的默认 Session 配置，并沿用参数键、工具名单和 extensions 命名空间覆盖规则。
- 修改原因：用户授权 Phase 1.6，希望本地 CLI 与未来 HTTP 共享应用操作，避免复制队列、上下文和执行策略。
- 边界决定：非空白交互输入在应用层校验；缺失 Session 明确失败，不自动创建。忙碌删除与跨 Session 取消保持 Agent 语义。错误仅输出固定安全描述，不附带原始异常、输入或配置；application_disposed 分类供 Composition 包装使用，默认 Service 本身不管理资源或退出状态。
- 影响范围：src/application 公共服务与实现、模块文档及应用服务测试；Phase 1.1～1.5 公共契约不变，不引入 CLI/HTTP 依赖或第二套调度状态。
- 验证：7/7 定向离线测试通过；npm run typecheck 和定向 ESLint/Prettier 通过。覆盖 Fake Manager 透传、非 CLI 适配器、真实 Agent/Engine 的 FIFO/上下文及取消隔离、删除、配置和安全错误。
- 现行说明：[README.md](README.md)；跨模块摘要由 Phase 1.6 最终项目记录关联。

### 2026-11-24 — Phase 1.6-C 本地 CLI 接入共享服务

- 主题 ID：`application.local-cli`
- 变更前：统一 Service 已完成，尚无面向本地用户的终端适配。
- 变更后：新增 CLI 能力子模块与就近文档，通过 Composition 配置和 Bootstrap 获取 Service；支持聊天、帮助/版本、多轮、新 Session、顺序退出、实时正文、独立最终结果和 Ctrl+C。入口不直接创建模型、工具、Loop 或 Engine。
- 修改原因：贯通首个实际交互入口，验证 Service 可供终端和未来 HTTP 共享，并保持运行与观察生命周期独立。
- 边界决定：每轮等待最终结果后处理下一输入；管道行/EOF 不提前丢弃。活动取消等待实际收尾，空闲 Ctrl+C 退出，初始化中退出也等待装配再清理。只以 output_delta 输出正文，按模型响应边界避免工具往返的最终回答重印；观察异常后仍获取权威 result。
- 影响范围：Application 父模块、CLI 子模块、CLI 单元和集成入口；原 Service 的传输中立性与 Phase 1.1～1.5 公共契约保持不变，无 HTTP 或持久化实现。
- 验证：CLI 定向 12/12 项通过，npm run typecheck、定向 ESLint/Prettier 通过；整体实测由 [Phase 1.6](../../docs/phase-1/phase-1.6.md) 验收记录维护。
- 详细记录：[CLI changes](cli/changes.md)，现行说明：[CLI README](cli/README.md)、[Application README](README.md)。

### 2026-11-24 — Application 模型目录与 Session 切换

- 主题 ID：`application.model-catalog`
- 变更前：Service 只委托 Session 提交/取消，不暴露已注册模型列表或 Session 模型切换。
- 变更后：要求注入 `modelCatalog`；新增 `listModels` / `getSessionModel` / `setSessionModel`；创建、提交与切换均校验已注册模型，无效切换不污染 Session。
- 修改原因：为 CLI `/model` 与未来适配器提供传输中立的模型管理入口。
- 影响范围：Application Service、lifecycle 转发、CLI、离线测试。
- 验证：`tests/agent-application-service.test.ts` 与 CLI/集成回归通过。
- 现行说明：[README.md](README.md)、[CLI README](cli/README.md)。

### 2026-11-25 — Phase 2.2 Application/CLI Workspace 与审批闭环

- 主题 ID：`application.workspace-approval`
- 变更前：Service 无 Workspace/审批 API；CLI 只渲染 `output_delta`，无法交互批准工具。
- 变更后：Service 增加 Workspace CRUD/状态/recover、Session Workspace 查询、审批 list/decide/subscribe 与 Terminal Shell 查询；创建 Session 可绑定默认或显式 Workspace。CLI 展示 OS/Shell，支持 `/workspace`，并在 `renderExecution` 中通过共享输入 `ask` 完成审批（无通道则拒绝）。
- 修改原因：Phase 2.2 要求内置写工具与 Terminal 经 Application 决策，且不把审批挂在 Engine 状态机上。
- 影响范围：Application Service、lifecycle、CLI、Composition 注入、离线测试。
- 验证：`tests/phase-2.2-application.test.ts`；完整回归见 Phase 2.2 验收。
- 现行说明：[README.md](README.md)、[CLI README](cli/README.md)。

### 2026-11-25 — CLI 审批展示与 Runtime 二次修补对齐

- 主题 ID：`application.workspace-approval`
- 变更前：审批 UI 截断 command/path 且可能打印敏感正文。
- 变更后：全文展示可批准的 command/path，敏感键脱敏；细节见 [CLI changes](cli/changes.md)。
- 修改原因：与 Runtime 原子写入/深冻结修补同一轮二次验收。
- 验证：见 Phase 2.2 §14 与 CLI 子模块记录。

### 2026-11-25 — Terminal command 展示脱敏决策

- 主题 ID：`application.workspace-approval`
- 变更前：`command` 原文完整输出。
- 变更后：启发式脱敏展示 + `argsHash`；见 [CLI changes](cli/changes.md) 与 Phase 2.2 §14 设计例外表。
- 修改原因：三次复查要求明确取舍。

### 2026-11-26 — Application 接入 Workspace Registry 与恢复

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：Workspace 注册/恢复仅内存；remove/recover 同步。
- 变更后：可选 PersistenceBridge；注册/删除/恢复走 Registry 事务；`recoverWorkspace`/`removeWorkspace` 改为 async；删除前检查 Projection 引用索引。
- 修改原因：Phase 2.4 Workspace 独立 Registry 与 fail-closed 恢复。
- 影响范围：DefaultAgentApplicationService、CLI、lifecycle 包装。
- 验证：`tests/phase-2.4-persistence.test.ts`。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Skill 管理扩展

- 主题 ID：`application.skill-management.phase-2.6`
- 变更前：Application 没有本地 Skill 管理、Session Selection 或显式任务入口。
- 变更后：新增可选 SkillManagementApplicationService/能力检测，覆盖 discover/info/list/register/refresh/enable/disable/remove、Selection 与 submitWithSkill；生命周期跟踪异步管理和显式执行。
- 原因与影响：用户必须看到来源和精确 digest 后授权，管理逻辑不复制 Registry/Loop/Persistence。
- 验证：`tests/skill-runtime.test.ts` 管理和执行闭环；旧 Service/CLI 兼容测试。

### 2026-12-03 — Skill 候选文件视图与快照诊断

- 主题 ID：`application.skill-management.phase-2.6`
- 变更前：发现视图只有 manifest/digest；Generation 来源检查失败被捕获后只省略 digest，CLI 无法区分失败原因或审阅文件内容。
- 变更后：发现和已注册视图都返回完整 Manifest 文件元数据；来源快照失败追加 `source_snapshot_failed` 错误诊断，注册/Refresh 因而不能进入信任确认。
- 修改原因：Application 必须为任何适配器提供可审阅且绑定 digest 的完整候选，而非把 CLI 绑定到 Runtime 内部类型。
- 兼容性：可选发现字段和 Skill 管理扩展内的新增只读字段；基础 AgentApplicationService 不变。
- 验证：真实 Workspace 来源链接导致快照失败时无 digest 且诊断可见；CLI 完整预览/差异测试通过。

### 2026-12-03 — Skill Discovery 根级诊断契约

- 主题 ID：`application.skill.discovery-diagnostics`
- 变更前：Runtime 返回根级诊断，但 Application 只返回候选数组，CLI 在空候选时误显示为普通的“无 Skill”。
- 变更后：`discoverSkills()` 原子返回 `SkillDiscoveryInfo { skills, diagnostics }`；默认 Service 保留根路径不安全、I/O 与超时诊断，CLI 无论候选是否为空都显示根级原因。注册和 Refresh 从同一结果的 `skills` 中选择候选。
- 修改原因：根级失败不能伪装成成功的空发现结果。
- 影响与兼容性：仅调整尚待 Phase 2.6 正式确认的可选 `SkillManagementApplicationService` 发现返回形态；基础 `AgentApplicationService` 不变。
- 验证：Application 真实不安全根与 CLI 空候选诊断回归。

### 2026-12-03 — Workspace Skill 根动态派生与 Source 视图

- 主题 ID：`application.skill.dynamic-workspace-roots`
- 变更前：Application 保存 Bootstrap 时的 Workspace 根快照，之后 register/create/remove Workspace 不会更新 Skill Discovery；CLI 状态字段还占用了 `source` 标签而没有展示 sourcePath。
- 变更后：每次 discover/register 从 WorkspaceManager 当前列表派生 `<root>/.agents/skills` 并与 Global 根去重；Skill 视图继续返回 sourcePath，CLI 分开显示 `source` 与 `sourceState`。
- 修改原因：Workspace Registry 是运行期作用域真值，Source 是 Phase 2.6 管理界面的必显信息。
- 验证：Bootstrap 后动态登记 Workspace → 发现 → 注册，以及 CLI list/info Source 输出。

### 2026-11-26 — createSession 锁内重检与登记失败回滚

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：createSession 在共享锁外检查 Workspace；register/createWorkspace 在 Registry 提交失败后仍留在 WorkspaceManager。
- 变更后：共享锁内（及 bind 前）再次 `assertWorkspaceUsable`；Registry 提交失败时 `rollbackWorkspace` 从内存移除。
- 修改原因：复查复现删除与创建并发可指向已删 Workspace；登记失败导致内存与持久化不一致。
- 影响范围：`default-agent-application-service.ts`。
- 验证：phase-2.4 并发创建/删除与登记回滚用例；全仓 311 通过。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 已提交登记不因 Projection 刷新失败回滚

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：register/createWorkspace 对任何异常回滚内存。
- 变更后：仅在非 `durableCommitted` 失败时回滚；Journal 已 COMMITTED 则保留内存可见性并返回成功。
- 修改原因：复查复现「接口失败且列表为空、重启却出现」。
- 验证：phase-2.4「登记已提交但 Projection 刷新失败时保留内存可见性」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — commit_uncertain 登记保留内存；文档对齐 Phase 2.4

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：commit_uncertain 与确定失败一样回滚 Workspace 内存；README 仍称不实现 Event Log。
- 变更后：uncertain 保留内存可见性并报 operation_failed；README/须知改为引用 Phase 2.4。
- 修改原因：复查不确定提交被当未发生；文档过时。
- 验证：phase-2.4「COMMIT_UNCERTAIN 登记不得回滚内存可见性」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Execution 查询与 CLI 继续已恢复 Session

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：无历史 Execution 查询；CLI 启动总是新建 Session，无切回入口。
- 变更后：`listSessionExecutions` / `getExecution`；CLI `/sessions`、`/session`、`/executions`；启动优先继续已恢复 Session。
- 修改原因：对照 phase-2.4 §11 集成边界。
- 验证：phase-2.4 Execution 查询用例；cli `/session` 用例。
- 现行说明：[README.md](README.md)、[CLI README](cli/README.md)。

### 2026-11-26 — recoverWorkspace 拒绝覆盖 live Terminal intent

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：`recoverWorkspace` 将全部 openIntents 写入 `workspace/recovered`，不检查活动是否仍在本进程运行。
- 变更后：若 Coordinator 对该 Workspace 仍有 live Terminal 活动则 `operation_failed`，不提交 recovered。
- 修改原因：复查复现运行中 intent 被提前人工恢复，重启呈 NORMAL 且未结束活动为 0。
- 验证：phase-2.4「运行中 Terminal intent 拒绝人工恢复」。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — Workspace durable commit 后即同步进程内状态

- 主题 ID：`application.persistence.phase-2.4`
- 变更前：`workspace/removed` 或 `workspace/recovered` 已 COMMITTED，但随后 Projection refresh 失败时，Application 保留旧内存状态；删除后仍可绑定 Session，恢复后仍显示 UNSAFE。
- 变更后：仅当事务未 durable commit 时保持原状态；若错误标记 `durableCommitted`，Application 仍同步 remove/recover 的进程内结果，再向调用方报告刷新失败。
- 修改原因：Transaction Journal 是唯一提交依据，内存状态不得与已确认提交的事实相反。
- 验证：`tests/phase-2.4-persistence.test.ts` 删除/恢复提交后 refresh 失败回归用例。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.5.9 MCP 管理与安全可观测性

- 主题 ID：`application.mcp-management.phase-2.5.9`
- 变更前：Application 只能管理 Session/Workspace/Approval，MCP Registry 与 Manager 没有统一应用入口。
- 变更后：增加 Server 注册/更新/启停/卸载/重连/刷新、Server/Tool 脱敏查询和安全 Tool Call Trace；新增稳定错误码 `mcp_server_not_found`，生命周期包装跟踪全部异步管理操作。
- 修改原因：复用现有 Application Service/CLI 完成 Phase 2.5 管理闭环，不提前实现 Phase 2.3 HTTP API。
- 影响与兼容性：公共 Service 为向后兼容扩展；视图不返回 command/args/url/header/env/凭据，Trace 不保存参数或结果正文。
- 验证：`tests/mcp-application.test.ts`、`tests/mcp-cli.test.ts`；完整结果见 [Phase 2.5 验收](../../docs/phase-2/phase-2.5-acceptance.md)。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.5 复查：公共兼容性、实际审批与版本视图

- 主题 ID：`application.mcp-management.review`
- 变更前：基础 Service 新增十二个必选 MCP 方法，破坏旧实现编译兼容性；此前“公共 Service 为向后兼容扩展”的记录不准确，以本条更正。审批视图显示配置值，Trace 缺少执行版本。
- 变更后：拆分 McpManagementApplicationService 并提供 hasMcpManagement；区分配置与实际 Binding 审批；仅显式带 approval 的 update 重新授权；Trace 展示持久化来源、原始名、Generation/revision，旧记录保持未知。
- 修改原因：修复用户指出的兼容冲突、策略视图不一致与历史不可追溯。
- 验证：旧 CLI Fake 无 MCP 方法仍通过 typecheck；CLI/管理与 phase-2.5-regressions 回归。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — 第二轮复查：Trace 按明确调用阶段分类

- 主题 ID：`application.mcp-trace.outcome`
- 变更前：以是否存在 tool/result 推断 uncertain，断连/转换失败被误报为确定错误，请求前持久化失败被误报为已发送。
- 变更后：Trace 展示持久化 invocationPhase/outcome；未知外部结果即使有错误结果也 uncertain=true，请求前失败为 not_invoked；旧日志为 unclassified 并保守 uncertain=true。配置策略查询只读取自有属性。
- 原因：区分错误结果与外部副作用不确定性，避免管理视图猜测。
- 验证：mcp-hardening 覆盖断连、转换失败、确认业务错误、请求前审批提交失败、重启一致性；完整 426 项通过。
- 现行说明：[README.md](README.md)。

### 2026-12-03 — Skill 精确候选跨发现批次定位

- 主题 ID：`application.skill.discovery-batches`
- 变更前：`registerSkill()` 把所有 Global/Workspace 根一次交给 Runtime Discovery；超过 `maxRoots: 16` 时整个结果为空，已按指定 Workspace 发现和展示的精确候选仍被误报 `skill_not_found`。
- 变更后：注册按 Runtime 单次根上限分批重新发现并按 `discoveryId` 精确匹配，命中后仍由 Registry 校验确认 digest 并发布；每批继续服从既有目录数和超时限制。
- 修改原因：Workspace Registry 的合法数量不能破坏精确候选注册，同时不放宽 Runtime 单次 Discovery 安全上限。
- 验证：默认 Workspace 加 15 个动态 Workspace（合计 18 个 Global/Workspace 根）时，最后一个 Workspace 的候选可发现并注册。
- 现行说明：[README.md](README.md)。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：统一 Service 只能查询已中断记录。
- 变更后：可选 RecoveryApplicationService 通过 hasRecovery 检测。recoverExecution(sessionId, executionId) 返回 CREATED 和 recoveryId 或拒绝原因。等待 completion 得到 recovery 及交接成功后的 execution，另行等待 execution.result 获取最终结果。getRecovery(recoveryId) 查询单次记录，cancelRecovery(recoveryId) 仅取消该次恢复。cancelExecution(sessionId, executionId) 可终止整个恢复目标。getExecution 返回 attempts 与 recoveryIds。
- 原因与影响：允许调用方分别观察恢复状态和 Execution 终态，兼容旧 Service。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 恢复依赖与查询

- 变更前：队列看不到恢复占槽，MCP Trace 按可复用的工具调用 ID 合并。
- 变更后：补充恢复状态和模型可用性检查，按调用事件查询 Trace。
- 原因与影响：避免交接后才发现模型缺失，防止跨轮审计串联。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，仅提供全局待审列表和同步决定。
- 变更后，listPendingApprovals(sessionId?, executionId?)、getApproval(sessionId, id) 返回脱敏视图。await decideApproval(sessionId, id, decision) 获取最终决定。保留可信本地订阅者的双参数调用形式，返回值同样改为 Promise。错误会拒绝 Promise。
- 原因与影响为让调用方能按会话验证归属并等待提交回执。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

原展示可能泄露 Basic 凭据或缺少脚本路径，活跃 Terminal 还会导致其他 Session 请求被误判为中断。现按脱敏展示和实际锁归属返回查询结果。

通知、详情、重启查询和共享 Workspace回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.6 会话分支

此前只能查询本地执行。新增可选分支能力，分离来源与执行控制，以免子会话获得祖先的取消、审批或恢复权限。旧服务实现仍可用。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

原查询遗漏已继承的旧增量来源。现在区分祖先记录可见性与完整上下文提交，调用方可展示这些记录，分支锚点条件保持不变。见[复验记录](../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。
