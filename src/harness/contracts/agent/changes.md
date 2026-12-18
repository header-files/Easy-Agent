# Agent Contracts — 变更记录

> 记录 Agent Management 公共契约基线及后续调整。现行说明见 [README.md](README.md)，同一主题后续修改只追加历史。

## 设计基线

### 2026-12-09 — Queue Control 区分持久性并明确并发取消幂等

- 主题 ID：`harness.agent-queue-control.phase-3.2`
- 变更前：`CANCELLED` 是唯一同步取消成功结果，无法表达 Execution 在创建事实形成前已从调度中移除、但不存在持久化取消终态；并发取消的唯一终态写入语义未明确。
- 变更后：可选结果增加 `CANCELLED_IN_MEMORY`；Queue Snapshot 的逻辑 FIFO 明确包含 submit 已登记的 `PENDING_PERSIST` 尾部项；默认实现用仅含 ID 的 Session 内墓碑保持该结果可重复查询，并将同一排队 Execution 的并发取消收敛为唯一终态提交和共享结果。
- 修改原因：避免上层把标准 `ExecutionResult.CANCELLED` 等同于 durable `execution/cancelled`，关闭同步 submit 后的查询空窗，并防止 append-only 终态重复写入。
- 影响范围：可选 SessionQueueController 及默认实现；基础 SessionAgent、ExecutionResult 和 Engine 状态不变。
- 验证：Phase 3.2 PENDING_PERSIST、CLI 与并发取消持久化门控回归。

### 2026-12-08 — Phase 3.2 可选 Session Queue Control 契约

- 主题 ID：`harness.agent-queue-control.phase-3.2`
- 变更前：基础 SessionAgent 只有布尔 `cancel()` 与汇总计数，既有实现无法以兼容方式暴露真实 FIFO 顺序和确认式取消结果。
- 变更后：新增独立可选 `SessionQueueController`、Scheduler Snapshot 和取消结果类型；基础 `AgentManager` / `SessionAgent` 必选方法保持不变。
- 修改原因：Application 需要读取 Agent 权威调度状态并区分 `CANCEL_REQUESTED` 与最终 `CANCELLED`，同时不把产品 Queue View 或 Persistence 类型写入 Harness。
- 影响范围：Agent Contracts 与 DefaultSessionAgent；不修改 Engine 状态、FollowUpScheduler 或第三方基础实现。
- 验证：Phase 3.2 Agent/Application/CLI 类型检查与专项回归。

### 2026-12-03 — Follow-up 到既有 FIFO 的最小协作契约

- 主题 ID：`harness.agent-follow-up-scheduler.phase-3.1`
- 变更前：AgentManager 公共能力只覆盖直接 Session submit，没有办法将已由 Journal 原子创建的 Execution 以同一 ID 交给既有 FIFO。
- 变更后：新增独立 `FollowUpScheduler`、提交事实快照和能力检测；不向 `SessionAgent.submit` 增加持久化分支，也不建立新的队列状态。
- 修改原因：Inbox 原子消费必须先 COMMITTED 再调度，同时复用现有 Session pump。
- 兼容性：`AgentManager`/`SessionAgent` 既有必选方法不变；自定义 Manager 可不实现该可选能力。
- 验证：Phase 3.1 Application/Consumer/Session 集成和既有 Agent 契约回归。

### 2026-11-24 — Phase 1.5 Session 管理与提交句柄

- 主题 ID：`harness.agent-management-contracts`
- 修改前后：首次建立本能力域。此前只有独立 Loop/Engine 协议；本次按唯一阶段设计第 4 节新增 AgentManager、SessionAgent、SessionExecution、CreateSessionOptions、SessionSubmitOptions 和 SessionSummary。
- 原因：为多轮 Session、同步 FIFO 提交和与执行解耦的事件观察提供可替换公共边界。
- 决策：submit 同步入队；外部观察流单消费者且单次遍历，退出观察不取消执行；result 独立且始终 resolve 为旧 ExecutionResult；排队取消不伪造 Engine 生命周期事件；删除不隐式丢弃任务。
- 兼容边界：引用现有 AgentLoop/Context、ExecutionEvent/Result、ModelParameters，不修改 Phase 1.1–1.4 契约，不向 Engine 引入 QUEUED；模型配置仍对自定义 Loop 可选。
- 影响范围：本模块类型和导出、独立契约测试、Harness 父模块文档；事件缓存上限、ID/时间注入等默认实现配置不提升为 Harness 必需能力。
- 验证：独立严格类型检查、6 项契约测试、定向 ESLint 和格式检查通过，之后交接 Agent 实现阶段。
- 非目标：不引入持久化、Session Event Log、Inbox/Recovery 或 Phase 1.6 装配接口。
- 关联：[Harness 时间线](../../changes.md)、[唯一阶段设计](../../../../docs/phase-1/phase-1.5.md)、[项目级记录](../../../../docs/changes.md)。

### 2026-11-24 — SessionAgent 增加模型读写

- 主题 ID：`harness.agent-management-contracts`
- 变更前：SessionAgent 只有 submit/getContext/cancel。
- 变更后：新增 `getModel()` / `setModel(modelId)`，用于 Session 默认模型选择；提交时固化语义由默认实现保证，不改变 FIFO/取消/观察契约。
- 修改原因：Phase 2.1 需要稳定的 Session 模型选择接口供 Application/CLI 使用。
- 影响范围：SessionAgent 契约、DefaultSessionAgent、Application Service。
- 验证：契约类型检查与相关离线测试通过。

### 2026-12-02 — 可选显式 Skill 激活标识

- 变更前：SessionSubmitOptions 只表达 config 覆盖。
- 变更后：增加可选 `activateSkillId`，仅作为产品意图；Harness 不定义 Skill 生命周期。
- 兼容性：可选字段不改变旧 Agent 实现的 Session/Execution 语义。

### 2026-12-15 — Phase 3.4 审查修复 · 策略身份与恢复占槽

- 变更前：提交快照缺少策略身份，活动状态不能表达恢复。
- 变更后：增加可选 loop 字段和 RECOVERING 枚举值。
- 原因与影响：自定义提交者仍可省略标记，队列状态的穷举分支需要处理新增值。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。
