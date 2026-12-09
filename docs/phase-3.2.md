# Easy Agent Phase 3.2 — 队列查询与取消技术设计方案

> 设计版本：V1.1（2026-12-03，基于上一版 3.2 设计复核修订）
> 阶段定位：在已完成的 Phase 3.1 Inbox / Follow-up、现有 Session FIFO Scheduler、Execution Cancel 和 Phase 2.4 Persistence 之上，补齐**队列可观测性与统一取消控制**。
> 实现状态：2026-12-08 已按 3.2.0～3.2.7 完成；验收命令与结果以本次交付报告及模块变更记录为准。

## 1. 本轮复核结论与修订点

上一版整体方向成立：不增加第三套 Queue，复用已有 Scheduler / ExecutionEngine，为 Inbox 增加独立的取消终态。但以下细节存在潜在一致性问题，**本版已修正**：

| 问题                   | 上一版的风险                                                                          | 本版处理原则                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cancel vs Consume 并发 | “Consumer 在 PREPARED 前重新检查”若与 PREPARED 不是同一串行化边界，会出现 TOCTOU 竞争 | **校验 + PREPARED 竞争裁决**必须在同一个 Session 串行化/事务决定边界完成；不能先读状态再无保护地 Prepare                                           |
| PREPARED 先于 Cancel   | “自动转为 Execution Cancel”可能在事务尚未提交、或进程崩溃后丢失取消请求               | **先完成或核实 Journal Roll Forward**；只有对 Execution 的取消真正被既有机制接受后才返回成功；无法及时核实则返回可重试的过渡结果，**不伪称已接受** |
| Queue View 跨来源查询  | Inbox / Scheduler / Execution 分别读取可能造成同一输入重复展示或遗漏过渡状态          | 按 `sourceInboxItemId` 合并去重，暴露真实状态；若无法取一致快照，明确弱一致性及重试规则，不虚构全局原子快照                                        |
| 队列位置               | 跨 Inbox 与 Execution 的统一 `position` 不一定有单一权威顺序                          | 先提供**各权威队列内部的真实顺序**；只有可证实的统一序号存在时才提供全局 position                                                                  |
| CLI `/cancel <id>`     | Inbox Item ID 和 Execution ID 的目标类型可能歧义                                      | Application Service 保留**显式类型的两个取消操作**；CLI 优先使用 `/cancel inbox <id>`、`/cancel execution <id>`，或复用已有无歧义命令              |
| 持久化取消与重启       | 取消请求被接收，但内存状态先更新或落盘尚未完成，就宣称成功                            | 对于同步终态取消，以**持久化提交完成**为成功边界；对于 RUNNING 仅返回取消**请求已接受**，不等于终态                                                |

新增 `CANCELLED` 属于本阶段对 3.1 Inbox 生命周期的必要扩展，并非提前实现未来功能；必须记录在模块 `changes.md`。

## 2. 当前可复用基线与阶段边界

根据已报告完成情况，现有体系包含：

- Phase 1：Session 内 Execution FIFO 串行、跨 Session 并发、排队中与运行中 Execution 的基础取消。
- Phase 2.2：Workspace、工具执行安全、Approval 基础能力。
- Phase 2.4：Event Log、Journal、事务 Roll Forward、Session Write Coordinator、Projection。
- Phase 3.1：Inbox append-only 日志、`PENDING / CLAIMED / CONSUMED`、Claim/Lease、Follow-up 原子消费及 `sourceInboxItemId` 幂等。

**必须以仓库真实代码和最新模块文档为准**。若已有等价接口或命名，不重复定义；若基线与下述设计存在重大冲突，在实现前报告并征求确认。

### 2.1 本阶段交付

1. Session 队列查询：Running Execution、Queued Executions、Pending / Claimed Follow-ups，以及各自有据可查的顺序与关联。
2. Inbox `CANCELLED` 终态与持久化事件，取消尚未消费的 Follow-up。
3. Cancel / Consume 并发裁决，避免“取消成功但创建了 Execution”或“消费成功但不存在 Execution”。
4. 已消费 Follow-up 的取消转发到它关联的 Execution。
5. 复用已有 Queued / Running Execution 的取消能力，提供统一 Application Service 接口。
6. CLI 查询与取消入口（在不重复现有命令的前提下）。
7. 重启与竞争故障注入测试、完整文档更新。

### 2.2 非目标

- Phase 3.3 Steer、Phase 3.4 Execution Recovery、Phase 3.5 Approval / HITL、Phase 3.6 Session Tree。
- 原 Phase 2.3 暂缓的 HTTP API / SSE，以及 Web UI。
- 新的 Task Entity / 全局持久化 Queue、抢占式调度、任务优先级、定时任务、分布式 Scheduler。
- 改写 Phase 3.1 原子消费协议、重做 Phase 2.4 Journal 或 ExecutionEngine。

**阶段约束**：如果发现必须提前开发上述能力，先说明原计划阶段、必要性、替代方案和影响，得到用户确认后再更改范围。

## 3. 架构与数据权威来源

```mermaid
flowchart TB
    CLI[CLI] --> APP[AgentApplicationService]
    APP --> Q[Session Queue Query / Read Model]
    Q --> IP[Inbox Projection]
    Q --> SS[Existing Scheduler Snapshot]
    Q --> EP[Execution Projection]
    APP --> IC[Inbox Cancel Service]
    APP --> EC[Existing Execution Cancel]
    IC --> SWC[Session Write Coordinator / Journal]
    SWC --> IP
    IC -->|CONSUMED 后按 sourceInboxItemId 定位| EC
    SS --> ENG[Existing ExecutionEngine]
    EC --> ENG
```

**数据来源的权威性**：

- Inbox Item 的状态、追加顺序、Lease、消费结果：**Inbox Projection / 持久化事实**。
- Execution 的真实排队顺序：**已有 Scheduler**。
- Execution 的运行与终态：**Execution 状态 / 持久化 Projection**。
- Inbox 与 Execution 关联：**Execution Metadata 的 `sourceInboxItemId`**。

Queue View 仅为**查询组合模型**，不维护独立的可写状态，也不替代任何已有队列。

## 4. Session Queue View

建议经 Application Service 暴露查询能力；具体名称沿用现有代码风格，例如 `getSessionQueue(sessionId)`。

```text
SessionQueueView
  sessionId
  runningExecution?       // 0 或 1
  queuedExecutions[]      // 采用 Scheduler 真实 FIFO 顺序
  pendingFollowUps[]      // 采用 Inbox 真实追加顺序
  claimedFollowUps[]      // 显示 Claim / Lease 状态
  transitioningItems[]?   // 仅在现有数据能证明“已消费但尚待调度”时返回
  snapshotVersion?        // 仅复用已有可靠版本；否则不提供
```

最小字段：`inboxItemId`/`executionId`、当前状态、Session、必要的提交或开始时间、`sourceInboxItemId`（存在时）。不要为展示字段引入新的领域模型。

### 4.1 合并与去重

- `CONSUMED` Follow-up 不应再以 `PENDING/CLAIMED` 任务重复展示；它应通过关联 Execution 呈现。
- 对已经持久化创建但尚未出现在内存 Scheduler 的 Execution，不得错误称为仍待消费的 Follow-up；可以利用已有 Projection 标明过渡状态，或给出可核验的弱一致性结果。
- 不要求跨多个存储/内存状态做全局锁快照。若现有版本号可以一致读取则采用；否则允许查询过程中状态变化，但不能伪造“强一致”保证。
- 不仅凭 `createdAt` 推断 Scheduler 顺序；不能证明统一跨层排队位置时，**不返回全局 `position`**。每个列表的排列顺序仍需真实可靠。
- 查询只读，不通过查询触发 Claim、Consume、Scheduler 出队或状态改变。

### 4.2 查询状态与运行中审批

如果已有 Approval 使 Execution 保持 RUNNING/等待状态，则显示已有执行状态及可用的附加信息；**本阶段不新增 Approval 状态机**。

## 5. Inbox 生命周期扩展

3.1 已有业务状态：`PENDING / CLAIMED / CONSUMED`。

3.2 新增业务状态和 append-only 记录：**`CANCELLED`**，作为与 `CONSUMED` 并列的终态。

```mermaid
stateDiagram-v2
    [*] --> PENDING: CREATED
    PENDING --> CLAIMED: CLAIMED
    CLAIMED --> CLAIMED: LEASE_RENEWED
    CLAIMED --> PENDING: RELEASED / lease expiry 视图
    PENDING --> CANCELLED: CANCELLED
    CLAIMED --> CANCELLED: CANCELLED
    CLAIMED --> CONSUMED: 消费事务 COMMITTED
    CANCELLED --> [*]
    CONSUMED --> [*]
```

- `CANCELLED` = 该输入**在生成 Execution 前被取消**，不得生成 Execution。
- `CONSUMED` = 该输入**已被转换成 Execution**，不能因为之后取消 Execution 而改写为 `CANCELLED`。
- 过期 Lease 允许重新 Claim，但不得覆盖已提交的 `CANCELLED`。
- CANCELLED 之后的 `CLAIMED / LEASE_RENEWED / RELEASED / CONSUMED` 必须拒绝或按现有幂等规范处理，不能让 Item 复活。
- 新日志版本必须兼容 3.1 旧记录的 Replay；旧记录没有 `CANCELLED` 时按原语义重建。

取消记录建议字段：`inboxItemId`、实际取消时间、`reason?`，依赖现有 record envelope 填充 session / actor / sequence，不另立重复 schema。

## 6. 取消接口与结果语义

### 6.1 Application Service

逻辑能力：

```text
getSessionQueue(sessionId)
cancelInboxItem(sessionId, inboxItemId)
cancelExecution(sessionId, executionId)    // 复用或包装现有操作
```

名称和结果类型最终遵循当前项目的接口习惯。调用方必须验证目标属于指定 Session，避免跨 Session 错误取消。

### 6.2 结果至少能区分

| 逻辑结果              | 含义                                                                               |
| --------------------- | ---------------------------------------------------------------------------------- |
| `CANCELLED`           | 已持久化取消终态（如 PENDING / CLAIMED Inbox 或已确认取消的排队 Execution）        |
| `CANCELLED_IN_MEMORY` | Execution 已从内存调度最终移除但从未持久化；当前 Session 内重复请求保持幂等        |
| `CANCEL_REQUESTED`    | RUNNING Execution 接受了协作式取消请求，**尚未保证终态完成**                       |
| `ALREADY_CANCELLED`   | 目标此前已取消；重复取消的幂等结果                                                 |
| `ALREADY_TERMINAL`    | 目标已完成/失败等，不应改写历史                                                    |
| `NOT_FOUND`           | 目标不存在或不属于该 Session                                                       |
| `TRANSITIONING_RETRY` | 消费事务处于不可立即裁决的 PREPARED/提交过渡期；**此次取消未获确认，不得当作成功** |

如果现有返回契约已有等价表示，应复用，避免硬性新增这些枚举名称。

### 6.3 按 Inbox 状态取消

| Inbox 状态                 | 行为                                                                | 不变量                        |
| -------------------------- | ------------------------------------------------------------------- | ----------------------------- |
| `PENDING`                  | 在 Session 串行化持久化路径中写入 `CANCELLED`                       | 不会生成 Execution            |
| `CLAIMED`（含 Lease 过期） | 取消与 Consume 的 PREPARED 争抢同一个决定边界；赢者提交 `CANCELLED` | 过期/旧 Consumer 不能覆盖终态 |
| `CONSUMED`                 | 通过 `sourceInboxItemId` 找到关联 Execution，调用已有取消路径       | Inbox **继续 CONSUMED**       |
| `CANCELLED`                | 返回幂等 `ALREADY_CANCELLED`                                        | 不修改历史                    |

已消费但 Execution 已完成的情况，应返回 `ALREADY_TERMINAL`（或既有等价结果），**不能再将 Inbox 改成 CANCELLED**。

### 6.4 按 Execution 状态取消

- Queued Execution：使用已有 Scheduler Cancel，确保排队项移除/被跳过，持久化取消终态后才确认成功；同一目标的并发取消共享唯一终态提交与结果，不影响其他等待任务顺序。
- Running Execution：使用已有 ExecutionEngine 取消控制。请求已接受与 Execution 最终进入 `CANCELLED` 是两个不同事实；按照现有事件/状态确认，不虚构同步完成。
- 已终止 Execution：重复 Cancel 按既有幂等规则返回，不重新运行或修改历史。
- 取消当前 Session 的任务，不能影响其他 Session；同一 Session 活动 Execution 仍至多一个。

## 7. 最关键：Cancel vs Consume 竞争和崩溃窗口

### 7.1 线性化边界

**必须先检查当前代码是否真的保证下列顺序**：

- Inbox `CANCELLED` 持久化提交；
- Follow-up 消费事务进入**已持久化的 PREPARED 决定状态**。

这两种竞争必须通过 Phase 2.4 / 3.1 已有的 **Session Write Coordinator + Journal / Transaction Gate** 达到同一 Session 的确定先后关系。**消费前的状态校验与写 PREPARED 之间不能存在未保护窗口**。

不要仅在函数开始时调用 `if (status !== CANCELLED)` 后，再异步写入 PREPARED；那样存在 TOCTOU 问题。

### 7.2 Cancel 先赢

1. Cancel 在可裁决边界确认 Item 尚未进入 Consume PREPARED。
2. 持久化写入 Inbox `CANCELLED`（commit 成功才返回 `CANCELLED`）。
3. Consumer 发现 Item 已取消，不能继续 PREPARED、不能新建 Execution。
4. 过期 Lease、后续 Claim、重启 Replay 都不得复活该 Item。

最终持久化事实：**`CANCELLED` 且不存在从该 Inbox Item 创建的 Execution**。

### 7.3 Consume PREPARED 先赢

1. 先存在**可核实的、持久化的** Consume PREPARED（其中已有固定 `executionId`）。
2. 按既有 Journal Roll Forward 规则完成/核实事务，得到 `CONSUMED + exactly one Execution`。
3. Cancel 不得再把 Inbox 改写成 `CANCELLED`，必须针对该 Execution 调用已有取消路径。
4. **只有 Execution Cancel 真正被接受或确认取消后，才返回对应成功结果**。
5. 若当前事务无法及时核实，可短暂等待已有事务协调完成；否则返回 `TRANSITIONING_RETRY`，明确此次请求尚未被接受，允许调用方重试。

**重要**：不能在 Consume PREPARED 后仅内存标记“稍后取消”，就向用户返回成功。若业务以后要求“返回成功后即使进程立刻崩溃也必须完成取消”，则需要额外的**持久化取消意图/事务衔接**；该需求并非 3.2 现有基线已确认的能力，编码发现缺口时先提交设计选择，而不自动开发新的持久化控制协议。

### 7.4 合法结局

在事务/恢复处理完成后，必须只能出现：

```text
A. Inbox CANCELLED + 无 Execution
B. Inbox CONSUMED + 唯一关联 Execution（可能 QUEUED/RUNNING/CANCELLED/终态）
```

禁止：

```text
Inbox CANCELLED + 有关联 Execution
Inbox CONSUMED + 永远不存在关联 Execution
同一 sourceInboxItemId 产生多个 Execution
取消返回“成功”，但取消决定没有任何可验证的生效事实
```

说明：消费事务处于短暂 PREPARED 过渡时，允许查询到**非最终态**，不能把未决状态误报为 A 或 B。

## 8. 崩溃、重启、兼容性

- `CANCELLED` 作为 append-only 事实，可在启动 Replay 后保持终态，不重新 Claim/Consume。
- 消费 PREPARED 的 Roll Forward 和关联 Execution 固化继续复用 2.4/3.1；不引入第二套恢复流程。
- Queued Execution 已提交的取消结果，重启后的持久化 Projection 不得把它重新视为可执行任务。
- Running Execution 崩溃后的继续/恢复属于 Phase 3.4；**本阶段不自动重跑**，保持既有 fail-closed 规则。
- 若目前 RUNNING 取消仅是内存信号，要如实标注它的持久化与重启限制，不得声明尚未实现的“取消跨重启自动执行”；必要时报告是否需要补齐本阶段最小持久化事实。
- 3.1 旧 Inbox 日志能回放；3.2 新记录不应破坏其他 Session 的读取。

## 9. CLI 交互

通过 `AgentApplicationService` 提供查询与取消，CLI 不直接操作 Store / Scheduler / Engine。

建议命令（如现有 CLI 语法不同，以兼容已有命令为先）：

```text
/queue
/cancel inbox <inboxItemId>
/cancel execution <executionId>
```

如果目前 CLI 已能通过全局唯一标识无歧义地区分两类对象，可以支持 `/cancel <id>`；否则**不应靠猜测 ID 格式**完成取消目标识别。

输出需清晰区分：同步取消成功、运行中取消请求已接受、已终止、未找到、过渡期需重试。

## 10. 开发步骤

### 3.2.0 — Baseline Audit（先做，无业务改动）

读取并核查：

- `AGENTS.md`、`docs/AGENT.md`、相关 Phase 3 文档；
- Agent、Inbox、Execution、Application、Persistence 模块的 `README.md` 与 `changes.md`；
- Inbox Record/Projection/Consumer、Claim/Lease、`sourceInboxItemId`；
- Session Write Coordinator、Journal PREPARED/COMMITTED/Roll Forward；
- Scheduler Snapshot/Queue、Execution State/Cancel、CLI 当前命令入口。

**必须产出核查结论**：现有可复用能力、需要增补的代码位置、Cancel vs PREPARED 的串行化点、已有 Cancel 接收/持久化语义、队列查询可读的数据来源。

**重大冲突处理**：如需调整已确认的 3.1 原子事务、2.4 Journal、公共执行状态机或提前开发 Phase 3.3+ 能力，先报告并停止相关实现，待用户确认。

### 3.2.1 — Inbox CANCELLED + Projection

- 复用当前 Inbox envelope 和持久化目录约定，新增 `CANCELLED` record 和终态。
- 补齐 Pending/Claimed Cancel、过期 Lease、终态拒绝及重复 Cancel。
- 保证旧日志 Replay 兼容，必要时添加记录校验/非法迁移测试。

### 3.2.2 — Cancel / Consume Race

- 复用 Session 写协调与 Journal，建立无 TOCTOU 的取消/消费 PREPARED 裁决。
- PREPARED 已形成时核实或完成既有事务，转入 Execution Cancel；未决返回未接受的可重试结果。
- 测试串行化先后、Prepared/Commit 窗口、重复消费和崩溃。

### 3.2.3 — Queue Read Model

- 组合 Inbox Projection、Scheduler 与 Execution Projection。
- 正确展示 Pending/Claimed、Queued/Running；按来源追踪、去重。
- 若无法保证统一全局顺序，不输出伪精确 `position`；验证只读、跨 Session 隔离与过渡态。

### 3.2.4 — Execution Cancel 复用和一致性

- 对接现有 Queued / Running Cancel；明确同步取消与请求已接受的区别。
- 验证取消终态持久化、Session FIFO 不变、下一任务继续运行。

### 3.2.5 — Application Service / CLI

- 暴露队列查询、取消 Inbox Item、取消 Execution 统一业务入口。
- CLI 查询与类型明确的 Cancel 命令；不扩建 HTTP API。

### 3.2.6 — Fault Injection / Regression

- 并发竞争、事务 PREPARED/COMMITTED 崩溃窗口、Replay、旧日志兼容、不同 Session 并发与隔离。
- 保持 Phase 3.1 Follow-up、Phase 2.4 Journal、Phase 2.2 Tool Safety 的回归。

### 3.2.7 — Documentation

- `src/agent/inbox/README.md` / `changes.md`：新增终态、取消行为、前后版本、原因及竞态约束。
- `src/agent/README.md` / `changes.md`：队列查询与控制入口。
- 涉及 Execution、Application、Persistence 的模块：更新各自 README/changes。
- 只有全局架构或跨模块重要决策才在 `docs/changes.md` 留摘要；更新 Phase 3 阶段任务状态。

## 11. 核心验收测试矩阵

| 场景                      | 必须验证的行为                                                                |
| ------------------------- | ----------------------------------------------------------------------------- |
| Queue Read                | E1 RUNNING、E2/E3 QUEUED、F4 PENDING、F5 CLAIMED 正确展示；顺序有依据，无重复 |
| Pending Cancel            | 持久化 `CANCELLED`，不能再创建 Execution                                      |
| Claimed Cancel            | Cancel 赢则无 Execution；Consumer PREPARED 赢则唯一 Execution 并转用既有取消  |
| TOCTOU 竞争               | 在 Consumer 检查状态之后、PREPARED 之前注入并发 Cancel，不得出现双赢          |
| PREPARED 未决             | 不返回虚假的取消成功；能等待事务结果或明确提示重试                            |
| Queued Execution Cancel   | 已取消 Execution 不再运行，队列其他任务顺序不变                               |
| Running Execution Cancel  | 明确区分 CANCEL_REQUESTED 与最终 CANCELLED，后续 Session 调度正常             |
| Consumed Follow-up Cancel | 通过 sourceInboxItemId 找到唯一 Execution；Inbox 仍 CONSUMED                  |
| Duplicate Cancel          | 已取消/已终止结果幂等且不修改历史                                             |
| Restart                   | CANCELLED Inbox 和已取消 Execution 不复活；3.1 旧日志兼容                     |
| Session Isolation         | 不同 Session 并行；不可跨 Session 误取消                                      |
| Read Consistency          | 并发 Claim/Consume/Cancel 时不出现双重计数，不假称全局位置或强一致            |
| Approval / Tool           | 现有 RUNNING/审批等待和 Tool Safety 不受影响；不实现新的 HITL                 |

## 12. Definition of Done

- [x] Queue View 读取 Inbox / Scheduler / Execution 的权威事实，不建立新 Queue。
- [x] 能查询同 Session Running Execution、Queued Executions、Pending/Claimed Follow-ups。
- [x] 查询正确保留各权威来源的顺序与 `sourceInboxItemId` 关联，过渡态可解释。
- [x] Inbox 新增 append-only `CANCELLED`，旧日志兼容，终态不可复活。
- [x] Pending / Claimed Follow-up 可安全取消，重复取消幂等。
- [x] 取消与 Consume PREPARED 在同一确定的串行化边界裁决，不存在 TOCTOU。
- [x] PREPARED 先赢时不丢取消请求、不谎报成功；可核实后转取消 Execution，否则给出明确可重试结果。
- [x] CONSUMED Follow-up 取消委托给其关联 Execution；Inbox 状态不被篡改。
- [x] Queued / Running Execution Cancel 复用现有调度与 Engine 控制。
- [x] 同一 Queued Execution 的并发取消只提交一个终态，并向所有请求返回同一裁决。
- [x] 已持久化 CANCELLED 重启后不再消费或执行。
- [x] CLI 通过 Application Service 查询、取消，目标类型无歧义。
- [x] 同一 Session 串行、不同 Session 并发，已有 Follow-up/Journal/Tool 测试无回归。
- [x] 类型检查、Lint、Build、相关 Unit/Integration/Fault-injection tests 通过；未执行的测试要如实说明。
- [x] 受影响模块 README/changes 更新，含修改原因、前后差异与验证；全局变更另记项目级日志。
- [x] 没有提前实现 Steer、Execution Recovery、HTTP API 或新的 Task/Queue 体系。

### 实际验收记录（2026-12-08）

- 环境：darwin arm64，Node.js v26.8.2，npm 11.19.1。
- `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build` 全部退出码 0。
- `tests/phase-3.2-queue-cancel.test.ts` 9/9 通过；全仓 `npm test` 484/484 通过，0 失败、0 跳过。
- 全仓测试中的本地 HTTP Fixture 需要监听 `127.0.0.1`；受限沙箱内相应 5 项因 `EPERM` 无法启动，允许本地回环监听后完整重跑并全部通过。

### 复核修复验收（2026-12-09）

- 修复 PENDING_PERSIST 被误报 durable cancel、同步提交 Queue View 空窗和非字符串 reason 泄漏 TypeError。
- `tests/phase-3.2-queue-cancel.test.ts` 12/12 通过，新增持久化门控覆盖同一排队 Execution 的并发取消只写一次终态；相关 CLI / Phase 2.4 定向回归此前合计 70/70 通过。
- `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build` 全部退出码 0；全仓 `npm test` 487/487 通过，0 失败、0 跳过。

## 13. 开发执行规则

1. **先检查真实代码再编码**：本文逻辑名称、CLI 命令与目录仅为设计目标，优先复用现有代码契约和命名。
2. **先完成 3.2.0 Baseline Audit**：将核查差异记录在开发报告中；若存在重大设计冲突先征求确认。
3. **逐步实施 3.2.1～3.2.7**：每步提交可验证改动与相应测试，不开展后续阶段。
4. **不扩大范围**：已规划到未来阶段的功能若被发现可能需要提前实现，必须先说明为什么、有什么替代方案，并取得用户同意。
5. **汇报真实结果**：报告代码修改、事务与竞争裁决、测试、模块文档、剩余风险和明确的非目标。
