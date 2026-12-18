# Easy Agent Phase 3.7 — 集成验收与阶段收尾技术方案

> 阶段定位：Phase 3.7 是 Phase 3 的集成、可靠性验收与里程碑收尾阶段。
>
> 本阶段原则：**不新增业务能力，不提前开发未来阶段功能。**
>
> 当前 Phase 3 主线：
>
> - 3.1 Inbox / Follow-up
> - 3.2 Queue Query / Cancel
> - 3.3 Steer
> - 3.4 Execution Recovery
> - 3.5 Approval / HITL
> - 3.6 Session Tree
> - 3.7 Integration / Acceptance / Closeout

## 1. 阶段目标

Phase 3.7 不再增加新的 Agent 功能，而是验证 Phase 3.1～3.6 在真实组合场景下是否仍满足已经确认的架构和可靠性约束。

核心目标：

1. 建立 Phase 3 统一验收矩阵；
2. 验证跨模块状态机与事务边界一致；
3. 验证异常、崩溃和重启场景；
4. 验证 Phase 1 / Phase 2 核心能力无回归；
5. 清理阶段内遗留的一致性缺陷；
6. 完成 Phase 3 文档、验收记录和里程碑标记。

本阶段不是：

- 新功能开发阶段；
- 架构大改阶段；
- 性能专项阶段；
- Phase 4 的提前开发阶段。

## 2. Phase 3 已完成能力基线

### 2.1 Phase 3.1 — Inbox / Follow-up

已实现：

- Session Inbox；
- Follow-up 持久化；
- Claim / Lease；
- FIFO 消费；
- Follow-up → Execution 原子转换；
- `sourceInboxItemId` 幂等；
- Inbox 重启恢复。

核心约束：

```text
同一 Inbox Item
最多创建一个 Execution
```

### 2.2 Phase 3.2 — Queue Query / Cancel

已实现：

- Session Queue 查询；
- Pending / Claimed Follow-up 查询；
- Queued / Running Execution 查询；
- Inbox `CANCELLED`；
- Pending / Claimed Follow-up 取消；
- Cancel / Consume 竞争处理；
- Queued / Running Execution Cancel。

核心约束：

```text
Cancel 与 Consume 有确定顺序
```

### 2.3 Phase 3.3 — Steer

已实现：

- 针对目标 Execution 的 Steer；
- Step 边界接收；
- `steer/accepted` 与 Inbox `CONSUMED` 原子提交；
- accepted Steer exactly-once；
- 目标 Execution 已终态时的后续输入处理。

核心约束：

```text
Steer 不强制中断当前 LLM / Tool 调用
```

### 2.4 Phase 3.4 — Execution Recovery

已实现：

- 显式 Recovery；
- RecoveryState；
- Event / Projection / Journal 驱动恢复；
- Model UNKNOWN 新 Attempt；
- Tool Side Effect Unknown fail-closed；
- Workspace UNSAFE 阻断；
- Recovery / Execution Cancel 区分；
- Session History Conflict 检查。

核心约束：

```text
不自动重放未知副作用操作
```

### 2.5 Phase 3.5 — Approval / HITL

已实现：

- Approval 持久化；
- Approval Projection；
- Decision / Cancel / Timeout 原子竞争；
- Tool Dispatch 安全衔接；
- Recovery / HITL 衔接；
- 审批查询与交互。

核心约束：

```text
APPROVED != TOOL_SUCCEEDED
```

### 2.6 Phase 3.6 — Session Tree

已实现：

- 从历史 Execution 创建新 Session；
- 历史 Context 截断继承；
- Parent / Branch 关系；
- 多级 Session Branch；
- 分支持久化；
- 独立 Inbox / Execution / Context；
- Workspace 绑定继承。

核心约束：

```text
Conversation Branch != Workspace Snapshot
```

## 3. Phase 3.7 核心验收原则

Phase 3.7 以以下系统级不变量作为最高验收标准。

### 3.1 Session 串行不变量

任何时刻：

```text
同一 Session
最多一个 Active Execution
```

包括：

- RUNNING；
- RECOVERING；
- 等待 Approval 的 Running Execution。

不同 Session：

```text
可以并发
```

### 3.2 Inbox 幂等不变量

必须始终满足：

```text
一个 Follow-up Inbox Item
最多对应一个 Execution
```

以及：

```text
一个 Steer Inbox Item
最多 accepted 一次
```

### 3.3 历史不可改写

以下事实一旦 COMMITTED：

- Execution Event；
- Tool Result；
- Approval Decision；
- Steer Accepted；
- Inbox Consumed / Cancelled；
- Recovery Event；
- Branch Relation；

不得被原地修改或删除。

新的状态只能通过：

```text
append new fact
```

表达。

### 3.4 副作用安全不变量

如果某个 Tool Attempt：

```text
可能已经产生副作用
+
结果无法确认
```

则：

```text
不得自动重试
```

必须进入已有 Recovery / BLOCKED / HITL 流程。

### 3.5 Context 一致性不变量

正常 Session：

```text
Execution 开始
→ 使用当时最新已提交 Session Context
```

Session Branch：

```text
Branch Session
→ 使用 branch point 对应的历史 Context
```

不得：

```text
Branch Session
→ 读取 Parent Session 当前最新 Context
```

### 3.6 Cancel 优先级

已持久化 Cancel Fact 后：

- Follow-up 不得继续消费；
- Execution 不得继续正常执行；
- Recovery 不得恢复正常执行；
- Approval 迟到批准不得启动 Tool。

## 4. 测试层次

Phase 3.7 分四层执行。

```text
L1 Unit
   ↓
L2 Module Integration
   ↓
L3 Cross-feature Integration
   ↓
L4 End-to-End / Fault Injection
```

## 5. L1 — 单模块回归

重新执行 Phase 3.1～3.6 各自已有测试。

至少包括：

### Inbox

- CREATED / CLAIMED / RELEASED / CONSUMED / CANCELLED；
- Lease expiry；
- Replay；
- sourceInboxItemId。

### Scheduler / Cancel

- Session FIFO；
- Cross-session concurrency；
- Queued cancel；
- Running cancel。

### Steer

- target binding；
- Step boundary；
- accepted exactly-once；
- terminal target。

### Recovery

- eligibility；
- UNKNOWN Attempt；
- Tool result reuse；
- unsafe unknown；
- recovery cancel。

### Approval

- approve；
- reject；
- cancel；
- timeout；
- duplicate / late decision。

### Session Tree

- branch point；
- context cutoff；
- parent relation；
- nested branch。

Phase 3.7 不删除、弱化或跳过之前的测试来让阶段通过。

## 6. L2 — 模块集成验收

### 6.1 Inbox + Scheduler

```text
E1 RUNNING
F2
F3
E1 COMPLETE
→ E2
→ E3
```

验证 FIFO、`sourceInboxItemId`、Session Context 和 Queue View。

### 6.2 Inbox + Cancel

```text
F1 CLAIMED
Cancel vs Consume
```

最终只能是：

```text
F1 CANCELLED
no Execution
```

或：

```text
F1 CONSUMED
exactly one Execution
```

### 6.3 Steer + Execution

Tool 或 Model 运行时提交 Steer：

- 当前调用不被强制中断；
- 下一个 Step boundary 接收；
- accepted 只提交一次。

### 6.4 Approval + Cancel

```text
Tool waiting Approval
Execution Cancel
late APPROVE
```

验证 Tool 永不启动。

### 6.5 Approval + Workspace

Approval 期间不持 Workspace lock；Approval 后重新检查 cancel / UNSAFE，再获取锁执行。

### 6.6 Recovery + Tool

已提交 Tool Result 直接复用；结果未知的写 Tool 进入 BLOCKED，不得重放。

### 6.7 Recovery + Steer

```text
steer/accepted committed
crash
recover
```

验证 Steer exactly-once 出现在 Context。

### 6.8 Recovery + Approval

覆盖：

- PENDING approval；
- APPROVED but tool not started；
- Tool possibly started / result unknown。

必须遵循 3.4 / 3.5 已确认的安全语义。

### 6.9 Session Tree + Context

Parent：

```text
E1 → E2 → E3 → E4
```

Branch at E2，验证 Branch：

- 包含 E1 / E2 有效 Context；
- 不包含 E3 / E4；
- 后续独立提交。

## 7. L3 — 跨功能组合场景

### 场景 A — Follow-up → Approval → Cancel

```text
E1 running
F2 queued
E1 complete
E2 starts
E2 tool waits approval
cancel E2
late approve
```

验证：

- E2 CANCELLED；
- Tool 不启动；
- Approval 迟到决定无效；
- Session 可继续后续任务。

### 场景 B — Steer → Approval

Steer 对后续模型决策生效；Approval 必须绑定新的实际 Tool Call 参数，不能复用 Steer 前的旧审批。

### 场景 C — Approval → Crash → Recovery

审批已通过但崩溃发生在工具状态不确定窗口时：

- 重启不自动执行 Tool；
- 显式 Recovery 分析事实；
- UNKNOWN side effect 仍 BLOCKED。

### 场景 D — Tool Running → Crash → Recovery

写 Tool / Terminal：

```text
started
crash
no committed result
```

必须 BLOCKED，不得自动执行第二次。

### 场景 E — Steer → Crash → Recovery

accepted Steer 在恢复 Context 中 exactly-once。

### 场景 F — Follow-up + Restart

```text
F1 PENDING
F2 CLAIMED lease expired
restart
```

验证：

- F1 可消费；
- F2 可 reclaim；
- 各自最多创建一个 Execution。

### 场景 G — Recovery + New Follow-up

E1 RECOVERING 时提交 F2：

- F2 可靠进入 Inbox；
- F2 不与 E1 同 Session 并发；
- E1 退出 active 状态后再调度。

### 场景 H — Branch + Parent Concurrent Execution

Parent Session 与 Branch Session 是不同 Session，可以并发；如共享 Workspace，仍必须遵守 Workspace 锁。

### 场景 I — Branch + Recovery

Branch 创建后：

- Branch 不继承 Parent 后续 Recovery；
- Parent 后续恢复不修改 Branch Context。

### 场景 J — Parent History Advanced

```text
E1 interrupted
E2 completed
recover E1
```

仍应 BLOCKED / SESSION_HISTORY_ADVANCED。

Session Tree 的存在不能自动改变 Recovery 语义。

## 8. L4 — Fault Injection

必须对关键事务边界执行确定性故障注入。

### 8.1 Follow-up Consume

崩溃点：

```text
before PREPARED
after PREPARED
after COMMIT before scheduler notification
```

最终 exactly one Execution。

### 8.2 Steer Accept

崩溃点：

```text
before accepted transaction
after PREPARED
after COMMIT before Loop delivery
```

最终 accepted exactly-once。

### 8.3 Approval Decision

崩溃点：

```text
before decision COMMIT
after decision COMMIT
before tool dispatch
```

确保 decision durable、Tool execution 不重复。

### 8.4 Recovery

崩溃点：

```text
Recovery CREATED
ANALYZING
PLANNING
before new Attempt
after Attempt PREPARED
```

重启后不能自动产生副作用。

### 8.5 Session Branch

崩溃点：

```text
before branch transaction
after branch metadata PREPARED
after COMMIT before in-memory registration
```

最终 Branch 要么不存在，要么完整存在，不能半创建。

## 9. Replay / Restart 验收

使用持久化 Fixture 或实际测试数据覆盖：

```text
clean shutdown
process crash
truncated tail
transaction PREPARED
restart
```

验证：

- Session Projection；
- Inbox Projection；
- Approval Projection；
- Recovery Projection；
- Session Tree Projection；

均可稳定重建，不依赖崩溃前内存状态。

## 10. Phase 1 / Phase 2 回归

Phase 3.7 不能只验证 Phase 3。

至少回归：

### Model System

- 多 Provider；
- Session model selection；
- Execution override；
- streaming；
- tool calling。

### Tool Runtime

- 参数校验；
- timeout；
- cancel；
- serial tool calling；
- tool not found。

### Workspace / Safety

- path boundary；
- write lock；
- terminal cleanup；
- UNSAFE；
- explicit recover。

### MCP

- tool discovery；
- execution；
- error；
- disconnect cleanup。

### Skills

- registration；
- enable / disable；
- activation；
- resource access；
- execution isolation。

### Persistence

- Journal；
- Event Log；
- Projection；
- restart。

## 11. HTTP API / SSE 处理

HTTP API / SSE 已明确暂缓，因此 Phase 3.7：

```text
不因为阶段验收而自动恢复 HTTP/SSE 开发
```

如果仓库中已有部分 HTTP 代码，可以回归已有能力，但不补齐原计划未开发功能，也不把 HTTP/SSE 作为 Phase 3 完成门槛。

## 12. 性能与稳定性 Smoke Test

本阶段不做正式性能专项，但需要基本稳定性验证：

- 多 Session 并发；
- 单 Session 大量 Follow-up；
- 连续 Queue Query；
- 多次 Steer；
- 多 Approval；
- 多级 Branch；
- 重启后持续运行。

重点检查：

- Event Listener 泄漏；
- Lease 泄漏；
- Workspace Lock 泄漏；
- Pending Approval 泄漏；
- Active Recovery 泄漏；
- Timer / AbortController 泄漏。

不设虚假的 QPS 或延迟目标。

## 13. 一致性 Test Helper

可根据需要增加测试辅助：

```text
assertSessionInvariant()
assertInboxInvariant()
assertExecutionInvariant()
assertApprovalInvariant()
assertRecoveryInvariant()
assertBranchInvariant()
```

优先作为 test helper，不建立新的生产时全局协调层。

## 14. 缺陷处理原则

Phase 3.7 允许修复：

- 3.1～3.6 集成暴露的 Bug；
- 事务竞态；
- Projection 不一致；
- 状态机遗漏；
- Replay 问题；
- 资源泄漏；
- 文档与代码不一致。

如果修复需要新增核心业务能力、改变已确认架构、提前实现 Phase 4 或重写 Persistence / Scheduler，必须先报告，不得自动扩大范围。

## 15. 开发拆分

### 3.7.0 — Baseline Audit

核查：

- 3.1～3.6 实际实现；
- 每阶段 DoD；
- README / changes；
- TODO / known limitation；
- 测试覆盖；
- 当前 CI scripts。

输出 Phase 3 Acceptance Matrix。

### 3.7.1 — Unified Test Matrix

建立：

```text
feature
normal
cancel
crash
restart
concurrency
replay
cross-feature
```

优先复用已有测试，不复制。

### 3.7.2 — Cross-feature Integration Tests

实现本方案 §6～§7 的关键组合测试。

### 3.7.3 — Fault Injection Suite

统一关键故障点，使用 deterministic fault injection，保证测试可重复。

### 3.7.4 — Persistence / Replay Acceptance

验证所有 Projection 和 Transaction Journal 的重启行为。

### 3.7.5 — Regression

执行 Phase 1 / Phase 2 / Phase 3 全量测试。

### 3.7.6 — Defect Fix / Stabilization

只修复验收发现的当前阶段问题。每个 Bug：

1. 最小复现测试；
2. 先失败；
3. 修复；
4. 回归通过；
5. 记录影响。

### 3.7.7 — Documentation / Milestone Closeout

更新：

```text
docs/phase-3/phase-3.md
docs/changes.md
README.md / roadmap
各受影响模块 README.md / changes.md
```

新增建议：

```text
docs/phase-3/phase-3-acceptance.md
```

记录：

- Phase 3.1～3.7 完成状态；
- 验收矩阵；
- 测试命令；
- 测试结果；
- 已知限制；
- Deferred Items；
- 下一阶段入口。

## 16. Phase 3 完成判定

只有以下条件全部满足，才能正式标记 `Phase 3 COMPLETE`。

### 功能

- [ ] 3.1 Inbox / Follow-up 验收通过
- [ ] 3.2 Queue / Cancel 验收通过
- [ ] 3.3 Steer 验收通过
- [ ] 3.4 Recovery 验收通过
- [ ] 3.5 Approval / HITL 验收通过
- [ ] 3.6 Session Tree 验收通过

### 系统一致性

- [ ] 同 Session 单 Active Execution
- [ ] Cross-session concurrency
- [ ] Inbox exactly-once
- [ ] Steer exactly-once
- [ ] Approval single-decision
- [ ] Recovery fail-closed
- [ ] Branch context cutoff
- [ ] Event history append-only

### 故障恢复

- [ ] 关键事务故障注入通过
- [ ] Restart / Replay 通过
- [ ] 无副作用操作被未知重放
- [ ] Journal PREPARED 正确处理

### 回归

- [ ] Phase 1 回归通过
- [ ] Phase 2 回归通过
- [ ] Phase 3 全量测试通过

### 工程质量

- [ ] typecheck
- [ ] lint
- [ ] format check（仓库有该命令时）
- [ ] build
- [ ] unit tests
- [ ] integration tests
- [ ] fault injection tests

### 文档

- [ ] Phase 3 总文档与实际实现一致
- [ ] 模块 README 与当前实现一致
- [ ] changes.md 完整
- [ ] Acceptance Report 完整
- [ ] Deferred Items 明确记录

## 17. 里程碑标记

验收全部通过后，再执行阶段里程碑标记。

具体版本号根据仓库现有版本策略确定，不强制指定。

可以建议：

```text
git tag phase-3-complete
```

但 Coding Agent 不应自行执行远程发布或自行决定正式版本号。

如仓库已有 release / tag 规范，沿用现有规范。

## 18. Deferred Items

Phase 3.7 必须明确记录但不实现的项目，例如：

- HTTP API / SSE；
- Web UI；
- Memory；
- Multi-Agent；
- distributed scheduler；
- distributed recovery；
- Workspace snapshot / filesystem branch；
- advanced observability；
- performance optimization；
- scheduled task（如仍规划在未来阶段）；
- Phase 4 其他能力。

这些不是 Phase 3 验收失败。

## 19. 最终产物

Phase 3.7 最终至少产生：

```text
1. Phase 3 集成测试
2. Fault Injection 测试
3. Phase 1/2/3 回归结果
4. 修复的集成缺陷
5. docs/phase-3/phase-3-acceptance.md
6. 更新后的 Phase 3 / roadmap / changes 文档
7. Phase 3 completion report
```

Phase 3.7 完成后停止开发。

先由用户确认 `Phase 3 正式完成`，再讨论下一阶段。

不要自动进入 Phase 4。
