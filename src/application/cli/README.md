# CLI — 本地交互适配

## 职责与边界

MCP Trace 显示明确 outcome 与 uncertain，旧日志为 unclassified。工具原始名和 Schema 的展示转义 C0/C1 控制字符，防止换行伪造或终端控制序列执行。

MCP 命令先用 `hasMcpManagement` 检测扩展接口；旧自定义 Service 不支持时明确提示，其他命令继续可用。`/mcp tools|tool` 展示当前 Binding 实际审批策略；`/mcp trace` 对新调用展示执行时的 Server、Generation 和 toolRevision，旧日志缺失版本时不猜测。

本地 `easy-agent chat` 聊天、帮助和版本入口。CLI 只通过 Composition 的 `loadConfig` / `bootstrap` 获取统一 Application Service，不创建 ModelClient、ToolExecutor、AgentLoop、ExecutionEngine 或 Session 调度器；没有 HTTP、SSE 或远程 CLI。配置 `persistence.dataDir` 时，启动可恢复已有 Session，并通过 `/session` / `/executions` 继续会话、通过 `/queue` / `/cancel` 查询和控制队列。

`run-cli.ts` 负责参数、终端输入和信号；`render-execution.ts` 只负责事件及最终结果展示。`bin.ts` 在 `import.meta.main` 时运行，导入无执行副作用。运行日志仍由统一 Logger 输出 stderr；终端正文是 Application 的交互输出。

## 运行方式

在仓库根目录：

```bash
npm run chat -- --config easy-agent.config.example.json
node src/application/cli/bin.ts --help
node src/application/cli/bin.ts --version
npm run build
node dist/application/cli/bin.js chat --config easy-agent.config.example.json
```

模型连接和配置示例见 [Composition README](../../composition/README.md) 与 [easy-agent.config.example.json](../../../easy-agent.config.example.json)。Provider 密钥可写在本地 JSON，或通过配置中的 `${ENV}` 引用**已导出的**进程环境变量（如 `OPENAI_API_KEY`）；不提供密钥命令行选项，不提供/不加载 `.env.example` 或 `.env`。优先级统一为 CLI 显式选项 > 环境变量 > 指定配置文件 > 内置默认值。

支持 `--config <path>`、`--model <provider/model>`、`--max-model-retries <count>` 和 `--no-stream`。`--model` 必须是已注册完整模型标识。`--help` / `--version` 不读取模型配置或装配组件。

## 交互和生命周期

- 启动横幅展示当前 `OS` 与默认 Terminal Shell。
- `/model`：列出 Registry 显式注册模型，当前 Session 模型前加 `*`。
- `/model <provider-id/model-id>`：校验并切换**当前 Session** 默认模型；无效选择保持原值。
- `/workspace status|list|register|create|use|recover`：查看、注册/创建目录、切换绑定（`use`/`new` 创建新 Session）、显式恢复 `UNSAFE`。
- `/sessions`：列出已加载 Session；当前 Session 前加 `*`。
- `/session <id|前缀>`：切换到已有（含冷启动恢复）Session；支持唯一 ID 前缀（如 `72a`），多匹配时拒绝并提示加长。
- `/executions [id]`：列出当前 Session 历史 Execution，或查看单条结果/错误摘要。
- `/queue`：按各权威来源顺序显示 Running、Queued、Pending/Claimed Follow-up 与可证明的过渡项；输出 `consistency=WEAK`，不伪造跨来源 position。
- `/cancel inbox <id>` / `/cancel execution <id>`：按明确类型取消；分别输出持久化取消、仅内存取消、运行中请求已接受、已终态、未找到或过渡期重试，不猜测 ID 类型。
- `/steer <executionId> <instruction>`：向当前 Session 的指定运行中 Execution 可靠提交控制输入；显示“待 Step 边界”或派生 Follow-up，不声称模型已处理。流式 Execution 运行期间仍读取该控制命令；普通下一轮输入不被误作 Steer。
- `/mcp servers` / `/mcp server <id>`：列出/查看脱敏 Server 状态、协议、版本、Generation 与安全错误。
- `/mcp register|update <id> <json>`：提交完整 Server JSON；也可用 `{ "config": ..., "approval": ... }` 包装。
- `/mcp enable|disable|reconnect|refresh <id>`：持久化启停或显式重连/刷新目录。
- `/mcp remove <id> confirm`：确认后卸载；旧 Generation 按引用排空。
- `/mcp tools [serverId]` / `/mcp tool <registeredName>`：查看统一工具身份、可用性、可信策略与 Schema。
- `/mcp trace [sessionId]`：查看调用/审批/结果状态、错误码、不确定性与 Artifact 引用；不打印参数或结果正文。
- `/skills discover [global|workspace [workspaceId]]`：显示精确 discovery ID、来源路径、candidate digest、完整文件路径/大小/哈希和诊断，不自动注册；根路径不安全、读取失败或扫描超时等根级诊断即使没有候选也会显示。
- `/skills list|info`：显示 Registration、作用域、Source 路径、启用/信任/源状态和固定 Generation；`list` 只展示 Global 与当前 Session 所绑定 Workspace 的可见项。
- `/skills register <discoveryId>`：只在 Global 与当前 Session Workspace 根中重新发现候选，展示名称、来源、完整文件清单和精确 digest；只有用户交互确认后才以所展示 digest 注册。
- `/skills refresh <registrationId>`：展示旧/新 digest、逐文件新增/删除/修改差异和完整新清单；只有用户交互确认后才发布。确认后源再变化仍由 Application 的 digest 校验拒绝，不会静默授权。
- `/skills enable|disable|remove`：管理持久 Registration；remove 要求 `confirm`。
- `/skills selected|select <id,...>|unselect <id,...>`：查看、整体替换或按 ID 移除当前 Session Selection；`select` 空参数清空选择。
- `/skill <registrationId> <message>`：只允许当前 Session 已选择的 Skill，在首次模型请求前提交用户激活并执行该任务。
- `/tools [name,...|all]`：设定下次 `/new` 的 `allowedNames`（不改当前 Session）。
- `/new [workspaceId]`：创建并切换 Session；可显式绑定 Workspace；沿用当前 `/tools` 选择。
- 启动时若已有恢复的 Session，默认继续最后一个；否则新建。
- 写工具/Terminal 审批在 **submit 前**订阅通道；`path` 全文展示；`command` 展示启发式脱敏后的全文（常见 `password=`/`Basic`/`Bearer`/令牌形态），并附权威 `argsHash`（批准仍绑定未脱敏冻结参数）；`content`/`oldText`/`newText`/口令类字段脱敏为长度摘要。用户输入 `y`/`n` 走同一 readline 迭代器。
- 普通用户输入：交互 TTY 下短时粘贴多行会合并为一次 `submit`；也可用行尾 `\` 续行，或以单独一行的 `"""` / `'''` 起止多行块。粘贴等待超时后保留尚未完成的 readline 读取，下一条正常输入不会被后台读取吞掉。`/` 命令仍单行。非 TTY 管道默认仍按行处理（脚本语义），除非使用 `\` / 多行块。
- `/exit` 在当前轮最终结果完成后消费，随后执行 `dispose()`。CLI 每轮等待最终结果再接受下一条指令；即使管道一次传入多行，也按输入顺序处理，不会让预读的 `/exit` 取消第一轮。
- 活动任务期间 Ctrl+C 显式调用 `service.cancel(sessionId, executionId)`，重复信号不重复提交取消；继续等待实际最终结果和底层协作收尾，不将取消请求当作终态。空闲时 Ctrl+C 退出。
- EOF 处理完已收到的输入并等待当前轮结果再清理。退出只释放本 CLI 创建的 readline 和信号监听，输入/输出流由调用方拥有。
- 空行忽略，未知 `/` 指令清晰提示。执行/结果错误会显示失败，进程退出码为 1；主动取消显示 `CANCELLED`，允许继续下一轮。

## 输出与观察语义

正文只展示 `loop_event.event.output_delta`，不重复打印 `model_event.text_delta` 或任意工具结果。模型新一轮 `message_start` 只用于划分预览，不打印其正文；工具前置解释与最终模型回答分别比较，避免把整次模型往返的增量拼接后又重复打印最终回答。最终 `result` 是权威来源：完整输出与最后一轮增量相同不重印，是已显示文本的扩展时只补后缀；自定义 Loop 最终输出与预览不一致时显示明确的“最终答案，替换此前预览”区块。终端或管道已经写出的预览字节无法撤销，此区块表示替换，不将完整答案冒充新增增量。`--no-stream` 只显示最终答案。

观察流抛错（包括 Agent 缓冲溢出）只提示观察中断，仍等待独立 `result`，不发取消、不将观察结束当作执行成功。进入事件观察前就为结果 Promise 注册拒绝处理，避免注入组件的提前拒绝成为未处理异常；标准 Phase 1.5 结果始终 resolve 的契约不变。

用户输出与错误分开写入 stdout/stderr；原始启动、执行、观察和清理异常不透传堆栈或配置内容。

## 可测试入口与验证

`index.ts` 导出 `runCli(args, options)`，返回退出码而不调用 `process.exit()`。`options` 可注入 `Readable` 输入、`Writable` 输出/错误流、`SIGINT` 信号源、配置加载函数和 Bootstrap 函数，便于 CLI 单元及完整离线集成测试；不会向 Harness 添加测试字段。

`node --test tests/cli.test.ts tests/mcp-cli.test.ts tests/phase-3.2-queue-cancel.test.ts tests/phase-3.3-steer.test.ts` 还覆盖 Queue/Cancel/Steer 结果文案、运行中控制输入、Skill 根级诊断、信任确认、MCP 管理命令及真实 stdio Server 的纯 CLI 跨重启闭环。完整工程检查见 [规范](../../../docs/conventions.md)，Steer 阶段依据见 [Phase 3.3](../../../docs/phase-3/phase-3.3.md)。

## Phase 3.4 显式恢复

/recover <executionId> 在当前 Session 显式启动恢复。/executions <executionId> 显示历史恢复 ID。/recovery <recoveryId> 查询，追加 cancel 取消单次恢复。等待交接时可输入 /recovery cancel 或 /cancel execution <executionId>。交接后复用原有审批、Steer 和输出流程。

终端只调用统一 Service，避免用户将交接成功误认为任务完成。

`/queue` 使用服务提供的实际活动状态，恢复尚未交接时显示 `RECOVERING <executionId>`，交接后显示 RUNNING。

## Phase 3.5 Approval / HITL

当前 Session 支持 /approvals [executionId]、/approval <id>、/approve <id>、/reject <id>。运行期间也可查询或用完整 ID 决定。旧审批显示不可操作。批准回执只说明决定已提交。

readline 按到达顺序匹配提示及审批 ID。仅提示出现后收到的回答有效，提前或重复输入的 y/n 不能授权后续调用。管道脚本也需等待提示。决定、取消或到期会关闭对应提示。活动执行和恢复交接期间的 /cancel execution 与空闲路径共用详细回执。

[审批验收与限制](../../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

配置 persistence.dataDir 后，使用 `/session history [sessionId]` 查看来源和完整提交标记，`/session branch <executionId>` 从当前会话创建分支，`/session tree [sessionId]` 查看来源路径与直接子分支。创建成功保留当前会话，用 `/session switch <id或唯一前缀>` 或原 `/session <id或唯一前缀>` 切换。共享实时 Workspace，文件不会回滚。命令只调用应用服务。

[核查、专项测试与限制](../../../docs/phase-3/phase-3.6-acceptance.md)

历史中 `inherited` 表示继承自其他会话，`context=false` 表示没有可供分支的完整上下文。旧格式增量记录可以同时带这两个标记。
