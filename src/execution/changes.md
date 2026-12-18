# Execution — 执行机制与策略层 — 变更记录

> 本文件仅记录 **`src/execution/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`execution.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

Phase 0 创建职责文档建立基线；实际实现按时间追加如下。

### 2026-12-09 — Phase 3.3 默认 Loop Step Boundary Hook

- 主题 ID：`execution.steer.phase-3.3`
- 变更前：Loop Context 在一次执行中固定，无法在不打断模型/工具的前提下接入已提交控制输入。
- 变更后：DefaultAgentLoop 显式声明 Steer 能力，在首个/后续模型请求前以及 stop 终态决策前调用可选 Hook；返回的已接受输入按顺序追加为 user message。Engine 只验证、复制和透传 Hook，不解释 Inbox 或控制状态。
- 修改原因：把策略可见的安全边界留在 Loop，把事务接受留在 Agent/Inbox，同时保持 Engine 机制边界和任意 Loop 可替换性。
- 影响范围：DefaultAgentLoop、Engine 协议透传；模型/工具运行中不调用 Hook，其他终止原因不强行接收，Phase 3.4 未实现。
- 验证：模型与工具门控、stop 边界继续运行、Context 唯一投影及 Engine/Loop 回归。

### 2026-12-03 — Phase 3.1 Follow-up 来源关联保持机制边界

- 主题 ID：`execution.metadata.phase-3.1`
- 变更前：Execution Context 没有 Inbox 来源标识。
- 变更后：Engine Protocol 接受并复制可选 `metadata.sourceInboxItemId`；不读取 Inbox Log、不调度 Follow-up。
- 修改原因：为原子创建的 Follow-up Execution 提供稳定关联，同时不把输入生命周期或 Scheduler 放入 Execution 层。
- 影响范围：Engine 启动校验和文档；Loop/Engine 状态机不变。
- 验证：`tests/phase-3.1-inbox.test.ts` 与 Engine 回归。

### 2026-12-01 — DefaultAgentLoop 接入通用 Tool Binding

- 主题 ID：`execution.loop.tool-binding.phase-2.5.4`
- 变更前：模型声明快照与工具调用时的实时 Registry 查询可能不是同一版本。
- 变更后：Execution 实际启动时固定声明、Handler 和资源 Lease，结束后统一释放。
- 修改原因：完成 Phase 2.5.4 的跨 Execution 代次隔离，不把 MCP 生命周期写入 Engine。
- 影响范围：Loops 子模块；Engine/Agent 公共协议不变。详见 [Loop 时间线](loops/changes.md)。

### 2026-11-22 — 新增 DefaultAgentLoop 策略能力

- 主题 ID：`execution.default-agent-loop`
- 变更前：本模块只有职责说明，尚无模型与工具循环策略。
- 变更后：新增 loops 子模块及就近 README/changes，实现统一 AgentLoop 契约，支持模型流式事件、串行工具执行、完整结果回填、受限模型重试、取消清理和同实例并发；正常终态为唯一 loop_end。
- 修改原因：用户确认 Phase 1.3 唯一方案，以已完成 Model/Tool Runtime 为基础实现默认策略，保持 Loop 与 Engine 分离。
- 影响范围：`src/execution/loops`、Harness AgentLoop 使用与离线验证；不创建 Engine、Session 或新的 Runtime 公共协议。
- 兼容边界：Context timeout 校验沿用现有 Runtime 整数范围；ModelRequest 副本局部处理无工具 null assistant，内部权威历史保持原值。详情见 [Loop 时间线](loops/changes.md)。
- 验证依据：基础算法、独立控制/并发、协议边界和真实 Runtime 的离线链路；最终整仓结果见阶段记录。
- 现行说明：[README.md](README.md)、[Loop README](loops/README.md)；跨模块摘要见 [项目级记录](../../docs/changes.md)。

### 2026-11-23 — 新增前台内存 Execution Engine

- 主题 ID：`execution.engine`
- 变更前：Execution 只有可替换 Loop 策略，没有统一执行生命周期、取消入口和可查询快照。
- 变更后：新增 Engine 子模块与就近 README/changes，实现 Harness ExecutionEngine，统一驱动任意 AgentLoop；管理内存 RUNNING/COMPLETED/FAILED/CANCELLED、惰性事件流、协议校验与终态有界保留。
- 修改原因：用户授权 Phase 1.4，在既有策略层之上建立运行机制，保持 Loop/Engine 分离，不重新实现模型或工具。
- 关键决定：清理确认前不提前提交取消终态；可复制数据图强隔离，用户确认 opaque 外部能力保留引用并说明限制。详细决策见 [Engine 时间线](engine/changes.md)。
- 影响范围：`src/execution/engine`、Harness Execution 契约使用与离线测试；原 Loop 源码和 1.1–1.3 公共协议不变。旧 Loop 文档链接随用户迁移到 phase-1.3.md 更新，没有恢复已删除文件。
- 验证依据：主流程、自定义 Loop、取消/清理、并发隔离、快照与保留、真实 DefaultAgentLoop 集成测试；最终完整结果见 Phase 1.4 验收。
- 现行说明：[Engine README](engine/README.md)、[README.md](README.md)；全局记录见 [项目变更时间线](../../docs/changes.md)。

### 2026-12-02 — Phase 2.6 Execution Context 扩展点

- 主题 ID：`execution.skill-context.phase-2.6`
- 变更前：默认 Loop 只能使用静态 Session allowlist 与普通历史投影。
- 变更后：增加通用 ExecutionContextProvider，在固定 Tool Binding 上提供 include/exclude 和 protected system contribution；Engine 协议不变。
- 原因与影响：Skill 条件目录和 Instructions 需要请求级接入，但不能把 Skill 策略写进核心 Loop 或 Engine。
- 验证：`tests/skill-runtime.test.ts` 条件工具、用户/模型激活及既有 Loop/Engine 回归。

### 2026-12-03 — Execution Tool Scope 不得扩张 allowlist

- 主题 ID：`execution.skill-context.phase-2.6`
- 变更前：`forceInclude` 会把 Skill 控制工具并入已选择集合，绕过 Session `allowedNames`。
- 变更后：移除 include 能力；ExecutionContextProvider 只能通过 `forceExclude` 收窄模型工具目录。
- 修改原因：保持 Phase 1.3 Tool Selection 公共契约，尤其禁止 Workspace 写工具仅因 Skill Binding 而变为模型可见。
- 验证：Skill 端到端测试在选中 Skill 且 allowlist 仅含 `read_file` 时，模型只得到 `read_file`，用户显式激活仍正常注入 Instructions。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：只有新请求入口，Loop 无法复用中断前的部分轮次。
- 变更后：[Recovery](recovery/README.md) 分析已提交事实并生成继续位置。RECOVERING 属于持久化投影，Engine 继续使用既有四态和原 ID。
- 原因与影响：防止恢复重复生成已完成的响应或重新执行工具，保留 Engine 与 Loop 的分工。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 恢复交接校验

- 变更前：仅检查剩余工具调用，缺少轮次预算和完整目录核对。
- 变更后：把策略核查、依赖检查和已消耗预算纳入恢复计划。
- 原因与影响：防止增加工具能力、额外模型重试或已提交回答丢失。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，审批中断只能保守阻断。
- 变更后，恢复分析和默认 Loop 传递一次性重发引用。Recovery COMPLETED 表示已交接，等待人工决定的原 Execution 保持 RUNNING，Engine 契约不变。
- 原因与影响为区分恢复交接、工具启动与执行完成。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

以往拒绝恢复后工具 Attempt 与补记结果不一致。现在已确认未派发的拒绝或过期收敛为 FAILURE，保留中断历史与原执行状态机。

恢复后 Attempt 与 Execution 查询回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.6 会话分支

补充历史分支与显式恢复的分界。新会话不挂载祖先执行，不改变 Engine 状态和 Recovery 判定。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。
