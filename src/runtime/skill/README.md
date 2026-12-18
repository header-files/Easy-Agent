# Runtime Skill — 本地 Agent Skills

## 当前实现

Phase 2.6.1～2.6.12 已完成并纳入第二个 MVP `v0.2.0`。模块提供本地 Agent Skills 的解析、受限发现、不可变 Generation、持久 Registry、Execution Binding/Lease、激活、资源读取和脚本预备；正式管理要求有效的 `persistence.dataDir`。

默认发现根仅为：

- `~/.easy-agent/skills/<name>/SKILL.md`
- `~/.agents/skills/<name>/SKILL.md`
- 当前已登记 Workspace 的 `<root>/.agents/skills/<name>/SKILL.md`；Application 每次发现/注册时从 Workspace Registry 动态生成，不冻结在 Bootstrap 时点。

发现只扫描根的直接子目录，不遍历祖先或 `.claude/skills`。同一作用域重名返回诊断，调用方须使用精确 `discoveryId`；Global 与 Workspace 同名使用稳定 Registration ID 区分。

## 数据模型与持久化

`SkillGenerationStore` 递归读取受限文件树，拒绝符号链接、特殊文件、路径大小写折叠冲突和容量越界，以规范 Manifest 的 SHA-256 形成 `generationId`。发布使用同数据目录内临时目录、文件同步和原子 rename；Generation 发布后只读，不链接回可变源目录，也不自动 GC。

`SkillRegistry` 以 Transaction Journal 的 `skill_registry` target 保存 register/trust/enable/disable/refresh/remove 事实。注册和每次 Refresh 都要求调用方确认精确 candidate digest；Generation 先持久发布，Registry 后事务提交。COMMITTED 后若 Projection 刷新失败，Registry 先冻结同步读取和新 Binding，只有从 Journal 重放成功后才恢复并返回新状态，绝不继续使用旧内存 Projection。源修改不会自动发布，现有 Registration 继续指向旧 Generation；源缺失或无效会阻断新 Execution。PREPARED 恢复只 Roll Forward 本地记录，不执行 Skill、模型或工具。

Session 的 `skill/selection_changed` 保存在其 Event Log。任务实际开始、`execution/started` 之后且首次模型请求之前，`SkillExecutionRuntime` 从最新已提交 Selection 原子取得 Binding Snapshot 和进程内 Lease。Refresh、Disable、Remove 不改变已开始 Execution；finally 释放 Lease。未完成 Execution 冷启动仍只标为 INTERRUPTED，不自动恢复。

## 激活与上下文

用户 `/skill <registrationId> <message>` 和模型 `activate_skill` 共用同一激活服务：校验 Execution Binding、读取固定 Generation 的 `SKILL.md`、以 Default Loop 实际使用的 Context Manager、Capabilities Resolver 和完整 Catalog/Activation 包装消息执行整体输入预算预检，再提交 `skill/activated`。模型激活预检还计入可预测的 assistant `activate_skill` 调用与 Tool Result 协议开销；激活事件与 `tool/result` 同一 Session 事务。用户激活在首次模型请求前提交。激活幂等，同一 Execution 不重复注入正文。

模型可见内容分两层：未激活时只有轻量 Catalog；激活后加入带来源、Registration 和 Generation 标识的受保护 system contribution。Skill 内容明确标为第三方任务指导，不能覆盖系统安全、Approval、Workspace、Tool Selection 或 Runtime 策略。受保护内容与当前任务超预算时 fail-closed，不静默裁掉 Instructions；历史裁剪只影响请求派生视图。

三个通用控制工具仅在 Execution Binding 非空且未被 Session `allowedNames` 排除时进入该次模型 Tool Catalog；Skill Runtime 只能进一步隐藏工具，不能扩张既有工具选择：

- `activate_skill`：无审批、无 Workspace 权限；只激活已选择并固定的 Registration。
- `read_skill_resource`：仅已激活 Skill、固定 Generation Manifest 中的相对路径；小型 UTF-8 文本内联，大型/二进制内容进入既有 Artifact Store。
- `prepare_skill_script`：始终审批并取得 Workspace 写锁，只接受 `scripts/` 主脚本和显式 Manifest 资源；先在目标父目录创建 exclusive 临时目录、完整写入并复核哈希，再以目录 rename 原子发布到 Execution 专属 `.easy-agent/runs/<executionDigest>/skills/<registrationDigest>/`，返回 `executed:false`。它不启动进程、不安装依赖、不修改 `.gitignore`。

Staging 在写入前登记进程内 activity 并提交 `workspace/skill_stage_intent`，Tool Result 与 settled 记录共享 Journal 事务；intent I/O、逐文件复制和原子 rename 边界都检查取消信号。这样超时/取消即使与 intent 提交竞态，也能在任何潜在副作用继续前进入 fail-closed 路径。清理失败、提交失败或活动遗留按既有 Workspace 规则标记/恢复 `UNSAFE`。后续真正运行脚本仍只能显式调用独立 Terminal 工具并再次审批。

## 安全和限制

- `allowed-tools` 只作为作者元数据保存，不授予 Tool ACL 或免审批。
- Parser 在打开 `SKILL.md` 前先 `lstat`，并使用 `O_NOFOLLOW | O_NONBLOCK` 复核同一普通文件；FIFO/设备等特殊文件不会阻塞 Discovery。
- 不实现远程 Skill 安装、自动更新、依赖管理、独立 Sandbox、HTTP API 或 Phase 3 能力。
- 不解释 `compatibility` 并自动安装运行时；缺少解释器时由后续 Terminal 调用明确失败。
- 无自动 Generation 清理；候选发布后 Registry 事务失败可能留下安全的未引用 Generation，可审计后再由未来显式维护能力处理。
- 当前 Lease 是进程内生命周期保护；跨进程一致性由 dataDir 单写锁和 Journal 保证。

## 公共入口与测试

入口见 [index.ts](index.ts)：Parser/Validator、`discoverSkills`、`SkillGenerationStore`、`SkillRegistry`、`SkillExecutionRuntime` 和 `createSkillTools`。Application/CLI 管理入口由 Composition 在持久化可用时装配。

定向验证：

```bash
node --test tests/skill-parser.test.ts tests/skill-runtime.test.ts
```

覆盖规范解析、受限发现/根级诊断/重名、不可变与损坏、摘要确认、Roll Forward、源缺失、Refresh/Disable/Remove 并发 Lease、真实投影预算、激活提交失败/幂等/Execution 隔离、Resource 未激活/跨 Workspace/遍历/大文件/二进制/旧 Generation，以及 Staging 部分写入/清理失败/碰撞/UNSAFE/取消/超时。完整质量命令见 [`docs/conventions.md`](../../../docs/conventions.md)。

## 相关资料

- [Phase 2.6 设计](../../../docs/phase-2/phase-2.6.md)
- [Runtime 说明](../README.md)
- [变更记录](changes.md)
- [Agent Skills Specification](https://agentskills.io/specification)

Phase 3.5 保留 Staging 的审批和 UNSAFE 边界。`tests/skill-runtime.test.ts` 在确认暂存 intent 已提交并进入脚本读取后触发工具超时，以免并行回归的磁盘延迟抢先耗尽测试预算。

prepare_skill_script 的审批展示 Skill ID、脚本相对路径和附加资源路径。展示不包含文件正文。写入 Intent 前登记暂存活动，结果提交或失败时清理。执行脚本仍需独立 Terminal 审批。

脚本暂存通过通用写工具结果钩子结算。写锁持续到 tool/result 与 workspace/skill_stage_settled 提交并清理活动，提交失败先阻断访问。

## Phase 3.6 会话分支

`SkillExecutionRuntime` 从实际取得的 Lease 提供只读 `boundSkillIds`，由 Agent 写入成功完成事件。分支仅继承注册 ID，继续按当前信任、启用状态与 Workspace 重新绑定。运行时通过 `conditionalToolNames` 声明无绑定时暂时隐藏的三个控制工具。后续选择 Skill 时仍受显式 `allowedNames` 限制。
