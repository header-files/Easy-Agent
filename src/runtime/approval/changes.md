# Runtime Approval — 变更记录

### 2026-11-25 — 建立 ApprovalService

- 主题 ID：`runtime.approval-service`
- 变更前：无审批能力。
- 变更后：进程内 PENDING→APPROVED/REJECTED/CANCELLED/EXPIRED；可订阅、列表与 decide；独立超时；无通道时 unavailable。
- 修改原因：Phase 2.2 写文件与 Terminal 默认 always 审批。
- 验证：`tests/approval-guarded-tool.test.ts`。

### 2026-11-25 — 无订阅者故障关闭与迟到订阅重放

- 主题 ID：`runtime.approval-service`
- 变更前：`channelOpen` 默认为 true 且可不设订阅者；审批可能无限等待。
- 变更后：`require` 在 `listeners.size===0` 时立即 `unavailable`；`subscribe` 重放当前 PENDING；Guarded 默认 `approvalTimeoutMs=120s`。
- 修改原因：验收问题 3——无审批接收方须失败关闭。
- 验证：`tests/approval-guarded-tool.test.ts`。

### 2026-11-25 — 审批参数深克隆深冻结

- 主题 ID：`runtime.approval-service`
- 变更前：仅浅冻结顶层 `arguments`，监听器可改嵌套字段后仍被批准执行。
- 变更后：`structuredClone` + `deepFreeze`；嵌套篡改抛错；Handler 侧使用同一冻结快照。
- 修改原因：二次验收——批准期间参数可变。
- 验证：`tests/safe-fs-approval.test.ts`。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，原服务先唤醒等待者，由 Tool 补写决定。
- 变更后，配置 dataDir 后，require 在 requested 提交后才发布，decide 在 resolved 提交并刷新后才唤醒。截止时间在 Session 裁决和分配事务操作前复核。相同决定幂等，反向决定报 not_pending。无通道时拒绝，未配置持久化时保留内存模式。
- 原因与影响为防止迟到决定和未提交批准触发工具。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

旧展示可能只掩盖 Basic 的类型，且暂存路径不可审阅。现在新请求先生成脱敏摘要，旧 Terminal 展示在重放时再次处理。复核读取失败保留原提交错误，避免以旧状态继续审批。

凭据、复合故障和 Skill 端到端回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。
