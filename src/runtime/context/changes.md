# Runtime Context — 变更记录

## 2026-12-01 — Phase 2.5.8 能力感知 ToolResult 投影

- 变更前：DefaultAgentLoop 直接把 ToolResult 的单一字符串发送给模型，完整富结果只保存在 Event/Artifact 层。
- 变更后：新增请求级 Context 投影；按文本-only 能力、预算、JSON 去重和 Artifact 降级规则构造模型可见消息，且支持通用能力声明生成 Artifact 输入引用。
- 修改原因：完整结果是可靠事实，模型输入是可裁剪派生视图；二者不能互相覆盖。
- 安全与兼容：不读 Resource Link，不把 Base64 伪装成文字，不写回 Session/Event；当前 Provider 不新增多模态协议。

## 2026-12-02 — 文本预算覆盖省略提示与 Artifact 后缀

- 变更前：省略提示 used=0，Artifact 后缀未扣 remaining，多条旧结果可突破预算。
- 变更后：正文、完整/短标记和可容纳的引用后缀共享字符预算；耗尽时保留空 Tool 消息，估值按实际输出计算。
- 修改原因：保证 maxToolResultTokens 对字符估算法的真实上限，权威事实不变。
- 验证：context-manager 覆盖 1/2/3 Token、40 条结果、引用后缀及统计一致性。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 受保护上下文与整体预算

- 主题 ID：`runtime.context.skill-projection.phase-2.6`
- 变更前：只限制 ToolResult 文本，无法保护已激活 Instructions 或限制整体请求。
- 变更后：支持 protected system contribution、整体输入/安全余量估算、按完整工具调用组裁剪旧历史及 `ContextBudgetError`。
- 原因与影响：Skill Instructions 不能被普通历史策略静默删除，也不能无限挤占模型输入；权威 Session 历史仍不变。
- 验证：Context 既有回归及 `tests/skill-runtime.test.ts` 预算、跨 Execution 注入用例。

### 2026-12-03 — 当前任务与 Tool 协议组不可拆裁剪

- 主题 ID：`runtime.context.skill-projection.phase-2.6`
- 变更前：整体预算只固定最后一条消息；第二次模型请求可能依次删除当前 user 与 assistant tool call，仅留下孤立 Tool Result。
- 变更后：以最近 user 到请求末尾为不可拆当前任务段；只裁剪其前方完整旧对话组。当前任务段加受保护消息超限时直接抛出 `ContextBudgetError`。
- 修改原因：模型请求不得破坏 Tool Call/Result 配对，也不得删除触发当前 Execution 的用户任务。
- 验证：`tests/context-manager.test.ts` 复现双 system contribution + activate_skill 往返的边界与 fail-closed。

### 2026-12-16 — Phase 3.6 会话分支

补充历史分支的输入来源，防止重复追加祖先消息或把已裁剪请求作为历史。派生与预算算法保持不变。

[专项 16 项和全量 591 项通过](../../../docs/phase-3/phase-3.6-acceptance.md)。
