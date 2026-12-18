# MCP Runtime — 变更记录

> 当前接口与边界见 [README.md](README.md)。历史记录只追加不覆盖。

## 2026-12-01 — Phase 2.5.6 可靠调用与 Workspace 写活动安全

- 主题 ID：`runtime.mcp.reliable-call.phase-2.5.6`
- 变更前：Adapter 可单次调用 MCP Tool，但正式 Composition 未发布；Workspace access 固定为 none，没有写活动事务边界，活动断连与 generation 不可用也可能混为同类。
- 变更后：可信配置决定固定 Workspace 与 read/write；写调用在既有 Guarded 锁内先提交 `mcp_call_intent`，确认结果后提交 settled，断连/超时/取消/协议或 `input_required` 保留 open intent 并置 UNSAFE；所有调用只发送一次。正式 Bootstrap 仅在有效 dataDir 下附加 ToolRegistry。
- 设计取舍：`isError: true` 是确认业务错误；SDK 默认关闭 `input_required` 自动履行并映射稳定错误。通用 Tool 契约不含 MCP 类型，只给 Runtime 元数据增加通用固定 Workspace；Artifact 与 tool/result+settled 原子结果边界留到 2.5.7。
- 影响范围：MCP Adapter/Manager/Error、Tool/Workspace/Persistence、Composition 与恢复测试。
- 验证：`tests/mcp-call-safety.test.ts`、`tests/mcp-sdk-adapter.test.ts` 及 MCP/Tool/Persistence 回归。
- 依据：[Phase 2.5 §8、§12.6](../../../docs/phase-2/phase-2.5.md)、[项目记录](../../../docs/changes.md)。

## 2026-12-02 — Phase 2.5.9 动态配置发布与管理诊断

- 主题 ID：`runtime.mcp.management.phase-2.5.9`
- 变更前：Tool Adapter 的 Approval/Workspace 配置固定为 Bootstrap 时快照；动态 Registry 新增 Server 无法安全取得对应可信策略。
- 变更后：Adapter 增加可选 `configurationProvider`，每次原子目录发布从已经 COMMITTED 的 Registry 读取当前 Server 配置与审批；缺少 durable 身份时拒绝发布。Application 暴露不含凭据的 Server/Tool 快照。
- 修改原因：动态注册/更新必须使用持久化真相，不能沿用过期静态配置或默认放行。
- 影响与兼容性：静态 Adapter 调用方保持兼容；正式 Composition 使用动态 provider。
- 验证：`tests/mcp-application.test.ts`、`tests/mcp-cli.test.ts` 与完整 416 项回归。
- 依据：[Phase 2.5 验收](../../../docs/phase-2/phase-2.5-acceptance.md)。

## 2026-12-01 — Phase 2.5.7 多类型 ToolResult 与 Artifact

- 主题 ID：`runtime.mcp.tool-result.phase-2.5.7`
- 变更前：Adapter 只能安全投影纯文本/结构化 JSON，富内容明确失败；确认结果的 settled 与 Session tool/result 分别提交。
- 变更后：Result Materializer 按顺序保存 Text、Structured JSON、Image、Audio、Resource Link 与 Embedded Resource；二进制/大文本使用通用 ArtifactReference。Workspace 写确认结果经 Runtime-only hook 与完整 tool/result 同 Journal 事务提交。
- 设计取舍：链接不抓取，Base64 不进入 Event/模型文本；现有 `content` 只做最小安全投影，Capabilities/预算适配留到 2.5.8。通用 Tool/Artifact 类型不包含 MCP SDK 字段。
- 影响范围：MCP Adapter/Result、Runtime Tool/Persistence/Artifact、Composition 与恢复测试。
- 验证：`tests/artifact-store.test.ts` 及 MCP/Tool/Persistence 回归。
- 依据：[Phase 2.5 §9.2、§12.7](../../../docs/phase-2/phase-2.5.md)、[项目记录](../../../docs/changes.md)。

## 2026-12-01 — Phase 2.5.5 MCP Registry 与 Workspace 引用协调

- 主题 ID：`runtime.mcp.registry.phase-2.5.5`
- 变更前：Manager 的增删改启停仅在进程内生效，Composition 不连接 MCP；Workspace 删除不知道 MCP 配置引用。
- 变更后：新增严格持久化 `McpRegistry`、首次初始化标记、注册/更新/启停/移除事实与重启恢复；动态操作先经全局 Journal COMMITTED，再同步 Manager。配置支持 Workspace 固定绑定与审批策略，凭据仍只保存环境引用。
- 设计取舍：首次空配置也初始化 Registry，之后启动 JSON 不覆盖动态事实；DISABLED 保留 Workspace 引用；管理与删除共享 Workspace lifecycle 锁，DRAINING Generation 另持长生命周期 Lease 防止 remove/改绑后误删 Workspace。Composition 恢复后构建/启动 Manager，但在 2.5.6 前不向正式 ToolRegistry 发布。
- 影响范围：Runtime MCP/Persistence、Workspace 删除检查、Composition 启动顺序和测试；未实现 MCP 写 intent/UNSAFE、Artifact、Application/CLI 管理。
- 验证：`tests/mcp-registry.test.ts` 覆盖重启、初始 JSON 不覆盖、未提交不可见、COMMITTED 故障、禁用引用、注册/删除竞争及 DRAINING Generation 引用。
- 依据：[Phase 2.5 §5、§12.5](../../../docs/phase-2/phase-2.5.md)、[项目记录](../../../docs/changes.md)。

## 2026-12-01 — Phase 2.5.4 Execution Binding 与 Server Generation

- 主题 ID：`runtime.mcp.generation.phase-2.5.4`
- 变更前：目录只能一次性发布，Handler 调用当前连接；disable/update 后无法保证旧 Execution 的 Spec、Handler 和远端连接同代。
- 变更后：目录携带 generation/tool revision；Adapter 原子替换 owner 工具并把 Handler 绑定 Generation；通用 Registry Binding 原子取得去重 Lease；Manager 支持进程内增删改启停、DRAINING 引用排空与有界关闭。
- 设计取舍：Tools Changed 在同连接内更新 tool revision，不强制重建连接；配置 update/reconnect 新建 Generation。旧远端不兼容显式返回 `tool_contract_changed`，不迁移参数、不重试。显式免审批不跨 generation/revision 自动继承。
- 影响范围：Runtime MCP/Tool、Execution Loop、Harness Tool 契约和测试；未实现 2.5.5 持久化 Registry、Workspace 活动、Artifact、正式 Composition/Application/CLI 入口。
- 验证：disable 后旧绑定可完成且新绑定不可见；update 新旧代隔离；引用归零关闭；SDK Method Not Found/Invalid Params 稳定映射且单次调用。
- 依据：[Phase 2.5 §9、§12.4](../../../docs/phase-2/phase-2.5.md)、[项目记录](../../../docs/changes.md)。

## 2026-11-30 — Phase 2.5.3 Tool Adapter 与通用执行链

- 主题 ID：`runtime.mcp.tool-adapter.phase-2.5.3`
- 变更前：Client Manager 只能发现并发布 MCP 内部目录，没有 `tools/call` 或 ToolRegistry 适配。
- 变更后：连接/Manager 增加无重试的单次 Tool Call；新增稳定注册名与原始名映射、冲突/长度/Schema 预检、默认 `always`/显式 `never` 审批元数据、MCP Handler 和最小安全结果投影；MCP Tool 复用现有 ToolRegistry、GuardedToolExecutor、DefaultAgentLoop 与 Session `allowedNames`。
- 设计取舍：未修改通用 ToolSpec/ToolHandler/ToolResult 契约；一次性目录发布只服务本阶段验证，Generation/Lease/热插拔留到 2.5.4；富结果保留在 SDK 无关调用结果边界，但非文本块明确失败，等待 2.5.7～2.5.8 的 Artifact/Context 能力。
- 影响范围：仅 Runtime MCP、公共 MCP 导出、架构说明和测试；正式 Composition/Application/CLI 入口仍关闭，未实现 Registry、Workspace 活动或动态刷新。
- 验证：覆盖特殊/大小写/超长 Unicode 名称、摘要及 Registry 碰撞、Schema 整体失败、默认审批拒绝零调用、显式 `never`、`isError`/富结果，以及真实 SDK `tools/call` → 通用 Loop → 第二轮模型请求。
- 依据：[Phase 2.5 §7、§8、§12.3](../../../docs/phase-2/phase-2.5.md)、[Runtime 记录](../changes.md)。

## 2026-11-30 — Phase 2.5.2 Client Manager 与工具发现

- 主题 ID：`runtime.mcp.client-manager.phase-2.5.2`
- 变更前：单连接 Adapter 只能连接/关闭并读取协议元数据，没有多 Server 状态、工具发现、通知刷新或重连。
- 变更后：新增 Runtime 共享的 `McpClientManager`、SDK 无关工具定义和不可变目录；提供 Server 级故障隔离、受限并发、有限指数退避、人工重连、完整分页、工具/Schema 上限、Tools Changed 原子刷新、断连撤目录和诊断快照。
- 设计取舍：分页委托 SDK v2.4.0 的官方全量聚合并配置硬页数上限，Runtime 再校验工具数量/重复名称/Schema；SDK 通知关闭自动刷新以避免绕过原子发布；401/403 与清理失败不自动重试；Manager 不暴露 Tool Call，从结构上禁止重连重放。
- 影响范围：仅 `src/runtime/mcp`、Runtime/架构说明、根既有 MCP 导出和 MCP 测试；未进入 ToolRegistry、Binding/Generation、MCP Registry、Bootstrap、Application 或 CLI。
- 验证：三 Server 故障隔离、并发限制、通知原子替换、旧快照稳定、断连撤目录、重连零调用重放、重试耗尽、清理失败停重连，以及真实 HTTP SDK 多页/游标循环无半成品目录。
- 依据：[Phase 2.5 §6、§12.2](../../../docs/phase-2/phase-2.5.md)、[Runtime 记录](../changes.md)。

## 2026-11-30 — Phase 2.5.1 SDK、Transport 与协议适配

- 主题 ID：`runtime.mcp.transport.phase-2.5.1`
- 变更前：Runtime 没有 MCP 代码或 SDK 依赖，Composition 不识别 MCP 配置。
- 变更后：精确锁定官方 Client SDK v2.4.0；新增安全 JSON 配置、stdio / Streamable HTTP Transport、Legacy / Auto / Modern 映射、空 Client Capabilities、`inputRequired.autoFulfill=false`、连接/幂等关闭和安全错误归一。
- 设计取舍：SDK 类型限制在 MCP 适配层；stdio 只继承 SDK 安全环境集合并忽略原始 stderr；HTTP 默认 HTTPS、loopback 可用明文、重定向同源；凭据只保存环境引用。Transport 重连关闭，等待 2.5.2 由 Client Manager 统一负责。
- 影响范围：`src/runtime/mcp`、Composition 配置模型、根公共导出、依赖和 MCP 离线/loopback 测试；未接入 ToolRegistry、Bootstrap、Application 或持久化。
- 验证：真实 SDK Fixture 覆盖 stdio Legacy/Modern、HTTP Legacy/Auto/Modern、子进程回收、401 分类和跨源凭据保护；完整结果见本次交付。
- 依据：[Phase 2.5 §4、§12](../../../docs/phase-2/phase-2.5.md)、[Runtime 记录](../changes.md)、[Composition 记录](../../composition/changes.md)。

## 2026-12-02 — 复查：审批生命周期、版本追溯与 JSON 保真

- 主题 ID：`runtime.mcp.review`
- 变更前：never 锁定首次 generation:revision，普通重连撤销且无法重新授权；调用事实无版本；JSON 赋值丢失 **proto**。
- 变更后：同来源/契约重连保留豁免；契约变化保持撤销，显式 durable approval 更新以事件 ID 重新授权，省略 approval 不重新授权；授权状态在目录整体发布成功后更新。发布通用 Binding provenance，JSON 复制保留特殊键。
- 修改原因：修复可靠事实与授权缺口；更正此前“不跨 generation 自动继承”的过度保守实现，同契约重连不改变信任前提。
- 验证：phase-2.5-regressions、CLI/Context/MCP 回归；完整 420 项通过。
- 现行说明：[README.md](README.md)。

## 2026-12-02 — 第二轮复查：字典、Outcome 与接收容量

- 主题 ID：`runtime.mcp.hardening`
- 变更前：合法 **proto** ID/工具覆盖规则丢失或读到原型；Trace 误判外部结果；HTTP/定义/解码容量检查偏晚。
- 变更后：字典自有属性写入/读取；Adapter 经通用 Observer 报告外部边界和明确 Outcome。SDK 实际 fetch 注入限制解压后 body/完整 SSE 事件，默认 64 MiB；超限取消并关闭 Transport。clone 前限制结果数量/JSON 容量，Base64 解码前预检；定义限制全部字段，默认 2 * maxSchemaBytes + 64 KiB，名称拒绝 C0/C1。
- 原因：修复跨重启配置丢失、错误安全诊断、无界输入与终端控制字符问题，保持 SDK 适配边界和不重放规则。
- 兼容：maxResponseBytes/maxDefinitionBytes 为可选配置；旧日志 Outcome 为 unclassified。此前已经丢失的工具覆盖规则需管理员重新提交，不能从原型推测恢复。
- 验证：mcp-hardening 新增 6 项，含真实官方 SDK HTTP JSON/SSE；CLI 转义回归；全量 426/426。此前 416/420 条目为首次/第一轮复查历史快照，最新以验收报告为准。
- 现行说明：[README.md](README.md)。

### 2026-12-15 — Phase 3.5 审查修正

原有写入 Intent 会在批准后的外部派发检查中阻止自身。提前登记写活动并在 Intent 提交失败时清理。修复 always 写入，保留结果和 settled 原子提交。

always 写调用一次、无遗留 Intent、断连与冷启动回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.5 写锁与结果结算

此前外部调用返回到结果提交之间的空隙会使其他 Session 的审批误报 EXECUTION_INTERRUPTED。现在在写锁内结算，失败时已批准的排队调用也无法派发。

MCP、Skill 与审批联合回归通过 49/49，含结果事务暂停和提交失败两个跨 Session 用例。

### 2026-12-18 — v0.3.0 客户端标识

包版本更新后，SDK 仍收到旧的 `easy-agent 0.2.0`。在连接生命周期测试中比对包名与版本，复现不一致后将客户端版本更新为 `0.3.0`。专项与全量回归通过。仅修正对端可见的客户端标识，协议协商、SDK 依赖与调用行为不变。
