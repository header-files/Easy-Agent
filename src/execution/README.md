# Execution — 执行机制与策略层

> 模块级现行说明。只描述本模块的职责、现状、约束与相关计划；全局架构请见 [`docs/architecture.md`](../../docs/architecture.md)。

## 模块定位

组织单次 Agent 任务的执行过程，区分 Execution Engine（执行机制）与 Agent Loop（执行策略）。

## 负责的内容

- Execution Engine：执行生命周期、启动与控制
- Agent Loop：根据输入、上下文与执行结果决定下一步动作
- 后续完整 Execution / Turn / Step / Attempt 执行语义的落地

## 不负责的内容

- 将具体 Model Provider 或 Tool 的 SDK 写死在 Loop 中
- 负责用户入口和整体组件装配

## 当前实现状态

**Phase 1.3 DefaultAgentLoop、Phase 1.4 DefaultExecutionEngine 与 Phase 3.3 Steer Step Boundary 已完成**；Phase 2.5.8 起默认 Loop 在模型请求前使用通用 Context Manager，Phase 2.6 增加可选 Execution Context contribution/tool scope，继续由 Composition 统一装配。

- [`engine/index.ts`](engine/index.ts) 提供统一 Engine，负责惰性执行、状态/结果、取消、Loop 协议校验和有界内存快照，详见 [Engine README](engine/README.md)。
- DefaultAgentLoop 入口为 [`loops/index.ts`](loops/index.ts)。它实现 Harness AgentLoop，注入既有 ModelClient、ToolRegistry、ToolExecutor 与可替换 Context/Capabilities，在实际启动、首次模型请求前固定 Execution Tool Binding，再通过流式事件完成模型—串行工具—模型闭环。具体配置、投影、重试、取消与资源行为见 [Loop README](loops/README.md)。

Engine 可驱动任意满足 Harness 契约的第三方 Loop，不要求复用默认算法。Session FIFO 与 Phase 3.1 Inbox/Follow-up、Phase 3.2 Queue Control 均由 Agent 层协调；Engine 只接受可选 `sourceInboxItemId` 关联 metadata，当前 ExecutionEvent 仍是内存实时通知。Phase 3.2 直接复用既有协作式取消：请求受理与最终 `CANCELLED` 是两个事实，不向 Engine 增加 `QUEUED/CANCELLING` 状态，也不改变终态协议。

Phase 3.3 为通用 Loop Context 增加可选 `control.acceptSteers()`，并要求 Loop 以 `supportsSteer: true` 显式参与。DefaultAgentLoop 在首次/后续模型请求前，以及模型 `stop` 即将结束但仍可继续决策时调用该 Hook；模型流或工具调用进行中不调用。返回内容仅作为普通 user message 进入后续 ContextManager 投影。Engine 只验证、复制并转发 Hook，不 Claim Inbox、不决定接受或转交，也不增加生命周期状态。

## 后续实现范围

当前不提供 BasicLoop 旧别名、工具并行、完整 Turn/Step/Attempt 实体或自动恢复。Skill 的 Registry/信任/激活属于 Runtime/Application；默认 Loop 只消费通用的受保护消息、工具范围和已提交 Steer Hook。

## 协作与边界

当前 Engine 统一运行与内存生命周期，当前 Agent Layer 负责 ID/Session 关联和调度；Loop 依赖 Harness 的模型/工具公共契约使用 Runtime，不直接创建 Provider、Registry 或 Executor，不强制调用穿过 Harness。每次 run 的配置与控制来自 Context，实例可复用并发。

SessionAgent 作为 Engine 原始流的内部唯一消费者，外部 events 仅为 Agent 层有界观察流：退出原始 Engine 流会请求取消，退出 Agent 观察流不取消执行。后者的缓存溢出与 result 独立结算按 [Phase 1.5](../../docs/phase-1/phase-1.5.md) 及 [Agent 模块](../agent/README.md) 处理，不修改 Engine/Loop 公共协议。

## Coding Agent 开发须知

1. 开发前先阅读仓库根目录 `AGENTS.md`、[`docs/AGENT.md`](../../docs/AGENT.md)、本文件及本目录 [`changes.md`](changes.md)，并按需查阅相邻模块说明。
2. 仅在用户授权的阶段实现功能。本模块保持已完成 Loop/Engine 基线；Session 调度归 Agent，Phase 1.6 的应用交互/装配归 Application/Composition，不把持久化或完整执行状态机加入本模块。
3. 功能落地时，更新本文件的真实实现状态、入口/关键文件、使用及测试方式；不猜测未来接口签名。
4. 本模块发生实质性设计或实现变化时，先更新本文件，再追加本目录 `changes.md`；跨模块/全局变化同时更新受影响模块及 [`docs/changes.md`](../../docs/changes.md)（如涉及全局决策）。

## 相关资料

- [全局架构](../../docs/architecture.md)
- [工程与文档规范](../../docs/conventions.md)
- [当前应用装配与 CLI 阶段](../../docs/phase-1/phase-1.6.md)
- [既有 Engine 设计与验收](../../docs/phase-1/phase-1.4.md)
- [本模块变更时间线](changes.md)

## 入口与验证

- [DefaultExecutionEngine 使用与边界](engine/README.md) / [本地时间线](engine/changes.md)
- [DefaultAgentLoop 使用与边界](loops/README.md) / [本地时间线](loops/changes.md)
- [Harness AgentLoop 契约](../harness/contracts/agent-loop/README.md)
- `npm test` 执行 Engine 状态/协议/协作清理/快照、Loop 算法、取消/并发、真实 Runtime 离线链路和已有工程回归；完整检查见 [工程规范](../../docs/conventions.md)。

## Phase 3.4 显式恢复

[Recovery](recovery/README.md) 分析已提交事实并生成继续位置。RECOVERING 属于持久化投影，Engine 继续使用既有四态和原 ID。

防止恢复重复生成已完成的响应或重新执行工具，保留 Engine 与 Loop 的分工。

交接前校验原策略、已激活 Skill、有效工具目录和后续所需模型。恢复游标带入同轮已用重试次数。已提交的最终回答无需重新请求模型。

## Phase 3.5 Approval / HITL

恢复分析和默认 Loop 传递一次性重发引用。Recovery COMPLETED 表示已交接，等待人工决定的原 Execution 保持 RUNNING，Engine 契约不变。

显式恢复补记已拒绝或过期且未派发的结果后，该次工具 Attempt 显示 FAILURE。Execution 仍可由模型继续并正常完成。未确认的外部派发仍阻断恢复。

[审批验收与限制](../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

分支继续使用原 Engine、Loop 与 Recovery。子会话从已提交基线开始，新 Execution 沿用本会话 FIFO，继承项无可执行副本。显式恢复仍按实际归属和 SESSION_HISTORY_ADVANCED 判定。

[核查、专项测试与限制](../../docs/phase-3/phase-3.6-acceptance.md)
