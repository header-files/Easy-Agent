# CLI — 变更记录

> 当前行为见 [README.md](README.md)。按实际日期记录实质性变化，保留时间线。

### 2026-12-10 — 活动轮次 `/steer` 前缀与外层一致

- 主题 ID：`application.cli.steer.phase-3.3`
- 变更前：活动控制循环用 `startsWith('/steer')`，会把 `/steering` 等前缀命令误吞。
- 变更后：与外层相同，仅匹配 `/steer` 或 `/steer ...`。
- 修改原因：避免运行中误吸收非 Steer 斜杠命令。
- 影响范围：CLI 活动控制循环；Steer 提交语义不变。
- 验证：既有 CLI `/steer` 用例。
- 现行说明：[README.md](README.md)

### 2026-12-10 — 活动 Steer 读取保持多轮与审批兼容

- 主题 ID：`application.cli.steer.phase-3.3`
- 变更前：活动控制读取器会丢弃提前到达的普通下一轮输入；若审批提示稍后出现，也可能先丢弃管道中的批准答案。
- 变更后：活动轮次暂存一行非 Steer 输入；随后出现审批时将其作为答案，否则 Execution 结束后归还外层命令循环。读取器可继续处理后续审批/Steer，且不并发消费 readline iterator。
- 修改原因：新增运行中 `/steer` 不能回归既有管道多轮、`/new`、失败后继续和 MCP 审批流程。
- 影响范围：CLI LineSource/活动轮次协调，不改变 Application 或 Steer 持久化语义。
- 验证：Phase 1.6、CLI、MCP CLI 35/35；全仓 499/499。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Phase 3.3 活动 Execution `/steer`

- 主题 ID：`application.cli.steer.phase-3.3`
- 变更前：CLI 在 Execution 结束前不读取下一行，无法在模型/工具运行期间提交控制。
- 变更后：新增 `/steer <executionId> <instruction>`；活动流期间控制读取与事件观察并行，普通文本和其他斜杠命令不会误作 Steer，未消费行交回外层命令循环。输出只区分待边界、已接受或已转 Follow-up 等可验证状态。
- 修改原因：本地入口必须能实际触达运行中控制，同时保留审批回答、Ctrl+C 和既有逐轮输入语义。
- 影响范围：LineSource、活动轮询、帮助/文案；不增加后台 Scheduler 或 HTTP。
- 验证：`tests/cli.test.ts` 活动 `/steer`、审批与旧命令回归。
- 现行说明：[README.md](README.md)

### 2026-12-09 — `/cancel` 显示仅内存取消

- 主题 ID：`application.cli.queue-control.phase-3.2`
- 变更前：所有最终排队取消都显示“取消终态已持久化”。
- 变更后：`CANCELLED_IN_MEMORY` 明确显示任务已从内存调度取消、但没有持久化取消终态。
- 修改原因：不能把 PENDING_PERSIST 创建前取消或无 Persistence 的取消误导为可重放事实。
- 影响范围：CLI 取消文案与离线测试。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 `/queue` 与显式类型 `/cancel`

- 主题 ID：`application.cli.queue-control.phase-3.2`
- 变更前：CLI 只有 `/executions` 历史查询和活动任务 Ctrl+C 布尔取消，无法查看 Pending/Claimed Follow-up 或区分请求受理与最终取消。
- 变更后：新增 `/queue`、`/cancel inbox <id>`、`/cancel execution <id>`；显示 Application Queue View 的弱一致性、来源关联和全部取消结果语义。
- 修改原因：目标类型必须无歧义，运行中 `CANCEL_REQUESTED` 不得展示为已经 `CANCELLED`。
- 影响范围：交互命令、帮助/未知命令提示与 CLI 离线测试；Ctrl+C 既有行为不变。
- 现行说明：[README.md](README.md)

## 2026-11-24 — 建立本地 CLI 和独立结果展示

- 主题 ID：`application.local-cli`
- 变更前：Application 只有统一应用服务，没有终端适配或可执行聊天入口。
- 变更后：新增 `easy-agent chat`、帮助/版本、`/new`、`/exit`、Ctrl+C、流式正文和最终结果展示；通过 Composition 获取统一 Service，不直接实例化或调度底层业务组件。提供可注入 IO、信号、配置与 Bootstrap 的 `runCli`，直接导入 bin 不启动应用。
- 修改原因：将 Phase 1.1～1.5 已完成能力接入首个本地用户入口，同时为后续 HTTP 保留共享应用服务边界。
- 关键语义：每轮等待实际 result 后接受下一输入；管道已收到行和 EOF 不丢任务。活动 Ctrl+C 显式取消并等待收尾，空闲时退出，重复信号/正常退出只清理一次，初始化期间退出也等待装配再收尾。观察异常不取消业务；模型原始增量不重复打印，工具往返按模型 message_start 划分预览，最终输出一致时不重印、缺后缀时补足、不一致时明确替换预览。
- 影响范围：本 CLI 子模块、可执行入口、CLI 离线测试和 Application 模块说明；不修改 Phase 1.1～1.5 公共契约、队列、Loop 策略或 Engine 控制语义，不实现 HTTP 或持久化。
- 验证：`node --test tests/cli.test.ts` 12 项通过，类型检查、定向 Lint 和格式检查通过；完整工程结果由 [Phase 1.6](../../../docs/phase-1/phase-1.6.md) 实际验收记录维护。
- 关联：[Application](../README.md)、[Composition](../../composition/README.md)、[项目记录](../../../docs/changes.md)。

### 2026-11-24 — CLI /model 与新默认模型选项

- 主题 ID：`application.local-cli`
- 变更前：仅支持 `--model` 作为单模型名，以及 `--base-url`；无交互模型列表/切换。
- 变更后：`--model` 映射已注册的 `defaultModel`；删除 `--base-url`；交互增加 `/model` 与 `/model <id>`，仅作用于当前 Session。
- 修改原因：Phase 2.1 要求本地用户可查看和切换显式注册模型。
- 影响范围：arguments、run-cli、帮助文本与 CLI/集成测试。
- 验证：`tests/cli.test.ts`、`tests/phase-1.6-integration.test.ts` 通过。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Skill CLI

- 主题 ID：`application.cli.skill.phase-2.6`
- 变更前：CLI 只有 Session/Workspace/MCP 管理。
- 变更后：新增 `/skills` 发现、摘要确认注册/Refresh、查询、启停、删除、`select`/`unselect` Selection，以及 `/skill <id> <message>` 首次请求前显式激活入口。
- 安全：不静默确认候选变化；删除需 confirm；不提供远程安装、自动更新、依赖安装或脚本执行捷径。
- 验证：Application 端到端与 CLI 全量回归。

### 2026-12-03 — Skill 信任预览与交互确认

- 主题 ID：`application.cli.skill.phase-2.6`
- 变更前：register/refresh 接受手工 digest，CLI 未展示完整文件清单、版本差异或针对所展示候选的交互确认。
- 变更后：register 重新发现并展示完整候选；refresh 展示旧/新 digest、逐文件差异和完整新清单；两者必须收到 `y/yes` 后才把所展示 digest 交给 Application。
- 修改原因：信任必须绑定用户实际审阅的 Generation 内容，不能把复制摘要等同于完整确认流程。
- 兼容性：命令参数移除手工 digest；Application 仍以精确 digest 做竞态校验，非 CLI 适配器契约不变。
- 验证：`tests/cli.test.ts` 覆盖完整清单、差异、确认与准确 digest 提交。

### 2026-12-03 — Discovery 根级失败可见

- 主题 ID：`application.cli.skill.phase-2.6`
- 变更前：`/skills discover` 只接收候选数组，根目录不安全、读取失败或超时在空结果时被显示为普通的“无 Skill”。
- 变更后：消费 Application 的原子 `{ skills, diagnostics }` 结果；先显示候选，再显示根级 severity/code/path/message，空候选不再隐藏失败原因。
- 修改原因：Discovery 的 fail-closed 诊断必须到达用户信任界面。
- 验证：`tests/cli.test.ts` 空候选根级诊断回归。

### 2026-12-03 — Skill Source 与源状态分开展示

- 主题 ID：`application.cli.skill.phase-2.6`
- 变更前：list/info 使用 `source=` 显示 SOURCE_MODIFIED 等状态，没有展示已注册来源路径。
- 变更后：list/info 显示 `source=<sourcePath>` 与独立 `sourceState=<state>`，同时保留 Scope、Workspace、Generation 和 digest。
- 修改原因：满足 Phase 2.6 管理界面对 Source 的明确验收要求，避免路径与状态同名混淆。
- 验证：`tests/cli.test.ts` list/info 输出回归。

### 2026-11-24 — 文档去掉 .env.example 指引

- 主题 ID：`application.local-cli`
- 变更前：CLI README 仅强调不读 `.env`，仍间接依赖仓库环境变量清单叙事。
- 变更后：改为指向 JSON 示例；说明密钥可写本地配置或引用已导出进程环境变量，不提供/不加载 `.env.example`。
- 修改原因：仓库已删除未使用的 `.env.example`，文档需一致。
- 影响范围：本子模块 README；行为不变。
- 关联：[Composition](../../composition/changes.md)、[docs/changes.md](../../../docs/changes.md)。

### 2026-11-25 — CLI Workspace 与审批交互

- 主题 ID：`application.local-cli`
- 变更前：无 `/workspace`；执行渲染不处理审批。
- 变更后：启动展示 OS/Shell；`/workspace status|list|recover`；`renderExecution` 订阅审批并通过共享 readline `ask` 决策（无通道则拒绝）。
- 修改原因：Phase 2.2 要求本地闭环可查看 Workspace 并批准写工具/Terminal。
- 影响范围：run-cli、render-execution、arguments 帮助文案与集成测试。
- 验证：`tests/phase-2.2-application.test.ts`、`tests/cli.test.ts`。
- 现行说明：[README.md](README.md)。

### 2026-11-25 — CLI 选择能力与审批展示加固

- 主题 ID：`application.local-cli`
- 变更前：`/new` 仅默认 Session；`/workspace` 无 register/create/use；审批只截断 args 前 200 字符；submit 后再订阅可能竞态失败关闭。
- 变更后：`/workspace register|create|use`、`/new [workspaceId]`、`/tools`；submit 前 `subscribeApprovalPrompts`；审批展示 workspace/shell/cwd/command/path 与 argsHash。
- 修改原因：验收问题 5/6。
- 验证：`tests/phase-2.2-application.test.ts`。
- 现行说明：[README.md](README.md)。

### 2026-11-25 — 审批展示全文与敏感字段脱敏

- 主题 ID：`application.local-cli`
- 变更前：`command`/`path` 截断后仍可批准完整操作；`otherArgs` 直接打印可能含正文/口令。
- 变更后：`command`/`path` 全文；`content`/`oldText`/`newText`/口令类键只显示长度类型摘要；其余有界摘要。
- 修改原因：二次验收——展示与可批准内容不一致、敏感参数泄露。
- 验证：定向 lint/format；行为见 `render-execution.ts`。
- 现行说明：[README.md](README.md)。

### 2026-11-25 — Terminal command 展示启发式脱敏

- 主题 ID：`application.local-cli`
- 变更前：`command` 原文完整打印，含令牌/口令时泄露到终端。
- 变更后：展示侧对常见 `Authorization`/`Bearer`/`password=`/令牌形态做启发式脱敏，保留可审阅结构与 `commandChars`；`argsHash` 与执行仍用完整冻结参数。非完备秘密检测。
- 修改原因：三次复查——完整待批准命令 vs 敏感信息保护需明确取舍。
- 验证：`tests/filesystem-tools.test.ts` 中 `redactCommandForDisplay` 用例。
- 现行说明：[README.md](README.md)；决策见 [Phase 2.2 §14](../../../docs/phase-2/phase-2.2.md)。

### 2026-11-25 — Authorization 脱敏收窄为单 token

- 主题 ID：`application.local-cli`
- 变更前：`Authorization\s*:\s*[^"'\s]+(?:\s+[^"'\s]+)*` 过宽，会吞掉 `&& rm ...` 等后续命令，审批界面与真实执行不一致。
- 变更后：仅替换 `Authorization: Bearer <one>` 或 `Authorization:<one>` 的单个凭证 token；后续 Shell 语法原样保留。
- 修改原因：四次复查——脱敏不得隐藏实际将执行的操作。
- 验证：`tests/filesystem-tools.test.ts`（`&& rm -rf report` 用例）。

### 2026-11-25 — 凭证 token 在 Shell 元字符处截断

- 主题 ID：`application.local-cli`
- 变更前：`\S+` 仍会把 `abc&&rm` / `abc;touch` / `abc|sh` 整段当 token，漏显后续操作。
- 变更后：凭证字符类为 `[A-Za-z0-9._~+/=-]+`，在 `&|;` 等元字符前截断。
- 修改原因：五次复查——无空格紧邻运算符。
- 验证：`tests/filesystem-tools.test.ts`。

### 2026-11-26 — 恢复 Session 继续会话与历史 Execution 查询

- 主题 ID：`application.local-cli`
- 变更前：启动总是 `createSession`；无切换已有 Session 或查询 Execution 的命令。
- 变更后：有恢复 Session 时默认继续最后一个；新增 `/sessions`、`/session <id>`、`/executions [id]`。
- 修改原因：phase-2.4 §11 要求 CLI/Application 加载已有 Session 并查询历史 Execution。
- 验证：`tests/cli.test.ts` Session 切换用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — /session 支持唯一 ID 前缀

- 主题 ID：`application.local-cli`
- 变更前：`/session` 必须输入完整 sessionId。
- 变更后：精确匹配优先；否则在已加载 Session 中按前缀匹配，唯一则切换，多个则拒绝并提示加长。
- 修改原因：完整 UUID 不便手输。
- 验证：`tests/cli.test.ts` 前缀唯一/歧义用例。
- 现行说明：[README.md](README.md)。

### 2026-11-27 — 交互多行输入合并为一轮 submit

- 主题 ID：`application.local-cli`
- 变更前：readline 按行拆分，粘贴含换行会连续多次 submit。
- 变更后：TTY 短时粘贴合并；支持行尾 `\` 续行与 `"""`/`'''` 块；非 TTY 管道仍按行（除非显式续行/块）。
- 修改原因：用户粘贴多行被当成多次输入。
- 验证：`tests/cli.test.ts` assembleUserInput / TTY 粘贴用例。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — 粘贴合并超时不再遗失下一行输入

- 主题 ID：`application.local-cli`
- 变更前：TTY 粘贴合并用 `Promise.race` 超时后丢弃仍在等待的 `readline.next()`；该 Promise 随后会吞掉用户下一次正常输入。
- 变更后：LineSource 持有唯一在途读取，超时只结束本次合并，不丢弃读取；下次 `next()` 继续消费同一 Promise。
- 修改原因：快速粘贴后的首条正常命令必须可靠送达。
- 验证：`tests/cli.test.ts` 延迟超过合并窗口后连续输入回归用例。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.5.9 增加 MCP 管理命令族

- 主题 ID：`application.cli.mcp.phase-2.5.9`
- 变更前：CLI 只能通过启动 JSON 间接配置 MCP，无法查看真实状态或动态管理。
- 变更后：新增 `/mcp servers|server|register|update|enable|disable|remove|reconnect|refresh|tools|tool|trace`；卸载要求 confirm，Session 工具选择继续复用 `/tools` + `/new`。
- 修改原因：提供无需 HTTP API 的最小管理闭环，并明确显示 durable enabled 与实际 connection state。
- 安全与兼容性：不回显注册 JSON、凭据或调用载荷；既有命令语义不变。
- 验证：真实 stdio Fixture 完成 CLI 注册、审批调用、Trace、退出重启与再次调用。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — MCP 扩展检测与执行版本展示

- 主题 ID：`application.cli.mcp.review`
- 变更前：CLI 假设全部 Service 必须实现 MCP；Trace 无版本信息。
- 变更后：先检测 MCP 扩展能力，不支持时提示并继续普通会话；Trace 展示调用时 Server/Generation/revision，工具查询使用实际审批策略。
- 修改原因：支持旧自定义 Service 并提供准确诊断。
- 验证：tests/cli.test.ts 基础 Fake 与完整 MCP 命令；跨重启版本回归。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Trace Outcome 与终端控制字符转义

- 主题 ID：`application.cli.mcp.hardening`
- 变更前：Trace 缺少明确 Outcome，原始名/Schema 可携带终端控制字符。
- 变更后：展示 outcome；原始名和 Schema 中 C0/C1 字符显示为转义文本。
- 原因：准确表达调用不确定性并防止终端控制序列或换行伪造。
- 验证：CLI Fake 注入 ESC/换行仍安全输出；完整 426 项通过。
- 现行说明：[README.md](README.md)。

### 2026-12-03 — Skill 列表与注册限定当前 Session 可见范围

- 主题 ID：`application.cli.skill-visibility`
- 变更前：`/skills list` 无查询参数列出所有 Workspace Registration；`register` 预览重新扫描全部根，既可能泄露其他 Workspace 元数据，也会在根数超过 Runtime 上限时找不到精确候选。
- 变更后：列表向 Service 传入当前 Session Workspace 并再次过滤为 Global + 当前 Workspace；注册预览只分别发现 Global 与当前 Workspace。
- 修改原因：CLI 的 Skill 管理视图必须服从当前 Session 作用域，不能因本地管理入口跨 Workspace 展示。
- 验证：Fake Service 返回 Global、当前与外部 Workspace 三项时只显示前两项；CLI 注册/Refresh 信任确认回归继续通过。
- 现行说明：[README.md](README.md)。

### 2026-12-03 — v0.2.0 帮助文本对齐完整命令面

- 主题 ID：`application.cli.v0.2.0-help`
- 变更前：交互运行和未知命令提示已包含 `/mcp`、`/skills`、`/skill`，但 `--help` 仍停留在 Phase 2.2 之前，只描述 Session/Workspace/Tool。
- 变更后：帮助文本补充 MCP 与 Skill 管理命令，并说明 `persistence.dataDir` 恢复 Session、Workspace、MCP 与 Skill Registry。
- 修改原因：里程碑公开帮助必须与实际命令及 Release Notes 一致。
- 验证：构建后 CLI smoke test 明确断言 `/mcp`、`/skills` 和 `easy-agent 0.2.0`。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：只能切换 Session 和查看中断的 Execution。
- 变更后：/recover <executionId> 在当前 Session 显式启动恢复。/executions <executionId> 显示历史恢复 ID。/recovery <recoveryId> 查询，追加 cancel 取消单次恢复。等待交接时可输入 /recovery cancel 或 /cancel execution <executionId>。交接后复用原有审批、Steer 和输出流程。
- 原因与影响：终端只调用统一 Service，避免用户将交接成功误认为任务完成。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 队列状态展示

- 变更前：活动项固定打印 RUNNING。
- 变更后：按 Queue View 输出状态和原 executionId。
- 原因与影响：让用户看清恢复占槽与普通执行的区别。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，仅在执行期间显示交互提示。
- 变更后，当前 Session 支持 /approvals [executionId]、/approval <id>、/approve <id>、/reject <id>。运行期间也可查询或用完整 ID 决定。旧审批显示不可操作。批准回执只说明决定已提交。
- 原因与影响为便于审查迟到请求和重启后的记录。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

原输入缓存可把同一批 y 分给下一条请求，运行中取消也缺少回执。现在用展示时的行序号筛选回答，保留后续普通轮次，统一显示取消状态及最终结果是否已确认。

显式批准后附带 y、重复 y、提前 y、活动取消与 MCP CLI回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.6 会话分支

原 /session 只支持切换。新增创建、树和历史子命令及显式 switch，区分不可见、缺失提交和提交结果待核实，创建失败不改变当前会话。

[专项 16 项和全量 591 项通过](../../../docs/phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

此前历史输出缺少旧格式增量的执行来源。沿用现有历史命令和字段展示这些记录，用户可通过 `context=false` 识别缺少完整提交的执行。见[复验记录](../../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。
