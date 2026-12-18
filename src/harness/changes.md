# Harness — 横向契约与通用支撑 — 变更记录

> 本文件仅记录 **`src/harness/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`harness.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

### 2026-12-09 — Phase 3.3 可选 Step Boundary 控制契约

- 主题 ID：`harness.agent-loop.steer.phase-3.3`
- 变更前：AgentLoop 公共 Context 只包含一次执行固定的模型、工具和配置能力。
- 变更后：AgentLoop 增加可选 `control.acceptSteers` 与 `supportsSteer?: true`，只表达“在 Loop 选择的安全边界取得已提交输入”；Harness 不包含 Inbox、事务或终态裁决。
- 修改原因：默认策略需要最小跨层交付点，同时旧自定义 Loop 必须保持兼容且不能被误判为支持运行中控制。
- 影响范围：[AgentLoop Contracts](contracts/agent-loop/changes.md)、默认 Execution/Agent 使用方。
- 验证：Phase 3.3 默认 Loop 集成、自定义 Loop 拒绝及全仓契约回归。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 Queue Control 最小公共边界

- 主题 ID：`harness.queue-control.phase-3.2`
- 变更前：Harness 只能表达 Follow-up 原子创建后的入队，不能兼容地读取既有 FIFO 或区分取消请求/终态。
- 变更后：Agent 子契约增加可选 SessionQueueController；产品级跨来源 Queue View 仍留在 Application，Inbox/Journal 仍留在 Agent/Runtime。
- 修改原因：让默认实现暴露权威调度顺序而不扩张基础 SessionAgent 或 Engine 状态机。
- 影响范围：[Agent Contracts](contracts/agent/changes.md) 与默认 Agent/Application 使用方。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Follow-up 协作边界

- 主题 ID：`harness.follow-up.phase-3.1`
- 变更前：Agent/Loop metadata 与 Agent 契约没有持久化 Inbox 来源关联和已创建 Execution 入队边界。
- 变更后：Agent 子契约增加可选 FollowUpScheduler；AgentLoop metadata 增加可选 `sourceInboxItemId`。Harness 不实现 Inbox 状态、事务或 Scheduler。
- 修改原因：让 Agent/Persistence/Application 以最小公共类型协作，不把 Inbox 耦合进 Engine 或 Loop 策略。
- 影响范围：[Agent Contracts](contracts/agent/changes.md)、[AgentLoop Contracts](contracts/agent-loop/changes.md)。
- 现行说明：[README.md](README.md)

### 2026-12-01 — Context、Model Capabilities 与 Token Budget 公共边界

- 主题 ID：`harness.context.phase-2.5.8`
- 变更前：富 ToolResult 已能保留完整事实，但没有模型可见派生视图契约。
- 变更后：新增通用 Context Manager/Capabilities/Token Budget，并让 ToolResultMessage 可选保存完整 `data`；公共类型不含 MCP、Provider SDK 或物理路径。
- 修改原因：模型请求需要按能力和预算投影，Session/持久化历史仍须保留完整事实。
- 现行说明：[Context Contracts](contracts/context/README.md)、[Model Contracts](contracts/model/README.md)。

### 2026-12-01 — Artifact 与富 ToolResult 公共边界

- 主题 ID：`harness.tool-result.phase-2.5.7`
- 变更前：ToolResult 只能保存字符串，Harness 没有不可变大内容引用。
- 变更后：新增通用 `ArtifactReference` 与可选 `ToolResultData` 内容块；既有 `content` 继续作为安全文本投影，公共类型不含 MCP、SDK、Provider、路径或持久化实现。
- 修改原因：Phase 2.5.7 需要可靠保存多类型结果，同时为 2.5.8 的能力投影保留清晰分层。
- 影响范围：[Artifact 契约](contracts/artifact/README.md)、[Tool 契约](contracts/tool/README.md)及 Runtime 使用方。

### 2026-12-01 — Tool Execution Binding 公共边界

- 主题 ID：`harness.tool-binding.phase-2.5.4`
- 变更前：工具公共接口只能按调用查询 Registry。
- 变更后：加入可选的 ToolCatalog/ToolBindingLease 与 Executor bind，支持 Execution 启动时固定声明、Handler 和资源引用；稳定报告资源不可用/契约变化。
- 修改原因：支撑 MCP Generation，同时保持公共契约与 MCP SDK/身份解耦。
- 影响范围：Tool 子契约及其使用方；详见 [Tool 时间线](contracts/tool/changes.md)。

### 2026-11-21 — 引入 Phase 1.1 模型公共契约

- 主题 ID：`harness.model-contracts`
- 变更前：Harness 仅有模块说明与目录归属，没有可供模型实现和调用方共同依赖的契约。
- 变更后：新增 `contracts/model`，定义消息、Tool Calling、统一 `parameters`、ModelClient 的 `generate` / `stream` 方法、流式事件、Usage、取消/超时选项和 ModelError；公共类型不依赖 Provider SDK。实例可复用，所有请求状态由实现按调用隔离。
- 修改原因：用户明确授权实施 Phase 1.1 V1.1 Model System，需要为 Runtime Adapter 以及后续 Agent Loop 提供统一边界。
- 影响范围：本模块公共接口、契约测试和模块文档；不引入 AgentLoop、Session 或 Harness 请求代理。
- 依据/验证：用户提供的 Phase 1.1 技术方案；`tests/model-contracts.test.ts` 验证联合类型、工具参数保真、统一/扩展参数、替代实现、返回值及 ModelError，类型检查覆盖静态约束。
- 现行说明：[Model Contracts](contracts/model/README.md)；跨模块摘要见 [项目变更记录](../../docs/changes.md)。

### 2026-11-22 — 引入 Phase 1.2 工具公共契约

- 主题 ID：`harness.tool-contracts`
- 变更前：Harness 已提供 Phase 1.1 Model Contracts，工具调用仍只有模型协议，没有工具注册与执行的公共接口。
- 变更后：新增 `contracts/tool`，定义五组核心契约、执行上下文与选项；ToolCall 与已有 ModelToolCall 结构兼容，普通工具业务失败返回 ToolResult，取消/超时抛出独立 ToolExecutionError。
- 修改原因：用户明确授权先实施 Tool Runtime，再由 Phase 1.3 Agent Loop 使用真实工具执行能力。
- 影响范围：工具公共接口、契约测试、本地文档和 Harness 父模块说明；未修改 Phase 1.1 Model Contracts，未引入 Agent Loop 或模型—工具循环。
- 依据/验证：用户提供的 Phase 1.2 开发任务书；独立严格类型检查通过，`node --test tests/tool-contracts.test.ts` 6 项通过，定向 ESLint/格式检查通过。基础契约验收完成后才开始 Runtime 编码。
- 现行说明：[Tool Contracts](contracts/tool/README.md)；跨模块摘要见 [项目变更记录](../../docs/changes.md)。

### 2026-11-22 — 引入 Phase 1.3 算法无关的 AgentLoop 公共契约

- 主题 ID：`harness.agent-loop-contracts`
- 变更前：Harness 已提供模型与工具接口，没有统一 Loop 输入、事件流和最终结果协议。
- 变更后：新增 `contracts/agent-loop` 四组公共契约；run 统一返回 AsyncIterable，正常终止结果仅来自最终 loop_end.result；模型/工具配置和统计均不强制自定义实现提供。
- 修改原因：按用户确认的唯一 Phase 1.3 方案建立默认策略及第三方 Loop 共用的最小边界，保留策略与 Execution Engine 机制分离。
- 影响范围：AgentLoop 类型、公共导出、契约测试和 Harness 父模块说明；直接引用已有 Model/Tool 类型，不修改 Phase 1.1/1.2 契约；不引入旧版 BasicLoop、loop_result、getResult 或总调用上限。
- 依据/验证：独立严格类型检查通过，`node --test tests/agent-loop-contracts.test.ts` 6 项通过；基础契约验收完成后通知 Execution 实现阶段开始。
- 现行说明：[AgentLoop Contracts](contracts/agent-loop/README.md)、[唯一阶段方案](../../docs/phase-1/phase-1.3.md)；跨模块摘要见 [项目变更记录](../../docs/changes.md)。

### 2026-11-23 — 引入 Phase 1.4 Execution 运行契约

- 主题 ID：`harness.execution-contracts`
- 变更前：Harness 已提供 Model、Tool 和 AgentLoop 协议，没有统一 Execution 的事件、状态、取消及快照接口。
- 变更后：新增 `contracts/execution`，精确定义 ExecutionEngine、ExecutionRequest、ExecutionEvent、ExecutionResult、ExecutionSnapshot 及状态/错误类型；直接引用既有 AgentLoop 契约，支持无模型或工具的自定义 Loop。
- 修改原因：按用户确认的 Phase 1.4 方案提供执行机制边界，保持 Loop 策略、Engine 内存生命周期、未来 Session 调度和 Persistence 的职责分离。
- 影响范围：Execution 公共类型、统一导出、契约测试和 Harness 父模块说明；不修改 Phase 1.1–1.3 公共协议，不新增持久化或后续阶段占位接口。
- 依据/验证：独立严格类型检查通过，`node --test tests/execution-contracts.test.ts` 5 项通过，定向 ESLint 与格式检查通过；契约基础验证完成后向 Engine 实现阶段交接。
- 现行说明：[Execution Contracts](contracts/execution/README.md)、[唯一阶段方案](../../docs/phase-1/phase-1.4.md)；跨模块摘要见 [项目变更记录](../../docs/changes.md)。

### 2026-11-24 — 引入 Phase 1.5 Agent Management 契约

- 主题 ID：`harness.agent-management-contracts`
- 变更前：Harness 已有模型、工具、Loop 与 Engine 协议，没有 Session 管理、提交句柄和观察流接口。
- 变更后：新增 `contracts/agent` 六组公共契约，表达 Session 创建/查询/删除、同步 submit 入队、独立事件观察与始终 resolve 的结果 Promise、配置覆盖和摘要。
- 修改原因：用户授权将现有 Loop/Engine 组织为多轮 Session Agent，保证外部不消费事件也能执行，并保持同 Session FIFO 与跨 Session 并发。
- 影响范围：Agent 公共接口、契约测试、新模块及 Harness 父文档；复用现有 AgentLoopContext、ExecutionEvent/Result 和 ModelParameters，不修改 Phase 1.1–1.4 公共接口。
- 依据/验证：独立严格类型检查通过，`node --test tests/agent-management-contracts.test.ts` 6 项通过，定向 ESLint 与格式检查通过；基础契约验证完成后交接 Agent 实现阶段。
- 现行说明：[Agent Contracts](contracts/agent/README.md)、[唯一阶段方案](../../docs/phase-1/phase-1.5.md)；跨模块摘要见 [项目变更记录](../../docs/changes.md)。

### 2026-12-02 — Phase 2.6 最小通用契约扩展

- 主题 ID：`harness.skill-support.phase-2.6`
- 变更前：Context 无受保护 contribution/整体预算，Session submit 无显式激活意图。
- 变更后：仅增加可选通用字段；Skill Registry、Generation、Activation 和 Persistence 类型仍留在 Runtime/Application。
- 原因与影响：支持本地 Skill 而不把产品能力耦合进 Harness 或破坏自定义 Loop/Agent。

### 2026-12-15 — Phase 3.4 审查修复 · 恢复相关协作契约

- 变更前：Follow-up 没有策略标记，队列只表达排队与运行。
- 变更后：扩展两个既有 Agent 协作类型。
- 原因与影响：支持可审计的恢复占槽，不增加调度器或存储依赖。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，阶段说明停在 3.4。
- 变更后，审批沿用现有 Tool 和 Execution 契约。重发引用只在默认 Loop 和 Runtime 间传递。
- 原因与影响为同步阶段边界，未增加 Harness 状态或公共依赖。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-16 — Phase 3.6 会话分支

此前阶段说明止于 3.5。更新工作基线，Session Tree 保留在应用扩展、Agent 与持久化层，现有 AgentManager 和 Loop 契约不增加必选方法。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。
