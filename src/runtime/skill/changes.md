# Runtime Skill — 变更记录

> 记录 Skill 能力域的实质性实现变化；现行行为以 [README.md](README.md) 和代码为准，只追加不覆盖。

## 2026-12-02 — Phase 2.6.1 SKILL.md Parser / Validator

- 主题 ID：`runtime.skill.parser.phase-2.6.1`
- 变更前：仓库只在 Runtime 职责图中预留 Skill 能力，没有源码、解析契约或输入安全边界。
- 变更后：新增独立 `runtime/skill`，提供内存解析和目录安全验证；支持标准必填/可选 Frontmatter、Markdown Instructions、目录同名和结构化诊断。
- 安全边界：读取前限制字节，拒绝链接/特殊文件/无效 UTF-8/NUL/并发变化；YAML 使用严格 1.2、唯一键、无 alias、有限深度和有限 metadata。可选资源目录当前只验证入口类型，不递归快照。
- 设计原因：Phase 2.6 必须先建立不产生信任、注册或执行副作用的确定性解析层，后续 Discovery 和 Generation 才能复用同一验证结果。
- 兼容性：新增公共导出，不修改既有 Tool、Execution、Context、Persistence、Workspace、Application 或 CLI 契约；`allowed-tools` 不授予权限。
- 依赖：新增 `yaml@2.9.1` 作为生产 YAML 1.2 解析器，避免自行实现不完整 YAML。
- 验证：`tests/skill-parser.test.ts` 覆盖规范、边界和安全失败；阶段交付的全量命令结果见任务报告。
- 对应决策：Phase 2.6 决策 1、10、11；未进入 2.6.2 Discovery。

## 2026-12-02 — Phase 2.6.2～2.6.12 本地 Skill 全链路

- 主题 ID：`runtime.skill.lifecycle.phase-2.6`
- 变更前：只有无副作用 Parser / Validator，没有发现、版本、信任、运行时或管理闭环。
- 变更后：增加受限 Global/Workspace Discovery、内容寻址不可变 Generation Store、Journal-backed Registry、摘要确认信任、Session Selection、Execution Binding/Lease、统一用户/模型激活、受保护 Context、Resource Reader 和审批式 Script Staging。
- 事务与恢复：新增 `skill_registry` target；激活事实与模型 Tool Result 原子提交；Staging intent/result/settled 复用 Workspace 事务。PREPARED 仅 Roll Forward 本地记录，冷启动不重放 Execution、Tool 或 Skill。
- 安全：递归快照拒绝链接/特殊文件/路径冲突并限制数量、深度和大小；源缺失/无效阻断新 Binding；Staging exclusive 写入 Execution 专属目录且绝不执行；`allowed-tools` 不授权。
- 兼容：Harness 仅增加可选总输入预算、protected contribution 和显式 `activateSkillId`；Tool 内部提交钩子增加可选 Session 事件，不向通用 ToolResult 暴露 Skill 类型。无 Selection 的既有 Agent 请求不发布 Skill 控制工具。
- 验证：`tests/skill-runtime.test.ts` 与 `tests/skill-parser.test.ts`；全量结果记录在本次 2.6.12 交付报告。里程碑状态等待项目负责人确认。

## 2026-12-03 — Phase 2.6 契约阻断修复

- 主题 ID：`runtime.skill.lifecycle.phase-2.6`
- 变更前：Registry 在 COMMITTED 后 Projection 刷新失败时可能返回旧状态并继续发放 Binding；Skill 控制工具强制并入 Session allowlist；Staging 直接逐文件写最终目录；FIFO 可在 `open()` 阶段阻塞；来源快照失败没有独立诊断。
- 变更后：Registry 在重放成功前冻结读取/Binding，并在恢复后以 Journal 真值返回；Skill 工具只做条件隐藏且受 `allowedNames` 权威限制；Staging 使用临时目录完整校验后原子 rename；Parser 先验文件类型并以 non-blocking/no-follow 打开；候选快照失败返回 `source_snapshot_failed`。
- 原因：修复复查发现的两个 P1 契约破坏和三个 P2 安全/验收缺口。
- 兼容性：不改变 Journal 事实格式或十一项设计决策；CLI 信任命令改由交互展示后的候选 digest 驱动，不再要求用户手工复制 digest。
- 验证：Projection 连续故障、allowlist、FIFO、来源诊断、原子 Staging 残留和 CLI diff/确认回归；完整结果见阶段验收报告。

## 2026-12-03 — 激活真实预算、根诊断与专项故障矩阵补齐

- 主题 ID：`runtime.skill.acceptance-hardening`
- 变更前：激活预检只累计字段和原始 Instructions，漏掉实际注入的 Catalog/Activation 包装；Staging activity 在 durable intent 后才登记且复制过程不检查取消，超时可落入未跟踪窗口；Resource/Staging/Activation/Lease 的故障矩阵缺少专项回归。
- 变更后：Skill Runtime 与 Default Loop 共享 Context Manager/Capabilities Resolver，并以实际受保护消息和当前任务调用真实投影；Staging 在 intent I/O 前登记 activity，并在 intent、逐文件复制和 rename 边界检查取消；补齐资源、暂存、激活、Lease 与 Workspace 竞态矩阵。
- 修改原因：修复 Phase 2.6 复验发现的 P1 预算契约缺陷，并以故障注入证明 fail-closed 行为。
- 影响与兼容性：激活可能比旧错误估算更早返回 `budget_exceeded`；不改变 token 配置默认值、Journal 格式、Tool 权限或十一项设计决策。
- 验证：`tests/skill-runtime.test.ts`；完整工程结果见 Phase 2.6 验收报告。

## 2026-12-03 — 模型激活协议预算与动态 Workspace 根

- 主题 ID：`runtime.skill.acceptance-hardening`
- 变更前：模型激活预检只投影 user 消息，未计入可预测的 assistant activate_skill 调用及 Tool Result；Workspace 发现根由 Bootstrap 一次性快照。
- 变更后：模型激活预检加入完整最小工具往返并保守保留结果正文；Application 从当前 WorkspaceManager 动态生成 Workspace 根，发现和注册使用同一实时根集合。
- 修改原因：防止模型激活提交后第二次模型请求才暴露预算不足，并让运行期登记的 Workspace 可立即使用 Skill。
- 影响与兼容性：Global 根仍由 Composition 固定；无远程发现、监听器或自动注册。
- 验证：模型激活预检角色序列、动态 Workspace 发现与注册回归。

### 2026-12-15 — Phase 3.5 暂存故障注入

- 原用例从派发写入前开始倒计时 100 ms，可能尚未进入脚本暂存就超时。改为在真实脚本读取边界推进测试定时器，另断言此时已有未关闭的 intent。
- 保留真实 Journal、文件操作和 UNSAFE 断言。生产超时、审批和清理机制未改。单独运行该用例通过，见[回归记录](../../../docs/phase-3/phase-3.5-acceptance.md)。

### 2026-12-15 — Phase 3.5 审查修正

原摘要隐藏了审阅所需的路径，且活动暂存可能影响同工作区其他审批。增加安全字段展示和活动登记，保留超时与失败时的 UNSAFE 保护。

Skill 暂存摘要、Terminal 独立审批与部分暂存超时回归通过。macOS 全量 `npm test` 通过 573/573，审批专项通过 24/24。

### 2026-12-16 — Phase 3.5 写锁与结果结算

Skill 暂存和 MCP 写入原先共用提前解锁的执行路径。现在暂存结算也保留写锁，新增断言检查联合事务返回时仍持锁、执行结束后已释放。

MCP、Skill 与审批联合回归通过 49/49，含结果事务暂停和提交失败两个跨 Session 用例。

### 2026-12-16 — Phase 3.6 审查修正

原先按开始时的选择推断绑定，且无绑定时隐藏的控制工具可能在分支永久不可用。现在准备结果包含实际租约的注册 ID，运行时声明条件工具，后续选择可按现有规则启用。未复制 Generation、Lease 或审批。见[复验记录](../../../docs/phase-3/phase-3.6-acceptance.md)，专项 23/23，全量 598/598。
