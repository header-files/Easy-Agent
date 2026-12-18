# Persistence — 变更记录

> 仅记录 `src/runtime/persistence/` 实质性变更。现行说明见 [README.md](README.md)。

## 变更时间线

### 2026-12-10 — Steer 接受事务可选 precondition

- 主题 ID：`runtime.persistence.steer.phase-3.3`
- 变更前：`commitSessionEventsAndInbox` 在进入写入队列后只做形状与幂等校验，无法在 PREPARED 前观察内存侧“目标已取消、不可再接受”。
- 变更后：可选 `precondition` 在入队临界区开头以及 `ensureDir` 之后再次执行；失败返回 `not_prepared/conflict`，不写 PREPARED。
- 修改原因：接受与运行中取消必须在同一可核验决定点裁决，关闭异步目录准备窗口的 TOCTOU。
- 影响范围：Session Write Coordinator / Bridge / Runtime 可选参数；既有调用方不传 precondition 时行为不变。
- 验证：Phase 3.3 接受中取消用例。
- 现行说明：[README.md](README.md)

### 2026-12-09 — Phase 3.3 Steer 原子事务与可重放结果投影

- 主题 ID：`runtime.persistence.steer.phase-3.3`
- 变更前：跨 Event/Inbox 原子事务只允许 Follow-up 的 `execution/created + CONSUMED` 形状，Projection 不认识控制事件。
- 变更后：同一 Coordinator 验证并提交 `user/control + STEER CREATED`、`steer/accepted + CONSUMED`、`steer/rerouted + 原 CONSUMED + 派生 FOLLOW_UP CREATED`；固定关联和全局 Inbox ID 在 PREPARED 前裁决，`steerResultsByInboxItem` 从 Event Log 重建 ACCEPTED/REROUTED 唯一结果。
- 修改原因：事务 COMMITTED 是 Loop 可见和终态转交的唯一门槛，重试/Roll Forward 不能重复接受或派生。
- 影响范围：Persistence 类型、Session Write Coordinator、Projection 与冷启动 seed；Journal 格式、Operations 固化、Roll Forward 和“不自动恢复 Execution”语义不变。
- 验证：Phase 3.3 COMMITTED 后故障、重启重放、终态对账与派生幂等测试，以及全仓 Persistence 回归。
- 现行说明：[README.md](README.md)

### 2026-12-08 — Phase 3.2 Inbox CANCELLED 与 Execution 时间投影

- 主题 ID：`runtime.persistence.queue-control.phase-3.2`
- 变更前：Inbox record 校验不接受取消事实，Execution Projection 不保留创建/开始/结束时间供 Queue View 使用。
- 变更后：现有 `session_inbox` envelope 接受 `CANCELLED`，保持 schemaVersion 与 Journal 协议不变；Execution Projection 从既有事件时间戳派生 `createdAt/startedAt/endedAt`。
- 修改原因：取消必须成为可重放终态，Queue View 的时间信息必须来自已有权威事实而非用查询时间猜测。
- 影响范围：Persistence 类型/record parser/Projection；不改变 PREPARED/COMMITTED、Roll Forward、冷启动中断或副作用重放边界。
- 验证：Phase 3.2 重启、旧日志兼容、PREPARED 故障注入及完整 Persistence 回归。
- 现行说明：[README.md](README.md)

### 2026-12-04 — Inbox Item 全局身份提交门槛

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：Inbox `CREATED` 只取得 Session scope；不同 Session 使用相同 ID 时能分别进入 PREPARED，之后才由全局 Projection 发现损坏。
- 变更后：Session Write Coordinator 为 `CREATED` 增加内部全局 Inbox ID scope，在 PREPARED 前原子检查/保留身份；冷启动从 committed `CREATED` seed 唯一集合，重复历史 fail-closed。
- 修改原因：per-Session 队列不能保护跨 Session 的 `sourceInboxItemId` 幂等键。
- 影响范围：只串行 Inbox 身份创建，不改变普通 Lease/Consume 的跨 Session 并发、Journal 格式或 Roll Forward 语义。
- 验证：Phase 3.1 双 Session 确定性屏障、单成功/单冲突、重启后重复 ID 拒绝。
- 现行说明：[README.md](README.md)

### 2026-12-04 — Session 业务生命周期协调

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：Session Write Coordinator 串行 PREPARED/Operations，但 Inbox 的 Projection/Lease 校验位于提交队列外；Session 删除也未共享该校验窗口。
- 变更后：Runtime 新增与 Workspace Lifecycle 分离的 Session Lifecycle Coordinator；PersistenceBridge 暴露受控 per-Session 临界区，Inbox 操作与 Manager 删除共同持有，覆盖读取、校验、事务提交及消费后入队。
- 修改原因：物理 append 顺序不能充当业务 CAS；必须阻止 stale Lease Consume、过期重领和删除在异步等待期间交叉。
- 影响范围：lifecycle coordinator、Persistence Runtime/Bridge、Agent Inbox/Manager；不同 Session 仍可并发，不改变 Journal、Roll Forward 或 Event Replay 语义。
- 验证：Phase 3.1 专项的提交/删除与 Lease/Consume 故障门控；全仓回归。
- 现行说明：[README.md](README.md)

### 2026-12-03 — Phase 3.1 Session Inbox target 与原子消费

- 主题 ID：`runtime.persistence.inbox.phase-3.1`
- 变更前：Journal target 只有 Session Event、Workspace/MCP/Skill Registry；无法在一个 PREPARED 中同时提交 Execution 创建与 Inbox 消费。
- 变更后：增加 `session_inbox` target、`sessions/<id>/inbox.jsonl`、独立每 Session Inbox sequence、Committed facts 重放，以及 `commitSessionEventsAndInbox` / Bridge 门槛。Coordinator 在 PREPARED 前保留已消费 Inbox 身份，Execution Projection 增加 `sourceInboxItemId` 唯一索引。
- 修改原因：Follow-up 转换必须在任意崩溃窗口保持“Execution 创建与 Item CONSUMED 同时可见或同时不可见”，并继续由全局 Journal 作为唯一提交依据。
- 影响范围：layout、record/operation 类型、Coordinator、Operation Writer、Roll Forward、Projection、Bridge；不改变 LLM/Tool 重放边界。
- 验证：`tests/phase-3.1-inbox.test.ts` 覆盖部分 Operation、COMMITTED 前后崩溃、重复消费和重启。
- 现行说明：[README.md](README.md)

### 2026-12-01 — Message Projection 保留富 ToolResult

- 主题 ID：`runtime.persistence.context.phase-2.5.8`
- 变更前：独立 tool/result Projection 保存完整 data，但 completed Message Projection 的 tool 消息只保存字符串。
- 变更后：权威 `execution/completed.context` 中的 ToolResultData 经验证后进入 Message Projection 并随 Session 恢复。
- 修改原因：成功 Execution 重启续聊不能丢结构化内容与 Artifact 引用；模型预算裁剪只应是派生视图。
- 验证：`tests/context-manager.test.ts` 重启恢复用例。

### 2026-12-01 — Artifact 引用投影与 Session/Workspace 组合事务

- 主题 ID：`runtime.persistence.tool-result.phase-2.5.7`
- 变更前：Session Event 与 Workspace settled 只能由两个事务分别提交，Projection 不保留完整 ToolResult 或校验外部 Blob。
- 变更后：Coordinator 可在一个 PREPARED 中固定两类目标；Projection 恢复完整 ToolResultData/Artifact 引用，启动与刷新验证 Hash/Size，Bridge 提供非破坏性孤儿审计。
- 修改原因：确认的外部写结果、Session 事实和 activity settled 必须共享可靠提交边界，且重启不能接受缺失/损坏的大结果。
- 影响范围：Coordinator/Runtime/Bridge/Projection/layout；Artifact Store 物理实现位于相邻 Runtime 能力域。
- 验证：`tests/artifact-store.test.ts` 覆盖正常提交、COMMIT_UNCERTAIN Roll Forward、缺失 Blob fail-closed 和孤儿识别。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Skill 事务与 Projection

- 主题 ID：`runtime.persistence.skill.phase-2.6`
- 变更前：Journal 目标只有 Session、Workspace 和 MCP，无法可靠保存 Skill Registry/Selection/Activation/Staging。
- 变更后：新增 `skill_registry` store/sequence/Operation 校验与 Roll Forward；Projection 增加 Registration、Workspace 引用、Session Selection、Activation，并把 Skill Stage intent 纳入 UNSAFE 恢复。
- 原因与影响：Generation 信任、激活结果和 Workspace Staging 必须继续以 Transaction Journal 为唯一提交依据；Event Replay 不重执行模型、工具或 Skill。
- 验证：`tests/skill-runtime.test.ts` 的注册重启、COMMITTED sync 故障 Roll Forward、Activation/Staging 与端到端恢复。

### 2026-12-01 — MCP Workspace activity intent / settled 投影

- 主题 ID：`runtime.persistence.mcp-call.phase-2.5.6`
- 变更前：Workspace open intents 只识别 Terminal。
- 变更后：Workspace Registry 接受 `workspace/mcp_call_intent` / `settled`；未被 settled 或后续 recovered 覆盖的 intent 在冷启动投影为 UNSAFE。
- 修改原因：外部 MCP 写调用不能靠进程内状态判断完成，崩溃后必须 fail-closed。
- 影响范围：持久化事件类型、Workspace Projection 与恢复测试；仍使用同一全局 Journal。
- 验证：`tests/mcp-call-safety.test.ts`。
- 现行说明：[README.md](README.md)。

### 2026-12-01 — 全局 Journal 增加 MCP Registry 目标

- 主题 ID：`runtime.persistence.mcp-registry.phase-2.5.5`
- 变更前：Persist Operation 只有 Session Event Log 与 Workspace Registry；Projection 和引用索引只覆盖 Session→Workspace。
- 变更后：新增 `mcp_registry` 目标、`mcp/registry.jsonl`、独立 sequence/scope、Roll Forward/COMMITTED 校验与 MCP Projection；Workspace 引用索引同时派生未移除 MCP Server，DISABLED 不释放引用；lifecycle 共享 Lease 让 DRAINING Generation 在配置 remove/改绑后继续阻止删除。
- 修改原因：MCP 动态配置必须复用 Phase 2.4 Journal 作为唯一提交依据，且不能通过 Session Event Log 或内存状态旁路。
- 影响范围：layout、record types、coordinator、operation writer、recovery、projection、bridge 与 lifecycle 多共享锁。
- 验证：`tests/mcp-registry.test.ts`；既有 persistence/phase-2.4 回归。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Phase 2.4 落地 Journal / Coordinator / Roll Forward / Projection

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：无本地事务与 Session Event Log；Workspace UNSAFE 仅进程内。
- 变更后：实现 Transaction Journal、Session Write Coordinator、JSONL 存储、Roll Forward、Projection 重放、Workspace Lifecycle Coordinator、PersistenceBridge；支持 `persistence.dataDir`。
- 修改原因：按 `docs/phase-2/phase-2.4.md` 十项设计决策补齐可靠持久化与冷启动重建。
- 影响范围：Composition Bootstrap、Agent Session、Loop/Tool/Terminal、Application Workspace 管理。
- 依据/验证：`tests/persistence-journal.test.ts`、`tests/phase-2.4-persistence.test.ts`（darwin）。
- 现行说明：[README.md](README.md)

### 2026-11-26 — 恢复完整性、不确定冻结与关键载荷补全

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：COMMITTED 不核验目标记录；COMMIT_UNCERTAIN 后仍可继续写；llm/request 与 tool/result 载荷过简。
- 变更后：启动时 verifyCommittedOperations；不确定提交冻结 scope；llm/request 存标准化请求，tool/result 含 content/error。
- 修改原因：对照 phase-2.4 恢复规则与关键事实完整性复查。
- 验证：`tests/persistence-journal.test.ts` 新增缺失记录/冻结用例；全仓 306 通过。

### 2026-11-26 — Journal 全局冻结与 dataDir owner-only 权限

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：Journal 追加失败仅冻结当前 scope；数据目录/事件文件默认 755/644。
- 变更后：Journal PREPARED/COMMITTED 故障设置 `journalFrozen`，拒绝一切新事务；目标存储故障仍仅冻结对应 scope；`ensureDir`/`appendJsonl`/`WriteLock` 使用 `0700`/`0600`。
- 修改原因：复查指出全局 Journal 故障应停止全部 Session 新事务，且 Event Log 可含秘密需明确保护策略。
- 影响范围：`session-write-coordinator.ts`、`durable-fs.ts`、`write-lock.ts`、Persistence README。
- 验证：`tests/persistence-journal.test.ts` 全局冻结用例；`tests/phase-2.4-persistence.test.ts` 权限用例；全仓 311 通过。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — session/deleted、durableCommitted 与创建载荷补全

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：无 Session 删除事实；COMMITTED 后 Projection 刷新失败与提交前失败无法区分；`session/created` 载荷过简。
- 变更后：增加 `session/deleted` 与 Projection `removed`；`PersistenceError.durableCommitted` + Bridge 刷新失败标记；`session/created` 含 modelParameters/extensions/初始 context；测试可注入 `failNextProjectionRefresh`。
- 修改原因：复查复现删除复活、提交后误回滚、取消与 INTERRUPTED 冲突、初始上下文丢失。
- 验证：phase-2.4 新增删除/刷新失败/上下文恢复用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Session 路径安全、权威 context 与 commit_uncertain

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：Session ID 可拼接逃逸 dataDir；Message Projection 仅追加 delta；无 `isCommitUncertain` 辅助。
- 变更后：`assertSafeSessionStorageId` + 路径边界校验；`execution/completed.context` 完整替换；导出 `isCommitUncertain`；Bridge 可注入 COMMITTED sync 失败。
- 修改原因：复查路径逃逸、updatedContext 替换失效、不确定提交被当确定失败。
- 验证：phase-2.4 路径/替换/uncertain 用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Projection 刷新串行化

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：跨 Session 并发提交后各自独立重放并覆盖共享 Projection，旧刷新可覆盖新视图。
- 变更后：`refreshProjections` 经 Promise 链串行；每次重放在前一次结束后读取最新 Journal。
- 修改原因：复查指出并发提交可造成 Session/Workspace 引用与安全状态瞬时误判。
- 验证：phase-2.4「并发提交后 Projection 刷新不丢 Session」。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 引用完整性与 PREPARED 事务 ID 绑定校验

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：Session 可引用缺失 Workspace 仍可写启动；PREPARED 不核验 Operation.record.transactionId。
- 变更后：`assertProjectionReferences`；`validatePrepared` 要求 record.transactionId（及 sessionId）与事务一致，否则 `corrupt_store`。
- 修改原因：复查复现悬空 Workspace 引用与事务 ID 错绑仍被提交却不可见。
- 验证：persistence-journal / phase-2.4 对应 corrupt_store 用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — Journal COMMITTED 顺序与重复标记校验

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：`indexJournal` 将 COMMITTED 直接加入 Set，不校验相对 PREPARED 的顺序，也不拒绝重复/冲突 COMMITTED。
- 变更后：同事务 COMMITTED 必须出现在其 PREPARED 之后；重复 COMMITTED（含同内容）与内容冲突分别以 `corrupt_store` / `conflict` 拒绝。
- 修改原因：复查复现异常 Journal 仍可写启动。
- 验证：`tests/persistence-journal.test.ts` 顺序/重复/可写启动用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 中断仅冷启动；Context data 进入 Projection

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：每次 `replayProjections` 都把 CREATED/STARTED 升为 INTERRUPTED；`asInitialContext` 只保留 messages。
- 变更后：`interruptUnfinished` 仅 `openPersistenceRuntime` 开启；`initialContext.data` + 权威 `committedContextData`。
- 修改原因：复查活跃 Execution 被误报中断；恢复丢失 context.data。
- 验证：phase-2.4 进程内刷新与 Context data 恢复用例。
- 现行说明：[README.md](README.md)。

### 2026-11-26 — 冷启动中断经 refresh 保留；JSON 安全序列化

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：冷启动 INTERRUPTED 在 Bootstrap 登记 Workspace 触发的 refresh 后回到 CREATED/STARTED；`stableStringify` 把 Date/Map 静默写成 `{}`。
- 变更后：`coldInterruptPending` 在 `interrupted_detected` 落盘前于 refresh 重放；`assertDurableJsonValue` fail-closed。
- 修改原因：复查启动后历史查询误报 CREATED；非 JSON data 报告成功却丢数据。
- 验证：phase-2.4 Bootstrap/refresh 中断用例；persistence-journal stringify 用例。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — Commit 与 Projection Replay 增加读写协调

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：事务提交和 Projection 刷新可并发访问同一 Journal；刷新读取到尚未 fsync 完成的 JSONL 尾部时，修复逻辑可能把合法的在途记录截断。
- 变更后：Persistence Runtime 用 Commit/Replay Gate 协调访问；多个提交仍可并发，Replay 等待全部在途提交结束，并在 Replay 排队或执行期间阻止新提交进入。
- 修改原因：Journal 尾部修复只能处理进程中断残留，不能与本进程正在提交的写入竞争。
- 验证：`tests/persistence-journal.test.ts` 暂停 fsync 的确定性并发回归用例。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — Runtime 关闭排空 I/O 并收窄 Coordinator 写入口

- 主题 ID：`runtime.persistence.phase-2.4`
- 变更前：`dispose()` 立即释放 dataDir 写锁，不等待在途 Commit/Replay；公开的完整 `SessionWriteCoordinator` 允许调用方绕过 Commit/Replay Gate。
- 变更后：Gate 在入口同步登记操作，关闭后拒绝新操作并等待全部已受理操作结算，再释放写锁；dispose 幂等。Runtime 仅公开 Coordinator 状态只读视图，所有写入统一走受协调的 Runtime 方法。
- 修改原因：防止锁释放后旧 Runtime 仍写入，以及扩展/测试绕过重放静默窗口。
- 验证：`tests/persistence-journal.test.ts` 暂停在途提交、锁保持、关闭后拒绝与重新打开用例；原故障注入改走 Runtime 写入口。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Tool Call / Approval 安全诊断投影

- 主题 ID：`runtime.persistence.mcp-trace.phase-2.5.9`
- 变更前：Projection 只有完整 `tool/result`，无法安全关联调用与审批历史；首次实现后进程内 refresh 未同步新增数组，只能重启后看见。
- 变更后：重放 `tool/call` 与 `approval/*` 的安全字段，刻意丢弃 argumentsJson；Runtime refresh 原位同步 Tool Call/Approval 数组，立即可查询。
- 修改原因：CLI Trace 需要已提交事实，同时不得复制敏感参数或结果正文。
- 影响与兼容性：没有新增 Event 类型或改变持久化格式；旧日志可直接重放。
- 验证：`tests/mcp-application.test.ts` 与纯 CLI 即时 Trace/重启历史用例。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — 调用版本事实与特殊 JSON 键持久化

- 主题 ID：`runtime.persistence.mcp-trace.review`
- 变更前：Tool Call 无 Binding 版本；stableStringify 排序复制丢失 **proto**。
- 变更后：投影可选通用 Binding 身份；MCP 授权 ID 由注册/显式审批更新的事件 ID 派生，省略审批更新/启停保持原授权；稳定序列化保留自有特殊键。
- 修改原因：保证版本追溯与 structuredContent 经 Journal/Event/Replay 不静默损失。
- 影响：可选事件扩展和派生 Projection，无新事件类型，不改变 Journal 提交依据；无法追补此前已经丢失的字段。
- 验证：phase-2.5-regressions 覆盖旧日志、无 Workspace 调用、旧/新版本、特殊 JSON 与重启。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — 显式调用阶段投影

- 主题 ID：`runtime.persistence.invocation-outcome`
- 变更前：Trace 只关联调用/结果，不能区分未发送与 OUTCOME_UNKNOWN。
- 变更后：新增通用 tool/invocation 事实；Tool Call Projection 重放 phase/outcome，确认分类随结果事务提交。旧日志保留 unclassified，不推断外部结果。
- 原因：恢复可靠调用事实；进入调用边界后的崩溃窗口保守 unknown，Journal 不重放副作用。
- 兼容：schemaVersion 不变，新增事件和可选字段；旧 Event Log 无需迁移。写结果与 settled 仍共用固定 PREPARED。
- 验证：mcp-hardening 重启分类、artifact-store 原子结果故障和完整 426 项回归。
- 现行说明：[README.md](README.md)。

### 2026-12-03 — Skill Projection 恢复门

- 主题 ID：`runtime.persistence.skill-registry.phase-2.6`
- 变更前：Bridge 只在提交内部刷新 Projection；调用方收到 `durableCommitted` 后没有受控的显式重放入口。
- 变更后：Bridge 暴露同一受协调 `refreshProjections()`；Skill Registry 用它在 COMMITTED 后恢复 Journal 真值，失败期间保持冻结。
- 修改原因：禁止 Registry 在已提交禁用/刷新/删除后继续读取旧 Projection 或发放新 Binding。
- 影响：无持久化格式变化；既有事务和恢复语义不变。
- 验证：`tests/skill-runtime.test.ts` 连续刷新失败、冻结、重放及 disable/enable/refresh/remove 回归。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：未完成 Execution 仅投影 INTERRUPTED，未关联单次恢复或 Attempt。
- 变更后：recovery/created 同一事实同时建立 Recovery 和 RECOVERING。后续 analyzing、planning、executing、blocked、failed、cancelled、completed 按状态机重放。llm/request 和 tool/call 事件 ID 即 Attempt ID，冷启动把未完成尝试投影为 UNKNOWN。verifyRecoveryJournal 在 Commit/Replay Gate 内拒绝未决事务，沿用独占打开时的 Roll Forward。
- 原因与影响：保留历史与 COMMITTED 单一依据，记录 Context 的提交序号，支持取消优先和多次显式恢复。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 恢复投影与工具事件关联

- 变更前：恢复投影缺少参数、工具阶段和完整目录，历史 Trace 可能被复用 ID 覆盖。
- 变更后：补齐恢复所需字段，复用 Skill 权威投影，建立调用到结果和审批的事件引用。
- 原因与影响：支持旧记录只读重建，保持 Journal 操作和提交协议不变。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，审批投影只保存历史事件摘要。
- 变更后，保留审批事件数组供 Trace，并按 ID 重建 approvalById。approvalVersion=1 通过 invocationId 关联调用事件 ID。Session 单日志写入在分配 Sequence 前检查可选条件，条件不进入固定 Operations。旧格式只作历史证据。
- 原因与影响为使审批可查询且截止校验覆盖排队时间，保留 Journal 提交语义。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

过期 PENDING 可能产生第二个决定，单独的投影状态也不能识别活动写锁。新增 Session 复核要求和 Intent 来源标记。原事务、终态冲突校验和冷启动规则保留。已确认拒绝或到期的结果在查询中收敛为 FAILURE。

连续复核失败、重开目录、Attempt 查询和冷启动回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.6 会话分支

原投影只保留最新消息与 contextSequence。增加完整提交的事件、事务、序号和绑定证据，允许按历史时点解析。使用原 Journal 提交创建及可选 Skill 选择，Workspace 引用从存活会话派生，损坏关系拒绝重建。

[专项 16 项和全量 591 项通过](../../../docs/phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

只比对完成事件无法发现子日志丢失或配置被改写。严格重放改为双向核对全部固定操作，避免错误删除或创建。投影区分历史顺序和锚点资格，读取实际绑定并兼容旧事件。审批拒绝的故障测试改为等待真实通知，检查裁决和工具两端的失败。见[复验记录](../../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。

### 2026-12-16 — Phase 3.6 普通刷新与冷启动校验

先前冷启动仅从 Journal 检查目标操作是否存在，普通刷新按提交 ID 过滤，两者均可引入借用已提交 ID 的额外删除。现统一双向核验已提交操作，冷启动复用 Roll Forward 索引，刷新在替换投影前检查已确认的提交集合。普通刷新仍过滤未决 PREPARED，生命周期复核仍要求结清。两个复现用例修复前失败，修复后均拒绝损坏记录。见[复验](../../../docs/phase-3/phase-3.6-acceptance.md)，联合专项 42/42，全量 600/600。
