# Easy Agent 功能路线图与设计预留

> [Phase 3 COMPLETE](phase-3/phase-3.md) · 第三个 MVP [v0.3.0](releases/v0.3.0.md) · 2026-12-18。Phase 2.3 HTTP API / SSE 继续暂缓。后续工作需另行授权。

## 一、阶段划分

| 阶段                                         | 目标                 | 主要交付                                                              | 状态                     |
| -------------------------------------------- | -------------------- | --------------------------------------------------------------------- | ------------------------ |
| **Phase 0**                                  | 工程初始化与架构骨架 | TypeScript/Node.js、质量脚本、目录规范与文档                          | 已完成                   |
| **Logging 基线**                             | Phase 1 前的统一日志 | Logger、Pino stderr、等级/错误/脱敏与离线测试                         | 已完成                   |
| [Phase 1.1](phase-1/phase-1.1.md)            | Model System         | 模型契约、Chat Completions、流式/Tool Calling、并发及日志             | 已完成（v0.1.0）         |
| [Phase 1.2](phase-1/phase-1.2.md)            | Tool Runtime         | 工具契约、Registry/Executor、严格 Schema、结果与桥接、取消/超时和并发 | 已完成（v0.1.0）         |
| [Phase 1.3](phase-1/phase-1.3.md)            | Agent Loop           | 通用契约、DefaultAgentLoop、流式模型、串行工具、完整上下文            | 已完成（v0.1.0）         |
| [Phase 1.4](phase-1/phase-1.4.md)            | Execution Engine     | 任意 Loop 驱动、内存状态/事件/结果、取消及有界快照                    | 已完成（v0.1.0）         |
| [Phase 1.5](phase-1/phase-1.5.md)            | Agent Management     | 内存 Session、FIFO、上下文提交、取消和独立事件/结果观察               | 已完成（v0.1.0）         |
| [Phase 1.6](phase-1/phase-1.6.md)            | Composition + CLI    | 统一 Service、配置与默认装配、本地 CLI、资源清理和端到端集成          | 已完成（v0.1.0）         |
| [Phase 2.1](phase-2/phase-2.1.md)            | 多模型与 Provider    | Registry/Router、Providers 配置、Session/CLI 切换、Responses Provider | 已完成（v0.2.0）         |
| [Phase 2.2](phase-2/phase-2.2.md)            | 工具 / Workspace     | FileSystem/Terminal、Workspace 锁与 UNSAFE、审批、CLI 闭环            | 已完成（v0.2.0，darwin） |
| **Phase 2.3**                                | HTTP/SSE             | 远程 Application API                                                  | 暂缓（待授权）           |
| [Phase 2.4](phase-2/phase-2.4.md)            | 持久化与恢复事实     | Journal、Event Log、Projection、UNSAFE、冷启动重建                    | 已完成（v0.2.0，darwin） |
| [Phase 2.5](phase-2/phase-2.5.md)            | MCP Tools            | SDK/Transport、动态管理、可靠调用、Artifact、Context、CLI             | 已完成（v0.2.0，darwin） |
| [Phase 2.6](phase-2/phase-2.6.md)            | Agent Skills         | 本地发现、Generation/Registry、激活、资源、脚本预备、Context 与 CLI   | 已完成（v0.2.0，darwin） |
| [Phase 3.1](phase-3/phase-3.1.md)            | Inbox / Follow-up    | append-only Inbox、Claim/Lease、原子消费、FIFO、重启恢复              | 已完成（v0.3.0，darwin） |
| [Phase 3.2](phase-3/phase-3.2.md)            | Queue Query / Cancel | 权威队列组合、Inbox CANCELLED、统一取消、CLI 与竞争故障注入           | 已完成（v0.3.0，darwin） |
| [Phase 3.3](phase-3/phase-3.3.md)            | Steer                | 指定 Execution、Step 边界接受、原子投影、终态 Follow-up 转交          | 已完成（v0.3.0，darwin） |
| [Phase 3.4](phase-3/phase-3.4-acceptance.md) | Execution Recovery   | 显式恢复、Attempt 投影、取消与安全交接                                | 已完成（v0.3.0，darwin） |
| [Phase 3.5](phase-3/phase-3.5-acceptance.md) | Approval / HITL      | 持久化决定、查询、显式恢复重发                                        | 已完成（v0.3.0，darwin） |
| [Phase 3.6](phase-3/phase-3.6-acceptance.md) | Session Tree         | 不可变上下文引用、多级分支、来源查询和 CLI                            | 已完成（v0.3.0，darwin） |
| [Phase 3.7](phase-3/phase-3-acceptance.md)   | 集成验收             | 可靠性、故障注入、重启和全量回归                                      | 已完成（v0.3.0，darwin） |
| **后续阶段**                                 | 扩展与可靠运行能力   | Memory、Sandbox、多 Agent、Web UI 等                                  | 规划（待授权）           |

上一里程碑为[第二个 MVP v0.2.0](phase-2/phase-2.md)。本次已完成 Phase 3.1～3.7，版本定为 `v0.3.0`。[Phase 3 验收报告](phase-3/phase-3-acceptance.md)记录本机回归、故障注入与适用范围。MCP 和 Skill 平台限制分别见 [Phase 2.5 验收](phase-2/phase-2.5-acceptance.md) 与 [Phase 2.6 验收](phase-2/phase-2.6-acceptance.md)。历史决策见[项目记录](changes.md)。

阶段切换需用户明确决定；不要把未来功能当成“顺手实现”。

## 二、能力边界与未来计划

| 领域                           | 未来计划                             | 当前工作基线的处理                                                        |
| ------------------------------ | ------------------------------------ | ------------------------------------------------------------------------- |
| Logging                        | 统一运行日志和按需扩展               | Model/Tool 生命周期复用既有门面；不实现轮转/远端服务/tracing              |
| Agent / Session                | 会话管理、交互历史和任务协调         | Session FIFO 与持久化历史/冷启动重建已实现                                |
| Execution                      | Engine / Loop、执行实体与控制        | Loop/Engine 已完成；由 SessionAgent 内部唯一消费                          |
| Model                          | 多 Provider、路由与原生协议扩展      | 已实现 Compatible + Responses、Registry/Router 与显式模型表               |
| CLI                            | 交互、配置模型、连续问答             | 已实现本地多轮对话、队列控制、Steer、审批、显式恢复和会话分支             |
| Tool                           | 工具注册、校验、调用、结果处理       | 独立执行能力已完成；由默认 Loop 按批次顺序串行调用                        |
| HTTP / SSE / SDK               | 远程调用、流式事件与开发者集成       | 本地 Application Service 已实现，HTTP/SSE 延期，未发布正式 SDK            |
| Context / Memory               | 历史、Token 预算、压缩、记忆         | 最小 Context/Capabilities 与 Token 预算已实现；Memory 未实现              |
| Event / Persistence            | 可靠事实、分发、历史查询、重放与恢复 | Journal/Event Log/Projection 已实现；Event Bus 未实现                     |
| Inbox / Scheduler              | Follow-up / Steer、串行与排队        | Phase 3.1/3.2/3.3 已实现 Follow-up、权威队列查询/取消与 Steer             |
| MCP / Skill                    | 外部能力接入和 Skill 执行            | MCP Tools 与本地 Agent Skills 已实现；MCP 高级能力、远程 Skill 管理未实现 |
| Workspace / Resource / Sandbox | 持久化空间、资源和隔离环境           | Workspace 已实现；OS Sandbox 未实现                                       |
| Approval / Governance          | 审批、权限、安全与限制               | 持久化审批已实现；不新增 Tool Permission ACL                              |
| Recovery                       | 执行核实、崩溃恢复与继续推进         | Inbox Projection/Lease 恢复已实现；显式 Execution Recovery 已实现         |
| Session Tree                   | 分支与历史                           | 锚点继承和多级分支已实现，共享实时 Workspace，未实现文件快照              |
| Agent Loop 扩展                | Planning Loop、多 Agent 等           | 不实现                                                                    |
| Web UI                         | 图形化入口                           | 不实现                                                                    |

## 三、已确认、尚待逐步落地的设计方向

已交付的行为由[阶段总览](phase-3/phase-3.md)与各模块现行说明维护。

- 核心执行概念：Session、Execution、Turn、Step、Attempt；Step 是逻辑步骤，Attempt 是实际尝试。
- 同一 Session 的活动执行串行，不同 Session 允许并发；本阶段不增加复杂全局调度。
- Agent Layer 负责任务协调，Loop 负责策略，Execution Engine 负责执行机制，Runtime 提供能力实现。
- Follow-up 已在 Phase 3.1 进入持久化 Inbox，后续原子创建新 Execution，同一 Inbox Item 与 Execution 建立幂等关联。
- 队列查询与取消已在 Phase 3.2 组合 Inbox/Scheduler/Execution 权威事实；不维护全局 position，不把运行中取消请求误作最终取消。
- Steer 已在 Phase 3.3 落地：必须指定目标 Execution，只在 Step 边界接受，不强制打断正在进行的模型或工具调用；目标已终止时可靠、幂等地转为 Follow-up。
- Approval 是独立实体，Step 引用 Approval；审批同意不等于操作执行成功。
- Recovery 依据已记录事实恢复，不重写历史执行记录。
- 完整状态机、事务与持久化协议在对应阶段通过代码和测试逐步确定。

如果后续设计改变，遵守 [`conventions.md`](conventions.md) 的文档规则：本模块实现变化更新就近 `README.md` 和 `changes.md`；全局/跨模块决定在 [`docs/changes.md`](changes.md) 追加决策摘要与相关模块链接。
