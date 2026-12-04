# Easy Agent Phase 3.1 — Inbox / Follow-up 设计方案

> 阶段目标：在现有 Session FIFO、Execution Scheduler 和 Phase 2.4 Persistence / Journal 基础上，补齐可靠的 Inbox 与 Follow-up 能力。
>
> 本阶段只实现 Inbox + Follow-up，不提前实现 Phase 3.2 队列查询/取消增强、Phase 3.3 Steer、Phase 3.4 Execution Recovery。
>
> 实现状态：Phase 3.1 已完成工作基线；当前代码与故障注入验收以 Agent Inbox、Persistence 模块文档和项目变更记录为准。

---

## 1. 背景

Easy Agent 当前已经具备：

- 同一 Session 内 Execution FIFO 串行执行；
- 不同 Session 可以并发执行；
- Execution 的基本排队、运行与取消能力；
- Session / Execution 持久化；
- Event Log；
- Transaction Journal；
- Session Write Coordinator；
- Persistence Projection；
- Tool / MCP / Skill 等运行能力。

Phase 3.1 不重新设计 Execution Scheduler，也不建立第二套执行队列。

本阶段需要解决的问题是：

> 当某个 Session 已经有 Execution 正在执行时，用户仍然可以继续提交新的后续输入；这些输入需要可靠持久化、顺序消费，并最终转换为新的 Execution。

---

## 2. 阶段目标

Phase 3.1 需要实现：

1. Session 级 Inbox。
2. Follow-up 提交。
3. Follow-up 持久化。
4. Inbox Item Claim / Lease。
5. Follow-up FIFO 消费。
6. Follow-up → Execution 的可靠事务转换。
7. `sourceInboxItemId` 幂等。
8. 重启后的 Inbox Projection 恢复。
9. 与现有 Session Scheduler 的集成。

明确不实现：

- 队列查询增强；
- 排队任务取消增强；
- Steer；
- Execution Recovery；
- Approval / HITL 增强；
- 新的调度体系。

---

## 3. 核心职责划分

Phase 3.1 继续遵循 Easy Agent 已确认的架构边界：

```text
User Follow-up
      │
      ▼
AgentApplicationService
      │
      ▼
Session Inbox
      │
      ▼
Inbox Consumer
      │
      ▼
Follow-up → Execution Transaction
      │
      ▼
Existing Session Scheduler
      │
      ▼
Execution Engine
      │
      ▼
Agent Loop
```

### 3.1 Inbox

负责：

- 用户输入可靠接收；
- Follow-up 持久化；
- Inbox Item 生命周期；
- Claim / Lease；
- FIFO 消费；
- 输入幂等。

### 3.2 Execution Scheduler

继续负责：

- Execution 排队；
- Session 内 FIFO；
- 不同 Session 并发；
- Execution 启动与调度。

### 3.3 Persistence

继续复用 Phase 2.4：

- Transaction Journal；
- Session Write Coordinator；
- Event Log；
- Projection；
- Roll Forward。

不得在 Inbox 内重新实现一套事务系统。

---

## 4. Inbox 数据模型

### 4.1 Inbox Item

建议逻辑结构：

```text
InboxItem

inboxItemId
sessionId
type
content
targetExecutionId?
createdAt
```

`inboxItemId` 是整个 Persistence Runtime 内的全局身份与后续 `sourceInboxItemId` 幂等键，不是仅在单个 Session 内唯一。自定义 ID 工厂发生跨 Session 碰撞时，至多一个 `CREATED` 可以进入 PREPARED。

Phase 3.1 实际只处理：

```text
type = FOLLOW_UP
```

`targetExecutionId` 当前不使用。

如果公共契约中已经存在 `STEER` 类型，可以保留 discriminator，但不得提前实现 Steer 的消费逻辑。

---

## 5. Inbox 持久化模型

建议使用 Session 级 append-only 日志：

```text
session/
└── inbox.jsonl
```

Inbox 不通过修改原记录更新状态，而是追加事实记录。

记录类型：

```text
CREATED
CLAIMED
LEASE_RENEWED
RELEASED
CONSUMED
```

业务状态：

```text
PENDING
CLAIMED
CONSUMED
```

状态关系：

```text
CREATED
   │
   ▼
PENDING
   │
   │ claim
   ▼
CLAIMED
   │
   ├── release / lease expired
   │        │
   │        ▼
   │      PENDING
   │
   └── consume
            │
            ▼
        CONSUMED
```

`CONSUMED` 为终态。

---

## 6. Claim / Lease

Inbox Consumer 不能直接：

```text
读取 PENDING
→ 创建 Execution
→ 标记 CONSUMED
```

原因包括：

- Consumer 可能在任意步骤崩溃；
- 多个 Consumer 可能同时看到同一个 Item；
- 重启后可能重复处理。

因此使用 Claim / Lease。

Claim 记录建议包含：

```text
leaseId
ownerId
expiresAt
```

流程：

```text
PENDING
   │
   ▼
CLAIMED
   │
   ├── LEASE_RENEWED
   │
   ├── RELEASED → PENDING
   │
   └── CONSUMED
```

如果 Consumer 崩溃，Lease 过期后允许重新 Claim。

不新增 `EXPIRED` 业务状态。

---

## 7. Follow-up 提交

Application Service 提供 Follow-up 提交入口。

具体 API 名称按照当前代码风格确定，例如：

```text
submitFollowUp(...)
```

提交过程：

```text
User
 │
 ▼
AgentApplicationService
 │
 ▼
validate Session
 │
 ▼
create InboxItem
 │
 ▼
Persistence Transaction
 │
 └── Inbox CREATED
 │
 ▼
COMMITTED
```

返回结果至少包含：

```text
sessionId
inboxItemId
```

此时不要求立即存在 `executionId`。

Inbox Item 与 Execution 是两个不同生命周期的对象。

---

## 8. FIFO 规则

同一个 Session：

```text
F1
F2
F3
```

必须按照持久化追加顺序消费：

```text
F1 → F2 → F3
```

不能仅依赖系统时间 `createdAt` 排序。

不同 Session：

```text
Session A → F1 → F2
Session B → F1 → F2
```

可以并行消费。

这与 Easy Agent 已有原则保持一致：

```text
同一 Session 串行
不同 Session 并发
```

---

## 9. Follow-up → Execution 原子消费

这是 Phase 3.1 的核心。

Follow-up 被 Claim 后，消费事务必须同时完成：

```text
Transaction PREPARED
        │
        ├── 固化 ExecutionId
        ├── 创建 Execution Metadata
        │      sourceInboxItemId = inboxItemId
        ├── 追加 Execution Created Event
        └── 追加 Inbox CONSUMED
        │
        ▼
Transaction COMMITTED
```

只有 COMMITTED 后，Execution 才被视为正式创建。

不能采用：

```text
createExecution()
markConsumed()
```

这种非原子方式。

---

## 10. ExecutionId 固化

ExecutionId 必须在事务 `PREPARED` 阶段生成并固化。

例如：

```text
PREPARED
executionId = e-123
```

即使进程随后崩溃，恢复时仍然使用 `e-123`。

不能重新生成新的 ExecutionId，否则可能出现：

```text
同一个 Follow-up
   ├── Execution A
   └── Execution B
```

---

## 11. sourceInboxItemId

Execution Metadata 增加：

```text
sourceInboxItemId
```

用于建立：

```text
Inbox Item
    │
    │ 1 : 0..1
    ▼
Execution
```

必须保证：

```text
同一个 sourceInboxItemId
最多创建一个 Execution
```

`sourceInboxItemId` 是 Follow-up 消费的核心幂等键。

即使发生：

```text
claim
→ crash
→ reclaim
→ consume again
```

也不能创建第二个 Execution。

---

## 12. 与现有 Scheduler 的关系

Phase 3.1 不重新实现 Scheduler。

事务 COMMITTED 后：

```text
Inbox Item
   │
   ▼
Execution Created
   │
   ▼
Existing Session Scheduler
```

现有 Scheduler 继续保证：

```text
Session A

E1 RUNNING
E2 QUEUED
E3 QUEUED
```

不同 Session：

```text
Session A → E1 RUNNING
Session B → E1 RUNNING
```

可以并发。

职责边界：

```text
Inbox
负责输入可靠接收、生命周期、FIFO、幂等消费

Scheduler
负责 Execution 排队、调度、运行
```

Inbox 不能替代 Scheduler。

---

## 13. Session Context 组装时机

Follow-up 提交时保存：

- 原始用户输入；
- Inbox Item；
- 必要的 Execution 配置事实。

但是不能在 Follow-up 提交时冻结旧 Session Context。

例如：

```text
E1 RUNNING

User:
"再帮我运行测试"

E1 完成
→ Session Context 更新
→ Follow-up 创建的 E2 开始
```

E2 应看到 E1 成功提交后的最新 Session Context。

因此：

```text
Follow-up 提交
   │
   ▼
保存输入事实
   │
   ▼
创建 Execution
   │
   ▼
Execution 真正开始
   │
   ▼
读取最新已提交 Session Projection
   │
   ▼
组装 Context
```

---

## 14. Session Write Coordinator

所有 Inbox 写入继续通过既有 Session Write Coordinator 串行化。

包括：

```text
CREATED
CLAIMED
LEASE_RENEWED
RELEASED
CONSUMED
```

禁止多个 Consumer 直接并发 append 同一个 Session 的 Inbox 文件。

Write Coordinator 只负责物理写入顺序，不能替代业务状态 CAS。所有 Inbox 变更必须额外通过 Runtime 共享的 Session Lifecycle Coordinator，把以下步骤放在同一个 per-Session 临界区：

```text
读取 Projection
→ 校验 Session / Lease / 当前 Item 状态
→ 提交事务
→ 原子消费成功后交给既有 FIFO
```

Session 删除也必须取得同一临界区并在锁内复核未消费 Inbox Item。这样保证：

- Follow-up CREATED 提交与删除不能交错成“接受输入后 Session 消失”；
- Lease 到期重领不能穿过在途 Consume 写出 `CONSUMED → CLAIMED`；
- 不同 Session 仍可并发。

per-Session Lifecycle Coordinator 不足以保护全局 `inboxItemId` 命名空间。`CREATED` 必须额外取得 Session Write Coordinator 内部的全局 Inbox ID scope，并在写 PREPARED 前检查、保留 ID；冷启动从全部 committed `CREATED` 重建该唯一集合。该 scope 只用于身份创建，不得把 Claim、Lease 或 Consume 全局串行化。

---

## 15. 重启恢复

Phase 3.1 只负责 Inbox 恢复，不提前实现 Execution Recovery。

启动时根据 Inbox Log 重建 Projection。

### PENDING

重新进入可消费集合。

### CLAIMED + Lease 未过期

保持当前 Claim。

### CLAIMED + Lease 已过期

允许重新 Claim。

### CONSUMED

不再消费。

如果已经存在：

```text
sourceInboxItemId → Execution
```

不得重新创建 Execution。

如果 Transaction Journal 中存在未完成事务，继续复用 Phase 2.4 的 Roll Forward 机制。

---

## 16. 建议模块结构

实际目录必须先根据当前仓库核查，不为了匹配文档强制重构。

概念结构：

```text
src/
├── agent/
│   ├── inbox/
│   │   ├── README.md
│   │   ├── changes.md
│   │   ├── inbox-types.ts
│   │   ├── inbox-store.ts
│   │   ├── inbox-projection.ts
│   │   ├── inbox-service.ts
│   │   └── follow-up-consumer.ts
│   │
│   ├── session-agent.ts
│   └── ...
│
├── execution/
│   └── ...
│
└── runtime/
    └── persistence/
        └── ...
```

如果现有 Persistence 已有合适接口，优先复用，不重复抽象。

---

## 17. 开发拆分

### 3.1.0 — Baseline Audit

先核查现有：

- `SessionAgent`；
- `AgentManager`；
- Session FIFO Scheduler；
- Execution Metadata；
- Execution Created Event；
- Persistence；
- Transaction Journal；
- Session Write Coordinator；
- Session Projection；
- Application Service。

本步骤只核查，不写业务功能。

目标：

> 确认哪些能力直接复用，哪些是真正缺口。

---

### 3.1.1 — Inbox Contract + Projection

实现：

- Inbox Item；
- Inbox Record；
- Inbox Projection；
- Claim Lease；
- append-only Inbox Store。

测试：

- CREATED；
- CLAIMED；
- LEASE_RENEWED；
- RELEASED；
- CONSUMED；
- Replay；
- Lease expiry。

---

### 3.1.2 — Follow-up Submission

实现：

```text
ApplicationService
      ↓
InboxService
      ↓
Persistence
```

测试：

- Session 不存在；
- 正常提交；
- 连续提交；
- 不同 Session；
- 重启后仍能读取。

---

### 3.1.3 — Claim / Lease Consumer

实现：

- Session 内 FIFO Claim；
- Lease；
- Lease Renew；
- Release；
- Lease Expiry；
- 崩溃后重新 Claim。

不得实现新的分布式 Scheduler。

---

### 3.1.4 — Atomic Consumption

实现事务：

```text
Execution Metadata
+
Execution Created Event
+
Inbox CONSUMED
```

加入：

```text
sourceInboxItemId
```

重点测试：

- 正常消费；
- PREPARED 前崩溃；
- PREPARED 后 / COMMITTED 前崩溃；
- COMMITTED 后崩溃；
- 重复 Claim；
- 重复 Consume；
- Journal Roll Forward；
- 同一 sourceInboxItemId 不会产生两个 Execution。

---

### 3.1.5 — Scheduler Integration + Restart

验证：

```text
E1 RUNNING
F2
F3

→ E1
→ E2(F2)
→ E3(F3)
```

并验证不同 Session 并发。

重启后：

- PENDING 可继续处理；
- Lease 过期后可重新 Claim；
- CONSUMED 不重复消费；
- 已创建 Execution 不重复创建。

---

### 3.1.6 — Regression + Documentation

执行：

- typecheck；
- build；
- unit test；
- integration test；
- fault injection test。

更新：

```text
src/agent/README.md
src/agent/changes.md

src/agent/inbox/README.md
src/agent/inbox/changes.md
```

如果修改 Persistence / Execution Metadata，同步更新对应模块 README 和 changes。

只有出现项目级或跨模块设计决策变化时，才更新：

```text
docs/changes.md
```

---

## 18. 核心验收场景

### 场景 A：运行时连续提交 Follow-up

```text
E1 RUNNING

User → F1
User → F2

E1 COMPLETE
E2(F1)
E3(F2)
```

必须保持：

```text
E1 → E2 → E3
```

### 场景 B：不同 Session

```text
Session A → Follow-up A
Session B → Follow-up B
```

两边独立并发推进。

### 场景 C：Consumer 崩溃

```text
CLAIMED
→ crash
→ lease expires
→ reclaim
→ exactly one Execution
```

### 场景 D：事务崩溃窗口

模拟：

```text
PREPARED 前
PREPARED 后 / COMMITTED 前
COMMITTED 后
```

不得出现：

```text
一个 Follow-up → 两个 Execution
```

也不得出现：

```text
Inbox CONSUMED
但 Execution 永远不存在
```

### 场景 E：Context 顺序

```text
E1 成功更新 Session Context
F2 在 E1 运行时提交
E2 后续开始
```

E2 应使用 E1 成功后的最新 Session Context。

---

## 19. Definition of Done

Phase 3.1 完成必须满足：

- [ ] Inbox 使用 append-only 事实记录。
- [ ] Follow-up 可以在当前 Execution 运行期间提交。
- [ ] 同一 Session Follow-up 严格 FIFO。
- [ ] 不同 Session 可以并发推进。
- [ ] Claim / Lease / Renew / Release 正常。
- [ ] Follow-up 消费与 Execution 创建原子提交。
- [ ] ExecutionId 在 PREPARED 阶段固化。
- [ ] `sourceInboxItemId` 提供可靠幂等。
- [ ] 重启后 Inbox Projection 正确恢复。
- [ ] Consumer 崩溃后不会丢失或重复创建 Execution。
- [ ] Execution 开始时使用最新 Session Projection 组装 Context。
- [ ] 不重复实现已有 Session Scheduler。
- [ ] 不提前实现 Phase 3.2 队列查询/取消增强。
- [ ] 不提前实现 Phase 3.3 Steer。
- [ ] typecheck / build / test / 故障注入测试通过。
- [ ] 相关模块 README / changes 与实现一致。

---

## 20. 本阶段非目标

Phase 3.1 明确不包含：

- 队列位置查询；
- 队列取消增强；
- Steer；
- Execution Recovery；
- Approval / HITL 完善；
- Session Tree；
- HTTP API / SSE；
- 分布式 Inbox；
- 分布式 Scheduler；
- 任务优先级；
- 抢占式调度。

若开发过程中发现上述能力确实必须提前实现，应先说明原计划阶段、提前开发的必要性、影响和替代方案，经确认后才能调整阶段范围。
