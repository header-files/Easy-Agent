# Context Contracts — 变更记录

## 2026-12-01 — Phase 2.5.8 最小 Context / Capabilities 契约

- 变更前：Harness 没有 Context Manager、模型输入能力或工具结果 Token Budget 边界。
- 变更后：新增 Provider 无关的 Context 投影、Capabilities Resolver 与保守 Token Budget 契约。
- 修改原因：让 DefaultAgentLoop 在模型请求前按能力和预算生成派生 ToolResult 视图，同时保持完整结果事实与 MCP 实现解耦。
- 兼容性：不改变 ModelClient 调用方法；现有自定义 Loop 无需使用本契约。

### 2026-12-02 — 可选 protected contribution 与整体预算

- 变更前：公共投影请求只有 ToolResult budget。
- 变更后：增加可选 maxInputTokens/safetyMarginTokens/protectedMessages 和 estimatedInputTokens；不出现 Skill 类型。
- 兼容性：字段均可选，旧 ContextManager/自定义 Loop 可继续不使用。
