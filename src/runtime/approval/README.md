# Runtime Approval — 工具审批

`ApprovalService`：`always` 工具在获锁前等待人工决策。状态一次性终态；审批超时独立于工具超时。无可用决策通道时失败关闭，不默认批准。

`require` 对参数做 `structuredClone` + 深冻结供执行器使用；监听器无法改嵌套字段。`GuardedToolExecutor` 批准后把该冻结快照交给 Handler。

详见 [Phase 2.2](../../../docs/phase-2/phase-2.2.md)。验证：`node --test tests/approval-guarded-tool.test.ts tests/safe-fs-approval.test.ts`。

## Phase 3.5 Approval / HITL

配置 dataDir 后，require 在 requested 提交后才发布，decide 在 resolved 提交并刷新后才唤醒。截止时间在 Session 裁决和分配事务操作前复核。相同决定幂等，反向决定报 not_pending。无通道时拒绝，未配置持久化时保留内存模式。

审批展示将 Basic、Bearer 的认证类型与凭据一起解析，保留后续命令。Skill 暂存展示 skillId、scriptPath 和 includePaths。Session 审批投影失效期间禁止沿用旧的 PENDING 进行裁决。

[审批验收与限制](../../../docs/phase-3/phase-3.5-acceptance.md)
