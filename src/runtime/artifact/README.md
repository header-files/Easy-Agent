# Runtime Artifact Store

Phase 2.5.7 提供 dataDir 下的不可变内容寻址 Blob。写入使用同一 Artifact 文件系统内的 `.tmp`、文件 fsync、原子 hard-link 发布与 SHA-256/长度复核；既有同 Hash 文件必须通过完整性校验。Store 不解释 MCP，也不负责模型投影。

默认单 Artifact 上限 16 MiB。Artifact 在 Journal PREPARED 前发布，因此提交失败可能留下孤儿；本阶段只提供只读孤儿识别，不自动删除任何可能被恢复事务引用的数据。引用完整性在 Persistence 冷启动时校验。
