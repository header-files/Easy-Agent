# Harness — 横向契约与通用支撑

> 模块级现行说明。只描述本模块的职责、现状、约束与相关计划；全局架构请见 [`docs/architecture.md`](../../docs/architecture.md)。

## 模块定位

为各模块定义统一契约、执行通用服务、上下文管理与治理约束，不是执行请求逐层经过的中间节点。

## 负责的内容

- Agent、ExecutionEngine、AgentLoop、ModelClient、ToolExecutor 等跨模块必要契约
- Context、Extension、Execution Services、Governance 等横向通用约定
- 为替换实现提供稳定且最小化的抽象边界

## 不负责的内容

- 自行提供所有实际 Runtime 实现
- 定义巨型万能接口或成为必经转发层

## 当前实现状态

**Phase 1.1–1.5 公共契约已完成；Phase 2 增加 Tool Binding、Artifact 与 Context 边界；Phase 3.1/3.2 增加 Follow-up 到既有 Session FIFO 的最小协作及可选只读 Queue Control 契约；Phase 3.3 增加显式 opt-in 的最小 Step Boundary 控制 Hook。**

- [`contracts/model/index.ts`](contracts/model/index.ts) 提供 ModelClient、消息、统一模型参数、Tool Calling、响应与 Usage、流式事件、调用控制和 ModelError；行为见 [Model Contracts](contracts/model/README.md)。
- [`contracts/tool/index.ts`](contracts/tool/index.ts) 提供 ToolSpec、ToolHandler、ToolRegistry、ToolExecutor、ToolResult，以及执行上下文、选项和 ToolExecutionError；行为见 [Tool Contracts](contracts/tool/README.md)。
- [`contracts/artifact/index.ts`](contracts/artifact/index.ts) 提供不可变内容的 ID、SHA-256、Size 与 Media Type 引用；不暴露物理路径或 MCP/Provider 类型。
- [`contracts/context/index.ts`](contracts/context/index.ts) 提供请求级 Context 投影、模型输入能力解析与工具结果 Token Budget；详见 [Context Contracts](contracts/context/README.md)。
- [`contracts/agent-loop/index.ts`](contracts/agent-loop/index.ts) 提供 AgentLoopContext、AgentLoopEvent、AgentLoopResult 和 AgentLoop；使用统一异步事件流，自定义实现无需模型或工具依赖；可选 `control.acceptSteers` 只交付已提交控制输入，自定义 Loop 需以 `supportsSteer` 显式声明安全边界；行为见 [AgentLoop Contracts](contracts/agent-loop/README.md)。
- [`contracts/execution/index.ts`](contracts/execution/index.ts) 提供 ExecutionEngine、Request、Event、Result、Snapshot 与状态/错误类型；规范惰性单次消费、取消请求和内存快照；行为见 [Execution Contracts](contracts/execution/README.md)。
- [`contracts/agent/index.ts`](contracts/agent/index.ts) 提供 AgentManager、SessionAgent、SessionExecution、创建/提交配置、SessionSummary，以及可选 FollowUpScheduler / SessionQueueController；行为见 [Agent Contracts](contracts/agent/README.md)。

公共契约不依赖具体 Provider/MCP SDK、默认 Loop 算法或实际工具实现，不充当请求代理。Tool Binding 只表达只读目录与 Lease，不包含 MCP generation 字段；ToolResultData/ArtifactReference 也不决定存储或模型投影。Agent 契约继续直接引用现有 Context、ExecutionEvent/Result 与 ModelParameters。

## 后续实现范围

Context Management 已落地 Phase 2.5.8 的最小请求投影契约；复杂压缩、完整多模态 Provider、Extension、Execution Services、Governance 仍随后续真实需求引入。应用操作接口归 Application，不向 Harness 添加产品装配或传输接口。

## 协作与边界

Agent 实现 Inbox、Session 生命周期、FIFO、上下文与结果收敛，并作为 Engine 流的内部唯一消费者；外部观察流不直接暴露 Engine 迭代器。Harness 只定义协作契约，不执行调度或写入 Session Event/Inbox Log；物理读写属于 Runtime/Persistence。

## Coding Agent 开发须知

1. 开发前先阅读仓库根目录 `AGENTS.md`、[`docs/AGENT.md`](../../docs/AGENT.md)、本文件及本目录 [`changes.md`](changes.md)，并按需查阅相邻模块说明。
2. 仅在用户授权的阶段实现功能。Phase 3.4 显式恢复、Phase 3.5 审批和 Phase 3.6 会话分支已实现，未经授权不得进入 Phase 3.7；保持公共契约可选兼容，不把持久化、Inbox 或产品操作耦合进 Harness。
3. 功能落地时，更新本文件的真实实现状态、入口/关键文件、使用及测试方式；不猜测未来接口签名。
4. 本模块发生实质性设计或实现变化时，先更新本文件，再追加本目录 `changes.md`；跨模块/全局变化同时更新受影响模块及 [`docs/changes.md`](../../docs/changes.md)（如涉及全局决策）。

## Phase 3.4 显式恢复

[Agent 契约](contracts/agent/README.md) 在 Follow-up 快照中携带可选策略标记，在队列状态中表达 RECOVERING。恢复调度和持久化仍分别由 Agent 与 Runtime 负责。

## 相关资料

- [全局架构](../../docs/architecture.md)
- [工程与文档规范](../../docs/conventions.md)
- [Phase 3.3](../../docs/phase-3/phase-3.3.md)
- [Model Contracts](contracts/model/README.md)
- [Tool Contracts](contracts/tool/README.md)
- [AgentLoop Contracts](contracts/agent-loop/README.md)
- [Execution Contracts](contracts/execution/README.md)
- [Agent Contracts](contracts/agent/README.md)
- [本模块变更时间线](changes.md)
