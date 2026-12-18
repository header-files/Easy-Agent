# Context Contracts — 模型可见上下文公共边界

## 定位

本模块定义通用 `ContextManager`、`ModelCapabilities` 与 `ContextTokenBudget` 契约。Context Manager 只生成单次模型请求的派生消息视图，不拥有 Session，不覆盖已提交消息，也不读写 Event Log、Artifact Store 或 Provider SDK。

`ModelCapabilities` 当前表达文本、图片和音频输入能力；能力按 Execution 已固定的完整 Model ID 解析。`ContextTokenBudget` 使用可替换的保守 Token 估算，不宣称与任一 Provider tokenizer 精确一致。

## 不变量

- `ContextProjectionRequest.messages` 是权威历史的只读输入，投影不得修改原消息、`ToolResultData` 或 Artifact。
- 临时裁剪、降级和去重只存在于 `ContextProjection`，不等同于 `context/summary_committed`，不得写回 Session 历史。
- 公共契约不包含 MCP、Provider、物理文件路径或存储实现类型。
- 当前内置 Provider 声明为文本输入；完整多模态 Provider 协议不在 Phase 2.5.8 范围。
- Phase 2.6 的 `protectedMessages` 仅表达不可被普通历史裁剪的 system contribution；公共契约不知道 Skill。可选整体输入预算不足时实现须明确失败，不能把受保护内容静默降级为普通历史。

Runtime 默认实现见 [`../../../runtime/context/README.md`](../../../runtime/context/README.md)，阶段依据见 [`../../../../docs/phase-2/phase-2.5.md`](../../../../docs/phase-2/phase-2.5.md)。
