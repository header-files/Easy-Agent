# Composition / Bootstrap — 装配与启动入口 — 变更记录

> 本文件仅记录 **`src/composition/` 模块范围内** 实质性设计和实现变化。当前有效实现以 [README.md](README.md) 和代码为准；历史记录只追加不覆盖。

## 记录范围与规则

- 本模块职责、行为、内部技术方案、接口、重要问题修复或实现取舍发生实质性变化时，追加记录。
- 每条记录填写真实日期、稳定主题 ID、变更前、变更后、原因、影响范围，必要时附测试/关联决策。
- 同一主题多次修改使用同一主题 ID，**按发生时间持续追加**，不得覆盖历史。
- 纯拼写、格式化等非实质性修改不必记入。
- 跨模块或全局架构变化：同时更新涉及的模块说明，并在 [`docs/changes.md`](../../docs/changes.md) 记录全局决策摘要，链接到模块详细记录；避免双份完整内容。

## 记录模板

```markdown
### YYYY-MM-DD — <标题>

- 主题 ID：`composition.topic`
- 变更前：...
- 变更后：...
- 修改原因：...
- 影响范围：...
- 依据/验证：...（可选）
- 现行说明：[README.md](README.md)
```

## 变更时间线

### 2026-12-09 — Phase 3.3 Steer Controller 与冷启动对账装配

- 主题 ID：`composition.steer.phase-3.3`
- 变更前：Bootstrap 只把 Inbox Consumer 用作 Follow-up Scheduler 和 Queue Control 后端。
- 变更后：同一 Consumer 作为默认 Session 的 Step Boundary Controller，连接 Manager 目标状态、Application Steer 扩展和启动后的终态目标对账；Lifecycle 跟踪已受理 Steer 提交到结算。
- 修改原因：统一 Composition 根应连接现有能力，但不能复制 Inbox、Scheduler 或事务状态。
- 影响范围：Bootstrap/Lifecycle；无持久化配置时普通 Agent 路径不变，旧注入 Service/Loop 仍按能力检测兼容。
- 验证：Bootstrap/Application/CLI 与 Phase 3.3 重启专项。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 Queue Control 能力装配与生命周期包装

- 主题 ID：`composition.queue-control.phase-3.2`
- 变更前：Lifecycle 只包装 Follow-up 提交；默认 Service 没有队列查询/异步取消扩展类型。
- 变更后：默认 Bootstrap 返回 QueueControlApplicationService；Lifecycle 按能力转发只读查询，并跟踪 Inbox/Execution 异步取消直到结算。Inbox/Manager 仍由既有 Composition 根装配。
- 修改原因：关闭不能越过已受理的 durable cancel，同时不得在 Composition 复制调度或取消状态。
- 影响范围：Bootstrap 返回类型与 Lifecycle 能力包装；旧 AgentApplicationService 仍兼容。
- 验证：CLI/Application 专项及 Bootstrap 全仓回归。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Inbox Consumer 冷启动与所有权

- 主题 ID：`composition.inbox.phase-3.1`
- 变更前：Bootstrap 恢复 Session 后没有持久化输入 Consumer；Lifecycle 只包装直接 submit 和管理操作。
- 变更后：有效 Persistence + FollowUpScheduler 时装配 InboxService/FollowUpConsumer，恢复 Session 后启动各 Session drain；默认 Service/Lifecycle 暴露并跟踪 `submitFollowUp`。Consumer 在 Persistence 前逆序释放，关闭时取消并等待其创建的 Execution。
- 修改原因：PENDING/过期 Lease 必须在重启后继续推进，同时保持组件所有权和 dataDir 释放顺序明确。
- 影响范围：默认 Bootstrap、返回 Service 扩展类型与生命周期；自定义 Manager 不实现 FollowUpScheduler 时不强制适配。
- 验证：Phase 3.1 重启恢复、跨 Session 并发及 Bootstrap/生命周期全仓回归。
- 现行说明：[README.md](README.md)

### 2026-12-01 — Phase 2.5.8 装配 Context 与文本能力

- 主题 ID：`composition.context.phase-2.5.8`
- 变更前：Bootstrap 将 Router 直接注入 Loop，配置只有模型重试预算。
- 变更后：显式装配 DefaultContextManager 与文本-only Capabilities Resolver；JSON 增加 `agent.maxToolResultTokens`，默认 4096，并写入 defaultAgentLoop 扩展。
- 修改原因：请求级 ToolResult 投影需要稳定能力声明和可配置预算，且沿用既有 JSON/Composition 边界。
- 影响范围：配置、Bootstrap、示例与测试；未增加 2.5.9 MCP 管理命令。
- 验证：`tests/composition-config.test.ts`、`tests/context-manager.test.ts`。

### 2026-12-01 — Phase 2.5.7 注入持久化 Artifact Store

- 主题 ID：`composition.mcp-artifact.phase-2.5.7`
- 变更前：MCP Adapter 只获得 Registry/Workspace 安全依赖，正式入口无法保存富结果。
- 变更后：Bootstrap 将同一 Persistence Runtime 所有的 Artifact Store 注入 MCP Result Adapter；启动时已完成 Roll Forward 与引用完整性校验。
- 修改原因：正式 MCP 工具的多类型结果必须与其 Event Log/Journal 使用同一 dataDir 生命周期。
- 影响范围：默认 Bootstrap 装配；不增加 Application/CLI 管理入口，也不实现 2.5.8 能力投影。
- 验证：`tests/artifact-store.test.ts` 及正式 MCP Composition 回归。

### 2026-12-01 — Phase 2.5.6 正式 MCP Tool 安全发布

- 主题 ID：`composition.mcp-tool-publication.phase-2.5.6`
- 变更前：Bootstrap 启动 Manager 但不附加 ToolRegistry。
- 变更后：有效 Persistence/Registry/Workspace Coordinator 全部就绪后，以持久化审批和 Workspace 策略创建 Adapter并附加默认 ToolRegistry；释放时先撤发布再关闭 Manager。
- 修改原因：写 activity intent/UNSAFE 已落地，满足正式执行入口的安全前置条件。
- 影响范围：默认 Composition；自定义 Loop/Manager 不被强制注入 MCP 分支，CLI 管理命令仍未实现。
- 验证：`tests/mcp-call-safety.test.ts` 真实 stdio → Bootstrap → DefaultLoop 闭环。

### 2026-12-01 — Phase 2.5.5 MCP Registry 冷启动装配

- 主题 ID：`composition.mcp-registry.phase-2.5.5`
- 变更前：Composition 只解析 MCP JSON，不连接 Server，也没有动态配置事实来源。
- 变更后：MCP 配置要求有效 `persistence.dataDir`；Workspace 恢复后首次导入或恢复 MCP Registry，校验引用，再从 durable Projection 构建并启动 Client Manager；退出时统一关闭。
- 设计取舍：Registry 初始化后启动 JSON 不覆盖；为遵守阶段安全边界，Manager 尚不附加 ToolRegistry，待 2.5.6 intent/UNSAFE 完成后再开放正式执行。
- 影响范围：config/bootstrap/lifecycle 所有权说明；未增加 Application/CLI 管理入口。
- 验证：`tests/mcp-registry.test.ts` 与 Bootstrap/Persistence 全量回归。

### 2026-11-30 — Phase 2.5.1 识别 MCP JSON 初始配置

- 主题 ID：`composition.mcp-config.phase-2.5.1`
- 变更前：配置根节点不接受 `mcp`，没有 Transport 或协议策略配置。
- 变更后：`resolveConfig`/`loadConfig` 接受 `mcp.servers`，复用 Runtime MCP 解析器生成只含环境引用的配置；stdio 默认 Legacy、HTTP 默认 Auto。
- 修改原因：为 Phase 2.5 后续 Runtime 装配提供安全、稳定的 JSON 配置模型。
- 影响范围：配置类型、解析与测试；Bootstrap 仍不创建 MCP 连接，不开放 Tool 执行，也不要求或写入 MCP Registry。
- 验证：MCP 配置默认值、协议覆盖、HTTPS/loopback、凭据引用和非法字段测试。
- 现行说明：[README.md](README.md)；Runtime 细节见 [MCP README](../runtime/mcp/README.md)。

Phase 0 创建说明文档建立初始基线；以下随实际功能落地追加演进记录。

### 2026-11-24 — 统一配置、默认装配与应用生命周期

- 主题 ID：`composition.bootstrap`
- 变更前：只有模块职责文档，各调用方手动创建与连接 Model/Tool/Loop/Engine/Manager，没有统一配置或应用关闭边界。
- 变更后：实现纯 resolveConfig、显式 JSON / 环境加载及 CLI > 环境 > 文件 > 默认优先级；bootstrap 复用已确认组件，返回共享 Service 与幂等 dispose，注册无外部副作用的 add 工具。
- 修改原因：Phase 1.6 要求本地 CLI 和未来适配器复用统一入口与装配，不复制 Session 调度或默认 Loop 策略。
- 生命周期决定：只跟踪经 Service 提交的未结算句柄；先关闭入口、取消并等待结果，再逆序释放自有资源。无新通用 dispose 契约，借入组件不释放；自有模型工厂显式移交一次释放函数，初始化失败回滚。幂等 Promise 在调用外部取消前建立，防止重入重复收尾。
- 配置与安全：模型名必填，默认重试 2、流式 true、日志 info；连接字段只传 Adapter，重试放既有 defaultAgentLoop 命名空间。不读 .env，不回显配置原文、原始第三方错误或密钥。
- 影响范围：Composition、Application Service 生命周期包装、根公共导出、CLI 装配和离线测试；Phase 1.1～1.5 公共契约和实现保持原状，无 HTTP/持久化能力。
- 验证：配置 3 项、Bootstrap 6 项定向离线测试通过；全仓 typecheck、Lint、格式检查、构建和测试均通过，254/254 项成功（既有 216 + 本期 38）。完整结果见 [Phase 1.6](../../docs/phase-1/phase-1.6.md)，跨模块记录见 [项目变更](../../docs/changes.md)。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 默认 Skill 装配

- 主题 ID：`composition.skill.phase-2.6`
- 变更前：Bootstrap 不创建 Skill Runtime，默认 Tool/Loop/Agent/Application 无 Skill 连接。
- 变更后：有效 dataDir 下初始化并校验 Generation/Registry，建立受控发现根，发布三个 Skill Tool，把同一 Execution Runtime 注入 Loop、Agent 和 Application；生命周期包装 Skill 管理。
- 兼容与边界：无 dataDir 的普通 Agent 保持可用；不增加远程 Skill、更新器、依赖管理、Sandbox 或 HTTP 服务。
- 验证：`tests/skill-runtime.test.ts` 两条真实 Bootstrap 闭环及全量 Composition 回归。

### 2026-11-24 — Phase 2.1 Providers/Models 配置与工厂装配

- 主题 ID：`composition.multi-model-bootstrap`
- 变更前：单 `model` 配置字段与 `modelClient` / `createModelClient` 单 Provider 装配。
- 变更后：统一 `providers` / `models` / `defaultModel`；静态 `Provider Type → Factory`；按 Provider ID 创建独立实例并注入 Registry/Router；`providerFactories` 可覆盖内置工厂。删除旧单模型配置兼容与 `--base-url` 相关装配路径。非法 client 返回前已捕获的 dispose 仍参与回滚。
- 修改原因：Phase 2.1 要求 type 选实现、ID 作实例身份，并集中管理多模型注册。
- 影响范围：config/bootstrap/lifecycle、示例配置、配置与装配测试、Application 默认模型注入。
- 验证：配置/Bootstrap 定向测试与全仓 266 项通过。
- 现行说明：[README.md](README.md)；跨模块摘要见 [项目变更](../../docs/changes.md)。

### 2026-11-24 — 增加 OpenAI / Qwen / DeepSeek Compatible 厂商预设

- 主题 ID：`composition.vendor-compatible-presets`
- 变更前：仅有通用 `openai-compatible` 与 `openai-responses` 两种 type。
- 变更后：新增 `openai` / `qwen` / `deepseek` 静态工厂，复用 `OpenAICompatibleModelClient`，分别应用官方默认 baseURL 与 Token 字段；仍按 type 选实现，允许覆盖 baseURL；云厂商预设要求 apiKey。
- 修改原因：用户要求按官方文档落地三家 OpenAI-compatible Provider，避免手工抄写端点。
- 影响范围：config/bootstrap、示例配置、Runtime presets、离线测试与模块说明。
- 验证：`node --test tests/provider-presets.test.ts` 与工程检查。
- 现行说明：[README.md](README.md)。

### 2026-11-24 — 取消厂商预设 type/默认 baseURL

- 主题 ID：`composition.protocol-only-providers`
- 变更前：存在 `openai` / `qwen` / `deepseek` 厂商 type，并在工厂内硬编码官方 baseURL。
- 变更后：仅保留协议 type `openai-compatible` 与 `openai-responses`；`baseURL` 配置必填并由用户显式提供；同一协议可用不同 Provider ID 对接任意厂商。
- 修改原因：用户要求 type 只表达协议实现，不在代码中预设厂商地址或厂商 type。
- 影响范围：config/bootstrap、示例配置、模块说明与离线测试。
- 验证：`npm run typecheck` / `lint` / `test`。
- 现行说明：[README.md](README.md)。

### 2026-11-24 — 删除未使用的 .env.example

- 主题 ID：`composition.remove-env-example`
- 变更前：仓库保留 `.env.example` 作为环境变量清单，文档多处链接。
- 变更后：删除该文件及 `.gitignore` 例外；文档改为指向 JSON 示例与 `${ENV}` / 进程环境说明。
- 修改原因：应用不读取 `.env`，用户确认清单文件无运行时用途后要求删除。
- 影响范围：根目录模板、README/Composition/阶段文档链接。
- 验证：确认无 dotenv、无代码/测试加载 `.env.example`。

### 2026-11-25 — Phase 2.2 Workspace/审批/内置工具装配

- 主题 ID：`composition.workspace-tools-bootstrap`
- 变更前：仅 Registry + DefaultToolExecutor + demo `add`；无 Workspace/审批配置。
- 变更后：配置支持 `workspace.path` / `approvalTimeoutMs` 与 `terminal.shell`；Bootstrap 创建 Manager/Coordinator/Approval/TerminalExecutor，注册内置工具并以 `GuardedToolExecutor` 为默认执行器；demo `add` 与 `options.tools` 注入默认 `approval=never`；默认 Session 绑定默认 Workspace。
- 修改原因：Phase 2.2 要求开箱可用的本地受控工具链，且不复制 Loop/Engine；注入工具缺省 always 会导致无审批通道的离线测试挂死。
- 影响范围：config、bootstrap、lifecycle、demo-tool、Application 注入。
- 验证：Bootstrap/配置测试与 `tests/phase-2.2-application.test.ts`；全仓 **280/280** 通过。
- 现行说明：[README.md](README.md)。

### 2026-11-25 — workspace.path 展开 `~/` 并创建缺失父目录

- 主题 ID：`composition.workspace-tools-bootstrap`
- 变更前：`workspace.path` 中的 `~` 按字面路径使用；`create` 非递归 mkdir，父目录不存在时初始化失败；CLI 对 Bootstrap 失败只打印笼统文案。
- 变更后：Bootstrap 展开前导 `~/`；仅在 ENOENT 时先创建父目录再 create；CLI 显示 `BootstrapError` 阶段名。
- 修改原因：本地 `~/.easy-agent/workspace` 导致 chat 启动失败。
- 验证：对本地配置手工 bootstrap；`typecheck` / `lint`。

### 2026-11-25 — 移除默认演示工具 add

- 主题 ID：`composition.workspace-tools-bootstrap`
- 变更前：Bootstrap 默认注册纯计算 `add`。
- 变更后：删除 `demo-tool.ts` 与默认注册；仅保留内置 FileSystem/Terminal；测试通过 `options.tools` 注入所需工具。
- 修改原因：用户要求去掉演示工具，避免进入真实模型会话的工具列表。
- 验证：`tests/bootstrap.test.ts`、`tests/phase-1.6-integration.test.ts` 与全仓测试。

### 2026-11-26 — Bootstrap 打开 Persistence 并冷启动恢复

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：无 dataDir；启动不恢复 Session/Workspace。
- 变更后：配置 `persistence.dataDir`；启动时 openPersistenceRuntime → 恢复 Workspace/UNSAFE → 恢复 Session → 写入 interrupted_detected；注入 Loop/Tool/Terminal/Manager/App。
- 修改原因：Phase 2.4 启动顺序与单写锁。
- 影响范围：config、bootstrap；无 HTTP。
- 验证：续聊与中断集成测试（darwin）。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Composition 现行说明与 async createSession 示例对齐

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：README 仍暗示 Event Log/恢复未实现；示例同步调用 `createSession()`。
- 变更后：明确 `persistence.dataDir` 启用 Journal/恢复；示例改为 `await createSession()`。
- 修改原因：复查指出 Composition/Persistence 现行文档过时。
- 验证：文档核对；全仓 311 通过。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 冷启动跳过已删除 Session

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：Bootstrap 恢复全部 Session Projection。
- 变更后：跳过 `session.removed`（已提交 `session/deleted`）。
- 修改原因：与 Session 删除持久化对齐，避免删除后复活。
- 验证：phase-2.4「删除 Session 后重启不复活」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 冷启动 bindSession 失败拒绝可写启动

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：`bindSession` 返回 false 被忽略，可带着悬空 Workspace 引用启动。
- 变更后：bind 失败抛出 `BootstrapError(initialization_failed, persistence)`；Projection 层亦已 fail-closed。
- 修改原因：复查复现 Session 引用缺失 Workspace 仍可写启动。
- 验证：phase-2.4「Session 引用不存在的 Workspace 时 Bootstrap 失败」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 冷启动 interrupted_detected 先于默认 Workspace 登记

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：先可能登记默认 Workspace（触发 refresh），再写 interrupted_detected，导致中断视图被冲掉。
- 变更后：`flushColdStartInterrupts` 在打开 Persistence 后、Workspace 登记前执行；末尾再幂等补刷。
- 修改原因：复查启动后历史查询仍为 CREATED。
- 验证：phase-2.4「Bootstrap 登记 Workspace 后仍保留冷启动 INTERRUPTED」。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — Workspace 配置按物理路径身份恢复

- 主题 ID：`composition.persistence.phase-2.4`
- 变更前：Bootstrap 直接用配置字符串与持久化的物理根路径比较；相对路径或符号链接首次登记后，第二次启动会被误判为另一个 Workspace。
- 变更后：配置路径先转为绝对路径，并在存在时解析 realpath/统一路径身份，再与恢复结果比较和登记。
- 修改原因：同一目录的配置表示变化不应制造重复 Workspace 或导致重启失败。
- 验证：`tests/bootstrap.test.ts` 相对路径连续两次启动回归用例。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — 关闭排空异步变更并保留丢失的 Workspace 登记

- 主题 ID：`composition.lifecycle.persistence.phase-2.4`
- 变更前：生命周期只等待 SessionExecution；关闭时在途 Session/模型/Workspace 异步变更可能越过资源释放。已恢复 Workspace 的目录丢失且配置仍指向它时，Bootstrap 会尝试创建替代目录并因重叠而失败。
- 变更后：Service 包装层登记关闭前已受理的全部异步变更，`dispose` 等待其结算后才释放资源；缺失路径按逻辑路径及现存父目录物理身份匹配已恢复登记，保留原 ID/历史且不创建目录。
- 修改原因：维护 Persistence 单写锁生命周期，并落实 Phase 2.4 对丢失 Workspace“保留登记、禁止操作、不自动重建”的约束。
- 验证：`tests/bootstrap.test.ts` 异步关闭与目录丢失冷启动回归用例。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Bootstrap 开放严格持久化 MCP 管理

- 主题 ID：`composition.mcp-management.phase-2.5.9`
- 变更前：Bootstrap 恢复并启动 MCP Manager，但没有创建管理 Registry 或注入 Application；Adapter 只持启动快照。
- 变更后：启动后创建 `McpRegistry`，向 Adapter 提供 durable 动态配置，并将同一 Registry/Manager 注入 Application；Manager 复用 Bootstrap Logger，关闭前管理操作纳入 Lifecycle 排空。
- 修改原因：确保 CLI 动态管理、工具发布和资源所有权仍只有一个 Composition 根。
- 影响与兼容性：仍要求有效 dataDir；无持久化时不开放 MCP 正式能力。
- 验证：`tests/mcp-cli.test.ts` 跨重启闭环及完整回归。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — 管理扩展兼容与审批真相装配

- 主题 ID：`composition.mcp-management.review`
- 变更前：Lifecycle 强制基础 Service 实现 MCP，Application 无实际 Binding 审批来源。
- 变更后：按能力包装 MCP 方法；Bootstrap 传递 Registry 授权事实 ID 并注入发布 Binding 的审批查询，默认返回类型保留管理扩展能力。
- 修改原因：旧实现可复用，管理视图与执行一致，显式更新可以重新授权。
- 验证：CLI 基础 Fake/Lifecycle、MCP Application/端到端回归。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — MCP HTTP 接收上限配置

- 主题 ID：`composition.mcp.receive-limit`
- 变更前：JSON MCP HTTP 配置没有 SDK 解析前的接收上限。
- 变更后：沿用 Runtime parser 接受可选 maxResponseBytes（默认 64 MiB）；旧 Registry 配置缺失时沿用默认值，仍禁止跨源凭据转发。
- 原因：让接收容量限制在正式 Transport 生效，而非结果完整读取后才拒绝。
- 验证：真实 SDK HTTP JSON/SSE 超限及时拒绝、单次调用不重放；完整 426 项通过。
- 现行说明：[README.md](README.md)。

### 2026-12-03 — Skill 激活与模型请求共享 Context 投影实现

- 主题 ID：`composition.skill.context-preflight`
- 变更前：Bootstrap 为 Default Loop 单独创建 Context Manager，Skill 激活在 Runtime 内维护另一套字符预算算法。
- 变更后：Bootstrap 创建一次 Context Manager 与 Capabilities Resolver，同时注入 Default Loop 和 SkillExecutionRuntime；激活预检复用真实投影实现和完整受保护消息。
- 修改原因：消除激活已提交、下一次模型投影才因包装文本超限失败的契约窗口。
- 影响范围：Composition 默认装配与 Skill Runtime；自定义 Loop、无 Skill 路径和配置格式不变。
- 验证：预算边界专项测试与完整回归。

### 2026-12-03 — Workspace Skill 根不再在 Bootstrap 冻结

- 主题 ID：`composition.skill.dynamic-workspace-roots`
- 变更前：Bootstrap 把启动时 Workspace 列表展开进固定 Skill Discovery Roots。
- 变更后：Bootstrap 只提供两个默认 Global 根；Workspace 根由 Application 在操作时从同一 WorkspaceManager 动态派生。
- 修改原因：统一 Workspace 注册/删除与 Skill 发现的运行期作用域真值。
- 影响范围：Composition/Application 装配；默认路径、作用域规则与 Persistence 要求不变。
- 验证：运行期第二 Workspace 发现和注册回归。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：Lifecycle 只跟踪普通提交和已有控制操作。
- 变更后：Bootstrap 暴露恢复扩展。Lifecycle 在关闭时排空恢复请求和交接，取消并等待已交回 Engine 的执行。启动仍先完成本地 Roll Forward。
- 原因与影响：防止交接期间提前释放持久化资源，不在冷启动自动继续执行。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，原注入工具强制免审，审批服务没有持久化依赖。
- 变更后，Bootstrap 为 ApprovalService 注入共享 Bridge，冷启动收敛已过期申请。注入工具沿用 always 默认值，可信免审工具需显式设置 approval 为 never。生命周期包装跟踪异步决定。
- 原因与影响为避免未配置工具绕过审批及关闭时遗漏写入。
- 验证通过，见[专项测试与回归记录](../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-16 — Phase 3.6 会话分支

原生命周期包装未包含分支。增加能力检测、工具绑定校验和创建排空，保证旧服务可用并避免关闭时打断事务。

[专项 16 项和全量 591 项通过](../../docs/phase-3/phase-3.6-acceptance.md)。
