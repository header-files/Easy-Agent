# Easy Agent Phase 3.3 — Steer 运行中控制技术设计方案

> **版本**：V1.0 · 2026-12-03  
> **状态**：2026-12-09 已完成工作基线  
> **仓库建议路径**：`docs/phase-3/phase-3.3-steer.md`  
> **核心目标**：允许用户向指定正在运行的 Execution 提交 Steer；只在 Step 边界可靠接收，事务提交后才进入 Agent Loop 的后续上下文，不中断正在进行的 LLM / Tool 操作。

---

## 1. 开发基线与边界

### 1.1 已有能力

- Phase 1：Session / Execution、同 Session FIFO 串行、不同 Session 并发；Execution Engine 和 Loop 分离。
- Phase 2.2：工具执行安全、Workspace 和基础 Approval。
- Phase 2.4：Event Log、Transaction Journal、Session Write Coordinator、Projection、事务 Roll Forward。
- Phase 3.1：持久化 Inbox、Follow-up、Claim/Lease、输入消费与 Execution 创建原子事务、`sourceInboxItemId` 幂等。
- Phase 3.2：Inbox `CANCELLED` 终态、队列查询、Inbox/Execution 取消、Cancel 与 Consume PREPARED 的竞争裁决。

### 1.2 本阶段交付

1. `STEER` 类型输入及指定 `targetExecutionId` 的提交入口。
2. `user/control` 用户控制输入事实持久化。
3. 在指定 Execution 的 Step 边界领取/接受 Steer。
4. 原子提交 `steer/accepted` Execution Event + Inbox `CONSUMED`。
5. 提交后才将接受的 Steer 提供给 Loop，进入**后续**模型上下文。
6. 与 3.2 Inbox 取消、目标执行取消/终态、查询视图衔接。
7. 目标 Execution 已终止时按此前设计方向**可靠转为 Follow-up**，由既有机制随后创建新的 Execution，禁止注入已结束的 Execution。
8. 重放、幂等、崩溃窗口、并发竞态的测试和模块文档更新。

### 1.3 明确非目标

- 不抢占/强制中断当前 LLM 请求、Tool 调用、Approval 等运行中的 Step。
- 不在 Steer 中创建新的“运行中 Execution”；它是对**已有 Execution**的控制输入。
- 不提前开发 Phase 3.4 的 Execution Resume/Recovery；Phase 3.3 只保证持久化接受事实可重建，不能宣称重启后继续未完成模型调用。
- 不重做 Phase 3.1 Inbox / Follow-up、3.2 Cancel、现有 Scheduler、Event Log 和事务系统。
- 不开发 HTTP API/SSE（原 2.3 暂缓）、多 Agent、任务优先级、计划调度、跨进程分布式消息队列。

## 2. 设计结论与关键风险

| 风险/争议                              | 设计决策                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 用户已发送，但控制还未被执行接收       | `user/control` 仅记录发送；**只有** `steer/accepted` COMMITTED 后才能进入 Loop 上下文                              |
| Inbox 消费后才写 Event                 | **禁止**。`steer/accepted` + Inbox `CONSUMED` 必须为同一原子事务                                                   |
| Step 执行中立刻注入                    | **禁止**。在下一个有效 Step 边界接收，不中断运行中的请求/工具                                                      |
| 与 3.2 的 Inbox `CANCELLED` 竞争       | 与 `Cancel vs Consume PREPARED` 使用同一个 Session 串行化/事务决定边界，不能在校验和 PREPARED 之间留下 TOCTOU 窗口 |
| Follow-up 已消费的取消自动转 Execution | **仅适用于 FOLLOW_UP**；Steer 被接受后不得因取消原 Inbox Item 而取消目标 Execution                                 |
| 目标 Execution 已终止                  | 不再 `steer/accepted`；按本方案原子地转成新的 Follow-up，之后按原 Session FIFO 创建新 Execution                    |
| `steer/accepted` COMMITTED 后进程崩溃  | 保留已接受事实，可 Replay、幂等重建；**本阶段不保证原 Execution 自动恢复执行**                                     |
| Execution 恰好完成与 Steer 接受竞争    | 两者须在同 Session/Execution 的终态与接受串行化边界判定；终态之后禁止接受                                          |

**重要兼容性调整**：3.1/3.2 中 `FOLLOW_UP` 的 `CONSUMED` 表示转换成 Execution；3.3 扩展到 `STEER` 后，它表示输入已被可靠处理，其结果可能是被目标 Execution 接受，也可能是转为新的 `FOLLOW_UP`。具体结果以 `steer/accepted` 或 `steer/rerouted` 事实为准；不得仅依据 `CONSUMED` 推断 `sourceInboxItemId → Execution` 一定存在。需要同步修正文档、Projection 和取消分支。

## 3. 组件职责与调用关系

```mermaid
flowchart TD
    U[User: steer] --> A[AgentApplicationService]
    A --> I[Session Inbox: STEER CREATED]
    I --> C[Existing Inbox Claim / Lease]
    E[Running Execution / Loop] --> B[Step Boundary Control Hook]
    B --> C
    C --> G{同一 Session 原子决定边界}
    G -->|目标仍可接收| T[Journal: steer/accepted + Inbox CONSUMED]
    G -->|目标已结束| F[Journal: steer/rerouted + FOLLOW_UP CREATED + STEER CONSUMED]
    T -->|COMMITTED 后| P[Execution Event Projection]
    P --> L[Agent Loop 后续上下文]
    F --> S[Existing Follow-up Consumer / Scheduler]
    S --> N[New Execution]
```

- **Application Service**：验证调用目标，接收/返回 receipt；CLI 只调用 Service。
- **Inbox**：持久化 STEER 输入、Claim/Lease、PENDING/CLAIMED/CONSUMED/CANCELLED 生命周期；不决定执行策略。
- **SessionAgent / Execution 协作入口**：将 Step 边界通知对接到目标 Execution 的 Steer 消费；不重复实现 Scheduler。
- **Execution Engine / Loop**：Engine 管生命周期；Loop 在可接收新指令的 Step 边界调用控制钩子并在后续决策中使用已提交的 Steer。
- **Persistence / Journal / Projection**：提供强制的单一事务和幂等可核验事实；不另建一套 Steer 事务引擎。

## 4. Steer 数据与事件

### 4.1 输入

建议沿用现有 Inbox Item/Record，仅补齐必要字段：

```text
InboxItem {
  inboxItemId,
  sessionId,
  type: STEER,
  targetExecutionId,     // 必填
  content,
  createdAt,             // 显示用途；FIFO 以持久化顺序为准
  ...existing envelope
}
```

- `targetExecutionId` 必须存在且属于给定 Session，避免错误跨 Session 投递；没有匹配目标时返回明确错误（可避免信息泄露而统一 NOT_FOUND）。
- 对 QUEUED、尚未 RUNNING 的 Execution 不做任意提前注入；按当前接口返回不可 Steer 的目标状态，**不自动改变已排队任务的输入**。
- 对已终止目标走“可靠转为 Follow-up”，而非继续尝试在已终止 Execution 上接受。
- 具体 TypeScript 接口/字段遵循现有契约，避免引入新的全局 Task/Control 实体。

### 4.2 事件事实与读取规则

| 事实/记录                                      | 语义                                    | 是否进入模型上下文                                |
| ---------------------------------------------- | --------------------------------------- | ------------------------------------------------- |
| Inbox `CREATED(STEER)`                         | 请求已可靠入队                          | 否                                                |
| `user/control`                                 | 用户确实发送过一条控制指令              | 否，**不能仅凭发送事实注入上下文**                |
| Inbox `CLAIMED` / `LEASE_RENEWED` / `RELEASED` | Consumer 持有与释放输入                 | 否                                                |
| `steer/accepted`                               | 指定 Execution 在 Step 边界接受此 Steer | **是，且仅从已 COMMITTED 的接受事实导入**         |
| Inbox `CONSUMED(STEER)`                        | 此输入完成处理                          | 本身不导致导入                                    |
| `steer/rerouted`                               | 目标已结束，输入已转为新 Follow-up      | 不注入旧 Execution；新 Follow-up 正常形成用户输入 |
| Inbox `CANCELLED`                              | 接受/转交之前由用户取消                 | 否                                                |

建议 `steer/accepted` 至少携带 `sessionId`、`targetExecutionId`、`inboxItemId`、原始输入引用及稳定顺序信息；事件 Envelope、序列、内容存储与脱敏遵守已有 Event Log 约定，不另定一套规范。

**提交边界**：`user/control` 与 Inbox `CREATED` 应作为可一起核验的提交事实；如果现有系统已有权威用户输入事件格式，沿用其契约，但必须确保不能出现“已确认发送、Inbox 永远丢失”的半提交。使用现有 Journal 跨目标提交能力；遇到不支持的现状，先核查并报告，而不是随意绕过。

## 5. Steer 接收状态与 FIFO

Steer 复用 3.2 Inbox 状态：

```mermaid
stateDiagram-v2
    [*] --> PENDING: CREATED
    PENDING --> CLAIMED: CLAIMED
    CLAIMED --> CLAIMED: LEASE_RENEWED
    CLAIMED --> PENDING: RELEASED / expired lease
    PENDING --> CANCELLED: CANCELLED
    CLAIMED --> CANCELLED: CANCELLED
    CLAIMED --> CONSUMED: accepted or rerouted Tx COMMITTED
    CANCELLED --> [*]
    CONSUMED --> [*]
```

- `CLAIMED` 是控制输入的中间态，不等于模型已接收。
- 同一目标 Execution 的多条 Steer 按**持久化追加顺序**接受；`createdAt` 不作为唯一排序依据。
- FOLLOW_UP 和 STEER 是两种不同调度语义：执行中的 Steer 不应被更早提交、但等待新 Execution 的 Follow-up 永久阻塞；按现有 Inbox 类型与目标过滤方式实现，不另建第二套队列。
- CANCELLED 终态不可再 Claim、接受或转交；过期 Lease 不能使终态复活。
- Claim/Lease 复用现有机制，**不需要为一个正在运行的 Tool 调用长期持有 Steer Lease**；应在能够真正消费的 Step 边界才领取/裁决。

## 6. Step 边界：投递、接受与上下文

### 6.1 什么是有效 Step 边界

指 Loop **即将决定下一步动作**（例如下一次模型请求或下一个可控执行步骤）时，能够先检查目标 Execution 的待处理控制输入的明确安全点。

必须满足：

1. 目标 Execution 仍属指定 Session 且处于允许接受 Steer 的活动状态。
2. 没有在进行中强制打断本次 LLM 请求或 Tool 调用。
3. Loop 在接受 Steer 后，仍有下一步决策/模型上下文组装的机会；**不得在已决定立即提交终态后悄悄接受而从不使用**。
4. Loop 结束路径也应检查与 Steer 接受的竞争顺序：要么在终态前接受并继续一个可使用该输入的步骤，要么先提交终态，之后走 Follow-up 转交。

### 6.2 接收事务

在现有 Session 写协调/Journal 决定边界内：

```text
Step Boundary
    |
    v
选择最早的、属于 targetExecutionId 的待处理 STEER
    |
    v
核实 CLAIM ownership/lease + Inbox 尚未 CANCELLED
    |
    v
核实目标 Execution 仍可接收 + Loop 有继续处理的机会
    |
    v
Transaction PREPARED（决定先于并发取消/终态）
    ├── append Execution Event: steer/accepted(inboxItemId, targetExecutionId)
    └── append Inbox Record: CONSUMED(inboxItemId)
    |
    v
Transaction COMMITTED
    |
    v
Event/Projection 出现已接受事实
    |
    v
Loop 读取已接受 Steer，组装后续上下文
```

**必须原子提交** `steer/accepted + Inbox CONSUMED`，且状态验证与决定 PREPARED 之间不能存在未保护竞态窗口。即使两项写入落在不同文件，也通过 Phase 2.4 事务协调一次提交。

### 6.3 Delivery/Context

- **先持久化接受，再交给 Loop**；不要先修改内存消息/上下文、随后才尝试提交事务。
- 将来自 `steer/accepted` 的控制文本转为 Loop 下一次可见的用户控制上下文；不修改历史中已经发生的 LLM 请求/响应。
- 根据 `inboxItemId` 去重、按 Event 的已提交顺序投影；禁止 `user/control` 和 `steer/accepted` 同时独立生成两条相同用户消息。
- 仅在之后可组装模型上下文的时刻应用；若模型调用已开始，本次请求不被 Steer 追改。
- 复用 Context Manager 的预算与裁剪机制；控制输入不得被当作具有更高系统权限的指令。
- **接受 ≠ 已被模型处理**：可以证明接受记录已 COMMITTED，但不能以此承诺后续模型一定调用成功。不要为“已交付”凭空发明无法核实的 Exactly-once 模型调用保证。

### 6.4 自定义 Agent Loop

对自定义 Loop，应通过现有执行契约暴露 Step Boundary 控制入口（最小必要变更）；自定义 Loop 必须明确参与才可保证 Steer 可应用。如果无法识别安全边界，应明确返回“不支持 Steer/当前不可接收”，**不得悄悄接受后不使用**。不要为此重写整个 Agent Loop/Execution State Machine。

## 7. 最关键的两组竞争

### 7.1 `CANCELLED(STEER)` vs `steer/accepted` PREPARED

两条路径必须复用 3.2 所确立的 Session 写协调与 PREPARED 竞争裁决机制：

- **取消先赢**：持久化 `CANCELLED`，不出现 `steer/accepted`，不得送入 Loop。
- **接受 PREPARED 先赢**：完成/核实 Roll Forward，得到 `CONSUMED + steer/accepted`，不得再把该 Steer 改成 CANCELLED。
- **提交未决**：明确返回过渡/可重试状态，不能向用户谎报“取消成功”或“已注入模型”。
- **后续取消规则**：已 `CONSUMED` 且 `steer/accepted` 的 Steer 不能撤回，也**不能自动转为取消目标 Execution**；取消目标任务须显式调用已有 `cancelExecution`。

### 7.2 Steer 接受 vs Execution 终态

- 终态判定与接受必须在可核验的相同 Session/Execution 顺序规则下裁决，不能仅在内存中检查 RUNNING 然后无保护地提交接受。
- **接受先赢**：必须保证 Loop 能进入下一步，接受指令进入下一次上下文组装；不能执行已锁定的旧终态路径。
- **Execution 终态先赢**：不能在旧 Execution 上写 `steer/accepted`；走目标已结束后的 Follow-up 转交逻辑。
- 如果目标处于取消请求已接受/终止收尾且不可能继续形成下一次 Step，则不再接收 Steer；等待可核实终态后按结束目标处理。不要为了本阶段重新设计 Running Cancel 的持久化协议。

## 8. 目标结束时转为 Follow-up（沿用已有决策）

已确认的语义是：**目标 Execution 已结束，Steer 不注入该 Execution，而是转成后续任务。**

推荐复用已有 Follow-up Inbox → Execution 流程，避免专门为 Steer 实现第二套 Execution 创建：

```text
STEER (PENDING / CLAIMED), targetExecutionId is terminal
    |
    v
同 Session 事务决定 + 校验未 CANCELLED
    |
    v
PREPARED 固化 derivedFollowUpInboxItemId
    ├── append steer/rerouted (originalSteerInboxItemId, derivedFollowUpInboxItemId)
    ├── append original STEER: CONSUMED
    └── append derived FOLLOW_UP: CREATED
    |
    v
COMMITTED
    |
    v
Existing Follow-up Consumer
    |
    v
Existing atomic Follow-up → Execution path
```

约束：

- 同一个原始 Steer **最多生成一个**派生 Follow-up；使用稳定关联键 `sourceSteerInboxItemId` 或在 PREPARED 固化的派生 ID，并保证重放/重复消费幂等。
- 派生 Follow-up 与原 Steer 建立可查询来源关系；复制用户原始文本但**不重复把 `user/control` 注入上下文**。
- `CONSUMED(STEER)` 在这里表示已经可靠转交，**不**表示目标执行接受，也不直接等于已有一个关联 Execution。
- 新 Follow-up 的 Execution 按 3.1 的原子消费创建，遵守同 Session FIFO；若其他待处理 Follow-up 已经存在，必须保留可解释的序列先后，不允许绕开调度器插队。
- 与原 Inbox Item 的取消竞争：转交 PREPARED 先赢则必须 Roll Forward；后续若用户要取消未执行的派生 Follow-up，通过 3.2 的明确目标取消入口操作派生 Item；不能把原始 Steer 改写成 CANCELLED。
- 原目标已结束**也包括用户提交时就已经是终态**，不得因为跳过 Step 边界而永久滞留 PENDING。必须设计明确的转交触发点：**提交时发现目标已终态、目标 Execution 终态提交后扫描未处理的目标 Steer、重启后基于 Inbox/Execution Projection 的终态对账**。这些触发点都调用同一个幂等转交事务，不另建 Scheduler，也不执行 Phase 3.4 的未完成 Execution 恢复。

**需要 Coding Agent 核查的接口冲突**：如果 3.2 的所有 `CONSUMED` 处理逻辑都假定 `sourceInboxItemId` 指向 Execution，必须按 Inbox Item `type` / `steer/accepted` / `steer/rerouted` 区分，不得为了兼容旧代码而伪造 Execution 关联。此处属于必要的功能演进，不应大规模重构 3.2。

## 9. 查询和 CLI 集成

### 9.1 Application Service

推荐以现有 API 风格补充：

```text
submitSteer(sessionId, targetExecutionId, content)
getSteerReceipt / getInboxItem (如已有接口足够则复用)
```

返回至少包括 `sessionId`、`inboxItemId`、`targetExecutionId`、持久化后的接收状态/可查询依据。**提交成功表示可靠入队，不等于已被 Loop 接受或生效**。

### 9.2 Query View

复用 3.2 Queue View；按类型展示对应目标的 `STEER PENDING / CLAIMED / CONSUMED / CANCELLED` 及有据可查的 accepted/rerouted 处理结果。不要创建第三套可写 Queue，也不要伪造跨 Inbox/Execution/Event 来源的单点强一致快照。

### 9.3 CLI

按现有命令风格提供等价能力，例如：

```text
/steer <executionId> <instruction>
```

- CLI 只调用 `AgentApplicationService`。
- 用户提交后明确提示“已入队，待 Step 边界接受”；如已转交 Follow-up，显示派生 Inbox Item 的标识；不能立刻声称模型已经采用。
- 如 CLI 当前阻塞在流式事件消费期间，须核查其输入/事件交互模式并进行**仅限 3.3 的最小适配**，不要借机开发新 TUI 或 HTTP API。
- 保持 `/queue` 与 `/cancel inbox ...` / `/cancel execution ...` 的既有语义；`cancelInboxItem` 只能在 Steer **尚未 CONSUMED** 时取消，已接受的 Steer 不应触发目标 Execution 取消。

## 10. 持久化、重启与幂等

| 崩溃窗口                                              | 恢复期应看到的事实                 | 本阶段处理                                                   |
| ----------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------ |
| Inbox CREATED 提交前                                  | 不应对外确认已可靠提交             | 依既有事务成功/失败返回                                      |
| CREATED 已提交、未 Claim                              | PENDING                            | 可在目标活动的下一 Step 边界消费                             |
| CLAIMED 后、接受 PREPARED 前                          | CLAIMED；Lease 可过期              | 可重新 Claim，不能重复接受                                   |
| `steer/accepted + CONSUMED` PREPARED 后、COMMITTED 前 | Journal 未决                       | 复用 Roll Forward；不另创建第二套恢复                        |
| COMMITTED 后、通知 Loop 前                            | `steer/accepted + CONSUMED` 已提交 | 通过 Event/Projection 重建“已接受但不保证已经模型处理”的事实 |
| 接受后、下一次模型请求尚未成功                        | 已接受事实存在                     | 不自动重跑 Execution；3.4 处理运行中执行恢复                 |
| reroute PREPARED/COMMITTED 窗口                       | 原 Steer 与派生 Follow-up 一致     | 使用确定派生 ID/关联去重，重放不产生两个 Follow-up           |
| Steer CANCELLED 已提交                                | CANCELLED 终态                     | 重启不再接收或转交                                           |

**保证范围**：同一 Steer 最多有一个已提交的 `steer/accepted` 或 `steer/rerouted` 处理结果；可持久化、重放与核查。**不保证**外部 LLM/Tool 的恰好一次副作用，也不提供 3.4 未完成的执行恢复。

## 11. 推荐模块与最小契约改动

```text
src/
├── agent/
│   └── inbox/                  # 复用 3.1 / 3.2 Inbox
│       ├── README.md
│       ├── changes.md
│       └── ...                 # 扩充 STEER 类型、处理、投影
├── execution/
│   ├── ...                     # 已有 Engine / Loop
│   └── ...                     # 最小 Step 边界控制钩子
├── harness/                    # 仅在现有跨模块接口不足时补必要契约
├── runtime/
│   └── persistence/            # 复用 Journal / Coordinator / Event Log
└── application/                # Service/CLI 接口
```

目录只作职责提示；**先核查真实仓库**。已存在相同功能时沿用，不为匹配文档创建无用途的类、抽象或模块。

## 12. 建议开发拆分

### 3.3.0 — Baseline Audit（先核查，不改业务代码）

重点核查：

- 3.1 Inbox Item/Record/Claim/Lease/Consumer、Follow-up 转换的事务协议。
- 3.2 `CANCELLED`、Cancel vs PREPARED 决定点、Queue View 和 CLI 取消逻辑是否默认只识别 FOLLOW_UP。
- Execution/Turn/Step/Attempt 状态与 Loop 的真实 Step 边界；终态提交顺序。
- `user/control` / Event Log 当前事件词汇、Projection 的用户输入生成规则及 Context Manager。
- Session Write Coordinator、Journal 原子跨目标提交、PREPARED 后 Roll Forward、幂等键。
- ApplicationService、CLI 是否允许执行期间继续输入控制指令。

**基线核查产出**：可直接复用部分、拟修改文件、接收与终态的共同串行化点、与 3.2 消费/取消相容性、已识别的严重设计冲突。若缺乏满足原子性/安全性的能力，不得先做非原子替代并宣称完成。

### 3.3.1 — Steer Contract / Submission

- 扩充 Inbox STEER 类型与目标 Execution 绑定验证。
- 持久化 `user/control` 与 Inbox `CREATED` 的一致性事实。
- 返回可靠 receipt，未接收不伪称 accepted。
- 测试：非法 Session、跨 Session 目标、缺失目标、目标 QUEUED、活动目标、提交/重启。

### 3.3.2 — Step Boundary Control Hook

- 在真实可复用的 Step 边界接入控制检查，不干扰正在运行的模型/工具调用。
- 自定义 Loop 不支持时明确报错或拒绝，避免“已接受但不会处理”。
- 测试：模型请求期间提交 Steer、工具执行期间提交 Steer、下个边界才接受、Terminal 与边界竞争。

### 3.3.3 — Atomic Acceptance / Projection

- 复用 Claim/Lease、Session Write Coordinator、Journal，原子提交 `steer/accepted + Inbox CONSUMED`。
- 控制 accepted 事件的顺序、幂等及模型上下文的单次投影；不将 `user/control` 误加上下文。
- 测试：Cancel 赢、接受 PREPARED 赢、重复 Claim/Consume、提交前后崩溃、重复 Event Replay。

### 3.3.4 — Terminal Target → Follow-up

- 目标已终止，不再接受 Steer；原子生成 `steer/rerouted + 原 Steer CONSUMED + 派生 Follow-up CREATED`。
- 复用既有 Follow-up 消费创建 Execution；固定关联键，防止重放生成多个任务。
- 测试：提交时已终态、提交后变终态、cancel/reroute race、同 Session FIFO、重启去重。

### 3.3.5 — Application / CLI / Query

- 暴露 Steer 提交、处理状态查询以及必要 CLI 入口。
- 延用 3.2 Queue View / cancel，按 type 区分 CONSUMED 的接受或转交结果。
- 测试：使用现有 Service 可操作，CLI 不直连 Store，目标定位无歧义。

### 3.3.6 — Fault Injection / Regression

- 覆盖事务 PREPARED / COMMITTED 崩溃窗口、Loop 内 Step Boundary 和跨 Session 隔离。
- 回归 3.1 Follow-up、3.2 Cancel/Query、Phase 2.4 Persistence、Tool/MCP/Skill 和 Context 行为。
- 验证从未在已终止 Execution 注入控制，也未将已取消 Steer 重新处理。

### 3.3.7 — Documentation / Completion

按真实修改范围更新：

```text
src/agent/README.md                 src/agent/changes.md
src/agent/inbox/README.md           src/agent/inbox/changes.md
src/execution/README.md             src/execution/changes.md
src/application/README.md           src/application/changes.md
```

涉及 Context / Event / Persistence 契约则更新对应模块 README/changes。项目级或跨模块设计决策才摘要追加 `docs/changes.md`；更新 Phase 3 状态/验收文档。写清从 **3.2“Consumed Follow-up 指向 Execution”** 到 **3.3“Consumed Steer 表示接受或转交”** 的演进原因。

## 13. 测试矩阵

| 场景                                           | 期望结果                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------- |
| 运行中模型请求时提交 Steer                     | 只可靠入队；当前模型请求不被强制打断；下个有效边界接收                  |
| 运行中工具调用时提交 Steer                     | 工具不中断；下个有效边界接收                                            |
| 同目标 F1、F2 两条 Steer                       | 按 Inbox 持久化顺序接受并按提交顺序进入后续上下文                       |
| 与 Follow-up 交错输入                          | Steer 可在目标活动时接收；Follow-up 保持下次 Execution FIFO             |
| `user/control` 已提交、`steer/accepted` 未提交 | 记录用户发送事实，但不把该输入视作已被模型接收                          |
| `steer/accepted` + CONSUMED 提交成功           | 两份事实一致；仅一次有效接受；Loop 后续上下文可读                       |
| Cancel 在 PREPARED 前获胜                      | STEER CANCELLED，无 accepted/rerouted，无 Loop 注入                     |
| Accept PREPARED 在 Cancel 前获胜               | Roll Forward 唯一 accepted；原 Steer 不可撤销；不会误取消目标 Execution |
| 目标终态先赢                                   | Steer 原子转为 Follow-up；旧 Execution 不被修改                         |
| 目标终态后不再有 Step 边界                     | 通过终态提交触发与重启对账处理待处理 Steer，不永久挂起                  |
| Accept 先赢且 Loop 可继续                      | 后续模型/执行决策可见该 Steer；不能紧接着忽略并直接终态                 |
| Steer 提交时目标已终止                         | 可靠转 Follow-up；不是永久 PENDING，也不宣称已被旧 Execution 接受       |
| 转交事务重试/重放                              | 最多一个派生 Follow-up，最终最多一个由它创建的 Execution                |
| 已接受 Steer 的 Inbox cancel                   | 不触发目标 Execution cancel；返回清晰已处理结果                         |
| `steer/accepted` COMMITTED 后 crash            | 按 Journal/Event Log 重建接受事实；不虚报自动恢复执行                   |
| 多 Session 并发与目标 ID 错配                  | 隔离正确，不跨 Session 接受控制                                         |
| Custom Loop 无 Step Boundary 能力              | 明确不可接收，不静默成功                                                |

## 14. Definition of Done

- [x] STEER 输入有明确 targetExecutionId，可靠持久化，归属 Session 校验正确。
- [x] `user/control` 仅为发送事实，未接受不能进入 Loop 模型上下文。
- [x] Steer 只在真正有效的 Step 边界接收，不中断 LLM/Tool 请求。
- [x] `steer/accepted` + Inbox `CONSUMED` 原子提交，COMMITTED 后才可交给 Loop。
- [x] Steer 接受与 Cancel、Execution 终态有确定竞争裁决，不存在 TOCTOU。
- [x] 对同目标的 Steer 顺序可重建，按 inboxItemId 去重。
- [x] Context 对已接受 Steer 一次投影，不把发送事件重复注入。
- [x] 不同类型 Inbox 的 CONSUMED 语义与取消行为正确分支。
- [x] 目标已终止时可靠转 Follow-up；提交时、终态后和重启对账路径均有效，转交事务与派生 Item 幂等。
- [x] 不新增独立 Scheduler/Queue/Transaction Journal。
- [x] Queue View、Application Service/CLI 能查看并使用 Steer，且只报告可验证状态。
- [x] PREPARED/COMMITTED 各类崩溃与重放、并发争抢、终态竞争测试通过。
- [x] 完整回归 Phase 3.1/3.2、Phase 2.4、Tool/MCP/Skill、模型上下文。
- [x] 受影响模块 README/changes 与实现一致，重大跨模块决策保留项目级摘要。
- [x] 没有提前实现 Phase 3.4 Recovery、原 Phase 2.3 HTTP API 或其他未来功能。

## 15. 设计审查结论与停止条件

本方案继承已确认的 Steer 基线：**目标执行、Step 边界、`steer/accepted + Inbox CONSUMED` 原子提交、COMMITTED 后 Loop 使用、Event Log 可重放、目标终止时转后续 Execution**。与 Phase 3.2 新增 `CANCELLED` 及取消竞争裁决兼容。

**只有以下情况必须先停止并向用户提出设计决策**：

- 已有执行链没有任何可安全扩展的 Step 边界，最小契约调整仍需重构 Loop/Engine；
- 已有 Journal/Session Writer 无法在同一个串行化边界覆盖 `steer/accepted`、Inbox `CONSUMED`、Execution 终态或目标转交；
- 3.2 的取消控制无法对 STEER 进行按类型分流，若修正必须改变已确认的全局 Cancel 协议；
- 要完成本阶段不得不提前开发完整 Execution Recovery、HTTP/SSE 或其他既定未来功能。

除此以外，Coding Agent 可以在现有工程约定下选用最简单的局部实现，不需要逐项询问。完成 3.3 后停止，不自动进入 3.4。

## 16. 实际基线核查与验收记录

2026-12-10 完成核查与验收。既有 Session Lifecycle Coordinator、Transaction Journal、Inbox Claim/Lease/CANCELLED、Execution 终态提交和 DefaultAgentLoop 的模型/工具轮次之间均可局部扩展，无需修改已确认的架构、Journal 提交依据、Engine 状态机或 Phase 3.4 恢复语义。

实际落地采用以下边界：

- 默认 Loop 以 `supportsSteer` 显式声明能力，并只在首次/后续模型请求前及 stop 终态决策前调用可选 `acceptSteers`；模型流、工具和审批运行期间不调用。
- Agent 将 Accept、Cancel 与目标终态提交放在同一 Session Lifecycle 裁决边界；终态持久化期间的 Session 删除仍按原契约立即报告 busy。
- Persistence 复用同一 Journal/Coordinator 原子提交创建、接受和转交三种事务；只有 COMMITTED 的 accepted 输入才返回 Loop。
- 目标终态时以固定来源关联原子创建唯一 Follow-up；终态回调失败进入 Consumer 重试，冷启动再次对账。
- CLI 活动轮次只解释 `/steer`，提前到达的普通输入若未用于审批则归还外层，保持多轮、`/new` 和审批兼容。

验收命令与结果：

- `npm run typecheck`：通过。
- `npm run lint`：通过，0 warning。
- `npm run format:check`：通过。
- `npm run build`：通过。
- `node --test tests/phase-3.3-steer.test.ts tests/phase-3.1-inbox.test.ts tests/phase-3.2-queue-cancel.test.ts tests/cli.test.ts`：65/65 通过（后续新增边界测试已纳入全量回归）。
- `node --test tests/phase-2.4-persistence.test.ts`：35/35 通过。
- `node --test tests/phase-1.6-integration.test.ts tests/cli.test.ts tests/mcp-cli.test.ts`：35/35 通过。
- `npm test`：501/501 通过；HTTP/MCP 测试在允许监听本机 `127.0.0.1` 的环境运行。

2026-12-10 审查跟进：修复运行中取消与接受事务重叠时“accepted 后既不注入也不转交”，以及终态转交在 `CREATED` 落盘后失败可能挂起的问题；`tests/phase-3.3-steer.test.ts` 增至 13 例并全绿。

本阶段未实现 Execution Recovery、Snapshot、HTTP/SSE、数据库或其他 Phase 3.4/未来能力。
