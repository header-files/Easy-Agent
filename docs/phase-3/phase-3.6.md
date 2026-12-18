# Easy Agent Phase 3.6 — Session Tree / 会话分支技术设计方案

> **文档状态**：已完成核查与实现，见[验收记录](phase-3.6-acceptance.md)
>
> **阶段目标**：从指定历史、已成功完成的 Execution 创建新的独立 Session，继承**该 Execution 及之前的有效对话上下文和历史来源**，新旧 Session 各自独立推进。
>
> **实施边界**：只实现 Session Tree，不重写 Scheduler、Event Log、Execution Engine、Recovery、Approval，也不提前实现会话合并、Workspace 快照、HTTP API 或多 Agent。

## 1. 背景与已有基线

已完成的能力（以阶段验收报告为依据，实际代码仍需核查）：

- Phase 1：Session / Execution、同 Session FIFO、不同 Session 并发，以及 Session Context 提交机制。
- Phase 2：Model Registry、Workspace 创建时绑定、Persistence、Session Event Log、Journal、Session Write Coordinator、Projection、MCP、Skills。
- Phase 3.1：Inbox / Follow-up 与 `sourceInboxItemId`。
- Phase 3.2：队列查询与取消。
- Phase 3.3：Steer 的接收/提交与 Context 可见性。
- Phase 3.4：显式 Execution Recovery；历史推进后不得直接恢复旧 Execution。
- Phase 3.5：持久化 Approval / HITL 与安全恢复。

本阶段解决：用户希望回到一个**历史 Execution 成功完成后的对话状态**，沿另一条路径继续交互，同时不修改当前会话后续已经产生的历史。

### 核心示例

```text
Session S0: E1 ── E2 ── E3 ── E4 ── E5
                       │
                       └── branch at E3 ──► Session S1: F1 ── F2

S0: E1,E2,E3,E4,E5 按原样保留、可继续对话。
S1: 有效历史基线为 E1,E2,E3，随后只追加自身的 F1,F2。
S1 永远不继承 E4,E5，即使父会话继续产生 E6。
```

这里的 `F1/F2` 表示新分支自己的 Execution，**不是旧 Execution 的副本**。

## 2. 范围与非目标

**本阶段实现**：

1. 从指定已成功完成且上下文已提交的 Execution 创建新 Session。
2. Session 的分支来源元数据、持久化、重启重建与查询。
3. 锚点上下文的不可变快照（或可验证的等价不可变引用）。
4. 新分支的历史可见性与 Context 组装。
5. 分支的独立 Inbox / Execution Queue / Approval / Recovery 生命周期。
6. 从分支继续创建子分支（多级树）。
7. Application Service 与 CLI 的分支创建、查看、切换入口。
8. 并发、崩溃窗口、删除引用和跨分支隔离测试。

**本阶段不实现**：Session Merge / Rebase / Cherry-pick、分布式一致性、Workspace 文件快照/复制/回滚、Git 分支管理、从 RUNNING/FAILED/CANCELLED Execution 强行分支、在分支中恢复父会话的未完成 Execution、跨 Agent Instance 迁移、HTTP/SSE、Web UI。

如果后续阶段功能确实是 3.6 的必需前置，必须先说明原因并取得用户确认，不得擅自提前开发。

## 3. 核心语义与不变量

### 3.1 分支点的定义

`branchFromExecutionId` 指定**父 Session 历史中的一个 Execution**（包括父会话从祖先继承的、可追溯的 Execution）。

本阶段只允许作为分支锚点的 Execution 同时满足：

- `COMPLETED`（成功完成），且终态以及对应 Session Context Commit 已可靠落盘；
- 可确定该完成时刻的**已提交上下文版本/锚点**；
- 从父 Session 的可见历史中可解析且没有损坏/不一致的引用；
- 不处于执行、取消、恢复、等待审批等未终结状态。

失败、取消、中断或无法证明上下文已提交的 Execution 返回明确错误，不使用“最近一次内存上下文”代替。未来若允许从任意终态分支，应另行讨论。

### 3.2 继承范围

新分支继承的是**锚点 Execution 成功提交后的有效历史/上下文**，包括该 Execution 与其前面已进入有效历史的 Execution，以及其已提交的模型/工具结果和已被接受且生效的 Steer 内容（依当前 Context Projection 语义）。

**不继承**：

- 父 Session 在锚点之后的 Execution/上下文更新；
- 父会话未消费的 Inbox Item、已提交但尚未执行的 Follow-up、队列中其他 Execution；
- 正在运行或处于 Recovery 的执行状态；
- 待处理 Approval、取消信号、Claim/Lease、Steer 未接收输入；
- 运行时进程对象、Event 订阅器、临时上下文缓存。

特别注意：**不能简单截取父 Session Event Log 中 sequence ≤ 锚点完成事件的所有记录**。例如 E4 的 Follow-up 可能在 E3 运行时就已提交到 Inbox；它仍然不属于 E3 的已提交对话上下文。

### 3.3 分支独立性

- 创建分支**不修改、不回滚、不删除**原 Session 的历史。
- 新分支有新的 `sessionId`、Session 级 Event Log/Inbox/Execution Queue，以及后续新增的 Execution ID。
- 新分支读到的祖先历史是**只读来源**，不得重写祖先 Event，也不得把继承的 Execution/ToolCall/Approval 复制成“新执行”。
- 原 Session 与分支可以同时继续执行，仍遵守**各 Session 内串行、不同 Session 并发**的原则；底层 Workspace 操作继续受现有共享 Workspace 锁保护。
- 继承已提交工具结果，是为了重建模型可见的上下文，**不触发任何真实工具再次执行**。

## 4. 推荐的持久化模型

优先扩展现有 Session Metadata / Projection / Journal，不引入新的数据库或并行事件系统。

### 4.1 Branch Descriptor（建议逻辑字段，不固定 TS 接口名）

```ts
interface SessionBranchOrigin {
  parentSessionId: string;
  branchFromExecutionId: string;
  // 能唯一指向锚点成功提交的上下文版本/事件游标：
  anchorContextCommitId: string; // 或 sessionSequence/checkpointId 等现有等价字段
  createdAt: string;
}

interface BranchSessionMetadata {
  sessionId: string;
  origin?: SessionBranchOrigin; // root Session 不需要
  workspaceId: string;
  agentInstanceId?: string; // 若仓库已实现 Agent Instance
  agentDefinitionVersion?: string; // 若仓库已实现 Definition 版本绑定
  // 其他 Session 配置与现有 Session Metadata 保持兼容
}
```

**关键点**：

- `parentSessionId` 是直接创建来源；`branchFromExecutionId` 是逻辑锚点，不要求锚点一定由直接父 Session 创建——在分支的继承历史上再次分支也允许。
- `anchorContextCommitId` 必须指向**不可变、已提交的历史版本**，不是会随父 Session 后续交互变化的“最新 Projection”。
- 记录引用时同时存储已解析的锚点来源（如果现有血缘接口需要），避免多级继承出现歧义。
- `createdAt` 仅用于展示，不作为历史/执行排序或一致性依据。
- 如果当前 Session Metadata 已有版本号或配置快照机制，复用，勿新增不必要的概念。

### 4.2 不可变 Branch Base

**推荐采用“锚点 Context 快照 + 血缘引用 + 子 Session 增量日志”的组合**：

```text
Session S0
  Event Log / committed context checkpoints
                   │
                   ▼ anchor E3 commit
             Frozen Branch Base
                   │
                   ▼
Session S1
  session metadata (origin, workspace, agent binding)
  immutable context base (snapshot or equivalent durable reference)
  own event log / inbox / projection
```

原因：

1. 分支必须在父 Session 继续执行后，仍稳定使用 E3 时的上下文；
2. 后续 Session Context 提交必须是 `branch base + S1 已提交增量`，不可退回到 S0 最新值；
3. 展示历史可以沿 `origin` 解析祖先 Execution，保持来源和事件 ID 不变；
4. 不要求把父 Session 全部事件物理复制到新 Session，避免状态事件/工具事件重复、事件 ID 冲突。

**实现方式按 Baseline Audit 选择最小改动**：若已有持久化、不可变 Context Checkpoint，可引用它并为其提供可靠保留策略；否则创建并持久化锚点 Context Base Snapshot。不得用可变内存 Projection 作为唯一来源。

### 4.3 历史查询与 Context 不是同一个模型

- **执行历史/来源视图**：祖先路径上的相关 Execution（截止锚点）+ 子 Session 自己的 Execution，保留 `originSessionId` / `executionId`。
- **模型上下文**：锚点可见的、已提交的消息/结果快照 + 子 Session 后续已提交结果，由现有 Context Manager 统一组装、应用 Token Budget / 压缩规则。
- 不能把祖先 Event Log 的任意队列、审批和操作控制事件直接灌进模型上下文。
- 避免“双重加载”：若 Context Base 已经含祖先消息，子 Session Replay 时不得再次追加相同祖先消息。

## 5. Agent、Model、Skill 与 Workspace 绑定

### 5.1 Agent Instance / Definition

如果当前代码已经采用 Agent Definition / Agent Instance / Session 归属模型：

- 分支 Session 必须归属于**相同 Agent Instance**，保持该 Instance 的固定 Definition 版本约束；
- 创建时验证 Instance 仍可用；禁止为了分支偷偷切换到其他 Agent；
- 如果能力注册已变更，不得自动提升能力范围或绕过现有配置/安全策略。

如果 Agent Instance 尚未实际落地，不在 3.6 补开发完整 Definition/Instance 管理平台；复用现有 Session 所属 Agent 与配置绑定，并在 Baseline Audit 明确实际差异。

### 5.2 模型/Tool/Skill 选择

与锚点相关的已提交历史属于只读上下文。新分支的**可执行配置**应遵守现有 Session 创建规则，优先使用锚点对应的已持久化配置快照；若某个配置仅有当前配置而没有历史快照，不得谎称恢复了历史配置，必须核查并说明实际继承策略。

- 不复制访问密钥或敏感运行时对象到分支元数据；
- 不自动注册、启用或安装新的 Provider / MCP / Skill；
- 当前所需能力已被卸载/不可用时应明确报错或要求用户通过现有配置机制处理，而不是静默回退到其他权限更高的能力。

### 5.3 Workspace（明确限制）

**推荐 3.6 新分支绑定与父 Session 相同的 `workspaceId`，创建后不可切换。**

注意：**Session Tree 仅分支对话历史，不分支真实文件系统状态**。

```text
Session S0 ───┐
              ├── Workspace W（同一个真实目录，当前实时内容）
Session S1 ───┘
```

- 不能宣称 S1 看到的是 E3 当时的文件快照；
- S1 的写入可能影响 S0 之后读取的文件，反之亦然；
- 继续执行现有 Workspace 路径限制、写锁、Approval、UNSAFE 和 Tool Safety；
- 不为分支创建独立文件拷贝、Git worktree、容器或新的 Sandbox。

## 6. 创建分支的事务与并发

建议 `AgentApplicationService` 提供 `branchSession(sourceSessionId, anchorExecutionId)`（概念 API，名称按代码风格调整）。

逻辑顺序：

```text
validate source Session and anchor visible/committed
      │
      ▼
resolve exact immutable anchor context/checkpoint
      │
      ▼
validate workspace / agent binding and references
      │
      ▼
Transaction PREPARED (childSessionId fixed)
      ├── child Session Metadata with origin
      ├── immutable Branch Base / reference
      ├── child initial Projection / Created fact
      └── required Session registry / lineage references
      │
      ▼
Transaction COMMITTED
      │
      ▼
register in AgentManager / make child visible
```

要求：

- **提交成功后**才允许应用层返回 `childSessionId` 或接受子 Session 执行；
- 事务 PREPARED 时固定 `childSessionId`，崩溃重放仍使用同一个 ID；
- 复用现有 Journal + Write Coordinator；不自己写第二套跨文件原子性协议；
- 锚点解析必须使用已提交的不可变 Context Commit，而非父 Session 当前“最新上下文”，避免并发 E4/E5 的污染；
- 创建时同步确保 Workspace 引用/Session 注册/血缘记录不会出现“child 已可见但 Branch Base 缺失”；
- 与 Session 删除竞争时保证引用有效：创建和删除的决策在现有事务协调边界内有确定顺序；
- 同一锚点允许用户创建多个**有意**的分支；不能误把 `branchFromExecutionId` 当全局唯一键；
- 同一请求事务重放必须只创建一个 child。若现有 API 需要支持客户端重试，可沿用现有 request idempotency key；没有时不必为了 3.6 构建全局幂等请求平台。

**崩溃窗口**：PREPARED 前、PREPARED 后 COMMITTED 前、COMMITTED 后对外返回前。最终状态应为“没有新分支”或“恰好一个完整可用的新分支”，不能出现半初始化的可执行 Session。

## 7. Session Tree 的查询与父会话删除

### 7.1 最小查询能力

- `getSessionLineage(sessionId)`：展示从根到当前的分支路径和各个锚点。
- `listSessionBranches(sessionId)`：展示直接子分支；可按现有风格提供树形遍历。
- `getSessionHistory(sessionId)`：展示继承的 Execution 来源和本分支新增 Execution；保留来源标签，**不得复制后当作自己执行的历史**。
- 兼容原 `listSessions`：分支仍是普通 Session，可选择/切换/继续对话。

不得产生循环关系。新 Session 只能从已经存在的可见历史创建，所以逻辑应是有向无环树（每个 Session 最多一个直接父 Session）。

### 7.2 删除策略（保守默认）

- **默认拒绝删除仍然有后代引用的父 Session**，提示先处理子分支；
- 不能删除正在被运行中 Execution 使用的 Session，沿用已有校验；
- 如果仓库已有完善的自包含快照与独立历史存储、允许安全删除父节点，可在 3.6.0 核查并说明，不要自行放松历史可追溯性；
- 删除失败不应破坏现有树，且 Workspace 引用计数/删除限制正确更新。

本阶段不增加复杂的级联删除、历史导出/归档或垃圾回收子系统。

## 8. 分支与 Phase 3.1～3.5 的边界

| 已有功能           | 分支中的正确行为                                                                      |
| ------------------ | ------------------------------------------------------------------------------------- |
| Inbox / Follow-up  | 新 Session Inbox 为空；新输入产生新 Inbox Item。祖先未处理输入不复制。                |
| Queue / Cancel     | 新 Session 有独立队列和取消控制；不能通过子 Session 取消父 Execution。                |
| Steer              | 只有分支点内已提交并进入有效历史的内容作为上下文；不可对祖先终态 Execution 发 Steer。 |
| Execution Recovery | 不自动恢复祖先的 Interrupted Execution；3.4 `SESSION_HISTORY_ADVANCED` 规则仍保持。   |
| Approval / HITL    | 历史审批可作为只读审计来源；待处理审批不继承，后续新 ToolCall 必须重新审批。          |
| Tool / MCP / Skill | 已完成工具结果只用于上下文，不能重放工具或借此提升能力/权限。                         |
| Workspace          | 同一实际目录，仍遵守锁与安全状态；不复制历史文件。                                    |

**特别说明**：3.6 允许从**已成功完成**的历史 Execution 分支，并**不自动解决** 3.4 中“被后续会话历史覆盖的旧未完成 Execution 无法直接恢复”的问题。若后续确实希望在新分支中恢复旧未完成 Execution，应单独设计，并事先确认是否提前开发。

## 9. Application Service / CLI（仅本阶段最小闭环）

概念 API：

```text
branchSession(sourceSessionId, anchorExecutionId) -> childSessionId
getSessionLineage(sessionId) -> lineage
listSessionBranches(sessionId) -> children
getSessionHistory(sessionId) -> history with origin
```

CLI 可采用与当前命令体系兼容的形式，例如：

```text
/session branch <executionId>
/session tree [sessionId]
/session switch <childSessionId>
```

要求：CLI **只调用 `AgentApplicationService`**；不要在 CLI 读取 Journal 或直接修改 Session Metadata。不提前开发 HTTP API。

## 10. Baseline Audit：开工前必查

Coding Agent 在开发前必须检查：

1. Session Metadata / 创建与删除的真实事务路径；是否有 Session 引用检查。
2. `AgentManager` / `SessionAgent` 的 Session 创建、注册、加载、缓存与队列。
3. Execution 完成和 Session Context Commit 事件对应关系；是否存在可定位的历史 Commit/Checkpoint。
4. Event Log / Projection 的 Replay 顺序；是否支持“截至某个 Execution 完成后的有效上下文”。
5. 是否存在压缩摘要、消息裁剪或历史截断：能否得到稳定的锚点上下文，而不是从已压缩后的最新状态逆向猜测。
6. Context Manager 是否会重复拼接继承历史；ToolCall / ToolResult 消息是否成对保留。
7. Workspace / Agent Instance、Model / MCP / Skill 选择与不可变绑定的真实实现。
8. Session 删除与 Workspace 引用计数；删除与分支创建的并发关系。
9. 3.1～3.5 的 Event/Inbox/Steer/Recovery/Approval/Cancel 实现，确认哪些不应进入分支活动状态。
10. Phase 2.4 Transaction Journal / Roll Forward 以及当前单进程单写入假设。
11. CLI 与 Application Service 的既有接口风格、测试脚本和模块文档布局。

如果当前仓库**没有足够的历史 Context Commit 事实**以可靠重建 E3 的状态：不能退化成“使用父 Session 当前最新上下文”。应提出最小兼容性方案；可保证新版本建立锚点快照，老历史不具备证据时明确返回 `ANCHOR_CONTEXT_UNAVAILABLE`。若方案需要改变既有已确认核心契约或大范围迁移，先停下向用户报告。

## 11. 推荐开发步骤

### 3.6.0 — Baseline Audit

只读检查真实代码、完成记录、README/changes 与实际数据文件；列出可复用机制、缺口与兼容风险。重大设计冲突停止并报告。

### 3.6.1 — Branch Contracts / Metadata / Projection

设计最小 `SessionBranchOrigin`、会话 lineage 读模型、错误语义；保留原有 Session Metadata 兼容性。覆盖 root 与 child Replay。

### 3.6.2 — Anchor Resolution / Frozen Context Base

校验锚点 Execution 成功完成、Context 已提交；重建锚点**有效消息状态**与来源；生成/引用不可变 Context Base；处理压缩历史、工具消息、已接受 Steer；禁止读取父 Session 的最新状态替代。

### 3.6.3 — Transactional Branch Creation

复用 Journal / Session Write Coordinator，原子提交子 Session、Branch Base、Session Registry 与引用。验证 PREPARED / COMMITTED 窗口；提交后可见。

### 3.6.4 — Context / History / Session Integration

让新分支的第一次和之后所有 Execution 只看到 `anchor base + branch own committed delta`；祖先 Execution 只读，子 Session 自己的 Inbox/Scheduler/Recovery/Approval 独立；同 Session FIFO 不变。

### 3.6.5 — Tree Query / Deletion Guard / CLI

提供血缘、直接子分支、历史来源查询和创建/切换 CLI；阻断有后代引用的父 Session 不安全删除；CLI 经 Application Service。

### 3.6.6 — Fault Injection / Integration / Regression

参见第 12 节。执行 typecheck、lint、build、单测、集成、故障注入与现有 Phase 回归。

### 3.6.7 — Documentation / Delivery

更新所有受影响模块 README.md / changes.md，记录修改前后、原因、影响、验证结果。仅跨模块正式设计变更写入 docs/changes.md。完成后停在 3.6，不自动进行 3.7 或任何后续阶段。

## 12. 必测场景与验收

| 场景                   | 验收要求                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| A：基本分支            | S0 有 E1→E5，从 E3 创建 S1；S1 只继承 E1～E3 的有效上下文，S0 不变。                                |
| B：父会话继续          | S0 新增 E6 / 更新配置；S1 的基线不漂移，不包含 E4～E6。                                             |
| C：分支续聊            | S1 新增 F1/F2，第二次执行能看到 E1～E3+F1，但不看到 E4/E5。                                         |
| D：多级分支            | 从 S1 的 F1 或继承的 E2 再创建 S2；血缘与可见历史精确，不能形成循环。                               |
| E：锚点无效            | QUEUED/RUNNING/FAILED/CANCELLED/RECOVERING/未提交 Context → 明确拒绝。                              |
| F：并发与事务          | 分支创建 vs 父会话继续；创建 vs 父删除；PREPARED/COMMITTED 故障注入；不存在半成品分支。             |
| G：历史混杂事件        | E4 的 Follow-up 在 E3 完成前已入 Inbox，S1 不继承 E4 的用户输入。                                   |
| H：Steer / Tool        | 已接收、已提交的 Steer 和 Tool Result 正确进入锚点上下文；无工具重放、无重复消息。                  |
| I：Approval / Recovery | 不继承 PENDING Approval 或祖先 Recovery/Cancel 等活动状态。                                         |
| J：Workspace           | 新旧 Session 共享 Workspace 但各自 FIFO；Workspace 锁、UNSAFE、Approval 继续有效；不宣称文件快照。  |
| K：重启                | 新 Session、branch base、lineage、context 与后续 Execution 重启后保持一致。                         |
| L：删除                | 父 Session 有子分支时删除被安全拒绝，不留下悬挂锚点。                                               |
| M：历史兼容            | 旧 root Session 仍可创建/查询/续聊；旧数据无法可靠解析锚点时明确失败，不使用最新上下文。            |
| N：权限与引用          | 跨 Session 的取消/审批/Steer 操作不因为血缘关系而获得权限；Session/Workspace/Agent 配置绑定不越权。 |
| O：回归                | Phase 1～3.5 的相关 Inbox、Cancel、Steer、Recovery、Approval、Persistence 测试保持通过。            |

### Definition of Done

- [x] 以已成功完成并已提交 Context 的 Execution 为锚点创建分支。
- [x] 保证来源 Session 历史不变、新分支完全独立继续。
- [x] 锚点上下文不可变、不混入父会话后续执行或提前排队的输入。
- [x] 多级分支历史来源和模型可见上下文正确，不重复加载。
- [x] 分支 Session Metadata / Context Base / Registry 原子提交，崩溃恢复无半初始化状态。
- [x] 同一事务重放不会创建多个分支；允许不同请求从同一锚点创建不同分支。
- [x] Session 自己的 Inbox/Execution/Approval/Recovery 不继承祖先未完成状态。
- [x] Workspace 和现有 Agent Instance 绑定规则正确，明确同 Workspace 不等于文件快照。
- [x] 防止删除导致分支历史来源悬挂。
- [x] Application Service / CLI 能创建、查询、切换分支。
- [x] 通过 typecheck、lint、build、测试、故障注入；更新受影响模块文档。
- [x] 不提前实现 Session Merge、Workspace Fork、HTTP API、Multi-Agent 等未来功能。

## 13. 模块文档更新要求

以仓库实际目录为准，至少核查并按实际修改更新：

```text
src/agent/README.md
src/agent/changes.md
src/application/README.md
src/application/changes.md
```

如果新增 Session Tree 子模块：

```text
src/agent/session-tree/README.md
src/agent/session-tree/changes.md
```

若变更 Execution、Persistence、Context、Workspace、CLI 或 Composition，也更新各自的 `README.md` / `changes.md`。跨模块正式决策再写 `docs/changes.md`。现行 README 描述**当前实际设计**；changes.md 保留追加式时间线、前后差异、理由、影响和验证结果。

## 14. 需要 Coding Agent 特别指出的风险

1. **历史锚点可重建性**：旧 Event Log 是否真的能重建 E3 成功后的 Context；若当前只保存最新 Projection，不能补造历史真相。
2. **历史上下文压缩**：是否只能得到某次摘要后的状态；保留语义一致性而不是伪造已丢失的 Tool/消息明细。
3. **创建/删除竞争**：不能仅凭先读引用计数再写 child，必须在实际持久化协调边界内保障正确。
4. **多级分支溯源**：从继承的祖先 Execution 分支时，锚点所属 Session 与直接父 Session 可能不同。
5. **文件系统真实性**：历史对话分支不保证 Workspace 文件回到历史版本。
6. **外部副作用**：复制历史中的 tool result ≠ 重新执行工具，也不等于回滚其副作用。

> **开工规则**：如 3.6.0 发现必须调整已确认核心事务/上下文模型，或需要提前开发未来能力，先列出现状、冲突、必要性、替代方案与影响，停下等确认；其余增量实施可直接继续。
