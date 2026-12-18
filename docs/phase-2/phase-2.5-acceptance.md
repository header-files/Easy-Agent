# Easy Agent Phase 2.5 验收与故障注入报告

> 日期：2026-12-02  
> 状态：Phase 2.5.1～2.5.11 已完成；Phase 2.3 HTTP/SSE 仍暂缓，未进入 Phase 2.6 或 Phase 3。  
> 实测平台：Darwin 27.0.0 arm64，Node.js v26.8.2，npm 11.19.1。

## 1. 交付结论

Phase 2.5 已形成一条只在有效 `persistence.dataDir` 下开放的完整本地链路：官方 MCP TypeScript SDK v2 → stdio / Streamable HTTP → Server 级 Client Manager → 原子 Tool Directory / Generation → 通用 ToolRegistry / ToolExecutor / Approval / Workspace → Artifact / Session Event → Context Projection → Application Service / CLI。

纯 CLI 验收已经通过：运行时注册 stdio Server、查看工具、用通用 `/tools` 选择、审批并调用、查看安全 Trace、退出；使用同一 dataDir 重启后恢复 Server 并再次调用。测试没有启动 Phase 2.3 HTTP 服务端，也没有建立 MCP 专用 Loop、ACL 或 Event Log。

## 2. 十三项设计决策逐项验收

|   # | 决策                 | 实现与证据                                                                         | 结论           |
| --: | -------------------- | ---------------------------------------------------------------------------------- | -------------- |
|   1 | 两类 Transport       | `transport-factory.ts`；真实 stdio 与 loopback Streamable HTTP 测试                | 通过（darwin） |
|   2 | Runtime 初始化/共享  | Bootstrap 恢复 Registry 后启动单个 Manager，并附加通用 ToolRegistry                | 通过           |
|   3 | 故障隔离/退避/不重放 | 三 Server 隔离、退避次数和旧 Tool Call 计数断言                                    | 通过           |
|   4 | 稳定命名             | `mcp__serverId__toolName`、特殊/超长摘要、碰撞预检                                 | 通过           |
|   5 | Approval             | 默认 always、显式 never、拒绝/超时零 Server 调用；动态配置从 durable Registry 读取 | 通过           |
|   6 | 固定 Workspace       | 配置级固定 ID/read/write，跨 Session 错绑拒绝，共用 Coordinator                    | 通过           |
|   7 | 取消与不确定性       | 断连/超时/取消只调用一次；写调用 open intent + UNSAFE                              | 通过           |
|   8 | 热插拔与 Binding     | Execution 启动前固定 Spec/Handler/Generation Lease；旧代排空                       | 通过           |
|   9 | Registry/Journal     | 首次导入、COMMITTED 可见、Roll Forward、重启一致、Workspace 引用锁                 | 通过           |
|  10 | 完整 ToolResult      | 多类型结果、Artifact Hash/容量/损坏校验、能力感知请求投影                          | 通过           |
|  11 | 仅 Tools 闭环        | 未实现 Resources/Prompts/Sampling/Elicitation/Roots/Tasks                          | 通过           |
|  12 | SDK v2/两代协议      | 精确锁定 2.4.0；legacy/auto/modern 与默认策略实测                                  | 通过           |
|  13 | 主动交互关闭         | capabilities 为空且 strict；`input_required.autoFulfill=false`，不支持结果明确失败 | 通过           |

## 3. 2.5.9 管理与可观测性

Application Service 新增凭据无关的 Server/Tool/Trace 视图，以及注册、更新、启停、卸载、重连与刷新操作。配置先由既有 JSON MCP parser 校验，再通过严格持久化 `McpRegistry` 提交；Manager 状态只作为运行诊断，不写 Registry。应用错误增加 `mcp_server_not_found`，避免 CLI 猜测底层异常。

CLI 新增：

- `/mcp servers`、`/mcp server <id>`
- `/mcp register|update <id> <json>`
- `/mcp enable|disable|reconnect|refresh <id>`
- `/mcp remove <id> confirm`
- `/mcp tools [serverId]`、`/mcp tool <registeredName>`
- `/mcp trace [sessionId]`

Trace 从已提交的 `tool/call`、`tool/invocation`、`approval/*`、`tool/result` 派生，只保存/展示调用身份与版本、阶段/Outcome、状态、安全错误码、不确定性、审批状态与 Artifact 引用。`argumentsJson`、结果正文、命令、URL、Header、env 与凭据不进入管理视图。进程内 Projection refresh 原位同步 Tool Call/Approval 数组，历史无需重启即可查询。

## 4. 2.5.10 故障与安全矩阵

| 域               | 注入/断言                                                                       | 证据                                                        |
| ---------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 协议/Transport   | stdio legacy/auto/modern；HTTP legacy/auto/modern；不兼容协商分类               | `mcp-sdk-adapter.test.ts`                                   |
| 认证/重定向      | 环境引用、401、认证错误脱敏、跨源不转发 Header                                  | `mcp-config.test.ts`、`mcp-sdk-adapter.test.ts`             |
| 发现             | 分页、游标循环、Schema/数量上限、变更通知失败不发布半成品                       | `mcp-client-manager.test.ts`                                |
| 连接             | 1/3 失败隔离、退避耗尽、清理失败停止重连、重连零调用重放                        | `mcp-client-manager.test.ts`                                |
| Approval         | always/never/拒绝/超时/取消；未批准调用数为 0                                   | `approval-guarded-tool.test.ts`、`mcp-tool-adapter.test.ts` |
| Generation       | disable/update/remove 与旧 Binding 并发、Schema 失配                            | `mcp-generation.test.ts`                                    |
| Workspace 写     | intent 前提交失败、发送后断连、超时取消、冷启动 UNSAFE、人工恢复                | `mcp-call-safety.test.ts`                                   |
| Registry/Journal | PREPARED/Operation/COMMITTED 可见边界、commit uncertain、Roll Forward、引用竞态 | `mcp-registry.test.ts`、`persistence-journal.test.ts`       |
| Artifact         | 临时发布/容量、结果提交不确定、Hash/缺失损坏、孤儿审计                          | `artifact-store.test.ts`                                    |
| Context/能力     | 富结果重启恢复、文本模型不接收 Base64、Token Budget 只裁派生视图                | `context-manager.test.ts`                                   |
| CLI/Application  | 脱敏视图、全部管理操作、安全 Trace、真实 stdio 跨重启闭环                       | `mcp-application.test.ts`、`mcp-cli.test.ts`                |
| 既有回归         | Loop/Engine/Session、Provider、Terminal/Approval/Workspace、Journal/Replay      | 完整 `npm test`                                             |

所有涉及外部 Tool Call 的断连/超时/取消用例都断言调用计数为 1 或 0，而不是只断言“测试未报错”。

## 5. 2.5.11 完整回归

最新回归（第二轮复查修复后，2026-12-02）在上述 darwin 环境执行；首次验收 416、第一轮复查 420 均为历史快照，现行结果如下：

| 命令                   | 结果                                         |
| ---------------------- | -------------------------------------------- |
| `npm run typecheck`    | 通过                                         |
| `npm run lint`         | 通过                                         |
| `npm run format:check` | 通过                                         |
| `npm run build`        | 通过                                         |
| `npm test`             | 426/426 通过，0 failed / cancelled / skipped |

完整测试在沙箱外运行，以允许 MCP HTTP Fixture 监听 `127.0.0.1` 随机端口；无公网请求、真实 Provider 密钥或外部 MCP 服务依赖。

## 6. 公共契约与兼容性

- Harness 的 Tool/Artifact/Context/Capabilities 契约保持通用，不引用 MCP SDK 类型。
- MCP 方法位于独立的 `McpManagementApplicationService extends AgentApplicationService`；旧 Service 实现无需修改。CLI/Lifecycle 使用 `hasMcpManagement` 检测，Bootstrap 返回带管理扩展的默认实现。首次交付将必选方法放进基础接口并称为“向后兼容”不准确，本次复查已修正。
- Persistence Projection 增加安全 Tool Call/Approval 投影和通用 tool/invocation 阶段；tool/call 的可选 binding 保存执行时来源、原始名、Generation/toolRevision。旧日志缺失字段仍可重放，版本保持未知、Outcome 为 unclassified，不猜测副作用。
- `McpToolAdapterOptions.configurationProvider` 是可选扩展；原静态配置调用方仍兼容，正式 Bootstrap 使用动态 durable provider。

## 7. 未验证平台与剩余风险

- stdio 子进程启动、协议协商、关闭与 PID 回收已在 darwin arm64 实测。Linux 与原生 Windows 本轮没有实际运行，不能宣称通过；WSL 不作为 Windows 证据。
- HTTP Fixture 已在 darwin loopback 实测；没有访问公网代理、企业 TLS 或真实 OAuth。当前仅支持静态环境凭据引用，不是 Secret Vault 或完整 OAuth。
- Legacy Sampling/Elicitation/Roots 通过“空 capabilities + strict capability enforcement + 未注册 Handler”拒绝；本轮没有为三种请求分别建立真实 Server→Client wire Fixture。Modern `input_required` 有明确错误映射与禁用自动完成测试。
- 外部副作用不保证 exactly-once；本地 Journal 只保证事实提交。结果不确定时停止、不重放，并对绑定 Workspace 的写活动置 UNSAFE。
- Workspace 锁与 Approval 不是 OS Sandbox。stdio Server 拥有当前进程用户权限，远程 Server 可访问其自身系统。
- ToolResult 有容量上限；Resource Link 不自动抓取。当前内置 Provider 仍是文本-only，多模态事实保存在 Artifact/Event 中并明确降级。

## 8. 2026-12-02 五项复查补充验收

- 十二个 MCP 方法拆分到管理扩展，旧 CLI Fake 无需实现，仍通过类型检查和普通会话测试。
- never 同配置/契约重连保留；Schema/来源变化撤销后显示实际 always；省略 approval 不重新授权，显式 approval=never 可恢复。旧 Execution 使用固定策略。
- tool/call 的可选 binding 保存通用来源、原始名、Generation/toolRevision；无 Workspace 调用、更新/卸载后 Trace 及重启保留原版本，旧日志保持未知。
- 极小预算、40 条结果与 Artifact 后缀均在字符估算上限内，统计与实际输出一致，权威事实不变。
- structuredContent/metadata 的 **proto** 自有属性、嵌套数组和 constructor 经 Materializer → Executor → Event/Journal → 重启 Replay 完整保留且无原型污染；无法追补此前已丢失字段。
- 第一轮复查历史快照：phase-2.5-regressions、context-manager、cli、mcp-application 测试，完整 npm test 为 420/420，0 failed/cancelled/skipped；最新结果以 §5 为准。平台边界沿用 §7。

## 9. 第二轮复查：字典、Outcome、接收容量与发现限制

- 特殊 Server ID **proto** 经 Registry 重启仍加载，Workspace 同名工具规则完整保留；缺失 constructor 覆盖使用默认规则，不读取原型对象。
- tool/call 保存 prepared/not_invoked；tool/invocation 在外部边界前提交 dispatching/outcome_unknown，正常结果的 confirmed 随 tool/result（及 Workspace settled）共同提交。断连/转换失败已有错误结果仍 unknown；审批持久化失败且未调用时 not_invoked。旧日志 unclassified，不能追补。
- HTTP JSON 与错误 body 按解压后字节计数，SSE 按完整事件（含未完成多行事件）计数，默认 64 MiB，可配置 maxResponseBytes。Content-Length 提前拒绝，实际分块仍逐块检查；超限取消流并关闭 Transport，在途调用及时拒绝且计数为 1。
- 结果 clone 前限制 128 块、Structured JSON 1 MiB 与完整 JSON 64 MiB；Base64 在验证/解码前按长度和 padding 预检。JSON 计数不构造完整序列化副本。
- 整个 Tool Definition 默认限制为 2 * maxSchemaBytes + 64 KiB，覆盖 description/_meta/icons；定义/Schema 在 clone/freeze 前检查。原始名称拒绝 C0/C1，CLI 再转义原始名和 Schema。
- 证据：tests/mcp-hardening.test.ts 新增 6 项，含真实官方 SDK HTTP JSON/SSE、CR/LF/CRLF 跨块边界、错误 Outcome 与跨重启事实；tests/cli.test.ts 验证 ESC/换行安全展示。完整回归 426/426 通过。
- 边界：接收上限约束单 body/事件与结果，不是整个进程内存配额；调用边界日志提交后、真正发包前崩溃的窄窗口按 unknown 处理；此前已经丢失的配置覆盖需管理员重新提交。§7 平台限制继续适用。
