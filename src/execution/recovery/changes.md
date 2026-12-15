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
