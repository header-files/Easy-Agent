# Execution Loops — 变更记录

> 当前实现见 [README.md](README.md)。按真实日期追加，保留同主题演进，不把未来能力写成已完成。

## 2026-12-10 — 接受 Steer 不再与取消 Promise.race

- 主题 ID：`execution.default-agent-loop.steer.phase-3.3`
- 变更前：`acceptSteers` 通过 `control.wait(hook)` 与取消竞态；取消先完成时会丢弃 hook 已提交的接受结果，不写入 `prepared.messages`。
- 变更后：先 await 完整 hook，将已提交 Steer 写入消息后再 `control.check()`；是否允许 PREPARED 由 Inbox `canAcceptSteer` 决定。
- 修改原因：避免“已 accepted 但既不进上下文也不转 Follow-up”。
- 影响范围：DefaultAgentLoop.acceptSteers；Step 边界时机不变。
- 验证：`tests/phase-3.3-steer.test.ts` 接受中取消用例。

## 2026-12-09 — Phase 3.3 默认策略安全接收 Steer

- 主题 ID：`execution.default-agent-loop.steer.phase-3.3`
- 变更前：一次 DefaultAgentLoop 消费期间不会读取新的用户控制输入。
- 变更后：默认策略在模型请求前、工具批次结束后的下一模型请求前，以及 stop 的终态决定前检查可选 `acceptSteers`；只有提交完成后返回的内容才追加为普通 user message，并促使 stop 后继续下一轮。
- 修改原因：Step 边界由策略最清楚，不能在模型流、工具调用或 Approval 中途注入。
- 影响范围：DefaultAgentLoop；length/content_filter/异常等终止不额外接受，原重试、工具串行与完整 Context 语义不变。
- 验证：`tests/phase-3.3-steer.test.ts` 的模型门、工具门和上下文断言。

## 2026-12-01 — Phase 2.5.8 请求前 Context 投影

- 主题 ID：`execution.context.phase-2.5.8`
- 变更前：Loop 将 ToolResult 的既有 content 直接回填，完整 data 不进入 Session 消息。
- 变更后：权威历史保留完整 data；每次模型请求前按固定 Model ID 的 Capabilities 和 `maxToolResultTokens` 生成派生消息，完整 data 不传 Provider。
- 修改原因：预算裁剪和多模态降级不能覆盖可靠 ToolResult 事实，重启续聊也不能丢结构化内容。
- 兼容取舍：默认注入文本-only Resolver；现有自定义 Loop 不受影响，不新增模型/工具重试或完整多模态 Provider。
- 验证：`tests/context-manager.test.ts`、`tests/agent-loop-integration.test.ts`。

## 2026-12-01 — Phase 2.5.7 保留富 ToolResult 事件事实

- 主题 ID：`execution.tool-result.phase-2.5.7`
- 变更前：Loop 的防御性 ToolResult 快照只复制字符串，新增 data 会在 tool_result 事件中丢失。
- 变更后：快照验证并复制通用 ToolResultData 与完整稳定错误码；当前 ModelMessage 仍只使用 content/isError 安全投影。
- 修改原因：原始结果应由 Event/Artifact 可靠保存，不能因 Loop 防御性复制被静默裁剪；能力投影不在本阶段提前实现。
- 影响范围：DefaultAgentLoop 快照与事件；模型请求协议不变。
- 验证：`tests/artifact-store.test.ts` 及 Agent Loop 回归。

## 2026-11-22 — 建立 Phase 1.3 DefaultAgentLoop 实现基线

- 主题 ID：`execution.default-agent-loop`
- 变更前：Execution 只有职责文档，没有实际 Loop，Model/Tool 能力独立运行。
- 变更后：基于已验证 AgentLoop 契约实现流式模型调用、实时事件、串行工具批次、结果回填、再次模型请求及 completed/stopped 正常终态；没有 BasicLoop 别名、非流式模式或总调用上限。
- 修改原因：用户确认唯一 Phase 1.3 技术方案，需要在既有 Phase 1.1/1.2 能力上形成可替换的默认执行策略；按 A 契约、B 算法、C 控制并发、D 验收顺序实施。
- 配置与重试：策略来自 Context 扩展，默认额外重试 2 次，只重试未公开当前尝试事件的可重试模型错误；每轮预算独立，工具不重试。timeout 沿用既有 Runtime 的整数范围，明确校验而不修改底层协议。
- 资源与快照：每次消费创建 linked signal 并统一传给模型与工具，return 立即取消内部控制；消息/配置/事件独立副本，data 原样作为 readonly 不透明数据携带。完整 EOF 确认前不执行工具，清理错误不能覆盖原能力失败或触发重试。
- 兼容取舍：仅在 ModelRequest 副本将 null 且无 toolCalls 的 assistant.content 转为空字符串，解决既有 Model 请求映射与公共消息类型的边界；内部历史和 updatedContext 保留 null，Phase 1.1/1.2 源码与契约不变。
- 影响范围：本模块、Execution 父文档、公共 AgentLoop 使用与离线测试；不引入 Execution Engine、Session、持久化或工具并行。
- 验证：基础算法、独立控制/并发和协议边界测试通过；完整工程与真实 Runtime 离线链路最终结果见阶段验收记录。
- 关联：[Harness AgentLoop 时间线](../../harness/contracts/agent-loop/changes.md)、[Execution 时间线](../changes.md)、[项目级记录](../../../docs/changes.md)。

## 2026-11-22 — 避免不合作模型 finalizer 阻塞异常退出

- 主题 ID：`execution.default-agent-loop`
- 变更前：提前停止时若模型 next 已结束、Loop 正暂停在输出事件，清理会 await 底层 iterator.return；不结束的 finalizer 可挂住顶层 return，模型异常路径也可能被清理等待阻塞。
- 变更后：异常或提前停止仅请求底层 return 并接管迟到拒绝，不无限等待依赖的 finalizer；正常模型成功仍以完整 EOF 为确认边界。
- 修改原因：独立取消清理审阅复现了 consumer return 挂起及取消监听未及时移除的问题。任意自定义迭代器不合作时无法强制其 finally 完成，不能把这一等待变成 Loop 的隐藏阻塞。
- 影响范围：默认 Loop 的模型资源清理与原始错误传播，不改模型/工具公共契约，不提前执行任何后续工具。
- 验证：新增独立不结束 finalizer 回归与原有取消/模型错误测试，最终结果见阶段验收。

### 2026-11-26 — Loop llm/request 与 llm/response 提交门槛

- 主题 ID：`execution.loop.persistence.phase-2.4`
- 变更前：模型调用前无持久化门槛。
- 变更后：可选 PersistenceBridge；stream 前提交 `llm/request`，完整响应后提交 `llm/response`（含 toolCalls，无 token delta）；失败则不调用或不继续 Tool。
- 修改原因：Phase 2.4 严格持久化。
- 影响范围：DefaultAgentLoop（`DefaultAgentLoopDeps`）；策略与重试语义不变。
- 现行说明：[README.md](README.md)。

### 2026-11-30 — 并发 Loop 的持久化元数据改为执行局部状态

- 主题 ID：`execution.loop.persistence.phase-2.4`
- 变更前：`DefaultAgentLoop` 把当前 Session/Execution 元数据保存在实例字段；同一 Loop 实例并发执行时，后启动的执行会覆盖先启动执行的 `llm/request` / `llm/response` 归属。
- 变更后：每次 `execute` 创建独立持久化元数据，并显式传给模型轮次与提交门槛。
- 修改原因：Session 可并发共享默认 Loop，持久化事件必须始终归属实际执行。
- 验证：`tests/agent-loop-control.test.ts` 并发执行回归用例。
- 现行说明：[README.md](README.md)。

### 2026-12-01 — Execution 启动时固定 Tool Binding

- 主题 ID：`execution.loop.tool-binding.phase-2.5.4`
- 变更前：Loop 只固定模型可见声明，Executor 在工具调用时仍查实时 Registry，可能出现 Spec 与 Handler 漂移。
- 变更后：惰性 run 真正开始时、首次模型请求前取得一次 ToolBindingLease；prepare 与绑定 Executor 共用该快照，全部退出路径释放 Lease。
- 修改原因：保证 ToolSpec/ToolHandler 同版本，并让 MCP Generation 在 disable/update/uninstall 后安全排空旧 Execution。
- 兼容取舍：ToolRegistry/Executor 新能力为可选；旧实现使用静态兼容目录。Loop 不依赖 MCP 类型、不增加工具重试或参数迁移。
- 验证：既有 Loop 控制/并发回归，以及 `tests/agent-loop-integration.test.ts` 的运行中注销快照用例。

### 2026-12-03 — Execution Tool Scope 仅允许收窄

- 主题 ID：`execution.skill-context.phase-2.6`
- 变更前：Phase 2.6 初版 `forceInclude` 可在 Session `allowedNames` 之外重新加入 Skill 控制工具。
- 变更后：Scope 只保留 `forceExclude`；先应用权威 allowlist，再按 Execution 条件进一步隐藏工具。
- 修改原因：Skill Binding 不能修改既有 Tool Selection 契约，写能力即使仍需审批也不能绕过选择进入模型目录。
- 兼容性：无 Skill 的路径不变；用户通过 Application 显式激活不依赖模型工具目录。
- 验证：选中 Skill 且 allowlist 仅含 `read_file` 时，模型目录精确为 `read_file`。

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：每次运行都从首次模型请求开始。
- 变更后：DefaultAgentLoop.resume 复用 execute，接收已完成消息、待处理响应和工具结果前缀。模型失败单独记为 llm/failed。工具调用随响应固定 Spec、Runtime Meta、Binding provenance 的摘要，交接与实际获取 Lease 时都校验剩余调用。
- 原因与影响：保留原策略、工具顺序和 Steer 接受边界，避免重复模型响应与工具结果。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 固定有效工具目录与重试预算

- 变更前：模型继续点未核验目录，重试计数从零开始，完成回答仍要求所有工具可用。
- 变更后：恢复时持有相同目录的租约，传递同轮重试次数，区分只需返回结果的路径。
- 原因与影响：避免策略漂移和无谓失败，继续使用原 execute 和 loop_end。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，恢复游标只有批次位置和重试信息。
- 变更后，仅将 reissueApprovalId 传给已核验租约的下一次 GuardedToolExecutor 调用。普通与恢复路径共用有效工具目录和相同契约摘要。
- 原因与影响为避免跨 Step 或重复 toolCallId 继承授权。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。
