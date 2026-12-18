# Runtime Workspace — 变更记录

> 当前行为见 [README.md](README.md)。

### 2026-12-01 — live MCP 写活动与人工恢复门槛

- 主题 ID：`runtime.workspace.mcp-activity.phase-2.5.6`
- 变更前：只追踪 live Terminal intent。
- 变更后：增加 MCP activity begin/end/list；Application 在 Terminal 或 MCP 活动仍运行时均拒绝 recover，结果不确定则保持 UNSAFE。
- 修改原因：人工恢复不得覆盖仍可能改变 Workspace 的外部 MCP 调用。
- 影响范围：AccessCoordinator、Application recover 与 MCP Adapter。
- 验证：`tests/mcp-call-safety.test.ts`。

### 2026-11-25 — 建立 WorkspaceManager 与 AccessCoordinator

- 主题 ID：`runtime.workspace-baseline`
- 变更前：Runtime 无 Workspace 能力域实现。
- 变更后：新增进程内 Workspace 注册/创建、默认 Workspace、Session 引用计数、重叠根路径拒绝、写优先读写锁与 `UNSAFE`/`recover`。
- 修改原因：Phase 2.2 要求文件/终端工具在统一 Workspace 边界与访问协调下运行。
- 影响范围：本子模块及后续 GuardedToolExecutor / CLI 装配。
- 验证：`node --test tests/workspace.test.ts`。

### 2026-11-26 — Workspace 冷启动 restore 固定 ID

- 主题 ID：`runtime.workspace.persistence.phase-2.4`
- 变更前：仅能 register/create 生成新 ID。
- 变更后：新增 `restore({ id, name, rootPath })` 供 Bootstrap 按 Registry Projection 重建；AccessCoordinator 仍管进程内锁与 UNSAFE。
- 修改原因：Phase 2.4 Workspace Registry 与 Session 引用一致性。
- 影响范围：WorkspaceManager；物理路径规则不变。
- 现行说明：[README.md](README.md)。

### 2026-12-02 — Phase 2.6 Skill Staging 安全活动

- 主题 ID：`runtime.workspace.skill-staging.phase-2.6`
- 变更前：UNSAFE 活动只覆盖 Terminal 与 MCP 写调用。
- 变更后：Skill Script Staging 复用写审批/写锁，并用 durable intent/settled 表达；残留或清理/提交失败标记 UNSAFE，人工恢复规则不变。
- 原因与影响：复制脚本虽不执行，仍是 Workspace 写副作用，必须进入既有安全生命周期。
- 验证：`tests/skill-runtime.test.ts` Staging 成功/settled；既有 Workspace/Terminal/MCP 回归。

### 2026-11-26 — live Terminal 活动登记

- 主题 ID：`runtime.workspace.persistence.phase-2.4`
- 变更前：Coordinator 仅有锁与 UNSAFE；无法区分「intent 已提交但仍在运行」与「进程已结束但未 settled」。
- 变更后：`beginTerminalActivity` / `endTerminalActivity` / `listLiveTerminalActivities`；Terminal Handler 在 intent COMMITTED 后登记、返回时清除。
- 修改原因：复查指出 `recoverWorkspace` 可覆盖仍在运行的 Terminal intent。
- 影响范围：AccessCoordinator、Terminal 内置工具、Application `recoverWorkspace`。
- 验证：phase-2.4「运行中 Terminal intent 拒绝人工恢复」。
- 现行说明：[README.md](README.md)。

### 2026-12-15 — Phase 3.5 审查修正

过去仅看投影会把正常写入判为遗留操作。现在在 Intent 写入前登记活动，按工作区逐个核对活动 ID，保留无主 Intent 和显式 UNSAFE 的阻断。

共享 Workspace、MCP 写入和重启遗留回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.5 写锁与结果结算

先前 MCP 写入在 Handler 返回时提前解锁，其他 Session 可能看到没有写锁的活动 Intent。现在执行器持锁到结果结算或失败清理完成，活动归属核查仍要求写锁和所有 ID 匹配。

MCP、Skill 与审批联合回归通过 49/49，含结果事务暂停和提交失败两个跨 Session 用例。

### 2026-12-16 — Phase 3.6 会话分支

原注册规则只说明普通 Session 引用。补充父子共享目录和独立引用，明确文件不会随历史分支回滚，读写锁和安全状态不变。

[专项 16 项和全量 591 项通过](../../../docs/phase-3/phase-3.6-acceptance.md)。
