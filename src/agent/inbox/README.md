# Agent Inbox — 持久化 Follow-up / Steer 生命周期与取消

> Phase 3.1 建立可靠 Follow-up，Phase 3.2 增加 `CANCELLED` 与统一取消，Phase 3.3 增加指定目标的 Steer。阶段依据为 [`docs/phase-3/phase-3.1.md`](../../../docs/phase-3/phase-3.1.md) / [`docs/phase-3/phase-3.2.md`](../../../docs/phase-3/phase-3.2.md) / [`docs/phase-3/phase-3.3.md`](../../../docs/phase-3/phase-3.3.md)，物理可靠性复用 [Runtime Persistence](../../runtime/persistence/README.md)。

## 职责与边界

Inbox 可靠接收同一 Session 的后续输入，使用 append-only 事实重建输入生命周期，并将已 Claim 的 Follow-up 原子转换为新的 Execution。Inbox 不执行 Agent Loop，也不实现第二套队列：事务 COMMITTED 后，Execution 仍进入 `DefaultSessionAgent` 的既有单 Session FIFO；不同 Session 的 Consumer drain 可以并发。

当前处理 `FOLLOW_UP` 与 `STEER`。业务状态为 `PENDING / CLAIMED / CONSUMED / CANCELLED`，持久化事实为 `CREATED / CLAIMED / LEASE_RENEWED / RELEASED / CONSUMED / CANCELLED`。`CONSUMED` 与 `CANCELLED` 均为不可复活终态；Lease 过期在读取时表现为 `PENDING`，不会追加或暴露 `EXPIRED` 状态。Follow-up 的 `CONSUMED` 关联唯一 Execution；Steer 的 `CONSUMED` 表示已由 `steer/accepted` 接受或由 `steer/rerouted` 可靠转交，不能仅凭状态推断旧目标 Execution 关系。

## 持久化与原子消费

每个 Session 的事实保存于：

```text
sessions/<sessionId>/inbox.jsonl
```

所有写入通过既有 Session Write Coordinator 的同一 Session scope 串行提交，不直接 append。除此之外，同一 Persistence Runtime 的 Session Lifecycle Coordinator 覆盖每次 Inbox 操作的“读取 Projection → 校验 Lease/Session → 提交 → 必要时入队”完整异步区间，并与 Session 删除共用同一排他锁；Coordinator 的写入串行不被误当作业务状态 CAS。`CREATED` 还会取得 Runtime 内部的全局 Inbox ID scope，在写 PREPARED 前检查并保留 `inboxItemId`；该索引从所有已提交 `CREATED` 冷启动重建，因此不同 Session 的并发提交也不能持久化同一个 ID。只有 `CREATED` 使用这个全局身份临界区，普通 Claim/Lease/Consume 仍保持跨 Session 并发。`CREATED` 固化原始输入和提交时解析完成的 Execution 配置，但不保存旧 Session Context。真正运行时仍由 `DefaultSessionAgent` 读取最新成功提交的 Context。

消费事务在一个固定 PREPARED 中包含：

- `user/message`；
- 带 `sourceInboxItemId` 的 `execution/created` Metadata/Event；
- Inbox `CONSUMED`。

ExecutionId 在构造该 PREPARED 前即时生成并进入全部 Operations；PREPARED 一旦持久化，Roll Forward 只使用同一个 ID 和记录内容。Session Write Coordinator 在写 PREPARED 前按 `sourceInboxItemId` 拒绝并发重复消费，Projection 再维护 `sourceInboxItemId → executionId` 唯一映射并作冷启动校验；重复消费返回既有 Execution，不产生第二个 ID。

`cancelItem()` 与 `consumeClaim()` 复用同一个 Session Lifecycle 临界区。状态校验和消费 PREPARED 之间没有无保护窗口：Cancel 先取得临界区时，`CANCELLED` COMMITTED 后才返回成功且 Consumer 不得创建 Execution；Consume 先取得临界区时，它持锁直至原子事务提交并进入既有 FIFO，Cancel 随后只得到 `CONSUMED + executionId`，由 Application 转交 Execution 取消。提交结果不确定或 scope 冻结时返回 `TRANSITIONING_RETRY`，不把未确认决定伪报成成功。

Steer 提交以一个 PREPARED 固化 `user/control + STEER CREATED`，只表示可靠发送。活动目标在 Loop Step Boundary 即时 Claim，并原子提交 `steer/accepted + STEER CONSUMED`；COMMITTED 后才返回控制文本给 Loop。目标终态时，同一事务提交 `steer/rerouted + 原 STEER CONSUMED + 派生 FOLLOW_UP CREATED`，派生 Item 带 `sourceSteerInboxItemId`。提交时终态、终态通知和冷启动 drain 都调用同一幂等转交路径；原 Steer 最多产生一个派生 Follow-up。已接受/转交 Steer 的 Inbox Cancel 返回已处理，不会隐式取消目标 Execution。

## Claim / Lease 与恢复

`InboxService` 提供提交、FIFO Claim、续租、释放和原子消费。Follow-up Claim 只选择最早未消费的 `FOLLOW_UP`，可越过更早的 `STEER`（Steer 由 Step 边界或终态对账处理）。同一类 Follow-up 中，最早 Item 的 Lease 未过期时不会越过它处理后续 Follow-up。Lease 到期重领与在途 Consume 在同一 Session 临界区重新读取并校验，日志不会出现 `CONSUMED → CLAIMED`。`FollowUpConsumer` 为每个 Session 建立一个 drain，不同 Session 可独立推进。

冷启动先由 Persistence Roll Forward 并恢复 committed Inbox records，再由 `InboxService` 重建 Projection：

- `PENDING` 重新消费；
- 未过期 `CLAIMED` 保持占用并在到期时重新尝试；
- 过期 `CLAIMED` 可重新 Claim；
- `CONSUMED` 不再消费；已存在的 `sourceInboxItemId` 不再创建 Execution。
- `CANCELLED` 不再 Claim、续租、释放或消费；旧 Phase 3.1 日志没有该事实时继续按原三态重放。

若进程在原子创建 COMMITTED 后、交给内存 Scheduler 前退出，重启只看到一个 `CONSUMED` Item 和一个 `INTERRUPTED` Execution；本阶段不自动继续它，原 ID 可由 Session 显式恢复。

## 入口与验证

- [`inbox-types.ts`](inbox-types.ts)：Item、Lease、四态 Projection、取消裁决与稳定错误。
- [`inbox-projection.ts`](inbox-projection.ts)：append-only 事实纯重放。
- [`inbox-service.ts`](inbox-service.ts)：Session 串行生命周期和原子消费。
- [`follow-up-consumer.ts`](follow-up-consumer.ts)：跨 Session 并发 drain、到期唤醒和关闭清理。
- [`index.ts`](index.ts)：公共导出。

定向测试：`node --test tests/phase-3.1-inbox.test.ts tests/phase-3.2-queue-cancel.test.ts tests/phase-3.3-steer.test.ts`。除既有原子消费/取消矩阵外，还覆盖模型与工具运行窗口、Accept/Cancel 和 Accept/终态竞争、PREPARED/COMMITTED Roll Forward、终态转交、重启对账及去重。

COMMITTED 后、Scheduler 入队前崩溃的 Execution 仍只标记 `INTERRUPTED`，已接受事实可重放但不会自动恢复旧 Execution。

Consumer 冷启动或终态对账遇到旧进程持有、尚未到期的 Steer Lease 时，不抢占该 Lease；`nextClaimableAt()` 会为终态目标上的 PENDING / 本 Owner CLAIMED / 他方未到期 Lease 安排同 Session 重试。到期后新 Owner 才能重新 Claim 并完成唯一 reroute，避免 Steer 永久停在 CLAIMED。目标取消请求生效后不再 `steer/accepted`；接受事务与取消竞争时以 `canAcceptSteer` 预条件拒绝 PREPARED，遗留 Steer 由终态对账转 Follow-up。

## Phase 3.4 显式恢复

显式恢复固定 sourceInboxItemId，按顺序重建 steer/accepted 消息。未接受输入继续由原边界和终态转交机制处理。

保持原消费事务和租约语义，避免重新 Claim 或追加重复的 accepted。

Follow-up 与 Steer 的 CREATED 保存提交时的 loop 标记。转交和消费都沿用该快照，写入 execution/created。旧快照缺少标记时不推断默认策略。

## Phase 3.6 会话分支

分支从空 Inbox 开始。父会话提前排队的 Follow-up、未接收的 Steer、Claim 和 Lease 仍归父会话。只有已进入锚点完整上下文的控制文本对新会话可见，祖先记录不参与消费。

[核查、专项测试与限制](../../../docs/phase-3/phase-3.6-acceptance.md)
