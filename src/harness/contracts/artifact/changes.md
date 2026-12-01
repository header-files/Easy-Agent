# Artifact Contracts — 变更记录

## 2026-12-01 — Phase 2.5.7 通用不可变引用

- 主题 ID：`harness.artifact-reference.phase-2.5.7`
- 变更前：Harness 没有 Artifact 公共数据类型。
- 变更后：增加不含 MCP/Provider/路径细节的 `ArtifactReference`。
- 修改原因：ToolResult 需要可靠引用持久化的大内容，同时保持通用契约与 MCP 实现解耦。
- 影响范围：Harness Artifact/Tool 契约、Runtime Artifact Store 与 MCP 结果适配。
