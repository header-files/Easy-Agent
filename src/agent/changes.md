# Agent — 会话与任务管理层 — 变更记录

> 本文件仅记录 **`src/agent/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`agent.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

Phase 0 创建说明文档建立初始基线；以下随实际功能落地追加演进记录。

### 2026-12-10 — 运行中取消与 Steer 接受竞争修复

- 主题 ID：`agent.steer.phase-3.3`
- 变更前：RUNNING 取消不置 `cancelRequested`；接受钩子与 Loop 取消竞态可能留下“已 accepted 却未注入、也不转交”的 Steer。
- 变更后：RUNNING 取消先置 `cancelRequested`；Manager/Session 暴露 `canAcceptSteer`；接受路径在 Claim/PREPARED 前反复核验，取消胜出后由终态对账转 Follow-up。
- 修改原因：落实 Phase 3.3「取消已生效则不再接受 / 接受必须可用」。
- 影响范围：DefaultSessionAgent、DefaultAgentManager、Inbox 接受路径；详见 [Inbox 记录](inbox/changes.md)。
- 验证：`tests/phase-3.3-steer.test.ts` 接受中取消与转交失败重试。
- 现行说明：[README.md](README.md)

### 2026-12-10 — Steer 终态裁决保持 busy 删除非阻塞

- 主题 ID：`agent.steer.phase-3.3`
- 变更前：终态提交为与 Steer Accept 线性化而持有 Session Lifecycle 锁；并发删除虽最终会返回 busy，却会等待故障注入门控中的终态提交，破坏既有立即返回语义。
- 变更后：Manager 在取得生命周期锁前先用 Session 权威内存摘要快速拒绝 RUNNING/QUEUED/PENDING_PERSIST，锁内仍执行最终 idle 与 Inbox 二次复核。
- 修改原因：Accept/Terminal 必须共用裁决边界，但活跃 Session 删除无需等待该边界；快速拒绝不影响空闲删除的原子性。
- 影响范围：DefaultAgentManager 删除入口；终态事务、Steer 竞争和 Session 删除持久化协议不变。
- 验证：`tests/phase-2.4-persistence.test.ts` 35/35 与全仓 499/499。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Phase 3.3 Steer Step 边界与终态裁决

- 主题 ID：`agent.steer.phase-3.3`
- 变更前：Session 只驱动固定 Context 的 AgentLoop；运行中的控制输入只能等待成为后续 Follow-up，终态提交与 Inbox 接受也没有共享裁决点。
- 变更后：默认 Session 仅向声明 `supportsSteer` 的 Loop 提供可选 Step Boundary Hook；接受和 Execution 终态提交共用 Session Lifecycle 临界区。Manager 暴露目标 Session/Execution 状态，终态回调触发待处理 Steer 对账；已接受输入以普通 user message 进入完整 Context。
- 修改原因：Steer 必须在模型/工具操作之外接收，并与终态线性化，不能修改 Engine 状态机或把 Inbox 责任放进通用 Loop。
- 影响范围：DefaultAgentManager、DefaultSessionAgent、Inbox Controller；自定义 Loop 默认不支持 Steer，FIFO、取消与 Phase 3.4 恢复语义不变。
- 验证：`tests/phase-3.3-steer.test.ts` 的模型/工具边界、Accept/Cancel/终态竞争、重启与自定义 Loop 拒绝测试。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Phase 3.2 提交窗口、取消持久性与并发幂等修复

- 主题 ID：`agent.queue-control.phase-3.2`
- 变更前：Queue Snapshot 只遍历已进入内存 `queue` 的 `QUEUED` 项，遗漏 submit 已返回但仍为 `PENDING_PERSIST` 的 Execution；该窗口取消后又仅依据公共 result 的 `CANCELLED` 误报 durable `CANCELLED`；排队取消的异步持久化期间 Submission 仍为 `QUEUED`，并发请求可重复启动终态提交。
- 变更后：Snapshot 在实际 FIFO 后追加按提交顺序保存的 `PENDING_PERSIST` 项；Submission 单独跟踪 `execution/cancelled` 是否已知 COMMITTED，未持久化的最终取消返回 `CANCELLED_IN_MEMORY`；Session 只保留这类取消的 ID 墓碑，使结算后的重复请求仍返回相同结果；排队分支在任何异步操作前同步取得一次性取消结算门闩，所有并发请求共享唯一提交和 result。
- 修改原因：同步 submit 已交付 Execution 身份，查询不能短暂遗漏；控制结果必须区分内存移除与持久化终态；重复请求不能向 append-only Event Log 写入多个终态。
- 影响范围：DefaultSessionAgent、可选 Queue Control 契约、Application/CLI 展示；不改变 Phase 2.4 “创建前取消不写创建事实”、FIFO、Journal 或 Engine。
- 验证：`tests/phase-3.2-queue-cancel.test.ts` 的 PENDING_PERSIST 同步查询、取消、重复取消，以及持久化门控下并发取消只写一次终态回归。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 复用 Session FIFO 的只读队列与确认式取消

- 主题 ID：`agent.queue-control.phase-3.2`
- 变更前：Session 只公开 `queuedCount/runningExecutionId` 和布尔 `cancel()`，无法按真实 FIFO 顺序查询，也无法区分排队终态取消与运行中请求受理。
- 变更后：DefaultSessionAgent 实现可选 `SessionQueueController`，直接快照既有 `queue/active`；排队取消等待独立结果及 durable terminal 后确认，运行中取消立即返回 `CANCEL_REQUESTED`。Inbox `CANCELLED` 与 Consume 竞争细节见 [Inbox 记录](inbox/changes.md)。
- 修改原因：Phase 3.2 需要可观测和统一控制，但不得增加新 Scheduler、修改 Engine 状态机或破坏 Session FIFO/跨 Session 并发。
- 影响范围：DefaultSessionAgent、Agent Contracts、Application Queue View；现有 `SessionAgent.cancel()` 兼容语义不变。
- 依据/验证：`tests/phase-3.2-queue-cancel.test.ts` 的真实顺序、排队/运行取消、跨 Session 隔离及后续调度。
- 现行说明：[README.md](README.md)

### 2026-12-04 — Inbox 与 Session 删除共享生命周期临界区

- 主题 ID：`agent.inbox.phase-3.1`
- 变更前：Manager 删除只检查内存执行，Application 对 Inbox 的检查与 CREATED 提交不原子；消费 COMMITTED 后到 FIFO 入队也可能被删除穿过。
- 变更后：Manager 删除与 Inbox 全生命周期使用 Runtime 共享的 per-Session 排他协调，并在锁内依据 Inbox Projection 拒绝未消费 Item；消费持锁直至既有 FIFO 入队。
- 修改原因：保持“有活动/排队输入不能删除 Session”的既有语义，避免已接受 Follow-up 对应 Execution 永久搁置。
- 影响范围：DefaultAgentManager、InboxService 与 Persistence Session Lifecycle Coordinator；无新 Scheduler 或 Execution Recovery。
- 依据/验证：`tests/phase-3.1-inbox.test.ts` 的确定性提交/删除故障门控。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Inbox / Follow-up 与既有 FIFO 集成

- 主题 ID：`agent.inbox.phase-3.1`
- 变更前：直接 `submit` 才能创建 Execution；运行中的后续输入没有持久化 Item、Claim/Lease 或重启恢复。
- 变更后：新增 Inbox 子模块和 `FollowUpScheduler` 实现；Manager 在原子事务前分配 ExecutionId，并仅把已 COMMITTED 的 Follow-up Execution 放入原 SessionAgent queue。Session 增加“已持久化创建”的 enqueue 路径，仍由原 pump 在实际启动时读取最新 Context。
- 修改原因：实现可靠 Follow-up，同时保持 Scheduler/Engine/Loop 分离和 Session FIFO/跨 Session 并发语义。
- 影响范围：`src/agent/inbox/`、DefaultAgentManager、DefaultSessionAgent、Application/Composition 装配；普通 submit、取消、观察流和结果语义不变。
- 原子与幂等：完整细节见 [Inbox 变更记录](inbox/changes.md)；`sourceInboxItemId` 最多映射一个 Execution。
- 阶段边界：Phase 3.2 队列增强、Phase 3.3 Steer、Phase 3.4 Execution Recovery 未实现。
- 验证：`tests/phase-3.1-inbox.test.ts` 与全仓回归。
- 现行说明：[README.md](README.md)

### 2026-12-01 — 富 ToolResult 随权威上下文恢复

- 主题 ID：`agent.context.phase-2.5.8`
- 变更前：Message Projection/restoreSession 只恢复 ToolResult 的 content/isError。
- 变更后：Session 上下文快照验证并保留通用 ToolResultData，restoreSession 从已提交 Message Projection 恢复完整事实。
- 修改原因：成功 Execution 重启续聊必须能重新按当前模型能力投影，而不是只剩旧字符串。
- 影响范围：Session 协议快照、Manager 冷启动映射；FIFO/提交语义不变。
- 验证：`tests/context-manager.test.ts` 持久化重启用例。

### 2026-11-24 — Phase 1.5 进程内 Session Agent Management

- 主题 ID：`agent.session-management`
- 变更前：Agent 目录只有职责说明；现有 Engine/Loop 可驱动单次执行，但没有 Session 所有权、排队或多轮上下文提交。
- 变更后：新增 `DefaultAgentManager` 与内部 Session 实现，同步 submit 入队、每 Session 单泵 FIFO、跨 Session 并发、执行前读取最新历史、成功完整上下文提交、默认/单次配置解析、空闲删除及 ID 去重。公共接口由 Harness 提供，未修改 Phase 1.1–1.4 公共契约。
- 修改原因：将已完成的单次执行闭环组织为可独立观察、等待结果和连续交互的进程内 Session，同时保持自定义 Loop/Engine 可替换。
- 影响范围：`src/agent/`、Agent 公共导出与离线测试；不接入持久化、Inbox、Workspace、CLI 或网络入口。
- 实现边界：Engine 流由 Session 内部唯一消费；观察流 break/overflow 不取消执行。唯一合法 execution_end 后仍确认 EOF/清理，先提交上下文再 resolve 结果，再处理下一项；异常统一 FAILED/internal_error，不伪造 Engine 事件。排队取消立即独立结算，运行取消使用每提交 signal 并等待 Engine 真实终态。
- 快照决策：沿用已确认的 unknown 数据图/opaque 能力边界，普通数据与循环/别名强隔离，函数、未知实例、Proxy 和 accessor 能力保留引用/描述符；不将合法 CustomLoop 数据限制为 JSON。结果根仅保留公开 union 字段，防止额外 then 接管独立结果 Promise；data/details 不丢值。
- 资源决策：事件缓存默认 512 条，溢出释放缓存且只使观察流失败；内部任务结算后释放任务引用，Manager 只保留已发放 ID 字符串以防重用。自定义工厂负责跨 Manager ID 唯一性；不合作清理不强制超时或提前放行下一任务。统一 Logger 诊断不携带业务载荷，故障 best effort。
- 依据/验证：B/C 基础与独立集成定向 8/8 通过；全仓 typecheck、Agent 与基础测试定向 ESLint/Prettier 通过。D 独立控制与全仓最终验收由后续记录补齐。
- 现行说明：[README.md](README.md)

### 2026-11-24 — Phase 1.5-E 离线验收完成

- 主题 ID：`agent.session-management`
- 变更前：B/C 基础和上下文集成已通过，取消、观察流及全仓工程验收待收口。
- 变更后：A–D 契约、Manager、FIFO/配置、取消/缓冲、异常 Engine 流及二进制快照回归全部完成。原生 typed-array/DataView/Buffer 槽位使用原生 prototype getter 读取，不触发调用方同名 accessor；待处理 reader 仅在事件快照成功后移交兑现。
- 修改原因：确认独立结果、上下文事务顺序、异常清理与观察者解耦在真实 Engine 和替代实现中均成立，并防止复制过程意外执行外部 getter。
- 影响范围：本模块最终验收；既有 Engine 的同类内部快照修复另见 [Engine 变更记录](../execution/engine/changes.md)，Phase 1.1–1.4 公共契约保持不变。
- 验证：`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test` 均实际退出码 0。全仓 **216/216** 测试通过，失败 0、跳过 0；原 **187** 项基线保留，本阶段新增 **29** 项（契约 6、Manager 基础 4、真实 Engine 集成 5、错误流边界 4、取消/观察流 9、二进制快照 1）。
- 现行说明：[README.md](README.md)

### 2026-11-24 — 提交时固化 Session 模型

- 主题 ID：`agent.session-model-selection`
- 变更前：Session 默认配置可在排队后被后续修改影响尚未启动的任务模型字段读取路径不够明确。
- 变更后：新增 `getModel` / `setModel`；`submit` 立即合并 Session 默认与 Execution 覆盖并快照完整有效配置，驱动执行时使用该快照，后续 Session 切换不影响已排队任务。
- 修改原因：Phase 2.1 要求 Execution 提交时固定模型，且切换只影响后续提交。
- 影响范围：DefaultSessionAgent、Harness SessionAgent 契约与相关测试；FIFO/取消/上下文语义不变。
- 验证：Application 模型优先级测试与全仓回归通过。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Execution 启动前准备与显式激活意图

- 主题 ID：`agent.skill-preparation.phase-2.6`
- 变更前：Session 从 `execution/started` 直接进入 Engine，无固定 Skill Binding 的装配点。
- 变更后：默认 Manager 可注入通用 ExecutionPreparationProvider；Session 在 Engine 前准备并 finally 释放，提交选项可携带 `activateSkillId`。
- 原因与影响：Binding/Lease 和用户激活必须发生在首次模型请求前，同时保持 FIFO、取消、结果和自定义 Loop 契约。
- 验证：Skill 端到端及完整 Agent 调度回归。

### 2026-11-25 — Session 绑定 Workspace

- 主题 ID：`agent.session-workspace`
- 变更前：Session 无 Workspace 关联；工具上下文不携带 workspaceId。
- 变更后：创建选项与 SessionAgent 支持 `workspaceId`（创建后不可切换）；提交时写入 Execution metadata，供 Loop/Tool 使用；提供 `getWorkspaceId`。
- 修改原因：Phase 2.2 要求 Session 绑定 Workspace，工具在绑定时固化身份。
- 影响范围：DefaultSessionAgent、DefaultAgentManager、Harness Session 契约；FIFO/取消/上下文语义不变。
- 验证：Application Workspace 集成测试与全仓回归。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Session 持久化门槛与冷启动恢复

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：Session 纯内存；submit 立即 QUEUED。
- 变更后：可选 PersistenceBridge；submit 经 `PENDING_PERSIST` 提交 user/message+execution/created 后再入队；终态写入 completed/failed/cancelled；Manager 支持 `restoreSession`；模型切换写入 session/model_changed。
- 修改原因：Phase 2.4 严格持久化与 Event Replay 续聊。
- 影响范围：DefaultSessionAgent、DefaultAgentManager；FIFO 语义保留。
- 验证：`tests/phase-2.4-persistence.test.ts`。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 终态先提交再 settle；创建/模型切换提交门槛

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：先兑现 result 再异步写终态；create/setModel 先改内存。
- 变更后：`settleDurable` 先 COMMITTED 再更新历史与 resolve；`ensureCreated`/`setModel` 提交成功后才对外确认；Application createSession 改为 async 并持生命周期共享锁。
- 修改原因：复查指出违反终态与配置提交门槛。
- 验证：phase-2.4 续聊/创建/COMPLETED 立即可见用例。

### 2026-11-26 — PENDING_PERSIST 取消协调，避免幽灵 Execution

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：`cancel` 在 PENDING_PERSIST 立即 settle CANCELLED，`persistThenQueue` 仍可能写入 user/message 与 execution/created 且无取消终态。
- 变更后：取消仅置 `cancelRequested`；落盘前中止且不写创建事实；若创建事实已 COMMITTED 则追加 durable cancel 终态后再 settle。
- 修改原因：复查复现取消后仍落盘创建事件，冷启动误判为异常中断。
- 影响范围：`default-session-agent.ts`。
- 验证：phase-2.4「PENDING_PERSIST 取消不会留下无终态幽灵 Execution」；全仓 311 通过。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 删除持久化、PENDING_PERSIST 忙碌与提交后失败协调

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：deleteSession 仅删内存；closeIfIdle 忽略 PENDING_PERSIST；创建已提交但刷新失败时取消只返回内存 CANCELLED；restore 丢失初始 context/参数/extensions。
- 变更后：删除提交 `session/deleted`（失败则 revive）；PENDING_PERSIST 视为忙碌；durableCommitted 后取消/失败必写终态；`session/created` 全量配置+上下文并在 restore 拼接。
- 修改原因：复查五项高/中优先级复现。
- 影响范围：`default-session-agent.ts`、`default-agent-manager.ts`。
- 验证：phase-2.4 新增对应用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 权威 updatedContext、uncertain 删除与终态 settling 忙碌

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：终态只存消息 delta 且 restore 拼接初始上下文；commit_uncertain 删除会 revive；终态落盘前清空 active 允许删除。
- 变更后：completed 写入完整 `context`；authoritative 恢复不再拼接；uncertain 删除抛错且不 revive；`durableSettling` 覆盖终态窗口。
- 修改原因：复查 updatedContext 替换、不确定提交、终态期间可删。
- 验证：phase-2.4 与 default-agent-manager 回归。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — restoreSession 恢复 Context data

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：`restoreSession` 只拼 messages，丢弃 `initialContext.data` / 权威 completed 的 data。
- 变更后：非权威路径用 `initialContext.data`；权威路径用 `committedContextData`。
- 修改原因：复查复现 `data.marker` 冷启动后从 getContext/Loop 消失。
- 验证：phase-2.4「恢复 Session 保留 Context data」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 持久化 Context 仅接受 JSON 安全 data

- 主题 ID：`agent.persistence.phase-2.4`
- 变更前：内存契约允许 Date/Map 等；落盘经 stableStringify 静默变成 `{}` 仍报告创建成功。
- 变更后：文档明确 JSON 安全子集；无法无损序列化时 Persistence 拒绝，Application 报 `operation_failed`。
- 修改原因：复查报告成功却丢失非 JSON data。
- 验证：phase-2.4「含 Date/Map 的 context.data 创建 Session 被拒绝」。
- 现行说明：[README.md](README.md)。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：Session 只能调度新任务，运行中取消依靠进程内信号。
- 变更后：SessionRecovery 在 Session Lifecycle 临界区内预留原 FIFO 活动槽，按阶段让出临界区供取消裁决。后续提交等待交接或释放。运行中取消补记 execution/cancel_requested，取消排队项的收尾只释放自己的活动槽。
- 原因与影响：同一 Session 的恢复、删除与普通执行不能重叠。恢复使用已有提交和终态路径，取消请求在冷启动后仍优先。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · Session 交接与活动槽

- 变更前：Follow-up 缺少策略证明，队列快照只识别运行中的提交。
- 变更后：统一记录策略，预挂载时固定租约，队列暴露恢复占槽。
- 原因与影响：避免错误调用模型和队列空闲误报，沿用单活动槽。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，取消与终态只提交 Execution 事实。
- 变更后，运行取消和 Execution 终态在同一事务关闭剩余待审项。取消一次 Recovery 不关闭目标审批。显式恢复发现已拒绝或过期且尚无结果时，补记 not_invoked 的失败结果后重新规划。
- 原因与影响为使原 FIFO 活动槽上的决定和取消有一致顺序。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

原来排队的关闭或裁决可能遇到过时投影。现在复用 Session 临界区阻止基于旧证据的审批写入，FIFO 和终态提交规则保持不变。

并发相反决定和连续 Journal 复核失败回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.6 会话分支

原 Manager 只创建新根或恢复已有会话。为避免暴露未提交分支和丢失完整消息，新增延迟注册、可见锚点校验、按来源截断历史及删除保护。普通创建与 FIFO 不变。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

原先以请求目录和执行开始时的选择推断配置，可能永久隐藏 Skill 工具或错过并发选择变化。现在区分显式工具范围与临时隐藏，随成功终态记录实际绑定。祖先历史改用独立提交序号，补齐旧增量。见[复验记录](../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。

### 2026-12-18 — Phase 3.7 观察流终态与取消竞争

主题 `agent.cancel-terminal`。观察者收到成功的 execution_end 后立即取消时，Session 仍在等待 EOF，曾先提交 cancel_requested 再提交 completed。现在发布事件前记录 Engine 终态，拒绝迟到的首次取消，并在 PREPARED 前复核在途请求。保留真实运行取消、自然 EOF 和成功提交 Context 的规则。修复前复现相互冲突的两条记录，修复后只保留成功，重启后下一次输入仍可看到成功历史。见[复现测试](../../tests/phase-3.7-cleanup.test.ts)。
