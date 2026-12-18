# Easy Agent Phase 2.6 本机验收报告

> 日期：2026-12-02
> 平台：darwin
> 状态：2.6.1～2.6.12 代码与本机验收通过；**项目负责人于 2026-12-03 确认 Phase 2.6 正式完成并纳入 `v0.2.0`**。

## 交付结果

本次在 Phase 2.5 基线上完成本地 Agent Skills 闭环：

- 安全解析 Agent Skills `SKILL.md`，保留标准字段和 Markdown Instructions；`allowed-tools` 不授予权限。
- 仅扫描明确 Global/Workspace 根的直接子目录，隔离诊断并显式处理同作用域重名。
- 以整棵受管理文件树的 SHA-256 发布不可变 Generation；拒绝链接、特殊文件、路径冲突和容量越界，读取时复核完整性。
- 新增 Journal `skill_registry` target、Registry/信任/Refresh/启停/删除 Projection、Workspace 引用、Session Selection 和 Activation 事实。
- Execution 在首次模型请求前固定 Skill Binding Snapshot 并取得 Lease；Refresh/Disable/Remove 不改变在途 Execution，源缺失/无效阻断新 Binding。
- 用户显式激活和模型 `activate_skill` 共用服务；模型激活与 Tool Result 原子提交，用户激活先于首次模型请求。
- `read_skill_resource` 仅读取已激活固定 Generation Manifest 的资源，并复用 Artifact Store。
- `prepare_skill_script` 只在审批和 Workspace 写锁下复制到 Execution 专属目录，提交 intent/settled，返回 `executed:false`；实际执行继续经过独立 Terminal 审批。
- Context Manager 注入轻量 Catalog 和受保护 Instructions，执行整体输入预算，超限明确失败；激活不跨 Execution 继承。
- Application Service/CLI 提供 discover/list/info/register/refresh/enable/disable/remove、Session `select`/`unselect` 与 `/skill` 显式任务入口。

## 2026-12-03 契约复查修复

- **Projection fail-closed**：Skill Registry 在已 COMMITTED 但 Projection 刷新失败时立即冻结同步视图和新 Binding；仅在 Journal 重放成功后解除。disable/enable/refresh/remove 与 Session Selection 均复用恢复门。
- **Tool Selection**：移除 Execution Scope 的强制 include；Skill Runtime 只能在无 Binding 时隐藏控制工具，不能在 Session `allowedNames` 之外增加任何工具。
- **原子 Staging**：全部文件先写入同父目录的 exclusive 临时目录并逐项复核，再以目录 rename 发布最终路径；失败只清理临时目录，清理或发布状态不确定时保持 Workspace `UNSAFE`。
- **特殊文件与超时**：`SKILL.md` 打开前先验证普通文件，并使用 no-follow/non-blocking 标志复核 inode；FIFO 测试在超时边界内明确拒绝。
- **CLI 信任确认**：发现/注册显示完整文件路径、大小和 SHA-256；Refresh 显示旧/新 digest、逐文件差异及完整新清单，收到 `y/yes` 后才提交所展示 digest。来源无法形成快照时返回 `source_snapshot_failed`，不再静默缺少诊断。

## 2026-12-03 第二轮复验修复

- **激活预算一致性**：删除 Skill Runtime 的第二套裸字符累计算法；Bootstrap 把同一 Context Manager 与 Model Capabilities Resolver 注入 Default Loop 和 Skill Runtime。激活用真实 Catalog/Activation 包装、既有激活内容和当前任务执行投影预检，超限在写入 `skill/activated` 前返回 `budget_exceeded`。
- **根级 Discovery 诊断**：可选 Skill Application 扩展的发现结果调整为原子 `{ skills, diagnostics }`；默认 Service 和 CLI 保留根路径不安全、读取失败与超时原因，空候选不再伪装成成功扫描。
- **Staging 超时竞态**：activity 在 durable intent I/O 前登记，intent、逐文件读取/写入和 rename 边界检查取消信号；超时/取消与持久化竞态不能留下未跟踪副作用。
- **专项验收矩阵**：新增 Resource 未激活/跨 Workspace/路径遍历/大与二进制 Artifact/旧 Generation，Staging 部分写入/清理失败/碰撞/UNSAFE/取消/超时，Activation 提交失败/幂等/Execution 隔离，以及 Refresh/Disable/Remove Lease 与 Workspace 删除竞态测试。

## 2026-12-03 第三轮复验修复

- **当前任务与 Tool 协议完整性**：整体预算只裁剪最近 user 之前的完整旧对话组；最近 user、assistant `activate_skill` 调用和全部 Tool Result 作为不可拆当前任务段。无法容纳时抛出 `ContextBudgetError`，不再留下孤立 Tool Result。模型激活预检同步计入最小工具往返开销。
- **动态 Workspace Skill 根**：Bootstrap 只固定默认 Global 根；Application 每次 discover/register 从当前 WorkspaceManager 派生 Workspace 根。Bootstrap 后登记的第二 Workspace 可立即发现并注册 Skill，删除后不再扫描。
- **CLI Source**：`/skills list|info` 分开显示 `source=<sourcePath>` 与 `sourceState=<state>`，并继续显示 Scope/Workspace/Generation/digest。

## 2026-12-03 第四轮复验修复

- **多 Workspace 精确注册**：Application 按 Runtime `maxRoots` 分批重新发现并匹配精确 `discoveryId`；默认 Workspace 加 15 个动态 Workspace、总计 18 个发现根时，最后一个 Workspace 的候选仍可完成 digest 校验和注册。
- **CLI Session 可见范围**：`/skills list` 传入当前 Session Workspace 并防御性过滤，只显示 Global 与当前 Workspace；注册预览也只扫描这两个可见作用域。

## 十一项设计决策核对

| 决策     | 验收结论                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------- |
| 1 格式   | Parser/Validator 兼容标准入口、元数据、Markdown 和资源目录。                                   |
| 2 作用域 | Global/Workspace 隔离；发现不等于注册；重名使用精确 discovery/registration ID。                |
| 3 激活   | 模型/用户共用 SkillExecutionRuntime，Catalog → Instructions → Resources 渐进加载。             |
| 4 版本   | 内容寻址不可变 Generation + Execution Lease；Refresh 不漂移在途版本。                          |
| 5 持久化 | 独立 Skill Registry 接入全局 Journal；源变化不自动发布，源缺失阻断新 Execution。               |
| 6 资源   | Reader 只使用 Execution Binding 与 Manifest，相对路径和完整性 fail-closed。                    |
| 7 脚本   | Staging 复用 ToolExecutor/Approval/Workspace/Persistence；没有 Script Runner。                 |
| 8 上下文 | Catalog、受保护去重 Instructions、整体预算和 Activation Event 均已接入。                       |
| 9 管理   | Application/CLI 管理、Selection 和显式激活闭环已接入生命周期。                                 |
| 10 信任  | 注册/Refresh 绑定精确 candidate digest；Skill 内容不能绕过工具审批和 Workspace 策略。          |
| 11 范围  | 未实现远程安装、自动更新、依赖管理、Marketplace、独立 Sandbox、HTTP API、多 Agent 或 Phase 3。 |

## 验证结果

最终执行结果：

| 命令                                                                 | 结果                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------- |
| `npm run format:check`                                               | 通过，全部匹配 Prettier。                             |
| `npm run lint`                                                       | 通过，0 warning / 0 error。                           |
| `npm run typecheck`                                                  | 通过。                                                |
| `npm run build`                                                      | 通过。                                                |
| `node --test tests/skill-parser.test.ts tests/skill-runtime.test.ts` | 28/28 通过。                                          |
| `npm test`                                                           | 459/459 通过；0 failed / cancelled / skipped / todo。 |
| `npm audit --omit=dev`                                               | 通过；0 vulnerabilities。                             |
| `git diff --check`                                                   | 通过。                                                |

完整测试在允许绑定 `127.0.0.1` 临时端口的本机环境运行；受限沙箱内首次全量执行有 5 个既有 MCP HTTP 测试因 `listen EPERM` 失败，不是代码失败。放开本机端口后这些测试和全部新 Skill 测试均通过。

专项端到端覆盖：Workspace 发现 → 完整文件/digest 交互确认注册 → Session Selection → 用户首次请求前激活；以及模型 `activate_skill` → Resource Reader → 原子 Script Staging → 独立 Terminal 审批/执行 → ToolResult → Context → 重启 Projection。故障覆盖包括 Generation 损坏、源修改/缺失、候选与根级发现诊断、Refresh/Disable/Remove 并发 Lease、Workspace 删除竞态、Registry COMMITTED-sync 窗口 Roll Forward、Projection 连续刷新失败冻结/重放、`allowedNames` 权威限制、FIFO 非阻塞拒绝、真实包装预算不足、激活提交失败/幂等/Execution 隔离、Resource 越界/大文件/二进制/旧 Generation，以及 Staging 部分写入/清理失败/碰撞/UNSAFE/取消/超时。

## 变更范围

主要新增 `src/runtime/skill/` 和 `tests/skill-runtime.test.ts`，并最小扩展以下既有公共边界：

- Harness Context：可选整体预算、受保护 system contribution 和估值。
- Harness Agent：可选 `activateSkillId`。
- Agent/Execution：通用 Execution preparation/context provider，不在核心 Loop 写 Skill 专用策略。
- Tool：内部结果提交钩子可选贡献 Session events。
- Persistence：`skill_registry` target、Skill/Selection/Activation/Staging Projection。
- Application/Composition/CLI：能力检测、管理入口、默认装配和生命周期排空。

受影响模块的 README 与 changes.md、项目架构和变更时间线均已同步。

## 已知限制与风险

- 未自动 GC Generation。Registry 提交失败可能留下安全的未引用候选；当前只保留，不危险清理。
- Token 预算是可配置的保守字符估算并带安全余量，不等同于 Provider tokenizer。
- 原生运行验收只在 darwin 完成；代码对 Windows 路径分隔、链接与 mode 差异采取 fail-closed/文档说明，但仍需 CI 的 Linux/Windows 原生矩阵确认。
- Staging 不是 OS Sandbox；后续 Terminal 虽独立审批，脚本仍拥有宿主进程权限。
- 2026-12-03 经负责人授权，传递依赖 `cross-spawn` 已在现有兼容范围内由 `7.0.6` 升级到 `7.1.2`，未升级 MCP SDK、未新增顶层依赖；GHSA-ghv9-86vm-4v8m 已不再命中，`npm audit --omit=dev` 为 0 vulnerabilities。

## 负责人确认

负责人于 2026-12-03 确认进展：

1. **已接受**当前无自动 Generation GC、仅保留可审计孤儿的策略。
2. **已接受**字符估算默认 `maxInputTokens=32768`、`inputSafetyMarginTokens=1024`，后续再按 Provider tokenizer 精化。
3. **已接受**在 Linux/Windows CI 原生矩阵通过前，将跨平台状态保持为“设计兼容、未原生验收”。
4. **已处理**`cross-spawn` 公告：锁定到修复版本 `7.1.2`，审计清零并完成工程回归。
5. **已确认** Phase 2.6 正式完成并纳入 Phase 2 / `v0.2.0`；本次不自动进入后续阶段。
