# Runtime Context — 变更记录

## 2026-12-01 — Phase 2.5.8 能力感知 ToolResult 投影

- 变更前：DefaultAgentLoop 直接把 ToolResult 的单一字符串发送给模型，完整富结果只保存在 Event/Artifact 层。
- 变更后：新增请求级 Context 投影；按文本-only 能力、预算、JSON 去重和 Artifact 降级规则构造模型可见消息，且支持通用能力声明生成 Artifact 输入引用。
- 修改原因：完整结果是可靠事实，模型输入是可裁剪派生视图；二者不能互相覆盖。
- 安全与兼容：不读 Resource Link，不把 Base64 伪装成文字，不写回 Session/Event；当前 Provider 不新增多模态协议。
