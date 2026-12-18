# MCP Runtime — SDK、Client Manager 与 Tool Adapter

## 定位与当前状态

本模块已完成 Phase 2.5.1～2.5.11：在 Easy Agent Runtime 与官方 MCP TypeScript SDK v2 之间提供独立适配边界，由共享 `McpClientManager` 管理连接、发现、重连、不可变目录与 Server Generation；`McpToolAdapter` 将目录原子投影到通用 `DefaultToolRegistry`，Execution Binding 通过 Generation Lease 保持旧执行稳定；`McpRegistry` 通过 Phase 2.4 全局 Journal 持久化 Server 配置与显式动态变更。Workspace-bound 写调用以持久化 activity intent / settled / UNSAFE 建立可靠边界，完整多类型结果经通用 ToolResultData 与 Artifact Store 保存。

MCP Tool 经过既有 ToolRegistry、ToolExecutor、Approval、Workspace 锁、Session Tool Selection 与 DefaultAgentLoop，不存在 MCP 专用 Loop 分支。Composition 仅在有效 `persistence.dataDir` 下按 Journal 恢复/首次导入 Registry，构建 Manager、连接已启用 Server并将安全适配后的目录附加到正式 ToolRegistry，同时注入 Persistence 所有的 Artifact Store。Application Service / CLI 已开放脱敏管理与 Trace，Context Manager 按模型能力和预算派生请求视图。

SDK 创建客户端时用 `easy-agent` 和项目包版本标识客户端。该版本独立于 MCP 协议协商版本。[适配器测试](../../../tests/mcp-sdk-adapter.test.ts) 对照根目录 `package.json` 检查两项标识。

## 配置模型

`parseMcpConfig()` 将 JSON 数据解析为不含已解析凭据的 `McpConfig`。Server ID 限制为 1～32 位字母、数字、`_` 或 `-`。

```json
{
  "mcp": {
    "servers": {
      "local": {
        "transport": "stdio",
        "command": "node",
        "args": ["./server.js"],
        "env": { "MCP_TOKEN": "${MCP_TOKEN}" }
      },
      "remote": {
        "transport": "streamable-http",
        "url": "https://mcp.example.com/rpc",
        "headers": { "Authorization": "Bearer ${MCP_TOKEN}" },
        "protocol": { "mode": "modern" }
      }
    },
    "approval": { "default": "always", "tools": {} }
  }
}
```

| 字段                    | 默认值 / 规则                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `transport`             | `stdio` 或 `streamable-http`，必填                                                          |
| `protocol.mode`         | stdio 默认 `legacy`；HTTP 默认 `auto`；可显式设为 `legacy` / `auto` / `modern`              |
| `connectTimeoutMs`      | 默认 30 秒，同时限制握手单段与总时间                                                        |
| stdio `env`             | 只接受显式 `${ENV}` 引用；不会传递完整宿主环境                                              |
| stdio `maxBufferSize`   | 默认 10 MiB                                                                                 |
| HTTP `headers`          | 只接受 `${ENV}` 或 `Bearer ${ENV}`；禁止 Transport 托管 Header                              |
| HTTP `maxResponseBytes` | 默认 64 MiB；JSON/错误响应按解压后 body 累计，SSE 按单个完整事件计数，在 SDK 解析前强制限制 |
| HTTP `url`              | 默认只允许 HTTPS；HTTP 仅允许字面 loopback 地址；禁止 URL 凭据、查询和 fragment             |
| `workspace`             | 可选固定 `{id, defaultAccess, toolAccess}`；只允许 `read` / `write`                         |
| `approval`              | 默认 `always`。Registry 保存策略，具体审批请求和决定进入 Session Event Log                  |

## 持久化 Registry 与 Workspace 引用

`McpRegistry` 是严格持久化的管理门面。物理记录位于 `<dataDir>/mcp/registry.jsonl`，但只有全局 `journal/transactions.jsonl` 中已经 `COMMITTED` 的事务对 Projection 可见。支持 `mcp/registry_initialized`、注册、更新、启用、禁用和移除事实；记录包含规范化 Transport/参数、协议、启用状态、凭据环境引用、Workspace 绑定和审批策略，不包含 Client、连接状态、协商结果或 Generation 引用计数。

Server/工具/审批/凭据字典使用自有数据属性写入；查询配置覆盖只读取自有属性。合法 `__proto__` Server ID 与同名原始工具规则跨重启保留；缺失的 constructor/toString 等规则不会读取原型对象。凭据环境引用同样只读取自有字符串属性。

首次 Bootstrap 即使没有 Server 也提交初始化标记。标记存在后，启动 JSON 不再覆盖动态事实；更新必须显式调用 Registry 管理操作。管理操作先提交 Registry，再同步 Client Manager；PREPARED、Operation 或 COMMITTED 任一步失败/不确定时不提前改变 Manager 或已发布目录。

Workspace 绑定使用与 Session 创建/Workspace 删除相同的 `WorkspaceLifecycleCoordinator`。注册/更新在共享引用锁内重检 Workspace；删除持独占锁并同时检查 Session 与 MCP Projection 引用。DISABLED Server 仍保留配置引用；remove 或改绑后，旧 DRAINING Generation 继续持有进程内 Workspace lifecycle Lease，直到其 Execution Binding 全部释放且连接关闭。Registry 恢复时发现悬空 Workspace 绑定会以持久化损坏 fail-closed，拒绝打开正式 Runtime。

stdio 在 SDK 安全默认环境变量集合上叠加显式引用，不继承任意宿主变量；stderr 被忽略，避免外部进程将未知敏感内容混入 Easy Agent 日志。HTTP 使用 SDK 的 `redirectPolicy: 'same-origin'`，认证 Header 不会跨源转发。凭据只在创建 Transport 时从调用方提供的环境中解析，不进入 `McpConfig`、生命周期日志或持久化事实。

## SDK 和协议映射

生产依赖精确锁定 `@modelcontextprotocol/client` 2.4.0；测试 Fixture 使用同版本 `@modelcontextprotocol/server` 开发依赖。实现前已按安装后的类型定义核对 `ClientOptions.versionNegotiation`、`ClientOptions.inputRequired`、两类 Transport 以及协议结果 getter。

| Easy Agent 模式 | SDK `versionNegotiation.mode` |
| --------------- | ----------------------------- |
| `legacy`        | `'legacy'`                    |
| `auto`          | `'auto'`                      |
| `modern`        | `{ pin: '2026-07-28' }`       |

Client capabilities 固定为空对象：当前未声明 Sampling、Elicitation、Roots 或其他未实现能力。`inputRequired.autoFulfill` 显式为 `false`，不允许 SDK 自动发起额外交互轮次。HTTP Transport 自身的重连次数设为 0；Server 级故障隔离和退避只由 `McpClientManager` 负责，避免双重重连。

## Client Manager 与工具目录

`McpClientManager` 按 Runtime 生命周期持有每个已启用 Server 的连接，并提供 `start()`、发现/重连/查询、进程内 Server 增删改启停、Generation 调用/Lease 与幂等 `close()`。单个 Server 的失败不会阻塞其他 Server；全局连接/重连并发默认最多 4 个。这些动态 API 不是 2.5.5 的持久化管理入口。

逻辑状态为 `CONNECTING`、`CONNECTED`、`UNAVAILABLE`、`RECONNECTING`、`CLOSED`。只有连接成功、`tools/list` 全部分页完成且目录校验通过后才进入 `CONNECTED`。断连或刷新失败会立即从可用目录撤下该 Server，但保留最后一次完整定义供诊断；Streamable HTTP 的单次响应完成不会被视为断连。

工具发现使用 SDK 的完整分页聚合并设置 `listMaxPages` 硬上限，随后在 Runtime 边界检查最大工具数、重复名称、定义可 JSON 化和单项输入/输出 Schema 字节上限。默认值如下，可通过 Manager 构造选项收紧：

另有整个 Tool Definition 的 `maxDefinitionBytes` 上限，默认 `2 * maxSchemaBytes + 64 KiB`（默认 Schema 配置下为 576 KiB），覆盖 description、annotations、icons、_meta 等所有字段；在 clone/freeze/模型声明之前检查。名称拒绝 C0/C1 控制字符（含换行、DEL、ANSI ESC），CLI 对原始名和 Schema 展示再进行转义。

| 限制                     |  默认值 |
| ------------------------ | ------: |
| 最大分页数               |      64 |
| 单 Server 最大工具数     |    1024 |
| 单个 input/output Schema | 256 KiB |

SDK Tools List Changed 监听使用 `autoRefresh: false`：Manager 收到通知后独立拉取、校验完整新列表，再通过新的不可变 `McpToolDirectorySnapshot` 一次性替换。每个目录项携带 `generationId` 与逐工具 `toolRevision`；旧快照不原地修改。

自动重连默认采用 500ms 起步、2 倍、30s 封顶、±20% 抖动、最多 8 次的 Server 级退避，并有共享并发限制。401/403、协议不兼容、凭据不可用、主动取消和清理失败不自动重试；人工 `reconnect()` 可显式发起新连接。每次重连先关闭旧连接/Transport，成功后重新发现工具；连接恢复不会重放任何旧调用。清理失败时保持 `UNAVAILABLE`，不创建可能重复的 stdio 进程；Runtime 关闭仍会尝试清理全部 Server，并以 `cleanup_failed` 拒绝完成，不能把不确定清理报告为成功。

`callTool(serverId, input)` 只对当前 `CONNECTED` 连接发送一次请求，传递通用 ToolExecutor 提供的 `AbortSignal`，不因失败重连或重放。请求使用原始 MCP Tool Name；断连和协议故障继续走安全错误归一。

## Generation、Binding 与排空

每次新连接（初连、重连或配置 update）创建新的不可变 Generation；同一连接上的 Tools Changed 只产生新的 tool revision/目录 revision。Adapter 先完整构造候选注册，再通过 Registry owner 批量替换；Publisher 抛错时 Manager 目录也不提交，因此新 Execution 不会观察到半成品。

DefaultAgentLoop 在实际启动、首次模型请求前原子取得 Tool Binding。所有同一 Generation 的工具共享一份 Lease：

- disable/remove/断连先从新目录撤下工具，并将旧 Generation 标为 `DRAINING`；不会强制取消已绑定 Execution。
- update/reconnect 发布新 Generation；新 Execution 使用新 Spec/Handler，旧 Execution 保持旧身份与旧连接。
- 引用归零后关闭旧 Client/Transport；Runtime `close()` 对仍未归零的 Generation 使用可配置的有界等待，超时或清理失败返回 `cleanup_failed`。
- 旧远端若已不接受原参数或方法，返回 `tool_contract_changed`；Generation 已关闭则返回 `tool_unavailable`。两者都不自动改写参数、不切换新 Handler、不重试调用。

## Tool Adapter、命名与统一执行链

`McpToolAdapter.registerDirectory()` 对不可变目录快照执行预检和原子 owner 发布；`attach()` 可将该发布器绑定到 Manager 的后续目录变化：

正式动态管理使用 `configurationProvider` 在每次目录发布时读取已经 COMMITTED 的 Registry 配置与审批策略；不会继续使用 Bootstrap 时的静态副本。SDK/Runtime 目录中出现无对应持久化记录的 Server 时拒绝发布。

显式 never 的信任锚为配置来源与 toolRevision，不包含 Generation；普通重连保留同契约豁免。Schema/来源变化会撤销旧豁免，重新发布或普通重连不能自行恢复。Registry 以最后一次显式注册/审批更新的 durable Event ID 标识重新授权；Application update 只有显式提供 approval 才更新该 ID，省略时沿用旧授权。管理员重新提交 never 后可在进程内恢复豁免。目录预检失败不会改变授权状态；旧 Execution 仍使用已固定的策略。

每个发布 Binding 都携带通用 Runtime provenance，所有有效 MCP 调用（含无 Workspace/只读调用）的 Session tool/call 保存 serverId 对应的 sourceId、原始名、Generation 与 toolRevision。管理 Trace 从该事实读取身份，工具后续更新或卸载不影响历史。

调用阶段独立于结果存在性：tool/call 保存 prepared/not_invoked；审批、Workspace 锁和写 intent 完成后，Runtime-only Observer 先提交 tool/invocation(dispatching/outcome_unknown)，再进入外部调用。确认结果的 confirmed 分类随 tool/result 提交，Workspace 写结果仍与 settled 同一事务。断连、协议/结果转换失败保持 outcome_unknown，即使已有普通错误 ToolResult；请求前失败保持 not_invoked。进入调用边界后、真正发包前崩溃的窄窗口保守归为 unknown；不以此推断副作用一定发生。旧日志缺少阶段时为 unclassified，不能追补或从结果存在性猜测。

- 注册名优先使用 `mcp__{serverId}__{originalName}`。不兼容字符或超过 64 字符时，使用保留大小写的 ASCII 可读片段和 12 位 SHA-256 稳定摘要；完整原始名始终保存在 `McpToolIdentity`，调用 Server 时不会发送注册名。
- 所有候选名称、现有 Registry 冲突和 Ajv Schema 在首次写 Registry 前统一检查；检测到规范化/摘要冲突、保留名冲突或不支持 Schema 时整体失败，不留下半成品注册。
- 映射固定记录 `registeredName`、`serverId`、`originalName`、目录 revision、`generationId` 与 `toolRevision`；Handler 只调用该 Generation。
- MCP annotations 不参与信任判断。Approval 与 Workspace access 只来自持久化可信配置；未绑定 Workspace 为 `none`，绑定后按原始工具名读取 `toolAccess`，未知工具保守使用默认 `write`。工具固定绑定配置中的 Workspace ID，Session Workspace 不匹配时请求不会发出。
- Workspace 写调用在既有 Guarded Executor 持有写锁后，先向 Workspace Registry 提交 `workspace/mcp_call_intent`，再向 Server 发送且只发送一次。成功、稳定 preflight 失败或 `isError: true` 是确认结果；有 Session 时，完整 `tool/result` 与 `workspace/mcp_call_settled` 作为同一 PREPARED 的跨目标 Operations 一次提交。断连、Transport/协议错误、超时、取消、结果转换失败和 `input_required` 属于不确定/不可可靠保存边界，保留或标记 UNSAFE，不自动重发。读调用不创建写 intent。
- 参数仍由 `GuardedToolExecutor` 使用通用 ToolSpec/Ajv 路径统一校验；审批拒绝、超时或无审批通道时 Handler 不会调用 MCP Server。Session 的 `allowedNames` 与内置工具完全一致地选择 MCP Tool。

Result Adapter 保留 MCP `content` 顺序、`structuredContent` 与 `isError`：小文本内联；大文本、图片、音频和嵌入 Blob 写入 SHA-256 Artifact；Resource Link 只保留链接与元数据、不主动抓取；Embedded Resource 保留 URI、媒体类型及内联文本或 Artifact 引用。单结果最多 128 个块、总解码内容默认 32 MiB、结构化 JSON 默认 1 MiB、文本超过 64 KiB 转 Artifact；单 Blob 还受 Artifact Store 16 MiB 上限约束。非法 Base64、未知块、容量/深度越界明确失败，不把 Base64 或第三方原始异常泄露给模型。

`ToolResult.content` 仍是安全文本投影；`ToolResult.data` 和 Session Event 保存完整通用事实。Phase 2.5.8 Context Manager 按模型能力与预算派生单次请求视图；当前内置 Provider 明确为文本-only，不把 Base64 伪装成文字。

Structured JSON 与扩展 metadata 的合法 `__proto__` 属性使用自有数据属性完整复制；大小/深度校验、Journal 序列化与 Replay 均保留该字段。

HTTP 接收层检查 Content-Length 并逐块统计解压后数据，SSE 同时限制未完成事件（包括多行 data、id/event 与注释），支持 LF/CR/CRLF 和跨块分隔；超限取消流并关闭 Transport，拒绝在途请求，不自动重放。结果在 structuredClone 前限制 128 块、1 MiB Structured JSON、64 MiB 总 JSON；Base64 按编码长度/尾部 padding 预估解码大小，超过剩余预算时在正则验证和 Buffer 分配前拒绝。JSON 字节计数不构造第二份完整序列化载荷。这些是每响应/事件及结果的有限上限，不是整个进程的内存配额。

## 生命周期与错误

`connectMcpServer(serverId, config, options)` 建立单个连接并返回供应商无关的 `McpConnection`，暴露协议元数据、完整 `listTools()`、单次 `callTool()`、Tools Changed/断连订阅和幂等 `close()`。SDK Client/Transport/Tool 类型不扩散到 Agent Loop 或 Application；MCP 的发现/调用数据由 Runtime 自有契约隔离，通用 ToolSpec、ToolHandler 和 ToolResult 不依赖 SDK 类型。

连接失败时同时尝试关闭 Client 与 Transport；成功连接的 `close()` 也采用防御性双重清理。错误被归一为安全的 `McpConnectionError`：认证/权限/协议/连接/凭据/发现/Transport/清理，以及 `tool_unavailable`、`tool_contract_changed`、`input_required_unsupported`。SDK `tools/call` 的 Method Not Found / Invalid Params 映射为契约变化，不回显第三方正文；已进入连接的断连保持 outcome unknown，不降级为 `tool_unavailable`。

## 文件与验证

- `config.ts`：MCP JSON 配置、默认协议与安全校验。
- `transport-factory.ts`：stdio / Streamable HTTP 官方 SDK Transport 构建。
- `sdk-adapter.ts`：Client 选项、连接、协议结果和资源清理。
- `errors.ts`：稳定错误分类。
- `tool-definition.ts`：SDK 无关的发现定义、限制校验和不可变复制。
- `tool-call.ts`：SDK 无关的调用结果与边界校验；旧文本投影保留兼容测试。
- `result-materializer.ts`：多类型结果校验、Artifact 转换、容量限制与当前安全文本投影。
- `tool-adapter.ts`：稳定名称映射、原始名身份、Schema/审批预检和 Tool Handler。
- `client-manager.ts`：多 Server 状态、故障隔离、退避重连、刷新和原子目录。
- `registry.ts`：首次导入、严格持久化动态变更、Manager 提交后同步与 Workspace 引用协调。
- `tests/mcp-config.test.ts`：配置默认值与安全边界。
- `tests/mcp-sdk-adapter.test.ts`：选项、错误、生命周期和真实 Legacy/Modern Fixture。
- `tests/mcp-client-manager.test.ts`：故障隔离、并发/退避、官方 SDK 通知刷新、断连、清理失败、真实分页及游标循环。
- `tests/mcp-tool-adapter.test.ts`：命名/碰撞、Schema、Approval、ToolResult 及真实 SDK → Loop 闭环。
- `tests/mcp-generation.test.ts`：disable/update、旧 Execution、Generation 关闭和远端契约失配。
- `tests/mcp-registry.test.ts`：重启一致性、初始 JSON 不覆盖、未提交不可见、提交故障与 Workspace 竞争/禁用引用。
- `tests/mcp-call-safety.test.ts`：固定 Workspace、intent/settled/UNSAFE、取消/断连零重试、崩溃恢复及正式 Composition stdio 闭环。
- `tests/mcp-application.test.ts`：脱敏 Application 管理、动态操作、工具诊断与安全 Trace。
- `tests/mcp-cli.test.ts`：纯 CLI 动态注册、审批调用、历史、重启再调用。
- `tests/artifact-store.test.ts`：富结果、跨目标原子提交、Roll Forward、Hash/重启完整性和孤儿审计。
- `tests/fixtures/mcp-stdio-server.ts`：离线 stdio 双协议 Fixture。

HTTP Fixture 只监听本机随机端口；Tool Adapter 闭环使用 SDK `InMemoryTransport`，测试不访问公网、无需模型或 MCP 凭据。分页循环测试明确断言不发布半成品；重连测试对旧 Tool Call 计数保持 0；审批拒绝测试断言 Server 调用计数保持 0。完整工程检查仍使用 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build` 和 `npm test`。

相关资料：[Phase 2.5](../../../docs/phase-2/phase-2.5.md)、[Runtime](../README.md)、[Composition](../../composition/README.md)、[本模块时间线](changes.md)。

需要审批的 Workspace 写工具在持锁期间先登记活动再提交 Intent。派发核查允许该活动自己的 Intent，外部调用前仍提交派发事实。失联、结果未确认或遗留 Intent 仍按 UNSAFE 处理。

外部调用返回后，写锁保持到 tool/result 与 workspace/mcp_call_settled 同事务提交、投影刷新和活动注销完成。期间其他 Session 可以决定审批，访问同一工作区的写入仍排队。结算失败先置 UNSAFE 再释放写锁。
