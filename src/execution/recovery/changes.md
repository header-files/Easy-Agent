# Execution Recovery 变更记录

### 2026-12-15 — Phase 3.4 Execution Recovery

- 变更前：中断后只能查询历史。
- 变更后：新增 eligibility、analyze 与 planRecovery，按轮次和批内顺序重建消息与调用位置。
- 原因与影响：在没有充分证据时阻止交接，避免重复副作用和历史分叉。
- 验证：`tests/phase-3.4-recovery.test.ts`。现行说明见 [README](README.md)。

### 2026-12-15 — Phase 3.4 审查修复 · 按恢复点核对事实与依赖

- 变更前：缺少 Loop 身份的旧记录可能被默认接管，Skill 激活和工具是否派发的证据不完整。
- 变更后：强制核验 Loop 和 skillActivations，区分未派发与副作用未知，按恢复点校验目录和已用重试预算。
- 原因与影响：无法证明原策略时阻断，明确未调用时仍须通过正常审批。
- 验证见 `tests/phase-3.4-recovery.test.ts` 和[现行说明](README.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 变更前，未决审批统一返回 APPROVAL_RECOVERY_REQUIRED。
- 变更后，版本化审批核对模型响应、调用原参摘要、绑定、Workspace 与 Attempt。仅 prepared 且 not_invoked 的 PENDING 或 APPROVED 进入 NEXT_TOOL 重新申请。旧记录证据不足仍阻断。派发后无结果返回 UNSAFE_UNKNOWN，已提交结果按原顺序消费。
- 原因与影响为恢复安全可证实的等待点，保持未知副作用阻断。
- 验证通过，见[专项测试与回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

拒绝后补记的失败结果原先仍对应 UNKNOWN。投影现要求同一调用、拒绝或到期终态和未派发结果同时成立，才确认 FAILURE，避免把拒绝误读为副作用未知。

拒绝、过期与派发后缺失结果回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。
