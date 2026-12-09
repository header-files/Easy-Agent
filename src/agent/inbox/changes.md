# Agent Inbox — 变更记录

> 当前实现见 [README.md](README.md)。本文件只追加 Inbox / Follow-up 能力的实质变化。

## 变更时间线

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
