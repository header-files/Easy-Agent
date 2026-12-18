# Runtime — 实际能力运行时层

> 模块级现行说明。只描述本模块的职责、现状、约束与相关计划；全局架构请见 [`docs/architecture.md`](../../docs/architecture.md)。

## 模块定位

第二轮 Phase 2.5 复查补齐配置字典特殊键、明确调用阶段/Outcome、HTTP/SSE 解析前接收上限、解码前 Base64 容量预检及整个工具定义限制。Trace 的不确定性来自持久化阶段，confirmed 与可靠结果共同提交；接收上限不替代完整进程内存配额。细节见 MCP、Tool、Persistence 模块。

Phase 2.5 复查修复：动态工具 Binding 固定通用 provenance 并随 tool/call 保存；MCP 授权按来源/契约而非连接代次生效，并支持显式更新重新授权；Context 文本预算包含标记与 Artifact 后缀；结果复制与持久化序列化保留合法 JSON 特殊键。细节与回归证据见各能力域 README/changes。

按能力域提供模型、工具、MCP、Skill、Memory、Event、Persistence、Sandbox 等实际运行能力，优先支持独立替换。Phase 2.6 已完成本地 Skill 全链路并纳入 `v0.2.0` 基线。

## 负责的内容

- Logging：统一 Logger 门面、结构化输出、模块与子日志、环境级别和安全序列化。
- Model Runtime：模型适配、调用与 Provider 实现，通过既有 Logger 门面记录请求生命周期。
- Tool Runtime：本地工具注册、参数校验、执行控制和 Model 数据桥接。
- Workspace / Approval：进程内 Workspace 管理、读写锁、UNSAFE 与审批门控（Phase 2.2）。
- Persistence：Transaction Journal、Session Event/Inbox Log、Workspace/MCP/Skill Registry、跨目标事务、Roll Forward、Projection、Inbox/删除共享的 per-Session Lifecycle Coordinator、PREPARED 前的全局 Inbox Item 身份门槛，以及 Phase 3.2 `CANCELLED` 重放。
- Artifact：Phase 2.5.7 提供 SHA-256 内容寻址、原子发布、容量/完整性校验与非破坏性孤儿审计。
- Context：Phase 2.5.8 提供能力感知、受 Token Budget 约束的 ToolResult 请求级派生投影。
- MCP：Phase 2.5 已完成官方 SDK v2、Transport/协议策略、Client Manager、原子目录/Tool Adapter、Execution Binding、Server Generation、严格持久化 Registry、Workspace 写活动安全、完整多类型结果及 Application/CLI 管理。
- Skill：提供 Agent Skills Parser、受限 Discovery、不可变 Generation、Journal Registry/信任、Execution Binding/Lease、Activation、Resource Reader 与审批式 Script Staging。
- Event Bus、Resource、Sandbox 等其他实际服务，在后续对应阶段开发。

## 不负责的内容

- 决定全局 Agent 执行策略。
- 要求开发者替换整个 Runtime 才能替换单个 Provider。
- 提供全局 DI、完整 tracing 或分布式调度。

## 当前实现状态

**Phase 2 / `v0.2.0` Runtime 基线保持不变；Phase 3.1/3.2 在同一 Persistence 能力域增加 Session Inbox 原子消费与取消终态，不增加数据库、消息队列或副作用重放。**

- [`logging/index.ts`](logging/index.ts) 提供供应商无关的 Logger 与 Pino 实现，支持四级结构化日志、错误信息、子 logger、环境级别、stderr 和脱敏，行为详见 [Logging README](logging/README.md)。
- [`model/index.ts`](model/index.ts) 提供 `OpenAICompatibleModelClient`、`OpenAIResponsesModelClient`、`DefaultModelRegistry` 与 `ModelRouter`，行为详见 [Model README](model/README.md)。
- [`tool/index.ts`](tool/index.ts) 提供 DefaultToolRegistry、DefaultToolExecutor、`GuardedToolExecutor`、内置 FileSystem/Terminal 工具与 Model Bridge；行为详见 [Tool README](tool/README.md)。
- [`workspace/index.ts`](workspace/index.ts) 提供 WorkspaceManager、AccessCoordinator、PathResolver；详见 [Workspace README](workspace/README.md)。
- [`approval/index.ts`](approval/index.ts) 提供进程内 ApprovalService；详见 [Approval README](approval/README.md)。
- [`persistence/index.ts`](persistence/index.ts) 提供 Journal、Coordinator、Roll Forward、Projection 与 PersistenceBridge；详见 [Persistence README](persistence/README.md)。
- [`mcp/index.ts`](mcp/index.ts) 提供 MCP 配置、SDK/Transport Adapter、Client Manager、不可变工具目录、稳定名称映射、原子 ToolRegistry 发布、Generation Lease 和严格持久化 Registry；详见 [MCP README](mcp/README.md)。
- [`artifact/index.ts`](artifact/index.ts) 提供不解释 MCP 的不可变内容寻址 Blob；详见 [Artifact README](artifact/README.md)。
- [`context/index.ts`](context/index.ts) 提供默认 Context Manager 与当前 Provider 的文本-only 能力声明；详见 [Context README](context/README.md)。
- [`skill/index.ts`](skill/index.ts) 提供 Parser/Discovery/Generation/Registry/Execution Runtime 与通用控制工具；详见 [Skill README](skill/README.md)。
- Model 与 Tool 复用既有 Logger，默认提供生命周期日志并允许构造时注入。日志只记录可诊断的白名单元数据；日志故障不改变结果或清理语义。

不新增 Event Bus、Docker/OS 沙箱或 HTTP 事件订阅。

## 后续实现范围

Phase 2.6 不包含远程 Skill 安装、自动更新、依赖管理或独立 Sandbox。Phase 2.3 HTTP/SSE 仍暂缓。Phase 3.1/3.2 已实现 Inbox 持久化、取消事实和队列查询所需投影；Phase 3.3 已在同一 Journal/Event Log 上实现 Steer 发送、接受与终态转交事实。

## 协作与边界

Model 与 Tool 分别通过 Harness 的 ModelClient / ToolRegistry / ToolExecutor 契约提供服务，不依赖 Agent Loop 或 Execution；调用方可以直接复用实例；Loop 使用这些契约，Engine 通过通用 AgentLoop 驱动策略，不要求 Runtime 反向依赖上层。Tool Bridge 只转换数据，不请求模型。Logging 是横向基础设施，调用方显式传入 Logger，不依赖全局容器，也不进入模型消息或流式事件协议。

## Coding Agent 开发须知

1. 开发前先阅读仓库根目录 `AGENTS.md`、[`docs/AGENT.md`](../../docs/AGENT.md)、本文件及本目录 [`changes.md`](changes.md)，并按需查阅子能力域说明。
2. 仅在用户授权的阶段实现功能，不提前创建无用业务接口或占位类。
3. 功能落地时，更新真实实现状态、入口、使用及测试方式。
4. 实质性变更同步更新就近 README 与 changes；全局或跨模块决策再关联 [`docs/changes.md`](../../docs/changes.md)。

## 验证与相关资料

`npm test` 执行 Logging、Model/Tool 公共契约、Adapter、Schema、工具执行、并发隔离、生命周期日志及工程 smoke 离线测试，不需要真实密钥或外部服务。完整质量命令见 [工程规范](../../docs/conventions.md)。

- [全局架构](../../docs/architecture.md)
- [当前阶段范围](../../docs/phase-2/phase-2.5.md)
- [Logging 说明](logging/README.md) / [时间线](logging/changes.md)
- [Model 说明](model/README.md) / [时间线](model/changes.md)
- [Tool 说明](tool/README.md) / [时间线](tool/changes.md)
- [Workspace 说明](workspace/README.md) / [时间线](workspace/changes.md)
- [Approval 说明](approval/README.md) / [时间线](approval/changes.md)
- [MCP 说明](mcp/README.md) / [时间线](mcp/changes.md)
- [Artifact 说明](artifact/README.md) / [时间线](artifact/changes.md)
- [Context 说明](context/README.md) / [时间线](context/changes.md)
- [Skill 说明](skill/README.md) / [时间线](skill/changes.md)
- [Runtime 变更时间线](changes.md)

## Phase 3.4 显式恢复

Persistence 在同一 Session Event Log 追加恢复事实，Tool 提供显式安全声明与调用证据。Workspace UNSAFE 与未结活动继续由原 Registry 恢复。

为上层提供恢复依据，Runtime 不重放外部调用。

Persistence 为恢复保留请求参数和有效工具契约，Tool 为每次调用分配独立 invocationId。模型提供的 toolCallId 可跨轮复用。

## Phase 3.5 Approval / HITL

ApprovalService 借助 Persistence 投影管理持久化请求，Tool Runtime 仍负责派发和结果。

在线审批和冷启动都使用持久化事实。在线额外核对当前写锁与活动 ID，重启不会沿用活动登记。审批提交后投影失效的会话必须先重新核实 Journal。

[审批验收与限制](../../docs/phase-3/phase-3.5-acceptance.md)

MCP 写入和 Skill 暂存持有 Workspace 写锁直至结果与 settled 共同提交并完成清理。审批仍在锁外，其他 Session 可在结算期间批准请求。

## Phase 3.6 会话分支

[Persistence](persistence/README.md) 在原有 Session Event Log 上解析来源与不可变上下文引用。Workspace、工具、Skill、审批继续由现有运行时管理，恢复分支不会重新派发模型或工具。

[核查、专项测试与限制](../../docs/phase-3/phase-3.6-acceptance.md)

冷启动、普通刷新及分支和删除前的检查统一核验 Journal 已提交操作与目标日志是否一一匹配。未登记的记录会阻止投影发布。[Skill](skill/README.md) 提供实际绑定的注册 ID 与按条件隐藏的工具名称，供 Agent 区分历史选择和临时可见性。

## Phase 3.7 集成验收

[Tool](tool/README.md) 在取消清理结束时释放计时器和等待子进程退出的监听。Workspace 清理不确定时仍先标记 UNSAFE。Journal 的提交协议与冷启动规则保持不变。见[故障注入与重放验收](../../docs/phase-3/phase-3-acceptance.md)。
