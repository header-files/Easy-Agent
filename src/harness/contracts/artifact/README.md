# Artifact Contracts

通用 `ArtifactReference` 描述不可变、内容寻址的数据：稳定 ID、SHA-256、字节数和媒体类型。契约不包含 MCP、文件路径、Provider 或 Context 投影细节；实际存储由 Runtime Artifact Store 实现。

Phase 2.5.7 首次使用该契约保存工具的大文本、图片、音频和嵌入二进制资源。模型可见投影属于 2.5.8，不在本契约中提前定义。
