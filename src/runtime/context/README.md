# Runtime Context — ToolResult 模型投影

## 当前实现

`DefaultContextManager` 在每次模型请求前把权威 `ModelMessage[]` 转换为派生视图：

- 无富数据的既有 ToolResult 沿用安全 `content`。
- Text 正常注入；Structured JSON 仅在未与文本 JSON 重复时注入。
- Resource Link 只保留 URI 与元数据，不自动读取资源。
- 图片/音频在能力不支持时使用明确说明和 Artifact ID/Media Type/Size，不注入 Base64。
- 能力支持时生成通用 `artifactInputs` 引用；当前内置 Provider 均声明文本-only，不会进入该路径。完整多模态 Provider 与 Artifact 二进制编码不在 Phase 2.5.8 范围。
- 超出 `maxToolResultTokens` 的模型可见文本优先保留最新 ToolResult 并明确裁剪；原消息、ToolResultData、Event 与 Artifact 不变。

Phase 2.6 增加可选 `protectedMessages` 与整体 `maxInputTokens` / `safetyMarginTokens`。受保护 system contribution 固定在派生请求前部，不作为普通历史裁剪；超预算时只从最近用户任务之前按最旧完整对话组移除历史。最近用户消息及其后的 assistant tool call / tool result 整段不可拆，绝不删除当前任务或产生孤立 Tool Result。受保护内容加当前任务协议段仍超限时抛出 `ContextBudgetError`，不静默删除 Skill Instructions 或协议消息。估算仍为确定性的字符比率，不宣称等于 Provider tokenizer。

默认估算为 4 字符/Token，可由 `ContextTokenBudget.charactersPerToken` 替换。所有 Tool 消息的文本正文、裁剪/省略提示和 Artifact 引用后缀共用字符上限，返回估值按实际输出字符计算；它不是 Provider tokenizer。极小预算使用短省略标记；预算不足以容纳任何完整标记时保留空 Tool 消息，维持调用配对，并通过 projection.truncated 表达裁剪。Artifact ID 仅在预算足够时加入模型文本，完整引用始终保存在权威事实中。临时裁剪不写 Session Event Log，也不构成 `context/summary_committed`。

## 能力声明

`TextOnlyModelCapabilitiesResolver` 是当前 OpenAI-compatible 与 Responses Adapter 的真实声明：text=true，image/audio=false。自定义 Context Manager / Provider 可以实现同一通用契约，但不能让声明与实际请求编码能力不一致。

## 验证

```bash
node --test tests/context-manager.test.ts tests/agent-loop-integration.test.ts \
  tests/phase-2.4-persistence.test.ts
```

公共契约见 [`../../harness/contracts/context/README.md`](../../harness/contracts/context/README.md)，阶段依据见 [`../../../docs/phase-2/phase-2.5.md`](../../../docs/phase-2/phase-2.5.md)。

## Phase 3.6 会话分支

分支先由 Agent 加载完整已提交消息，Context Manager 按原规则派生当次请求视图。历史工具消息只读，预算裁剪和受保护贡献仍按每次请求产生。不得将某次请求的 messages 视为分支基线。

[核查、专项测试与限制](../../../docs/phase-3/phase-3.6-acceptance.md)
