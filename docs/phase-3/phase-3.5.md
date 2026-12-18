# Easy Agent Phase 3.5 — Approval / HITL 完善技术设计方案

> 版本：V1.0 · 2026-12-15
>
> 状态：已完成 3.5.0 基线核查及 3.5.1–3.5.6 实施。已补测审查反馈涉及的组合故障和并发场景。实际契约、验收及平台限制见[核查和验收记录](phase-3.5-acceptance.md)。

## 1. 背景与目标

已有能力（以用户报告和此前设计约束为基线，实际接口以代码为准）：

- **Phase 2.2**：Tool Approval 基础流程，工具级 `always / never`；`PENDING → APPROVED / REJECTED / CANCELLED / EXPIRED`；参数绑定、审批超时、默认拒绝、取消；审批等待**不占 Workspace 锁、不计入 Tool Timeout**；Execution 仍是 `RUNNING`，不新增 `WAITING_APPROVAL` Execution 状态。
- **Phase 2.4**：Session Event Log、Transaction Journal、Session Write Coordinator、Projection、事务 Roll Forward 和 fail-closed；Workspace `UNSAFE` 的持久化基础（以仓库真实实现核查）。
- **Phase 3.1–3.3**：Inbox / Follow-up、队列取消、Steer 的持久化与事务一致性。
- **Phase 3.4**：显式 Execution Recovery、RecoveryState、Attempt 安全分类、UNKNOWN/副作用不确定时 BLOCKED、恢复沿用原 Execution、取消优先、Context Replay。

**本阶段目标**：将现有进程内 Tool Approval 升级为**可查询、持久化、可审计、与 Cancel/Recovery 安全衔接的 HITL**，但不新建审批引擎、权限平台或另一套工具执行流水线。

交付重点：

1. Approval Request / Decision 作为不可改写的持久化事实；
2. 申请—等待—审批决策—工具执行的**原子裁决与绑定验证**；
3. 审批列表、详情、提交决策及 CLI 交互；
4. 延迟批准、超时、取消与 Execution 终态的竞争处理；
5. 冷启动旧审批安全呈现，显式 Recovery 后重新建立可操作的审批边界；
6. 与 3.4 Attempt/Tool UNKNOWN、Workspace `UNSAFE` 和 Steer 的安全规则联动。

## 2. 不变的设计基线

| 约束       | 3.5 必须遵守                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| 审批策略   | 保持 `always / never`；**不提前引入 `sensitive`** 动态判断                                                       |
| 未配置策略 | 按仓库已有保守策略处理，**不得默认批准**                                                                         |
| 审批实体   | **Approval 独立实体**，Step / Attempt 引用它；Approval 不是 Tool Result                                          |
| 审批对象   | 对具体 Execution、Step/Attempt、ToolCall、工具实现、不可变参数、Workspace/cwd 的一次授权                         |
| 等待状态   | 运行中 Execution 仍 `RUNNING`；通过 Approval Projection 展示等待，不强制加 `WAITING_APPROVAL` Execution 状态     |
| 等待资源   | 不占 Workspace 读写锁、不占 Tool 执行超时；审批独立可配置超时                                                    |
| 工具安全   | 获得批准后仍执行 Schema、Session 工具选择、绑定一致性、Workspace/路径、取消和 `UNSAFE` 检查；不绕过 ToolExecutor |
| 恢复安全   | 冷启动不自动续跑；发生可能有副作用的工具启动不确定性时 BLOCKED，不因为批准过就重试                               |
| 持久化     | 复用现有 Event Log / Journal / Projection，不建立第二套状态数据库或事务协调器                                    |
| 应用入口   | CLI 经 AgentApplicationService；Runtime 不直接读取 stdin；HTTP API / SSE 继续暂缓                                |

## 3. 体系结构与唯一事实来源

```mermaid
flowchart TD
    L[Agent Loop / Execution Engine] --> T[Existing ToolExecutor]
    T --> V[工具解析 + 参数校验]
    V --> P{Approval Policy}
    P -->|never| G[现有执行前安全检查]
    P -->|always| A[ApprovalService]
    A --> J[Session Write Coordinator + Journal]
    J --> E[Approval Events / Projection]
    E --> API[AgentApplicationService]
    API --> CLI[CLI 查询 / 审批决策]
    CLI --> API
    API --> A
    A -->|持久化批准且绑定有效| G
    G --> F[持久化 Tool Dispatch Fence]
    F --> W[Workspace Lock + 再次安全检查]
    W --> H[Existing Tool Handler]
    H --> R[Tool Result / Attempt Events]
    R --> J
    E --> REC[Phase 3.4 Recovery Analyzer]
    REC --> A
```

图示为职责关系，实际 Tool Dispatch Fence / Workspace 锁的次序应根据现有 ToolExecutor 代码核对并保持安全约束：**执行外部副作用前必须先有可持久化、可恢复的启动意图事实**；持锁区间内再次做取消与 Workspace 安全检查，绝不在审批等待期间持锁。防止因为图示顺序而改变已有 ToolExecutor 的保护边界。

- **ApprovalService**：审批创建、状态核验、决策、超时/取消、活动等待通知；状态权威为已提交事实而非 Promise Map。
- **Execution / Step / Attempt**：持有引用和真正执行控制；审批决策只授权一次精确操作，不能改变 Execution/Attempt 事实。
- **ToolExecutor**：唯一执行入口；审批通过后仍按原通路执行。
- **Persistence**：提供跨事件原子提交、回放与崩溃一致性。
- **Recovery**：核实旧 Approval、Tool Intent/Result 等事实；不自动重试副作用。
- **Application/CLI**：展示与提交人工决定，不绕过服务层。

## 4. Approval 数据与绑定契约

尽量复用现有 `ApprovalRequest`、`ApprovalService`、Event Vocabulary。建议逻辑字段（**非强制新建 TypeScript 接口**）：

```text
ApprovalRequest
  approvalId
  sessionId
  executionId
  turnId? / stepId / attemptId? / toolCallId
  toolName
  toolBindingId? / toolGeneration? / bindingSnapshotRef?
  canonicalArgumentsHash
  displayArguments (redacted)
  workspaceId? / cwd? / relevant environment or shell binding?
  requestedAt / expiresAt
  policy = always
  status = PENDING | APPROVED | REJECTED | CANCELLED | EXPIRED
  supersedesApprovalId? (仅恢复时新申请的历史关联)
```

要求：

1. **精确绑定**：用户看到并批准的工具名、不可变规范化参数、执行目标、Workspace/cwd、Shell（如适用）与实际执行一致。复用 Execution 已固定的 Tool/MCP/Skill Binding Snapshot；不可随意解析到重启后变化的工具实现。
2. **防止参数替换**：参数采用深冻结/受控序列化快照与稳定摘要，批准后不得替换对象引用或通过外部状态修改参数。
3. **敏感信息**：展示与日志仅输出脱敏信息；恢复必须使用可信的原始执行事实/受保护的快照。**不得依靠脱敏显示文本或仅靠 Hash 重构可执行参数**；必要原文安全地保存依项目现有存储边界处理。若原参数无法可信重建，恢复 BLOCKED 而不是猜测。
4. **Request ID**：相同 Attempt/ToolCall 的重复持久化或重试创建不能生成两个同时有效的 Approval。新恢复 Attempt 可有新的 Approval ID，并关联上一申请，但旧授权不能无条件继承。
5. **不升级权限**：批准只代表对已经可用、已选择的工具的本次具体调用授权；不能授予本未在 Execution 工具集合中的能力。
6. **旧数据兼容**：已有不完整审批记录按保守规则保留历史，不能升级为可直接执行的授权凭据。

## 5. 状态机、事件与提交点

沿用 Phase 2.2 已确认状态（如仓库实际命名不同，做语义映射，不为命名重构）：

```mermaid
stateDiagram-v2
    [*] --> PENDING: approval/requested COMMITTED
    PENDING --> APPROVED: approval/approved
    PENDING --> REJECTED: approval/rejected
    PENDING --> CANCELLED: approval/cancelled
    PENDING --> EXPIRED: approval/expired
    APPROVED --> [*]
    REJECTED --> [*]
    CANCELLED --> [*]
    EXPIRED --> [*]
```

`APPROVED / REJECTED / CANCELLED / EXPIRED` 为**一次性审批终态**。审批终态不是 Execution 终态；`APPROVED` 也不是 Tool 启动或成功。

建议 append-only 事件（字段/词汇优先复用仓库现有名称）：

| 事实                             | 含义                                                         |
| -------------------------------- | ------------------------------------------------------------ |
| `approval/requested`             | 具体绑定的审批被可靠创建，才可以向用户展示                   |
| `approval/approved`              | 有效用户批准此申请，但尚未证明 Tool 已运行                   |
| `approval/rejected`              | 用户拒绝，不执行 Tool                                        |
| `approval/cancelled`             | Execution 取消、恢复重发作废等使待审申请失效                 |
| `approval/expired`               | 独立审批截止时间到达，失效且不可批准                         |
| 既有 Tool/Attempt 启动与结果事件 | **工具是否可能已经启动、实际结果是什么**；审批事件绝不能替代 |

所有可对外确认的决定先在同一 Session 的 Write Coordinator / Journal 事务中持久化，再通知内存中的等待者；不可先 resolve Promise，再异步写事件。事件 Replay 应幂等，Projection 不能因为重复提交/重启生成第二条批准。

## 6. 活动审批流程（正常运行）

```text
ToolCall 提出
  → 解析 Execution 选中工具 + 参数解析/Schema 校验
  → policy: never 按原工具流程；always 创建审批
  → approval/requested COMMITTED
  → Execution 仍 RUNNING，Tool 等待，无 Workspace 锁，无 Tool Timeout 占用
  → CLI 通过 ApplicationService 查询/展示并提交审批
  → 决策原子提交 + 状态 Projection 更新
  → 若 APPROVED：核实 Execution、绑定、超时、取消、Workspace
  → 进入现有 ToolExecutor 的锁与安全复查、Dispatch Fence、Handler
  → Tool / Attempt Result 提交；Loop 正常继续
```

- 等待审批可以超时，但审批超时与锁等待、真实工具执行超时分离。
- 没有审批交互入口或审批不可用时保守失败/拒绝，**绝不自动 APPROVED**。
- 审批决策应通过现有事件/通知方式唤醒对应 waiter，通知可丢、**持久化事实不能丢**；若通知丢失则查询权威 Projection 收敛。
- 相同 Session 的 FIFO 仍生效：审批等待中的 Execution 保持活动槽位，后续 Execution 不因审批等待被绕过；不同 Session 可以并发。

## 7. 决策、取消、到期和终态的竞争

### 7.1 竞争裁决

Approval 决策与以下事件的有效性检查、持久化结果必须具有可验证的**串行化边界**：

- 决策 `APPROVED / REJECTED`；
- Approval `CANCELLED / EXPIRED`；
- Execution `cancel requested` / 终态；
- 对应 Step/Attempt 已无效；
- 审批绑定/到期检查。

对于同一 Approval：只有 `PENDING` 且所有校验成立时允许提交决定。**校验和决定事务的 PREPARED/COMMITTED 不能分离为无保护的 check-then-write**（避免 TOCTOU）。复用现有 Session Write Coordinator 与 Journal 裁决；跨存储影响时依既有事务边界处理。

### 7.2 具体规则

| 竞争场景                                       | 必须结果                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| 用户拒绝先提交 vs 批准                         | `REJECTED` 胜，迟到批准无效、Tool 不启动                          |
| Approval 到期先提交/已达到 `expiresAt` vs 批准 | `EXPIRED`，迟到批准无效                                           |
| Execution Cancel 先提交 vs 批准                | 待审批申请终止，不允许后续批准启动 Tool                           |
| 批准先提交 vs Execution Cancel                 | 批准是历史事实；Cancel 在 Tool 启动前仍应阻止调用，不表示已经调用 |
| 终态 Execution vs 未处理审批                   | 旧审批不能批准、查询显示不可执行；必要时追加取消/失效事实         |
| 重复同值 Decision                              | 返回幂等的既有结果，不重复通知或启动 Tool                         |
| 已有相反终态的 Decision                        | 明确冲突/已终结，不得覆盖历史                                     |
| 错 Session / Approval ID                       | 拒绝或 `NOT_FOUND`，不得跨 Session 操作                           |

**重要**：批准事实提交后到 Tool 真正启动之间，必须再次核实取消、Workspace `UNSAFE`、绑定不变和输入参数一致；一旦验证失败，`APPROVED` 仍然保留历史但不得执行 Tool。对于 Tool 已启动后到达的取消，复用已有 cooperative cancellation 与进程清理规则，不承诺无法撤销的副作用可回滚。

### 7.3 截止时间

将 `expiresAt` 作为提交后的可信截止事实；批准入口在实际裁决时比较有效期。启动/重放时对已到期 PENDING 做幂等失效收敛。时钟异常或过期事实不确定时保守拒绝，不以重启延长授权期限。

## 8. 外部工具启动的耐崩溃边界

必须区分：

```text
approval/approved  ≠  tool/dispatch-intent  ≠  tool/result committed
```

- **Approval 已批准，但无 Tool 启动事实**：只有当现有 ToolExecutor 能证明“先可靠记录 dispatch-intent，再调用 Handler”，才可推导为 Tool 尚未启动；仍需显式 Recovery 核实和重新授权边界，不可冷启动自动执行。
- **Tool dispatch-intent / start 已提交，但 Tool Result 未提交**：实际副作用不确定；按 Phase 3.4 `UNKNOWN → BLOCKED` 处理，**不因为旧 APPROVED 或用户再次点击同意就重跑**。
- **Tool Result 已提交**：按 3.4 重放结果，不重新调用工具。
- **既有日志不能区分工具已启动/未启动**：按未知处理，不能靠不存在 `tool/started` 事件推定没启动。

如现有 ToolExecutor 未具备可靠的启动前持久化事实，3.5 可在**已有 Tool/Attempt Event / Journal** 中补齐最小 dispatch-intent，不另建事务系统；但如果这要求改变已确认核心 Tool Runtime/Transaction 安全语义，Coding Agent 必须先报告冲突并等待批准。写入启动意图后崩溃、实际尚未启动的情况允许保守 BLOCKED，这是可接受的 fail-closed 代价。**不能宣称对任意外部副作用 exactly-once**。

## 9. 冷启动与 Phase 3.4 Recovery 衔接

### 9.1 冷启动不自动恢复

重启时：Journal Roll Forward → 重建 Approval Projection → 发现中断 Execution / 遗留 Approval。**只展示事实，不自动授权、唤醒 Handler 或创建新的 Tool Attempt**。

- 旧 PENDING 可在列表中展示，但因原执行环境已中断，标记为**不可直接操作**（例如视图 `actionable: false`、`reason: EXECUTION_INTERRUPTED`；这不是新 Approval 持久化状态）。
- 旧 APPROVED 仅是历史许可，不能直接触发旧 ToolCall。
- 旧 REJECTED / CANCELLED / EXPIRED 保留终态，不能重新激活。
- 判断无法重建的旧审批保守阻断，不能用旧显示文本重建参数。

### 9.2 用户显式 Recovery

恢复仍由 3.4 既有 `recoverExecution` 发起，Recovery Analyzer 根据**审批绑定、期限、Cancel、Workspace、Tool 启动意图、Attempt 事实**分类：

| Recovery 发现情况                           | 处理                                                                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 中断于 PENDING Approval、确定 Tool 尚未开始 | 不直接启用旧 waiter；撤销/使旧 PENDING 失效，**为恢复后的有效 Step/Attempt 重新生成 Approval**，重新展示并等待人工决定 |
| 审批已 APPROVED、确定 Tool 未开始           | 仍需显式 Recovery；校验所有冻结绑定。默认采用**新 Approval 重新确认**后才允许恢复执行，避免旧授权在重启后静默生效      |
| 已持久化拒绝/超时                           | 保持原决定事实，按既有工具失败/拒绝处理逻辑收敛；不重新申请自动绕开拒绝                                                |
| 已有 Tool Result COMMITTED                  | 复用结果，不需新审批，不重放工具                                                                                       |
| Tool 已可能启动、结果 UNKNOWN               | `Recovery BLOCKED`；重新审批**不能**解除副作用不确定性                                                                 |
| Workspace UNSAFE / Binding 无法核实         | `Recovery BLOCKED`；需先通过已有人工核实/恢复机制处理                                                                  |

对恢复中重新申请：要保留旧审批及其决策历史，记录 `supersedesApprovalId` 或等价关联；新审批与新的有效 Attempt 绑定（是否需要新 Attempt 由 3.4 状态机及真实代码确定）。**Approval 重新申请与旧 PENDING 作废在同一可核验提交边界完成**，防止同时出现两个有效审批。不能仅标记旧审批失效就自行执行。

### 9.3 RecoveryState 和等待的关系

- 恢复安全地交回已有 ExecutionEngine / AgentLoop 后，Execution 继续使用现有活动执行状态 `RUNNING`；**审批等待作为 Step/Approval 的状态**，不为此引入新的 Execution `WAITING_APPROVAL`。
- Recovery `COMPLETED` 表示已交接回正常执行（可能正在等待新的 Approval），并不意味着工具或 Execution 已完成。
- Recovery 若遇到 Tool UNKNOWN、缺失可信参数或 Workspace UNSAFE，应继续 `BLOCKED`，Execution 保持 3.4 约定的 `RECOVERING`；不为了完成 3.5 放宽恢复安全门槛。
- 取消 Recovery 与取消 Execution 仍是两个不同操作。若 3.4 中的 Recovery 正在等待审批，应先核查其准确状态：避免将取消 Recovery 错误扩展成取消整个 Execution；需要重大状态机改动先确认。

## 10. Application Service / CLI / 权限边界

概念能力（名称以仓库当前代码为准）：

```text
listPendingApprovals(sessionId?, executionId?)
getApproval(sessionId, approvalId)
decideApproval(sessionId, approvalId, decision)
```

CLI 可采用 `/approvals`、`/approval <id>`、`/approve <id>`、`/reject <id>` 或当前已有的交互命令；优先扩展现有命令，不重建 CLI。

- 只通过 `AgentApplicationService` 接口读取与提交决定；Runtime 不直接操作终端。
- 展示：Approval ID、Execution/Step/Tool 标识、脱敏参数、Workspace/cwd、剩余有效期、当前状态及是否可操作。
- 批准命令必须标识具体 Approval；不能只说“批准当前所有”或凭 ToolName 模糊匹配。
- 使用现有本地 CLI 用户信任边界；未来 HTTP 多租户鉴权属于暂缓的 2.3，不为 3.5 建立新的角色/ACL 平台。但应确保 Session/Execution/Approval 归属校验、错误信息不泄漏其他 Session 数据。
- `decision accepted` 只表示审批事实已提交，**不能**呈现为 Tool 已执行成功；工具执行状态通过现有 Execution/Tool Result 查询。

## 11. 建议模块组织与文档

遵循已有目录，下面只是责任定位，不强制新建文件：

```text
src/runtime/approval/       # Approval Service、Projection、持久化适配
src/execution/              # Execution/Step/Attempt、Recovery 衔接
src/runtime/tool/           # ToolExecutor 的授权与 dispatch 边界
src/runtime/workspace/      # Workspace UNSAFE / 访问规则
src/application/            # AgentApplicationService 与 CLI
```

新增独立能力子模块才创建本地 `README.md` / `changes.md`；已有模块先更新其文档。跨模块公共契约调整再记 `docs/changes.md`，避免重复记录。

## 12. 实施步骤

### 3.5.0 — Baseline Audit（先查不改）

核查：

1. Phase 2.2 ApprovalService：策略、Request/Decision、状态机、timeout、事件、无审批通道降级方式。
2. ToolExecutor：参数深冻结、Execution 选中工具/Binding Snapshot、实际工具启动与事件持久化顺序、Workspace 锁与终端清理。
3. Phase 2.4：Journal/Session Write Coordinator/Projection 的原子能力与事件命名。
4. Phase 3.2：Cancel/Execution 终态竞争和 Session 归属校验。
5. Phase 3.4：RecoveryAnalyzer、RecoveryPlan、Approval `BLOCKED` 分支、Attempt UNKNOWN、resume point、cancelRecovery。
6. Application Service、CLI 是否已有审批查询/决定命令；现有跨平台测试工具与工程脚本。

输出差异表：已可复用/缺口/需要改动模块/重大冲突。若无重大冲突继续；若需改变已确认的安全语义或提前阶段，停止请用户确认。

### 3.5.1 — Durable Approval Contract / Events / Projection

- 将审批请求与决策通过现有 Journal/Event Log 持久化，追加相关事件，Projection 回放幂等；兼容旧数据保守处理。
- 绑定冻结参数/Hash、Execution/Step/Attempt/ToolCall/Workspace/cwd 与已有 Tool Binding Snapshot；不要把明文密钥写进日志。
- 先有 `approval/requested COMMITTED`，才能展示或等待；决策 COMMITTED 后才能唤醒 Waiter。

### 3.5.2 — Atomic Decision / Cancellation / Timeout

- 校验+持久化决定处于同 Session 的串行化边界；实现 approve/reject/cancel/expiry 一次性裁决。
- 过期、重复决定、Execution Cancel/Terminal、Approval 归属错误和批准后立即取消均严格不启动 Tool。
- 审批等待不占 Workspace 锁或 ToolTimeout。

### 3.5.3 — Tool Dispatch / Safety Integration

- 持久化授权与工具实际启动分离；按现有 Tool Runtime 增加或复用可信启动前事实。
- 必须在真实执行前复核绑定、参数、Session 选择、取消、Workspace UNSAFE、安全边界。
- Tool Result 与 Attempt 状态仍由现有 ToolExecutor/Execution 写入；不自动重试 UNKNOWN 工具。

### 3.5.4 — Recovery / HITL Reissue

- 冷启动重建审批事实，旧 PENDING 显示为不可直接执行。
- 复用 3.4 显式 Recovery 的安全分析：旧审批在可证实未启动的情况下作废或视作不可操作，产生新申请；保留历史关联。
- UNKNOWN Tool / UNSAFE / 不可信 Binding 继续 BLOCKED；Recovery 不自动执行工具。

### 3.5.5 — Application / CLI / Query

- 列表/详情/决策入口、审批事件展示、当前状态及是否可操作；复用现有 CLI 命令。
- 校验 Session/Execution/Approval 归属；不接 HTTP API。

### 3.5.6 — Fault Injection / Regression / Documentation

- 验证正常流、拒绝、超时、取消、重启、崩溃窗口、重复决策和 Recovery 交接；执行已有全量回归。
- 更新受影响模块 README/changes；记录历史与原因。跨模块核心契约变化更新项目级 `docs/changes.md`。

## 13. 验收测试矩阵

| 测试                                        | 必须证明                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------- |
| `always` 正常批准                           | Request 已提交才能显示，批准后只有一条有效执行路径，工具最终结果真实呈现              |
| `never` / 未配置                            | `never` 复用现有流程；未配置保守处理，不能偷偷放行                                    |
| 拒绝 / 无审批通道                           | Tool 不执行，返回明确拒绝或失败                                                       |
| 批准超时 / 迟到批准                         | 到期后不启动 Tool，迟到批准无效                                                       |
| 重复 approve / approve vs reject            | 单一不可覆盖终态，重复返回幂等或明确冲突                                              |
| approve vs cancelExecution                  | 按写协调顺序裁决；批准后但 Tool 未启动前 Cancel 仍可阻止                              |
| approve vs execution terminal               | 终态后不能让审批唤醒已结束执行                                                        |
| Approval 参数/Tool Binding 变更             | Hash/绑定不匹配失败，不能执行被替换工具/参数                                          |
| 审批等待 + Workspace 锁                     | 等待期间不持锁，其他符合策略的 Workspace 操作不被审批无故阻塞                         |
| Tool Timeout / 审批 Timeout                 | 两者独立，锁等待/审批不占工具实际执行超时                                             |
| crash after requested / before decision     | PENDING 历史可回放，不能在重启后直接批准旧 waiter                                     |
| crash after approved / before Tool intent   | 不自动启动；显式恢复且可信确认未启动后重新授权                                        |
| crash after Tool intent / before result     | UNKNOWN → Recovery BLOCKED，不因历史 APPROVED 重试                                    |
| crash after committed result                | 重放结果，不重新执行 Tool                                                             |
| Recovery PENDING approval                   | 原 Approval 历史保留，显式 Recovery 安全核实后可创建新 Approval，不能同时两个有效申请 |
| Recovery invalid binding / Workspace UNSAFE | BLOCKED；不能以再次审批规避安全阻断                                                   |
| Steer / Follow-up / Queue 回归              | 原事实不重复消费、同 Session FIFO 与跨 Session 并发继续成立                           |
| 重启/Replay/Journal                         | 多次重启一致，末尾损坏和事务半提交按既有 fail-closed 处理                             |
| CLI / Session 隔离                          | 正确 Session 才能操作审批，不泄漏参数和其他会话数据                                   |
| 跨平台                                      | 按仓库支持的 Windows/macOS/Linux 矩阵验证；未执行的原生测试明确报告                   |

必须加入可控 fault injection，至少覆盖 `requested PREPARED/COMMITTED`、`decision PREPARED/COMMITTED`、`dispatch-intent COMMITTED`、`Tool Result COMMITTED` 四个边界。**不能仅用 Mock Promise 通过代表真实事务窗口已验收。**

## 14. Definition of Done

下列结果包含 2026-12-16 的写锁结算窗口本机复验，证据和兼容性变化见[验收记录](phase-3.5-acceptance.md)。Linux 和 Windows 原生测试仍未执行。

- [x] 显式 `always/never` 和无通道拒绝语义保留。Bootstrap 注入工具省略策略时从 `never` 改为 `always`，未引入 `sensitive`。
- [x] Approval Request/Decision/Event/Projection 可持久化、重启查询、Replay 幂等。
- [x] Approval 与 Execution/Step/Attempt/ToolCall/Workspace/参数/绑定实现精确绑定，审批展示对已知凭据脱敏，执行原文受数据目录权限保护。
- [x] 同一 Approval 只有一个不可覆盖的决定，取消/超时/终态竞争正确。
- [x] 决策提交后才通知 Waiter；审批通过不等于 Tool 启动/完成。
- [x] 审批等待不持 Workspace 锁，不占 Tool Timeout，Execution 仍按现有运行态表示。
- [x] Tool 启动前二次安全核查；UNKNOWN 副作用绝不自动重试。
- [x] 冷启动旧 PENDING/APPROVED 不自动启动 Tool；显式 Recovery 可安全重发新的 Approval。
- [x] Tool UNKNOWN、Workspace UNSAFE、Binding 不可信时仍然 BLOCKED。
- [x] Application Service / CLI 查询与决策闭环可用且无跨 Session 越权。
- [x] 同 Session FIFO、跨 Session 并发、Cancel、Steer、Follow-up 和 3.4 Recovery 不回归。
- [x] typecheck、lint、build、unit/integration/fault-injection tests 实际通过；未验证平台明确说明。
- [x] 模块 README / changes.md 与实际实现一致；不自动进入 Phase 3.6。

## 15. 非目标与范围控制

- **不实现**多级审批、审批转交、角色/组织 ACL、企业审批工作流或远程审批通知。
- **不实现**`sensitive` 风险策略、审批策略热更新、自动批量批准或模型自动批准。
- **不实现**通用 Pause / Resume、自动冷启动 Execution Recovery、任意 Tool 的副作用补偿。
- **不实现**Session Tree（Phase 3.6）、HTTP API / SSE（暂缓的 Phase 2.3）、Web UI、分布式 Coordinator、多 Agent。
- 如果上述未来功能成为当前实现的硬阻塞，先提出**原计划阶段、阻塞原因、最小替代方案、提前开发成本及影响**；未经用户同意不得调整开发范围。

## 16. 需要 Coding Agent 在代码基线核查中确认的细节

下列内容不是凭设计文档就能保证的事实：

1. 3.4 是否已经把 `APPROVAL_RECOVERY_REQUIRED` 接入恢复规划器；3.5 如何最小方式衔接，而不改变 Recovery 的总体状态机。
2. `ToolExecutor` 是否已有“可靠持久化启动意图先于实际调用”的因果顺序；如果没有，是否必须修改已确认安全契约。
3. 冻结参数是否有可信持久化来源，还是只有脱敏展示/Hash；缺少时不能恢复原调用。
4. 已完成 Execution 是否仍有遗留待审批记录；其关闭由哪个现有组件完成。
5. 审批请求的状态/timeout 类型是否已有稳定持久化协议，需要兼容的旧记录如何处理。

如果任一问题需要违反本方案关键约束、重定义已确认事务边界或提前开发未来能力，**暂停并请求用户决策**；其余局部工程细节按代码现状合理实施。
