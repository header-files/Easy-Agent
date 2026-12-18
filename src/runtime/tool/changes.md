# Runtime Tool — 变更记录

> 当前实现以 [README.md](README.md) 与已验证代码为准。真实日期追加，同一主题保留时间线。

## 2026-12-01 — ToolResultMessage 保留完整 data

- 主题 ID：`runtime.tool.context.phase-2.5.8`
- 变更前：Model Bridge 只复制 ToolResult content/isError，成功上下文无法保留富事实。
- 变更后：桥接消息同时防御性复制可选 ToolResultData；Default Context Manager 在发模型前剥离并投影。
- 修改原因：Session/Message Projection 需跨重启保留事实，模型请求仍不得直接收到完整原始 data。
- 验证：`tests/context-manager.test.ts` 与 Loop 集成测试。

## 2026-12-01 — 固定 Workspace 元数据与 Handler 持久化 fail-closed

- 主题 ID：`runtime.tool.mcp-safety.phase-2.5.6`
- 变更前：Runtime 元数据只表达 approval/access；Handler 内 PersistenceError 会被归一为普通工具失败。
- 变更后：增加通用 `fixedWorkspaceId` 并在审批/锁/Handler 前拒绝 Workspace 不匹配；Handler 内必需持久化失败向外穿透，阻止下一 Agent Step。
- 修改原因：MCP 固定 Workspace 绑定和写 intent/settled 必须复用统一 ToolExecutor，且不能把严格提交失败降级为可继续的 ToolResult。
- 影响范围：Runtime Tool 元数据与 Guarded Executor；Harness 公共 ToolSpec/ToolHandler/ToolResult 未耦合 MCP。
- 验证：`tests/mcp-call-safety.test.ts` 与 Tool 全量回归。

## 2026-11-22 — Phase 1.2 Tool Runtime 实现基线

- 主题 ID：`runtime.tool-system`
- 变更前：Runtime 已有 Logging 与 Model System，仅支持模型 Tool Calling 数据，不执行工具。
- 变更后：实现 DefaultToolRegistry、DefaultToolExecutor、同步 draft-07 Schema 校验及两项 Model Bridge；本地 Handler 由注册表快照执行，参数与控制状态按调用隔离。
- 修改原因：用户确认 Phase 1.2 任务书，为后续 Phase 1.3 Agent Loop 提供可直接依赖的 ToolExecutor；先通过 Harness Tool Contracts 基础验收再实施 Runtime。
- 设计取舍：Ajv 8.20.0 为直接生产依赖；禁用默认值、类型转换和未知字段删除，拒绝不支持/无法解析/异步 Schema，不加载外部 Schema。不同 Schema 独立实例，不引入缓存协议、持久化或全局锁。
- 结果与控制：普通失败返回三类统一 ToolResult，固定消息不暴露 Handler 原始异常；只有当前调用主动取消或超时抛 ToolExecutionError。单次取得稳定注册记录，注销/重注册不影响在途调用，不重试、不声称副作用回滚。
- 稳定性：声明使用自身数据属性，拒绝 accessor；调用身份、选项和 Handler content 各按一次快照校验，避免动态 getter 改变已确认的数据类型。
- 影响范围：`src/runtime/tool`、Runtime 父模块、本地工具测试与跨模块桥接；不修改 Model 1.1 契约与实现，不进入 Loop、Engine、Session 或完整模型调用循环。
- 验证：`npm run typecheck`、定向 ESLint、Prettier 与 `git diff --check` 通过；契约 6 项、Runtime 14 项、集成 13 项共 33 项 Tool 测试通过，覆盖注册/Schema/快照、并发、取消/超时、迟到拒绝、日志和桥接；最终整仓验收以项目阶段记录为准。
- 关联：[Harness Tool 时间线](../../harness/contracts/tool/changes.md)、[Runtime 时间线](../changes.md)、[项目级记录](../../../docs/changes.md)。

### 2026-11-25 — GuardedToolExecutor 与工具运行时元数据

- 主题 ID：`runtime.guarded-tool-executor`
- 变更前：DefaultToolExecutor 用单一 timeout 包裹校验与 Handler；无审批/Workspace 前置。
- 变更后：注册可选 `approval`/`workspaceAccess` 元数据；GuardedToolExecutor 顺序为校验→审批（不计工具超时、不持锁）→Workspace 锁→Handler（单独 timeout）。
- 修改原因：Phase 2.2 分阶段超时与统一前置链。
- 验证：`tests/approval-guarded-tool.test.ts`。

### 2026-11-25 — 锁持有、Terminal 清理与文件打开竞态修补

- 主题 ID：`runtime.guarded-tool-executor`
- 变更前：`Promise.race` 超时后即可退出锁区，Handler/Terminal 清理可能仍在运行；`write_file` 用 resolve+rename，存在覆盖竞态。
- 变更后：`ExecutionControl.runUntilSettled` + Guarded 在超时/取消后等待 Handler 结束或宽限后 `UNSAFE` 再放锁；Terminal 在返回前 `await` 终止流程；FS 读写使用 `O_NOFOLLOW`/`O_EXCL` 等贴近 open 的标志。
- 修改原因：验收发现问题 1/2/4——锁与清理边界、文件竞态。
- 验证：`tests/workspace-lock-hold.test.ts`、`tests/filesystem-tools.test.ts`、`tests/terminal-tool.test.ts`；全仓 283 通过。

### 2026-11-25 — 原子覆盖、路径加固与批准参数快照

- 主题 ID：`runtime.guarded-tool-executor`
- 变更前：覆盖/编辑可能先 `O_TRUNC` 清空目标；无 `O_NOFOLLOW` 时静默普通打开；Handler 可能用可变参数对象。
- 变更后：`writeFileOverwrite` 先同目录临时文件再 `rename`；无 `O_NOFOLLOW` 时依赖逐组件 `lstat`（有 Workspace 根）否则拒绝不可证路径；`list_directory` 经 `openDirRead`；Guarded 使用批准快照 `arguments`。
- 修改原因：二次验收——失败写入毁原文件、路径竞态与批准后参数约束。
- 影响范围：`builtins/safe-fs.ts`、`filesystem.ts`、`guarded-tool-executor.ts`。
- 验证：`tests/safe-fs-approval.test.ts`、`tests/filesystem-tools.test.ts`；残留 TOCTOU / Windows 原生路径仍见 Phase 2.2 §14。

### 2026-11-25 — list_directory 目录替换越界失败关闭

- 主题 ID：`runtime.guarded-tool-executor`
- 变更前：`openDirRead` 后仍 `fs.readdir(dir)`；打开与枚举间隙可将目录换成区外符号链接并泄露区外条目。
- 变更后：`listVerifiedDirectoryNames` 持句柄，`readdir` 前后及子项 `lstat` 前后用 `dev`/`ino`（及非 symlink）断言同一目录；不匹配则 `invalid_path`。
- 修改原因：三次复查可复现 Workspace 越界。
- 影响范围：`safe-fs.ts`、`filesystem.ts`。
- 验证：`tests/filesystem-tools.test.ts`（注入 readdir 间隙替换）。

### 2026-11-25 — Terminal 等待进程组后代后再释放语义

- 主题 ID：`runtime.guarded-tool-executor`
- 变更前：Shell `exit` 即返回成功；同组后台任务（如 `(sleep 1; echo x > f) &`）可在 Workspace 锁释放后继续写文件。
- 变更后：POSIX 下 Shell 退出后轮询 `kill(-pgid,0)` 直至进程组空闲；超时/取消则 SIGTERM/SIGKILL 进程组，仍存活则 UNSAFE。Windows 仍为 best-effort（tasklist 根 PID）。
- 修改原因：五次复查——不得仅凭主进程退出认定后代退出。
- 影响范围：`terminal-executor.ts`。
- 验证：`tests/terminal-tool.test.ts`（后台 sleep 写 marker）。

### 2026-11-26 — GuardedTool / Terminal 严格持久化

- 主题 ID：`runtime.tool.persistence.phase-2.4`
- 变更前：工具与 Terminal 无 Event Log / Registry 门槛。
- 变更后：GuardedTool 提交 tool/call、approval/*、tool/result；Terminal 启动前 terminal_intent、结束后 settled，清理不确定写 workspace/unsafe。
- 修改原因：Phase 2.4 提交门槛与 UNSAFE 跨重启。
- 影响范围：guarded-tool-executor、terminal 内置工具、registerBuiltinTools。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Tool Result 附加 Session 事实

- 主题 ID：`runtime.tool.skill-activation.phase-2.6`
- 变更前：内部结果钩子只能贡献 Workspace records。
- 变更后：结果钩子可选贡献通用 Session events；Guarded Executor 与 `tool/result` 在同一事务提交，直接无 Session 调用明确拒绝。
- 原因与影响：模型 `activate_skill` 的激活事实必须与成功 Tool Response 一致；通用 Tool/Harness 结果不引入 Skill 类型。
- 验证：模型激活端到端、Tool/Persistence/MCP 全量回归。

### 2026-11-26 — 审批拒绝/超时的 resolved 持久化失败不再吞掉

- 主题 ID：`runtime.tool.persistence.phase-2.4`
- 变更前：approval/resolved（拒绝/超时）写入失败被 catch 吞掉，仍返回普通工具错误。
- 变更后：resolved 必须先 COMMITTED；持久化失败向上抛出，停止该执行。
- 修改原因：复查指出违反严格提交门槛。
- 验证：phase-2.4「审批拒绝的 approval/resolved 持久化失败须 fail-closed」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Terminal live 活动登记

- 主题 ID：`runtime.tool.persistence.phase-2.4`
- 变更前：intent COMMITTED 后至 settled 期间不向 Coordinator 登记运行中活动。
- 变更后：intent 提交后 `beginTerminalActivity`，Handler `finally` 中 `endTerminalActivity`。
- 修改原因：支撑 Application 拒绝覆盖仍在运行的 Terminal intent。
- 影响范围：`builtins/terminal.ts`。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — tool/call 后的普通失败统一提交 tool/result

- 主题 ID：`runtime.tool.persistence.phase-2.4`
- 变更前：缺少审批通道、审批拒绝/超时、Workspace 缺失或不安全等 Handler 前置失败会直接返回，已提交 `tool/call` 却没有对应 `tool/result`；审批取消也未提交 resolved。
- 变更后：`tool/call` durable commit 后建立统一结果提交路径，所有普通失败先提交 `tool/result` 再返回；审批取消先提交 `approval/resolved(cancelled)` 再传播取消。
- 修改原因：Event Log 必须完整表达已开始工具调用的确定终态，且持久化失败继续 fail-closed。
- 验证：`tests/approval-guarded-tool.test.ts` Handler 前 Workspace 失败事件序列回归用例。
- 现行说明：[README.md](README.md)。

### 2026-12-01 — Phase 2.5.4 Binding Snapshot 与原子动态发布

- 主题 ID：`runtime.tool-binding.phase-2.5.4`
- 变更前：Registry 只支持逐项注册/注销，Executor 每次调用查询实时 Registry，无法把一个 Execution 的声明、Handler 和远端资源代次固定为同一版本。
- 变更后：DefaultToolRegistry 支持原子 `replaceOwned`、`acquireBindings` 和 lifecycle key 去重 Lease；Default/Guarded Executor 支持绑定只读 ToolCatalog，并识别资源不可用/契约变化的稳定 Handler 输出。
- 修改原因：为 MCP Generation 提供通用机制，同时保证内置工具与未来其他动态能力可复用，不把 MCP 类型写入 Tool 契约。
- 影响范围：Registry、两类 Executor、Harness Tool 契约、DefaultAgentLoop 与 MCP Adapter；不增加自动重试、参数迁移或富结果契约。
- 验证：`tests/mcp-generation.test.ts` 及既有 Tool/Loop/Approval 回归。

### 2026-12-01 — Phase 2.5.7 富结果与可靠组合提交

- 主题 ID：`runtime.tool-result.phase-2.5.7`
- 变更前：Executor 只接受字符串 Handler 输出，Session `tool/result` 与 Workspace settled 分别提交。
- 变更后：Guarded Executor 验证并保留通用 ToolResultData/isError；Runtime Registry 可为动态工具附加内部结果提交钩子，并把结果事件与关联 Workspace 记录交给同一 Journal 事务。
- 修改原因：外部写调用的确认结果和 activity settled 必须共享可靠可见边界，且多类型原始事实不能丢失。
- 影响范围：DefaultToolRegistry、GuardedToolExecutor、结果校验与 MCP Adapter；Harness 契约不含 Persistence/MCP 类型。
- 验证：`tests/artifact-store.test.ts` 与 Tool/MCP/Persistence 回归。

### 2026-12-02 — Binding 来源版本与 JSON 特殊键保真

- 主题 ID：`runtime.tool-binding.review`
- 变更前：tool/call 没有执行 Binding 版本；富结果复制丢失合法 **proto**。
- 变更后：Runtime-only ToolBindingProvenance 随 Spec/Handler 固定并写入调用事实；source/sourceId/原始名/Generation/revision 不依赖 MCP。JSON 复制创建自有数据属性。
- 修改原因：无 Workspace/只读调用也应可追溯；合法 structuredContent 和 metadata 不得丢字段。
- 验证：旧/新 Binding 调用、更新/卸载后 Trace 与重启；特殊 JSON 经 Materializer/Executor/Journal 保留。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — 通用调用阶段与 Outcome 提交边界

- 主题 ID：`runtime.tool.invocation-outcome`
- 变更前：仅 tool/call、tool/result，无法区分未调用与结果不确定。
- 变更后：prepared/not_invoked 在审批前保存；通用 Runtime Observer 在外部调用前提交 dispatching/outcome_unknown；正常 Handler 输出验证后，confirmed 随 tool/result（及 Workspace settled）原子提交。Handler 可声明自行报告精确调用边界，MCP 使用此模式。局部状态驱动提交，不依赖 Projection/Fake 附加能力。
- 原因：明确可靠事实，不从结果存在性或错误码猜副作用；阶段写入失败不得进入调用。
- 兼容：Harness ToolHandler/ToolResult 不变，Runtime 元数据为可选扩展；不自动重试或重放调用。
- 验证：审批前置失败、Artifact 结果提交故障、Outcome/重启与完整 426 项回归。
- 现行说明：[README.md](README.md)。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：Workspace 访问类型与审批策略不能单独证明无副作用。
- 变更后：ToolRuntimeMeta.recoverySafety 仅允许在无需审批、只读且无自报调用阶段的注册上显式声明 RETRYABLE。内置 read_file 与 list_directory 启用。GuardedToolExecutor 在 tool/call 固定声明，动态来源不继承。参数校验失败也记录未调用的结果。
- 原因与影响：未知写入、Terminal、MCP 和普通外部工具默认阻止恢复。既有审批、锁、超时和 UNSAFE 机制不变。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 实现版本与调用标识

- 变更前：静态 Handler 没有跨重启版本证据，参数错误的结果也可能匹配到旧调用。
- 变更后：提供显式版本和独立调用标识，内置工具在注册时声明版本。
- 原因与影响：实现或运行语义变化需更新版本。安全重试依然独立受 recoverySafety 约束。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，工具层自行补记审批，缺少持锁后的授权核对。
- 变更后，GuardedToolExecutor 复核 Schema、参数摘要、有效目录、Handler、执行状态、截止时间和 Workspace。普通工具在 Handler 前提交 tool/invocation，MCP 沿用外部请求前的观察钩子。未声明版本的实现仅有当次身份。
- 原因与影响为阻止已取消或绑定变化的调用越过启动边界。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

以前的审批复核会误取消正在等待同工作区写锁的请求。现在只在协调器可证明所有开放 Intent 归属时承认活动写入，避免放行遗留操作。

Terminal 跨 Session 写锁与 MCP 受审写入回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.5 写锁与结果结算

原先先释放写锁再调用结果钩子，导致尚未结算的 Intent 失去持锁证明。结算和失败清理现移入写锁，区分获取锁失败与已进入执行后的异常，避免重复提交结果。

MCP、Skill 与审批联合回归通过 49/49，含结果事务暂停和提交失败两个跨 Session 用例。

### 2026-12-18 — Phase 3.7 清除取消后的等待资源

主题 `runtime.guarded-tool-executor`。原有 Promise.race 在 Handler 协作结束、Terminal 提前退出时留下宽限或退出计时器，Terminal 退出等待超时后还保留 exit 和 error 监听。现在在 finally 清除两个计时器，超时通过 AbortSignal 移除本次退出监听。宽限期和 UNSAFE 裁决不变，未改动工具调用或绑定契约。三项[最小复现](../../../tests/phase-3.7-cleanup.test.ts)修复前均失败，修复后活动计时器回到基线，超时仍报 unsafe 且无残留监听。
