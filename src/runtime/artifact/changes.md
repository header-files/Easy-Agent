# Runtime Artifact Store — 变更记录

## 2026-12-01 — Phase 2.5.7 不可变 Blob 基线

- 主题 ID：`runtime.artifact-store.phase-2.5.7`
- 变更前：dataDir 没有大内容或二进制存储。
- 变更后：增加 SHA-256 内容寻址、容量限制、原子发布、读取完整性验证和非破坏性孤儿识别。
- 修改原因：完整 ToolResult 不能把大 Base64 重复写入 JSONL，也不能在结果提交失败时伪称 Blob 已可靠保存。
- 影响范围：Runtime Artifact、Persistence 布局/启动验证和 MCP 富结果。
