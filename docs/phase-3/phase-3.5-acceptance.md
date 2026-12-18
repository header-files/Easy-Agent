# Phase 3.5 验收记录

## 3.5.0 基线核查 · 2026-12-15

| 位置              | 已可复用                                                                                                | 缺口与改动                                                               | 重大冲突 |
| ----------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------- |
| Runtime Approval  | always / never、深冻结、独立计时、无通道拒绝                                                            | 先通知再写决定。由 ApprovalService 持久化后通知，补充截止时间和身份      | 无       |
| Tool / Loop       | 有效目录、Lease、Schema、锁、UNSAFE 和 Terminal 清理。普通调用与 MCP 已在外部调用前提交 tool/invocation | 复核参数、实现和批准。Bootstrap 注入工具原来强制 never，改为显式声明豁免 | 无       |
| Persistence       | Session Lifecycle、Write Coordinator、Journal、requested/resolved、invocationId                         | 原请求缺 ID，历史只读。增加版本化投影与准备前校验                        | 无       |
| Agent             | 运行取消和终态已共享 Session 临界区                                                                     | 补齐遗留 PENDING 关闭，阻止迟到决定                                      | 无       |
| Recovery          | 3.4 的 APPROVAL_RECOVERY_REQUIRED、UNKNOWN、目录摘要和 llm/response 原文                                | 从可信原文复核，明确未启动才重发。取消 Recovery 仍只取消本次交接         | 无       |
| Application / CLI | 订阅、同步按 ID 决策、交互提示、node:test 与子进程                                                      | 增加 Session 查询和异步回执，覆盖真实事务窗口                            | 无       |

## 持久化和安全边界

在配置 `persistence.dataDir` 的默认应用中，审批沿用 Session Event Log 的 `approval/requested` 和 `approval/resolved`。版本化请求保存 ID、调用关联、规范化参数 SHA-256、实现契约摘要、Workspace 根、适用的 Shell、创建时间、截止时间和脱敏展示。投影用 `invocationId` 找到 `tool/call` 事件 ID，即本次 Attempt。步骤由模型轮次和批内位置确定。旧版追踪事件仍能查询，证据不足时不能恢复授权。

Session Lifecycle 串行处理决定、取消和终态。Write Coordinator 在等待文件目录准备后复查裁决条件，随后固定 ID、Sequence 和 Operations。请求提交并刷新后才展示，决定提交并刷新后才通知。信号取消可在派发前制止已获批准的调用。没有可用通道时拒绝调用，等待期间不持 Workspace 锁，不消耗工具超时。普通调用在 Handler 前提交 `tool/invocation`，MCP 在外部请求前使用既有派发观察钩子。结果继续由原工具链提交。

冷启动只重放持久化操作并收敛过期或关闭的请求。显式恢复使用已提交的模型响应原文，核对调用参数、实现、Session 目录与 Workspace。仅能证明尚未派发时才可重新申请。旧 PENDING 取消、新调用和新审批同事务。已有批准保留历史。拒绝或到期后缺失的失败结果按 `not_invoked` 补记。派发意图已提交而结果未确认时，恢复保持 BLOCKED，无法以新审批解除。

## 使用与兼容

- 当前 Session 中使用 `/approvals [executionId]`、`/approval <id>` 查询，使用 `/approve <id>`、`/reject <id>` 决定。交互提示仍支持 y/n。回执只确认决定。
- 调用方应在提交前订阅审批通道，使用 `await service.decideApproval(sessionId, id, decision)`。本地可信旧订阅者仍可按全局唯一 ID 调用双参数形式。列表可按 Session 和 Execution 过滤，详情要求 Session 与完整 ID。
- 未配置 dataDir 仍可进程内审批，无法跨重启查询。Bootstrap 注入工具默认 always。此前依赖隐式豁免的调用方必须明确选择 never 或处理审批。
- 本地执行原文仍由既有数据目录权限保护，未增加静态加密。命令展示使用启发式凭据脱敏，无法识别任意字符串里的所有秘密。未知副作用不承诺 exactly-once。缺少可信版本的实现、无法还原的 Skill 状态和 UNSAFE 工作区继续阻断恢复。
- 仅在 darwin / Node.js v26.8.2 运行。Linux、Windows 原生矩阵未执行。未进入 Phase 3.6、HTTP/SSE、自动恢复、复杂审批流或 ACL。

## 验收覆盖

[专项测试](../../tests/phase-3.5-approval.test.ts) 使用临时数据目录和离线模型。[独立子进程](../../tests/fixtures/recovery-crash.ts) 在请求与决定的 PREPARED、COMMITTED、派发意图 COMMITTED、结果 COMMITTED 后退出。重开真实 Journal，核对 Roll Forward、重复重启、事务内重发、旧请求失效、拒绝收敛、文件内容与派发次数。另覆盖同值与相反决定、取消的两种顺序、截止时间跨队列、刷新失败、绑定与参数变化、锁、同会话 FIFO、跨会话并发和 CLI 隔离。

全量还覆盖 Phase 2.4 的日志损坏与半提交、3.1–3.4 Inbox、Queue、Steer 与 Recovery、原生文件工具、Terminal、MCP 和 Skill。首次沙箱全量中 5 项 MCP 测试因本机监听被拒而失败，允许回环监听后通过。Skill 暂存计时用例在并发回归中曾两次得到 NORMAL。调整测试为在已确认 intent 的脚本读取处推进定时器后，独立测试通过。详见 [Skill 时间线](../../src/runtime/skill/changes.md)。

## 2026-12-15 审查后复验

初次 565 项通过时未覆盖下列组合条件。复验增加 8 个测试，并在原有恢复和 Skill 集成测试中追加断言。

| 场景                                                                | 核验结果与证据                                                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 决定已提交，刷新失败，连续两次 Journal 复核失败，另有相反决定排队   | [复合故障](../../tests/phase-3.5-approval.test.ts) 中两个调用都报错，工具未启动。重开目录只读到一次 APPROVED。后续 Session 临界区需先通过完整复核。                |
| 第一条提示后连续输入 `/approve <id>` 和 y、重复 y、首条提示前输入 y | [CLI 输入流](../../tests/phase-2.2-application.test.ts) 验证第二个文件始终未写入。过早回答不会留给下一条审批。活动取消显示 CANCEL_REQUESTED 和终态尚未确认的说明。 |
| MCP 写入需要审批                                                    | [MCP 调用](../../tests/mcp-call-safety.test.ts) 在写锁下核对本次 Intent，外部调用一次，结果后 Workspace NORMAL、无遗留 Intent。断连及重启遗留仍 UNSAFE。           |
| Terminal 活动期间另一 Session 批准写入                              | [共享工作区](../../tests/phase-3.5-approval.test.ts) 在 Terminal 持锁时允许决定，释放后才写入。显式 UNSAFE、无主或仅部分匹配的 Intent 均不能凭审批放行。           |
| Basic 认证头和旧版只掩盖认证类型的展示                              | [凭据测试](../../tests/phase-3.5-approval.test.ts) 验证模拟凭据不会进入新审批展示、Application 通知或查询，重开后结果相同，命令后缀保留。                          |
| 拒绝或过期后缺失结果                                                | [恢复测试](../../tests/phase-3.5-approval.test.ts) 核对补记的 error/not_invoked 和 FAILURE。派发后缺失结果仍是 UNKNOWN，Recovery BLOCKED。                         |
| Skill 暂存                                                          | [端到端测试](../../tests/skill-runtime.test.ts) 核对 skillId、scriptPath 和 includePaths。脚本正文不进入该摘要，Terminal 仍独立审批。                              |

已有历史文件不改写。若旧版本已写入相互冲突的终态，重放仍拒绝该目录，未实现自动修复。历史展示即使读取时再次脱敏，旧文件和受保护的执行原文中仍可能存在凭据。管道客户端须逐条等待提示，不能提前发送同意。双参数决定接口依赖可信本地调用环境，跨 Session 隔离应使用三参数接口。

## 2026-12-15 本机验证

| 命令                                                                                | 结果                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `npm run typecheck`、`npm run lint`、`npm run build`                                | 通过                                                                  |
| `node --test tests/phase-3.5-approval.test.ts`                                      | 24/24，包含六个真实退出点及复合故障                                   |
| `node --test --test-name-pattern='Skill脚本暂存对部分' tests/skill-runtime.test.ts` | 1/1                                                                   |
| `npm test`                                                                          | 573/573，失败、取消、跳过均为 0。包含预构建、单元、集成和故障注入测试 |
| `npm run format:check`、`git diff --check`                                          | 通过                                                                  |

## 2026-12-16 写工具结算窗口复验

[跨 Session 用例](../../tests/mcp-call-safety.test.ts) 在第一个 MCP Handler 已返回、结果联合事务尚未提交时暂停，等待第二个 Session 完成批准并进入锁队列。修复前成功和故障两种设置都得到 EXECUTION_INTERRUPTED。修复后两种设置均保持第二条审批为 APPROVED。

- 正常提交后依次完成两次调用，Workspace 恢复 NORMAL，无遗留 Intent。
- 注入 io_failed 后只发生第一次外部调用。先置 UNSAFE 再释放写锁，第二次访问被拒绝，未确认的 Intent 继续保留。
- [Skill 暂存](../../tests/skill-runtime.test.ts) 核对联合事务完成时写锁仍在、执行返回后已解锁。普通读操作和无结果钩子的写操作仍使用原锁范围。

`node --test tests/mcp-call-safety.test.ts tests/skill-runtime.test.ts tests/phase-3.5-approval.test.ts` 通过 49/49。macOS / Node.js v26.8.2 上全量 `npm test` 通过 575/575，失败、取消、跳过均为 0。`npm run typecheck`、`npm run lint`、`npm run build`、`npm run format:check` 和 `git diff --check` 均通过。Linux、Windows 原生环境未验证。

## 变更索引

- [审批服务](../../src/runtime/approval/approval-service.ts)、[事务裁决](../../src/runtime/approval/durable.ts)、[参数校验](../../src/runtime/approval/arguments.ts)、[展示](../../src/runtime/approval/display.ts)、[数据类型](../../src/runtime/approval/types.ts)。
- [持久化投影](../../src/runtime/persistence/projections.ts)、[运行时](../../src/runtime/persistence/persistence-runtime.ts)、[恢复投影](../../src/runtime/persistence/recovery-projection.ts)、[写协调](../../src/runtime/persistence/session-write-coordinator.ts)。
- [工具执行](../../src/runtime/tool/guarded-tool-executor.ts)、[绑定摘要](../../src/runtime/tool/tool-contract.ts)、[Loop](../../src/execution/loops/default-agent-loop.ts)、[恢复分析](../../src/execution/recovery/analyze.ts)、[Session](../../src/agent/default-session-agent.ts)、[恢复交接](../../src/agent/session-recovery.ts)。
- [Application 契约](../../src/application/agent-application-service.ts)、[实现](../../src/application/default-agent-application-service.ts)、[CLI 命令](../../src/application/cli/run-cli.ts)、[交互](../../src/application/cli/render-execution.ts)、[Bootstrap](../../src/composition/bootstrap.ts)、[生命周期](../../src/composition/lifecycle.ts)。
- 测试还涉及 [CLI](../../tests/cli.test.ts)、[旧注入工具](../../tests/phase-1.6-integration.test.ts)、[Recovery](../../tests/phase-3.4-recovery.test.ts)、[Skill](../../tests/skill-runtime.test.ts)。项目说明与就近模块时间线见[变更记录](../changes.md)。

- 复验还涉及 [持久化桥接](../../src/runtime/persistence/bridge.ts)、[Session 生命周期](../../src/runtime/persistence/lifecycle-coordinator.ts)、[Workspace 协调](../../src/runtime/workspace/access-coordinator.ts)、[Terminal](../../src/runtime/tool/builtins/terminal.ts)、[MCP 适配](../../src/runtime/mcp/tool-adapter.ts)、[Skill 暂存](../../src/runtime/skill/tools.ts) 及 [MCP CLI](../../tests/mcp-cli.test.ts)。
