# Runtime — 实际能力运行时层 — 变更记录

> 本文件仅记录 **`src/runtime/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`runtime.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

Phase 0 创建说明文档建立了职责基线；实际能力变更按时间追加如下。

### 2026-12-09 — Phase 3.3 Steer 可重放事务事实

- 主题 ID：`runtime.persistence.steer.phase-3.3`
- 变更前：Runtime Persistence 只支持 Follow-up 消费与 Inbox 取消，不能投影运行目标的控制输入结果。
- 变更后：复用既有 Journal、Session Event Log 与 Inbox Log 原子保存 Steer 创建、接受和终态转交，并从已提交事实重建唯一 ACCEPTED/REROUTED 结果。
- 修改原因：COMMITTED 必须继续作为跨文件事务和 Loop 可见性的唯一依据，不能为 Steer 建立第二套存储或恢复机制。
- 影响范围：[Persistence 记录](persistence/changes.md)及 Agent/Application 读取方；不改变 Roll Forward 副作用边界，也不恢复未完成 Execution。
- 依据/验证：Phase 3.3 接受/转交 COMMITTED 后故障、重启重放和幂等专项。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)

### 2026-12-08 — Phase 3.2 可重放取消事实

- 主题 ID：`runtime.persistence.queue-control.phase-3.2`
- 变更前：Runtime Persistence 只保存 Phase 3.1 Inbox 三态事实。
- 变更后：同一 Inbox Log/envelope 接受 `CANCELLED`，Execution Projection 派生既有事件时间；Journal 与 Roll Forward 协议不变。
- 修改原因：取消成功必须有跨重启可验证事实，Queue View 不应自行维护时间或状态。
- 影响范围：[Persistence 记录](persistence/changes.md)及 Agent/Application 读取方。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)

### 2026-12-04 — Phase 3.1 Inbox Item 全局身份边界

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：per-Session 生命周期锁无法原子保护跨 Session 共用的 `inboxItemId` 命名空间。
- 变更后：Persistence Write Coordinator 在 `CREATED` 的 PREPARED 前通过专用全局 scope 判重并保留身份，冷启动从 committed facts 重建索引。
- 修改原因：避免自定义 ID 工厂碰撞造成两个合法事务和不可重放的全局 Projection。
- 影响范围：Runtime Persistence 与 Agent Inbox；不改变 Journal 数据格式、普通 Inbox 跨 Session 并行度或后续阶段边界。
- 依据/验证：Phase 3.1 双 Session 屏障与重启重复提交测试。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)。

### 2026-12-04 — Phase 3.1 Session 生命周期可靠性边界

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：Persistence 只保证每 Session 写入顺序，不能覆盖 Agent 在异步提交前后的 Projection/Lease 校验窗口。
- 变更后：Persistence 能力域增加共享 per-Session Lifecycle Coordinator，供 Inbox 完整业务操作与 Session 删除共同持有；物理 Write Coordinator 与业务生命周期锁职责分离。
- 修改原因：修复提交/删除及 Lease 到期/Consume 竞态，保持日志可重放和已受理输入可调度。
- 影响范围：Persistence/Agent/Application；不增加新事务系统、分布式锁或 Execution Recovery。
- 依据/验证：Phase 3.1 两项确定性故障门控及全仓回归。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)。

### 2026-12-02 — Phase 2.6.1 Agent Skills Parser / Validator

- 主题 ID：`runtime.skill.parser.phase-2.6.1`
- 变更前：Runtime 仅把 Skill 列为后续能力，没有可执行源码或输入验证边界。
- 变更后：新增独立 Skill 能力域，安全读取精确 `SKILL.md`，解析受限 YAML Frontmatter 和 Markdown，验证公开规范字段、目录同名、资源目录入口并返回结构化诊断。
- 修改原因：为 Discovery、不可变 Generation 和注册流程建立无副作用、可复用的确定性入口，同时明确 `allowed-tools` 不改变 Easy Agent 权限。
- 影响范围：Runtime Skill、根公共导出、生产依赖和离线测试；未修改 Tool/Execution/Context/Persistence/Workspace/Application/CLI，也未进入 2.6.2。
- 依据/验证：[Phase 2.6 §11.2](../../docs/phase-2/phase-2.6.md)、[Skill 时间线](skill/changes.md)；最终命令结果见本次任务交付。
- 现行说明：[Skill README](skill/README.md)。

### 2026-12-01 — Phase 2.5.8 最小 Context Manager

- 主题 ID：`runtime.context.phase-2.5.8`
- 变更前：Runtime 保存完整 Artifact/ToolResult，但模型链只消费既有字符串。
- 变更后：新增通用 Context 能力域；文本/JSON 投影、重复 JSON 抑制、Resource Link 不抓取、图片/音频 Artifact 降级、最新结果优先预算裁剪与文本-only Provider 声明。
- 修改原因：完整结果是事实，模型可见输入必须是能力和预算约束下的派生视图。
- 影响范围：Runtime Context/Model、Execution Loop、Persistence Message Projection 与 Composition。
- 现行说明：[Context](context/README.md)、[Model](model/README.md)。

### 2026-12-01 — Phase 2.5.7 Artifact 与可靠 ToolResult

- 主题 ID：`runtime.tool-result.phase-2.5.7`
- 变更前：多类型 MCP 结果无法可靠保存，确认结果与 Workspace settled 是分离事务。
- 变更后：新增通用 Artifact Store、多类型 ToolResult Materializer、完整结果 Projection/重启校验及 Session+Workspace 组合提交；孤儿仅审计不自动删除。
- 修改原因：落实 Phase 2.5 完整结果、Hash 一致性、写失败不产生成功和 Roll Forward 安全边界。
- 影响范围：Runtime Artifact/MCP/Tool/Persistence、Harness 通用契约、Execution 快照与 Composition 注入。
- 现行说明：[Artifact](artifact/README.md)、[MCP](mcp/README.md)、[Persistence](persistence/README.md)。

### 2026-12-01 — Phase 2.5.6 MCP 可靠调用边界

- 主题 ID：`runtime.mcp.reliable-call.phase-2.5.6`
- 变更前：MCP Registry/Generation 已完成，正式工具执行因 Workspace 写安全缺口保持关闭。
- 变更后：MCP 写调用复用统一审批、锁、超时/取消并增加持久化 intent/settled/UNSAFE；固定 Workspace 策略生效，正式默认执行链开放且不自动重发。
- 修改原因：满足 Phase 2.5 第六步可靠执行与冷启动安全要求。
- 影响范围：MCP、Tool、Workspace、Persistence、Composition/Application；Artifact 未提前实现。
- 现行说明：[MCP README](mcp/README.md)。

### 2026-12-01 — Phase 2.5.5 MCP Registry 与持久化投影

- 主题 ID：`runtime.mcp.registry.phase-2.5.5`
- 变更前：MCP 动态管理仅进程内；Persistence 只处理 Session/Workspace 目标。
- 变更后：MCP Registry 复用全局 Journal/Projection，严格提交后才同步 Client Manager；Workspace lifecycle 同时协调 Session 与 MCP 引用。
- 修改原因：完成重启一致性、首次导入与 Workspace 删除竞态要求，同时保持 MCP 细节不进入通用 Harness 契约。
- 影响范围：Runtime MCP/Persistence；详见 [MCP 时间线](mcp/changes.md) 与 [Persistence 时间线](persistence/changes.md)。
- 现行说明：[README.md](README.md)、[MCP README](mcp/README.md)、[Persistence README](persistence/README.md)。

### 2026-12-01 — Phase 2.5.4 Tool Binding 与 MCP Generation

- 主题 ID：`runtime.mcp.generation.phase-2.5.4`
- 变更前：MCP 目录静态发布且调用当前连接，Tool Runtime 无 Execution 级资源 Lease。
- 变更后：通用 Registry/Executor 支持 Binding；MCP Manager/Adapter 以 Generation 原子发布并排空旧引用，支持进程内 Server 增删改启停。
- 修改原因：旧 Execution 必须在 disable/update/remove 后继续使用原 Spec、Handler 和连接，新 Execution 只见最新目录。
- 影响范围：Runtime Tool/MCP、Execution Loop 与 Harness Tool；正式入口和持久化 Registry 留到 2.5.5。
- 现行说明：[MCP README](mcp/README.md)、[Tool README](tool/README.md)。

### 2026-11-30 — Phase 2.5.3 MCP Tool Adapter 与统一执行链

- 主题 ID：`runtime.mcp.tool-adapter.phase-2.5.3`
- 变更前：MCP Client Manager 只提供连接和发现目录，不能通过现有 Tool Runtime 调用。
- 变更后：新增稳定名称/原始名映射、Schema 与审批策略预检、单次 SDK Tool Call、Tool Handler 及安全结果投影；MCP Tool 进入既有 Registry/Guarded Executor/Approval/Loop 链路。
- 修改原因：完成 Phase 2.5.3，同时保持 MCP SDK 与 Harness 通用 Tool 契约解耦。
- 影响范围：Runtime MCP 公共导出和测试；未修改 Harness Tool 公共契约，未接入默认 Composition/Application/CLI，也未提前实现 2.5.4 Generation。
- 依据/验证：详见 [MCP 时间线](mcp/changes.md) 与本次任务交付。
- 现行说明：[README.md](README.md)、[MCP README](mcp/README.md)。

### 2026-11-30 — Phase 2.5.2 MCP Client Manager 与工具发现

- 主题 ID：`runtime.mcp.client-manager.phase-2.5.2`
- 变更前：MCP 只有单连接 SDK/Transport 基础设施。
- 变更后：Runtime 增加共享 Client Manager，提供多 Server 故障隔离、有限退避重连、分页工具发现、限制校验、变化通知和原子不可变目录；断连工具只保留诊断描述，不再对新调用方发布。
- 修改原因：完成 Phase 2.5.2，同时把 SDK 生命周期与后续 Tool Adapter/Execution Binding 隔离。
- 影响范围：Runtime MCP 公共导出和测试；未修改 Harness Tool 公共契约，未接入 Composition Bootstrap、Application 或持久化。
- 依据/验证：详见 [MCP 时间线](mcp/changes.md) 与本次任务交付。
- 现行说明：[README.md](README.md)、[MCP README](mcp/README.md)。

### 2026-11-30 — Phase 2.5.1 MCP 连接基础设施

- 主题 ID：`runtime.mcp.transport.phase-2.5.1`
- 变更前：Runtime 仅将 MCP 列为未来能力，没有 SDK、Transport 或连接抽象。
- 变更后：新增独立 `runtime/mcp` 能力域，使用官方 Client SDK v2.4.0，提供安全配置、stdio / Streamable HTTP、Legacy / Auto / Modern、最小 Capabilities、关闭自动 `input_required`、连接清理及错误映射。
- 修改原因：按 Phase 2.5.1 建立后续 Client Manager 与 Tool Adapter 可复用的 SDK 边界，同时不把 SDK 类型泄漏到 Harness/Execution。
- 影响范围：Runtime MCP、Composition 配置、依赖与测试；没有 ToolRegistry、Application、Registry 或持久化行为。
- 依据/验证：详见 [MCP 时间线](mcp/changes.md) 与本次任务交付。
- 现行说明：[README.md](README.md)、[MCP README](mcp/README.md)。

### 2026-11-21 — 新增 Logging 基础设施

- 主题 ID：`runtime.logging`
- 变更前：Runtime 只有职责文档，没有基础设施或业务实现。
- 变更后：新增 Logging 子能力域与本地 README/changes，提供统一 Logger、Pino 适配、四级结构化日志、Error 序列化、子 logger、环境阈值、stderr 和脱敏。
- 修改原因：用户要求在 Phase 0 基线上先实现 Logging，供后续模块共享。
- 影响范围：`src/runtime/logging` 与 Logging 测试；未实现 Model、Agent、Loop、Session 或 Tool。
- 依据/验证：按公共接口、输出行为和安全边界执行离线测试；详情见 [Logging 时间线](logging/changes.md)，最终结果见项目验收记录。
- 现行说明：[README.md](README.md)、[Logging README](logging/README.md)。

### 2026-11-21 — 落地复用统一 Logging 的 Model 能力域

- 主题 ID：`runtime.model-system`
- 变更前：Runtime 已有统一 Logging 基础设施，尚无 Model 能力实现。
- 变更后：新增 Model 子能力域及本地 README/changes，提供实现 Harness ModelClient 的 OpenAI-compatible 客户端；支持非流式、SSE、工具调用、参数映射、错误、取消、超时与多请求并发，并复用 Logger 记录每次请求的开始、完成、取消和失败。
- 修改原因：用户授权 Phase 1.1，模型访问能力遵循已建立的工程与日志规范。
- 影响范围：`src/runtime/model`、模型及日志集成测试；既有 Logging 契约保持不变，其余 Runtime 能力等待后续授权。
- 设计边界：请求级关联 ID 和状态独立，日志仅包含安全元数据；logger 初始化和写入故障不能改变模型结果。
- 依据/验证：公共契约、协议转换、并发隔离和日志生命周期的离线测试；详情见 [Model 时间线](model/changes.md)，跨模块摘要见 [项目级日志](../../docs/changes.md)。
- 现行说明：[README.md](README.md)、[Model README](model/README.md)。

### 2026-11-22 — 增加本地 Tool Runtime 能力域

- 主题 ID：`runtime.tool-system`
- 变更前：Runtime 已有 Logging 与 Model System，模型可以生成工具调用数据，但没有本地工具注册和执行能力。
- 变更后：新增 Tool 子能力域及本地 README/changes，实现 Registry、Executor、Ajv draft-07 严格参数校验、取消/超时、并发与注册快照，以及复用既有 Model 类型的数据转换。
- 修改原因：用户确认 Phase 1.2 在 Agent Loop 之前实现独立工具能力；公共契约基础验收通过后再落地 Runtime。
- 设计边界：不自动重试，不保证 Handler 被强制终止或副作用被回滚；工具数据桥不调用模型，不实现 Phase 1.3 Loop 或工具治理平台。
- 影响范围：`src/runtime/tool`、Tool 公共契约和离线测试；Model 1.1 源码和契约未修改，Logging 继续作为既有基础设施复用。
- 依据/验证：注册、Schema、执行、控制、快照、并发及 Bridge 离线测试；细节见 [Tool 时间线](tool/changes.md)，全局摘要见 [项目记录](../../docs/changes.md)。
- 现行说明：[Tool README](tool/README.md)、[README.md](README.md)。

### 2026-11-22 — 接受流式工具片段中的空白标识

- 主题 ID：`runtime.model-system`
- 变更前：Model 流式组装把工具片段里的 `null` 或空白 `id` / `name` 当作非法响应。
- 变更后：空白标识视为尚未提供，已确定值保持不变；结束时仍要求有效 id、name 和 arguments。
- 修改原因：兼容接口的后续工具片段会重复空标识，导致真实模型的流式工具调用无法完成。
- 影响范围：`src/runtime/model` 的流式组装与离线测试；公共 Model 契约未改。
- 依据/验证：细节见 [Model 时间线](model/changes.md)。
- 现行说明：[Model README](model/README.md)。

### 2026-11-24 — 接受工具调用中的 null 占位字段

- 主题 ID：`runtime.model-system`
- 变更前：OpenAI-compatible 适配器把 `tool_calls: null`、空 `type` 和 `arguments: null` 判为非法响应。
- 变更后：这些值表示该片段尚未提供字段；有效工具调用仍必须在结束时具备 id、name 和 arguments 字符串。
- 修改原因：真实 `qwen-max` 的工具流使用 `null` 占位，Phase 1.6 的 `add` 调用因此在模型解析阶段失败。
- 影响范围：`src/runtime/model` 的响应映射与离线测试；公共 Model 契约未改。
- 依据/验证：细节见 [Model 时间线](model/changes.md)。
- 现行说明：[Model README](model/README.md)。

### 2026-11-24 — Runtime Model 增加路由与 Responses

- 主题 ID：`runtime.multi-model-routing`
- 变更前：Runtime Model 仅提供 Compatible Adapter。
- 变更后：父模块纳入 Registry/Router 与 Responses Provider 说明；细节见 Model 子模块。
- 修改原因：Phase 2.1。
- 依据/验证：见 [Model 时间线](model/changes.md)。
- 现行说明：[Model README](model/README.md)。

### 2026-11-25 — Phase 2.2 Workspace / Approval / 内置工具

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：Runtime 无 Workspace/Approval 子域；Tool 仅有 DefaultToolExecutor 与 demo 级用法。
- 变更后：新增 workspace、approval 能力域；Tool 增加 GuardedToolExecutor、注册元数据与 FileSystem/Terminal 内置工具。
- 修改原因：Phase 2.2 本地受控执行。
- 影响范围：Runtime 父说明及子模块；详见各子模块 changes。
- 现行说明：[README.md](README.md)、[Workspace](workspace/README.md)、[Approval](approval/README.md)、[Tool](tool/README.md)。

### 2026-11-26 — Phase 2.4 Persistence 能力域

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：无 Journal / Event Log；UNSAFE 仅内存。
- 变更后：新增 `persistence/` 子域（Journal、Coordinator、Roll Forward、Projection、Bridge）；Tool/Terminal 接入严格提交门槛。
- 修改原因：Phase 2.4 本地可靠持久化与冷启动重建。
- 影响范围：Runtime 父说明及 persistence/tool/workspace；详见 [persistence/changes.md](persistence/changes.md)。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)。

### 2026-12-03 — Phase 3.1 Persistence Inbox 扩展

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：Runtime 只保存 Session Execution/交互事实，没有独立输入生命周期流。
- 变更后：现有 Persistence 增加 Session Inbox Log target、重放和与 Execution Event 的组合事务；不新增事务引擎。
- 修改原因：Follow-up 的创建/消费/Lease 必须继续以同一 Journal 为提交依据。
- 影响范围：Persistence 子域；详见 [persistence/changes.md](persistence/changes.md)。
- 现行说明：[README.md](README.md)、[Persistence README](persistence/README.md)。

### 2026-12-02 — Phase 2.5 MCP 能力域完成验收

- 主题 ID：`runtime.mcp.phase-2.5.complete`
- 变更前：MCP 已具备连接、可靠调用、Artifact 与 Context 投影，但正式动态管理和安全调用历史未开放。
- 变更后：完成动态 durable 配置发布、Application/CLI 管理、安全 Trace、故障注入与全量回归；正式能力继续要求 `persistence.dataDir`。
- 修改原因：完成 Phase 2.5.9～2.5.11，同时保留通用 Tool/Artifact/Context 契约与 MCP SDK 隔离。
- 影响范围：Runtime MCP/Persistence、Application、Composition 与文档；未实现 Phase 2.3 或后续阶段。
- 首次验收历史快照：darwin 完整 416/416；最新回归见 [验收报告](../../docs/phase-2/phase-2.5-acceptance.md)；Linux/Windows 未实测。
- 现行说明：[README.md](README.md)、[MCP README](mcp/README.md)。

### 2026-12-02 — Phase 2.5 五项复查修复

- 主题 ID：`runtime.mcp.review`
- 变更前：豁免无法重新授权、调用版本未持久化、投影突破预算、JSON 特殊键丢失。
- 变更后：按来源/契约维护豁免并支持显式更新；通用 Binding provenance 写入调用；正文/标记/后缀共享预算；复制与持久化保留特殊键。
- 修改原因：落实已确认的授权、快照、完整事实与预算设计。
- 第一轮复查历史快照：完整 420 项通过；最新结果见 [验收报告](../../docs/phase-2/phase-2.5-acceptance.md)。详细记录见 [MCP](mcp/changes.md)、[Tool](tool/changes.md)、[Context](context/changes.md)、[Persistence](persistence/changes.md)。

### 2026-12-02 — 第二轮 Phase 2.5 加固验收

- 主题 ID：`runtime.mcp.hardening`
- 变更前：配置特殊键、调用不确定性、HTTP/定义容量与终端展示存在复查缺口。
- 变更后：字典只使用自有属性；明确调用阶段/Outcome；接收、复制和解码前限制容量；完整定义限制与控制字符防护。
- 原因：落实可靠调用与有限资源边界，不改变十三项决策。
- 最新验证：typecheck/lint/build 与 426/426 测试通过；416/420 已明确标注历史快照。
- 模块记录：[MCP](mcp/changes.md)、[Tool](tool/changes.md)、[Persistence](persistence/changes.md)；现行结论见 [验收报告](../../docs/phase-2/phase-2.5-acceptance.md)。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：Journal 重建执行与工具事实，不投影恢复进度。
- 变更后：Persistence 在同一 Session Event Log 追加恢复事实，Tool 提供显式安全声明与调用证据。Workspace UNSAFE 与未结活动继续由原 Registry 恢复。
- 原因与影响：为上层提供恢复依据，Runtime 不重放外部调用。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 执行事实与调用关联

- 变更前：工具结果与调用主要通过模型提供的 ID 关联。
- 变更后：记录单次调用标识，提供按事件关联的投影。
- 原因与影响：防止校验失败污染已完成调用，历史事件保持原样。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，原审批依赖进程内通知。
- 变更后，ApprovalService 借助 Persistence 投影管理持久化请求，Tool Runtime 仍负责派发和结果。
- 原因与影响为使重启查询与既有 Workspace 安全机制协作。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

复合读取故障下可能重复落盘，正常写活动可能误阻断。Session 复核和 Workspace 活动归属检查分别解决这两个问题，未改变 Journal 与工具执行边界。

复合故障与跨 Session 访问回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.5 写锁与结果结算

之前 Handler 结束与持久化结算之间存在无锁窗口，可能误取消同一 Workspace 的其他审批。通用写工具钩子改为锁内结算，保留原有审批、Journal 和 UNSAFE 规则。

MCP、Skill 与审批联合回归通过 49/49，含结果事务暂停和提交失败两个跨 Session 用例。

### 2026-12-16 — Phase 3.6 会话分支

此前只投影最新会话上下文。为可验证地恢复分支，补充完成事件引用和来源校验，保留原事务及运行时安全边界。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

此前分支只核验完成事件，工具目录也无法区分临时隐藏。现在联用 [Persistence](persistence/changes.md) 的严格重放和 [Skill](skill/changes.md) 的绑定信息，避免缺失事实和动态配置影响分支。见[复验记录](../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。

### 2026-12-16 — Phase 3.6 普通刷新与冷启动校验

冷启动与普通刷新此前可能应用未在 Journal 登记的删除。[Persistence](persistence/changes.md) 将固定操作校验覆盖所有投影重放，防止无效删除改变子分支和 Workspace 引用。联合专项 42/42，全量 600/600。

### 2026-12-18 — Phase 3.7 取消资源回收

主题 `runtime.guarded-tool-executor`。原有取消等待结束后仍可能保留计时器或退出监听。现在由各等待点在结算时回收，保留锁和 UNSAFE 安全边界。三项最小复现及 Phase 2 回归通过，详见 [Tool 记录](tool/changes.md)。

### 2026-12-18 — 第三个 MVP v0.3.0

更新 Runtime 能力清单，区分已验收的持久化与审批能力和仍在规划中的 Memory、Event Bus、OS Sandbox。[MCP](mcp/changes.md) 客户端版本从 `0.2.0` 同步至 `0.3.0`，无协议或存储格式变更。
