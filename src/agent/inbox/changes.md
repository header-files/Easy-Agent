# Agent Inbox — 变更记录

> 当前实现见 [README.md](README.md)。本文件只追加 Inbox / Follow-up 能力的实质变化。

## 变更时间线

### 2026-12-10 — 取消与接受竞争、终态转交失败重试

- 主题 ID：`agent.inbox.steer.phase-3.3`
- 变更前：运行中 Execution 取消不置位 `cancelRequested`，`acceptAtStepBoundary` 只看 ACTIVE；`LoopControl.wait` 与取消竞态时可能丢掉已提交的 `steer/accepted`。终态转交在 `CREATED` 落盘后失败时不调度 Consumer，`nextClaimableAt` 也不覆盖同 Owner / PENDING 终态 Steer。
- 变更后：`canAcceptSteer` 在取消请求后拒绝接受；接受事务以 precondition 在 PREPARED 前再次核验；取消胜出后遗留 Steer 走终态 Follow-up。`submitSteer` 失败会 kick drain；`nextClaimableAt` 为终态目标上的 PENDING / 本 Owner CLAIMED / 他方 Lease 安排重试。
- 修改原因：符合 Phase 3.3「取消已生效则不再接受」「接受后必须可用或由终态转交」「不得永久 PENDING」。
- 影响范围：InboxService、FollowUpConsumer、SessionAgent/Manager、DefaultAgentLoop、Persistence `commitSessionEventsAndInbox` precondition；不改变 Journal 语义或 Phase 3.4。
- 验证：新增接受中取消与 CREATED 后转交失败重试用例；`tests/phase-3.3-steer.test.ts` 全绿。
- 现行说明：[README.md](README.md)

### 2026-12-10 — 旧 Owner Steer Lease 到期重试

- 主题 ID：`agent.inbox.steer.phase-3.3`
- 变更前：终态目标的 Steer 若仍被旧进程 Owner 的有效 Lease Claim，首次冷启动对账会正确等待，但 `nextClaimableAt()` 只观察 FOLLOW_UP，Lease 到期后没有定时重试。
- 变更后：调度时间同时考虑终态目标上由旧 Owner 持有的 Steer Lease；活动 Lease 按 `expiresAt` 安排重试，已到期 Lease 立即可重领。活动目标的 Steer 不进入 Consumer 定时轮询，仍只在 Step 边界处理。
- 修改原因：保持 Lease 不抢占语义，同时保证终态 Steer 在旧 Owner 消失后最终可靠转为 Follow-up。
- 影响范围：InboxService `nextClaimableAt()` 与既有 Consumer timer；不改变 Claim/Lease 记录、reroute 事务或 Scheduler。
- 验证：Phase 3.3 重启对账专项覆盖旧 Owner Lease 到期后唯一 reroute；全仓 499/499。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Phase 3.3 STEER 接受与终态 Follow-up 转交

- 主题 ID：`agent.inbox.steer.phase-3.3`
- 变更前：Inbox 只有 FOLLOW_UP，`CONSUMED` 固定表示创建 Execution，无法表达运行中目标、边界接受或终态转交。
- 变更后：Inbox Item 区分 `FOLLOW_UP / STEER`；Steer 提交固定 `targetExecutionId`，接受以 `steer/accepted + 原 Item CONSUMED` 原子提交，终态转交以 `steer/rerouted + 原 Item CONSUMED + 派生 FOLLOW_UP CREATED` 原子提交。派生 Item 用 `sourceSteerInboxItemId` 建立唯一来源，Projection 区分 ACCEPTED/REROUTED；Follow-up Claim 只选择 FOLLOW_UP。
- 修改原因：发送、接受和后续执行是不同事实；Cancel、Accept、终态必须复用同一事务竞争裁决，且重试/重放不能重复注入或派生。
- 影响范围：Inbox 类型、Projection、Service、Consumer 和查询/取消分支；不新增 Scheduler 或 Journal。
- 验证：Phase 3.3 的原子事务 ID、双向 Cancel 竞争、终态竞争、故障注入 Roll Forward、重启对账和派生幂等测试。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 Inbox CANCELLED 与 Cancel/Consume 线性化

- 主题 ID：`agent.inbox.phase-3.2`
- 变更前：Inbox 只有 `PENDING / CLAIMED / CONSUMED`；无法在生成 Execution 前持久化取消，Application 也不能按 Inbox 身份统一取消。
- 变更后：增加 append-only `CANCELLED` 事实与终态，Pending/Claimed 取消以 COMMITTED 为成功边界；`cancelItem` 与 `consumeClaim` 共用 Session Lifecycle 临界区，Consume 先赢时返回固定 `executionId` 供上层转发，未决事务返回 `TRANSITIONING_RETRY`。
- 修改原因：避免“取消成功后仍创建 Execution”、终态复活和 PREPARED 窗口内虚假成功，同时兼容 Phase 3.1 旧日志。
- 影响与验证：Inbox 类型/Projection/Service/Consumer、Persistence record 校验；`tests/phase-3.2-queue-cancel.test.ts` 覆盖 TOCTOU、重复取消、崩溃/Roll Forward 与重启。
- 现行说明：[README.md](README.md)

### 2026-12-04 — 跨 Session Inbox Item 身份竞态修复

- 主题 ID：`agent.inbox.phase-3.1`
- 变更前：`submitFollowUp` 在各自的 Session 生命周期锁内扫描全局 Projection；不同 Session 可同时观察 ID 不存在，并把相同 `inboxItemId` 都持久化。
- 变更后：`CREATED` 在 Persistence Write Coordinator 的全局 Inbox ID scope 内、PREPARED 前完成唯一性判定；已提交身份在冷启动时重建。业务侧扫描保留为快速拒绝，但不再承担并发正确性。
- 修改原因：`inboxItemId` 是 `sourceInboxItemId` 幂等键，必须在整个 Runtime 中唯一，不能只依赖彼此独立的 per-Session 锁和旧 Projection。
- 影响与验证：只短暂串行 `CREATED` 身份分配，其他 Session 的 Claim/Lease/Consume 仍并发；双 Session 屏障测试确保恰有一个提交并验证重启后相同 ID 继续被拒绝。
- 现行说明：[README.md](README.md)

### 2026-12-04 — Session 删除与 Lease 重领竞态修复

- 主题 ID：`agent.inbox.phase-3.1`
- 变更前：InboxService 只在自身实例内串行操作；多个实例或 Session 删除只共享物理写入队列，Projection/Lease 校验发生在队列外，可能接受 Follow-up 后删除 Session，或写出 `CONSUMED → CLAIMED` 非法序列。
- 变更后：全部 Inbox 变更通过 Persistence Runtime 共享的 Session Lifecycle Coordinator 覆盖读取、校验、提交和消费后入队；DefaultAgentManager 删除在同一锁内复核未消费 Item。
- 修改原因：Write Coordinator 只能固定写入顺序，不能替代跨异步等待的业务状态临界区。
- 影响与验证：同 Session 操作更严格串行、不同 Session 仍并行；故障门控覆盖提交/删除和 Lease 到期/Consume 两个确定性竞态，日志保持可重放。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Inbox / Follow-up 基线

- 主题 ID：`agent.inbox.phase-3.1`
- 变更前：Session 只有直接 submit 的进程内 FIFO；运行期间的后续输入没有独立、可恢复的持久化生命周期。
- 变更后：新增 append-only Inbox、三态 Projection、Claim/Lease/Renew/Release、每 Session 严格 FIFO Consumer，以及 Follow-up 到 Execution 的跨 `events.jsonl + inbox.jsonl` 原子消费。
- 修改原因：后续输入必须在执行运行期间可靠接收，并在崩溃/重启和重复 Claim 下最多创建一个 Execution，同时继续复用既有 Scheduler。
- 幂等与恢复：`sourceInboxItemId` 建立 1:0..1 映射；Coordinator 在 PREPARED 前收敛并发重复 Consume，ExecutionId 固化在 PREPARED Operations；Roll Forward 不执行 Loop/Tool；过期 Lease 可重新 Claim，CONSUMED 不重放。
- 阶段边界：未实现 Phase 3.2 队列增强、Phase 3.3 Steer 或 Phase 3.4 Execution Recovery。
- 验证：`tests/phase-3.1-inbox.test.ts`，以及全仓 typecheck/build/test 回归。
- 现行说明：[README.md](README.md)

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：中断后已消费输入仅保留关联和接受记录。
- 变更后：显式恢复固定 sourceInboxItemId，按顺序重建 steer/accepted 消息。未接受输入继续由原边界和终态转交机制处理。
- 原因与影响：保持原消费事务和租约语义，避免重新 Claim 或追加重复的 accepted。Inbox 实现未修改。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · Follow-up 策略快照

- 变更前：消费创建 Execution 时丢失了 Loop 类型。
- 变更后：从 Inbox 创建、终态转交到消费全程保留原标记。
- 原因与影响：自定义策略在入队前中断也能被识别，消费幂等键与 accepted 事务不变。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-16 — Phase 3.6 会话分支

补充多会话输入隔离约定，防止将锚点之前到达的排队输入误作对话。沿用已有 Inbox 生命周期与消费协议。

[专项 16 项和全量 591 项通过](../../../docs/phase-3/phase-3.6-acceptance.md)。
