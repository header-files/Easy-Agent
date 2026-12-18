# Easy Agent Phase 3.4 — Execution Recovery 技术设计方案

> 阶段目标：在 Phase 2.4 Persistence / Transaction Journal、Phase 3.1 Inbox / Follow-up、Phase 3.2 Queue / Cancel、Phase 3.3 Steer 的基础上，实现**显式、可审计、fail-closed 的 Execution Recovery**。
>
> 本阶段恢复的是**已有 Execution**，不创建新的替代 Execution；恢复必须基于已持久化事实，不改写历史，不盲目重放可能产生外部副作用的操作。
>
> 本阶段不提前实现 Phase 3.5 Approval / HITL 完善、Phase 3.6 Session Tree、HTTP API / SSE 或其他未来能力。

---

## 1. 背景与已有基础

当前 Easy Agent 已具备：

- Session → Execution → Turn → Step → Attempt 的执行模型；
- 同一 Session 串行、不同 Session 并发；
- Execution Cancel；
- Session Event Log；
- Transaction Journal；
- Session Write Coordinator；
- Projection / Replay；
- Workspace / Tool Safety；
- Follow-up / Inbox；
- Queue Query / Cancel；
- Steer 在 Step 边界接收；
- `steer/accepted` 与 Inbox `CONSUMED` 的可靠提交。

Phase 2.4 已经解决的是：

- 持久化事务自身的 Roll Forward；
- Event Log / Projection 重建；
- 冷启动识别没有终态的 Execution；
- 严格持久化和 fail-closed。

Phase 3.4 不重新实现这些基础设施。

本阶段解决的问题是：

> 当某个 Execution 因进程退出、崩溃或运行环境异常而中断时，系统如何根据已经持久化的事实判断“发生到了哪里”，哪些步骤可以安全继续，哪些步骤必须停止并等待人工处理，并在不重复副作用的前提下继续同一个 Execution。

---

## 2. 核心原则

### 2.1 Recovery 不是 Replay Everything

禁止：

```text
应用重启
→ 找到 RUNNING Execution
→ 从头重新运行 Agent Loop
```

也禁止：

```text
某个 Tool 没有结果
→ 默认认为失败
→ 自动再调用一次
```

外部操作可能已经成功，只是结果尚未来得及持久化。

### 2.2 基于事实恢复，不重写历史

Recovery 只能：

- Replay 已提交 Event；
- 分析已有 Execution / Turn / Step / Attempt；
- 追加新的恢复事实；
- 创建新的 Attempt；
- 在安全边界重新进入正常执行。

禁止：

- 修改旧 Event；
- 把旧 Attempt 从失败直接改成成功；
- 删除 UNKNOWN Attempt；
- 将推测结果写成已发生事实。

### 2.3 恢复同一个 Execution

恢复 `Execution E-001` 后仍然是 `Execution E-001`。

新的实际执行尝试通过：

```text
Step
 ├─ Attempt 1  UNKNOWN
 └─ Attempt 2  RUNNING
```

表达。

### 2.4 默认 fail-closed

只要无法证明某个操作可以安全继续：

```text
BLOCKED
```

而不是猜测后自动重试。

特别是：

- 文件写入；
- Terminal；
- MCP 写操作；
- 外部 API；
- 可能产生业务副作用的 Tool；
- Workspace 状态不安全；
- 审批状态不完整。

### 2.5 不自动恢复

应用启动时只检测中断 Execution，不自动续跑。

真正执行 Recovery 必须由用户显式触发，例如：

```text
recoverExecution(executionId)
```

具体 API 名称遵循仓库现有风格。

---

## 3. Recovery 与 Execution 的关系

每次显式恢复请求产生独立 `recoveryId`：

```text
Execution E1

Recovery R1 → BLOCKED
Recovery R2 → CANCELLED
Recovery R3 → COMPLETED
```

历史恢复尝试全部保留，不覆盖以前的 Recovery。

---

## 4. RecoveryState

沿用已经确认的 RecoveryState：

```text
CREATED
ANALYZING
PLANNING
EXECUTING
BLOCKED
COMPLETED
FAILED
CANCELLED
```

状态关系：

```text
CREATED
   │
   ▼
ANALYZING
   │
   ├──────────────► BLOCKED
   ├──────────────► FAILED
   ▼
PLANNING
   │
   ├──────────────► BLOCKED
   ├──────────────► FAILED
   ▼
EXECUTING
   │
   ├──────────────► BLOCKED
   ├──────────────► FAILED
   ├──────────────► CANCELLED
   ▼
COMPLETED
```

`BLOCKED / COMPLETED / FAILED / CANCELLED` 是单次 Recovery 的终态。

但 Recovery terminal 不一定代表 Execution terminal。

---

## 5. Execution 与 RecoveryState 的关系

Recovery 启动后，目标 Execution 进入或保持：

```text
RECOVERING
```

建议语义：

```text
Interrupted / recoverable Execution
        │
 explicit recover
        ▼
    RECOVERING
        │
        ├─ Recovery BLOCKED
        │       └─ Execution 保持 RECOVERING
        ├─ Recovery FAILED
        │       └─ Execution 保持 RECOVERING
        ├─ Recovery CANCELLED
        │       └─ Execution 保持 RECOVERING
        └─ Recovery COMPLETED
                │
                ▼
             RUNNING
```

`Recovery COMPLETED` 表示恢复分析和安全交接完成，正常 Agent Loop 可以继续运行，不表示 Execution 已完成。

如果当前仓库 Execution 状态名称不同，不为了 3.4 强制大规模重命名；Baseline Audit 中保持语义一致即可。

---

## 6. 两种 Cancel 必须区分

### 6.1 Cancel Recovery

取消单次 Recovery：

```text
Recovery R1 → CANCELLED
Execution E1 → 保持 RECOVERING
```

之后用户可以再次对 E1 发起新的 Recovery。

### 6.2 Cancel Execution

如果用户调用已有 Execution Cancel：

```text
Execution E1 → CANCELLED
active Recovery → CANCELLED
```

此时 E1 不可再次恢复。

因此 `cancel recovery` 与 `cancel execution` 是两个不同操作。

---

## 7. Recovery 启动条件

启动 `recoverExecution(executionId)` 前必须核查：

1. Execution 必须存在，否则 `NOT_FOUND`。
2. 已经是 `COMPLETED / FAILED / CANCELLED` 等终态时返回 `ALREADY_TERMINAL`，不创建 Recovery。
3. 同一 Execution 不能存在两个 Active Recovery；重复请求返回已有 recovery 或 `RECOVERY_ALREADY_ACTIVE`。
4. Session 当前不能有其他 Active Execution；Recovery 必须重新占用 Session 单活动 Execution 槽位。
5. 如果目标 Execution 后已经有其他 Execution 推进并提交 Session Context，则默认阻止旧 Execution Recovery，返回类似 `SESSION_HISTORY_ADVANCED`。

最后一项用于防止恢复旧 Execution 后改写已推进的 Session 历史。分支恢复留给 Phase 3.6 Session Tree。

---

## 8. Recovery 创建事务

显式 Recovery 请求必须先可靠持久化：

```text
Transaction
   ├── recovery/created
   ├── Execution → RECOVERING
   └── recovery metadata
          recoveryId
          executionId
          createdAt
```

事务 COMMITTED 后才启动 Recovery Analyzer。

---

## 9. Recovery Analyze

Recovery Analyzer 的输入只能来自已持久化事实：

- Execution Metadata；
- Turn / Step / Attempt Events；
- Model Request / Response Events；
- Tool Call / Tool Result；
- Cancel Events；
- Approval Events；
- Steer Accepted Events；
- Session Projection；
- Workspace 状态；
- Transaction Journal。

Analyzer 不使用崩溃前遗留的内存对象作为事实来源。

---

## 10. Transaction Journal 优先恢复

开始分析 Execution 之前必须先处理未完成的本地事务：

```text
Recovery
   │
   ▼
Transaction Journal Roll Forward
   │
   ▼
Recovery Analyze
```

存在 PREPARED 事务时，按照 Phase 2.4 已有规则补齐本地持久化。

禁止在 Journal 状态尚不确定时判断 Tool 是否需要重试。

---

## 11. Attempt 恢复分类

每个未完成 Attempt 建议被 Analyzer 分类为：

```text
COMMITTED_SUCCESS
COMMITTED_FAILURE
NOT_STARTED
RETRYABLE_UNKNOWN
UNSAFE_UNKNOWN
WAITING_EXTERNAL
```

这些可以是 Recovery 内部类型，不要求全部变成公共领域状态。

### 11.1 COMMITTED_SUCCESS

已有完整成功结果，直接复用结果，不重新调用。

### 11.2 COMMITTED_FAILURE

已有明确失败事实，继续遵循原 Loop 的失败策略。Recovery 不擅自把失败变成重试。

### 11.3 NOT_STARTED

Step 已创建但实际调用尚未启动，可从该 Step 正常继续。

### 11.4 Model Attempt 中断

如果 Model Request 已启动，但不存在完整 committed Model Response：

- 原 Attempt 保留，并投影为 `UNKNOWN`；
- 显式 Recovery 后可以创建新的 Attempt；
- 不覆盖旧 Attempt。

模型调用可能增加费用或产生不同输出，所以仍禁止冷启动自动重放。

---

## 12. Tool Attempt 恢复

### 12.1 Tool Result 已持久化

存在完整 Tool Result / Attempt Success 时，直接从结果继续，不重新执行 Tool。

### 12.2 Tool 明确未启动

可以正常开始新的 Attempt。

### 12.3 Read-only Tool，结果未知

只有系统能通过 Tool Metadata 明确证明该操作无外部副作用时，才允许创建新 Attempt。

如果现有 Metadata 无法可靠判断，默认 `UNSAFE_UNKNOWN`。

### 12.4 写操作 / Terminal / MCP / External Tool 结果未知

例如：

```text
write_file started
crash
no committed result
```

结果可能已经发生，因此：

```text
UNSAFE_UNKNOWN
→ Recovery BLOCKED
```

禁止自动重试。

Terminal 同理。

MCP Tool 没有明确幂等 / recovery-safe 契约时默认 `UNSAFE_UNKNOWN`。

---

## 13. Recovery Safety Metadata

不要为了 Phase 3.4 建立复杂权限系统。

先检查现有 Tool Registration / Workspace Access Metadata 是否已经可以可靠判断 `read / write / terminal`。

只有实际缺少必要信息时，才增加最小恢复安全元数据，例如概念上的：

```text
recoverySafety:
  RETRYABLE
  MANUAL
```

具体命名按现有 ToolSpec 风格确定。

默认必须是 `MANUAL / unsafe`，不能默认 retryable。

---

## 14. Workspace UNSAFE

如果 Workspace 为 `UNSAFE`，任何需要访问该 Workspace 的 Recovery 都必须：

```text
BLOCKED
```

Recovery 不得自动清除 UNSAFE。

如果当前实现已经持久化 UNSAFE，直接复用。

如果 Baseline Audit 发现跨重启仍会丢失 UNSAFE，并且这会破坏 Recovery 安全性，则可以把“持久化既有 UNSAFE 状态”作为 3.4 的必要补齐，但不能扩展成新的 Sandbox 系统。

---

## 15. Approval 场景

Phase 3.5 才负责 Approval / HITL 完善。

因此如果中断点处于：

```text
Step waiting approval
```

默认：

```text
Recovery BLOCKED
reason = APPROVAL_RECOVERY_REQUIRED
```

不要在 3.4 提前实现完整审批恢复流程。

如果已有审批结果能够通过现有持久化事实被确定，则可以复用；任何不确定状态都必须 BLOCKED。

---

## 16. Steer 与 Recovery

Phase 3.3 已经保证 `steer/accepted + Inbox CONSUMED` 可靠提交。

如果 `steer/accepted` 已存在，但崩溃发生在下一次模型请求前：

- Context Replay 必须让该 Steer exactly-once 对后续模型可见；
- 不能重新消费 Inbox；
- 不能再次写 `steer/accepted`；
- 不能丢失已接受 Steer。

未被 accepted 的 Steer 仍由 Inbox / Phase 3.3 机制处理。

---

## 17. Follow-up 与 Recovery

Follow-up 已通过 `sourceInboxItemId` 转换为 Execution。

Recovery 同一个 Execution 时：

- `sourceInboxItemId` 保持不变；
- 不重新消费 Inbox；
- 不创建第二个 Execution。

---

## 18. Cancel 与 Recovery

Recovery Analyze 首先检查已提交 Cancel Facts。

如果崩溃前已经持久化 Cancel Request：

- 不恢复正常执行；
- 按已有 Execution Cancel 语义收敛取消路径。

Cancel 优先于 Recovery Resume。

---

## 19. Context Replay

Recovery 必须从持久化事实重新构建 Execution Context，包括：

- 已提交 Session Context；
- 当前 Execution 用户输入；
- 已提交 Model Response；
- Tool Result；
- 已接受 Steer；
- 已完成 Step；
- 已知失败；
- 新旧 Attempt。

以下内容不能作为可靠事实：

- 未持久化 token delta；
- 未提交 Tool Result；
- 内存临时 Message。

---

## 20. Recovery Plan

Analyzer 完成后产生 Recovery Plan，例如：

```text
RecoveryPlan

executionId
recoveryId
resumePoint
actions[]
blockedReason?
```

示例 Actions：

```text
reuse committed tool result
mark old model attempt UNKNOWN
create new model attempt
rebuild context
resume loop
```

如果存在任何 `UNSAFE_UNKNOWN`，整个恢复应 BLOCKED，不能继续执行其他可能改变状态的动作。

---

## 21. 恢复进入正常 Loop

当 Recovery Plan 确认安全：

```text
Recovery EXECUTING
        │
        ▼
restore projection/context
        │
        ▼
create required new Attempt
        │
        ▼
reconnect ExecutionEngine / AgentLoop
        │
        ▼
Recovery COMPLETED
        │
        ▼
Execution RUNNING
```

禁止创建第二套 Recovery Loop 来复制 Agent Loop。

Recovery 只负责：核实 → 规划 → 恢复执行边界 → 交回正常执行机制。

---

## 22. Session 串行语义

Recovery 仍遵守：

```text
同一 Session 最多一个 Active Execution
```

如果 Session 当前已有 E2 RUNNING，则 `recover E1` 返回冲突，不能抢占 E2。

不同 Session 的 Recovery 可以并发。

---

## 23. 防止历史分叉

例如：

```text
E1 interrupted
E2 completed
recover E1
```

默认返回：

```text
BLOCKED
reason = SESSION_HISTORY_ADVANCED
```

不能恢复 E1 后改写 E2 已经基于的 Session 历史。

分支恢复留给 Phase 3.6 Session Tree。

---

## 24. Recovery API

Application Service 建议提供概念能力：

```text
recoverExecution(sessionId, executionId)
getRecovery(recoveryId)
cancelRecovery(recoveryId)
```

具体名称根据现有 API 风格决定。

CLI 可提供等价入口，例如 `/recover`、`/recovery`，具体语法遵循现有 CLI 设计。

CLI 不能直接访问 Persistence 或 RecoveryStore。

---

## 25. Recovery Persistence

Recovery 本身必须 append-only 持久化。

建议事实：

```text
recovery/created
recovery/analyzing
recovery/planned
recovery/executing
recovery/blocked
recovery/completed
recovery/failed
recovery/cancelled
```

具体 Event Vocabulary 与当前项目保持一致。

不要建立与现有 Event Log 平行的第二套不可回放历史。

---

## 26. 幂等要求

### 26.1 重复 Recovery Request

同一个 Execution 已存在 Active Recovery 时，不创建第二个。

### 26.2 Recovery 自身崩溃

重启后：

- 已提交的 Recovery Facts 可以 Replay；
- 不重复写同一个恢复动作；
- 外部副作用未知仍然 BLOCKED；
- 不自动继续执行，需要用户显式再次发起/继续恢复。

### 26.3 新 Attempt

新 Attempt ID 在对应事务 PREPARED 阶段固化，不能因崩溃产生多个同时执行的 Attempt。

---

## 27. Baseline Audit 必查项

Phase 3.4.0 必须检查当前实际仓库：

- Execution 状态模型；
- Turn / Step / Attempt 是否已经全部实体化；
- Attempt `UNKNOWN` 是否存在；
- 冷启动 Interrupted Execution 如何表示；
- Transaction Journal Roll Forward；
- Event Log / Projection；
- ExecutionEngine 如何重新挂载已有 Execution；
- AgentLoop 是否支持从重建 Context 继续；
- ToolSpec / ToolRegistration 当前安全元数据；
- Workspace UNSAFE 是否已经持久化；
- Approval 当前持久化程度；
- Cancel Facts；
- Phase 3.3 Steer accepted / Context Replay；
- Session Scheduler active slot；
- Session Context commit 规则。

如果现有实现与本文命名不同，优先适配现有模型，不要为了匹配文档批量重构。

---

## 28. 开发拆分

### 3.4.0 — Baseline Audit

只核查，不先重构。输出可复用能力、Recovery 缺口、设计冲突和受影响模块。

### 3.4.1 — Recovery Model / Projection

实现 Recovery record、RecoveryState、Recovery Events、Recovery Projection 和 Active Recovery 唯一约束。

### 3.4.2 — Recovery Eligibility / Analyzer

实现：

- Execution 是否可恢复；
- Session History Conflict；
- Cancel precedence；
- Journal 先 Roll Forward；
- Attempt 分类；
- Workspace / Approval / Tool Safety 判断。

Analyzer 必须是 `read facts → decision`，不能执行真实 Tool。

### 3.4.3 — Recovery Planner

产生 Recovery Plan，覆盖：

- resume from committed result；
- resume from not-started step；
- retry model attempt；
- retry explicitly recovery-safe tool；
- block unsafe tool；
- block approval；
- block Workspace UNSAFE。

### 3.4.4 — Recovery Executor / Engine Integration

实现：

- Execution → RECOVERING；
- Context Replay；
- 新 Attempt；
- 重新接入 ExecutionEngine / AgentLoop；
- Recovery COMPLETED → Execution RUNNING。

禁止复制 Agent Loop。

### 3.4.5 — Cancel / Steer / Inbox Integration

验证：

- cancelRecovery；
- cancelExecution during Recovery；
- accepted Steer exactly-once replay；
- unaccepted Steer 不被 Recovery 私自消费；
- Follow-up 不重复消费；
- `sourceInboxItemId` 保持一致。

### 3.4.6 — Application / CLI

通过 Application Service 暴露 Recovery 的 start / query / cancel recovery。

### 3.4.7 — Fault Injection / Regression / Docs

覆盖主要崩溃窗口、UNKNOWN Tool/Model、Journal PREPARED、Workspace UNSAFE、Session History Advanced、duplicate recover、cancel、Steer Replay，以及 Phase 3.1 / 3.2 / 3.3 回归。

---

## 29. 核心验收场景

### 场景 A — 两个 Step 之间中断

```text
Step 1 COMPLETED
crash
Step 2 NOT_STARTED
```

显式 Recovery 后从 Step 2 继续。

### 场景 B — Model Request 中断

```text
Model Attempt 1 RUNNING
crash
no committed response
```

恢复：

```text
Attempt 1 → UNKNOWN
Attempt 2 → new model call
```

### 场景 C — Tool Result 已提交

复用已有结果，不能重新执行 Tool。

### 场景 D — 写 Tool 结果未知

`write_file` 已启动、没有 committed result → `BLOCKED`。

### 场景 E — Terminal 结果未知

默认 `BLOCKED`。

### 场景 F — Workspace UNSAFE

Recovery `BLOCKED`，不能自动清除 UNSAFE。

### 场景 G — Accepted Steer

`steer/accepted` 已 committed、下一次 model call 前 crash → 恢复后 Steer exactly-once 可见。

### 场景 H — Cancel Before Crash

Cancel Request 已 committed → 不恢复正常执行，优先取消路径。

### 场景 I — Cancel Recovery

```text
E1 RECOVERING
R1 EXECUTING
cancelRecovery(R1)
```

结果：`R1 CANCELLED`，`E1 RECOVERING`。

### 场景 J — Cancel Execution During Recovery

结果：`E1 CANCELLED`，`R1 CANCELLED`，E1 不可再次恢复。

### 场景 K — Session History Advanced

```text
E1 interrupted
E2 completed
recover E1
```

结果：`BLOCKED / SESSION_HISTORY_ADVANCED`。

---

## 30. Definition of Done

2026-12-15 对照[核查与复验记录](phase-3.4-acceptance.md)更新。

- [x] Recovery 基于 Event Log / Projection / Journal，而不是崩溃前内存。
- [x] Recovery 使用原 `executionId`。
- [x] 每次 Recovery 有独立 `recoveryId` 和历史。
- [x] RecoveryState 可持久化和 Replay。
- [x] 冷启动不自动恢复 Execution。
- [x] Journal PREPARED 在 Recovery Analyze 前先 Roll Forward。
- [x] 已提交 Tool Result 不会被重新执行。
- [x] 未知副作用 Tool 默认 BLOCKED。
- [x] Model UNKNOWN 可在显式 Recovery 下创建新 Attempt。
- [x] 新 Attempt 不覆盖旧 Attempt。
- [x] Workspace UNSAFE 阻断相关 Recovery。
- [x] Approval 不确定场景不提前实现 3.5，而是 BLOCKED。
- [x] accepted Steer exactly-once 重建到 Context。
- [x] Follow-up 不会因 Recovery 重复消费。
- [x] Cancel Recovery 与 Cancel Execution 完全区分。
- [x] Recovery Cancel 后 Execution 保持 RECOVERING。
- [x] Session 单活动 Execution 规则不被破坏。
- [x] Session 历史已前进时旧 Execution 不直接恢复。
- [x] Recovery 最终交回现有 ExecutionEngine / AgentLoop，不建立第二套 Loop。
- [x] duplicate recover 幂等。
- [x] fault injection 覆盖主要崩溃窗口。
- [x] typecheck / lint / build / tests 全部通过。
- [x] 受影响模块 README.md / changes.md 与实现一致。
- [x] 未提前开发 Phase 3.5 Approval / HITL。

---

## 31. 本阶段非目标

Phase 3.4 不实现：

- 自动冷启动续跑；
- 通用 Tool 副作用补偿；
- 外部系统事务回滚；
- 自动判断任意 MCP Tool 是否幂等；
- 完整 Approval / HITL 恢复；
- Session Tree；
- 历史 Session 分支合并；
- HTTP API / SSE；
- 分布式 Recovery Coordinator；
- 多 Agent Recovery。

如果开发过程中发现未来能力必须提前实现，必须先说明原计划阶段、阻塞原因、不提前开发的替代方案和提前开发影响，得到明确确认后才能调整范围。

---

## 32. 文档要求

至少更新：

```text
src/execution/README.md
src/execution/changes.md
```

如新建 Recovery 子模块：

```text
src/execution/recovery/README.md
src/execution/recovery/changes.md
```

如果实际修改 Persistence、Tool / Workspace 或 Application / CLI，也同步更新对应模块 README.md / changes.md。

只有跨模块公共契约或整体架构发生实质调整时才更新 `docs/changes.md`，不要把所有局部修改重复记录到项目级 changes。
