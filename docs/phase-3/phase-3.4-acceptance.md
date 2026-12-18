# Phase 3.4 显式 Execution Recovery 核查与验收

2026-12-15 · darwin · Node.js 26.8.2 · [设计](phase-3.4.md) · [实现说明](../../src/execution/recovery/README.md)

## 3.4.0 基线核查

| 核查项                 | 原实现                                                                                                               | 本次接入                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Execution 与中断       | Engine 有 RUNNING 和三个终态。持久化 CREATED / STARTED 在启动时标为 INTERRUPTED，Bootstrap 追加 interrupted_detected | 只扩展持久化投影 RECOVERING，交接后复用 STARTED。冷启动不调模型或工具                            |
| Turn、Step、Attempt    | 没有完整独立实体或 UNKNOWN。默认 Loop 有 modelCallIndex、串行工具批次与 request/response、call/result 事实           | 用模型轮次与工具顺序定位 Step，以 PREPARED 固定的事件 ID 区分 Attempt，保留 UNKNOWN              |
| Journal、Log 与投影    | 打开数据目录时持独占写锁，Roll Forward 先补齐本地操作，再重放 COMMITTED                                              | 复用同一门槛。运行中遇到提交不确定则停止，重新打开时处理。恢复状态可从同一 Event Log 重建        |
| Engine 与默认 Loop     | 新进程可按原 ID 构造惰性流。默认 Loop 总是加入输入并从模型开始                                                       | 预挂载原 ID，注入已完成消息及未完成批次的游标。原输入只添加一次，仍由现有策略决定下一步          |
| Tool、Workspace 与审批 | workspaceAccess 仅表达锁。Registry 保留 UNSAFE 和未结 intent。审批有 requested/resolved 事实，决策通道仅在进程内     | 显式声明只读重试安全性。核实旧记录与当前绑定。未决审批、未知副作用和 UNSAFE 均阻止交接           |
| Cancel                 | 已有取消终态，运行中请求依靠内存                                                                                     | 增加 execution/cancel_requested。取消恢复保留 RECOVERING，取消目标原子追加两个取消终态           |
| Inbox 与 Steer         | Follow-up 以 sourceInboxItemId 去重，accepted 与 CONSUMED 同事务，发送事实不进入 Context                             | 只重建已接受内容，不重新消费。未接受项仍由原机制处理                                             |
| Session 调度与历史     | 单活动槽、FIFO、成功且有 updatedContext 才全量提交                                                                   | 恢复占槽。已忙返回 SESSION_BUSY。用同一 Session Sequence 判断 SESSION_HISTORY_ADVANCED，拒绝分叉 |

## 调用和结果

在配置 persistence.dataDir 的原应用中，先选中 Session，再运行 `/executions` 和 `/recover <executionId>`。启动回执带 recoveryId。可用 `/recovery <recoveryId>` 查询，在交接前输入 `/recovery cancel` 取消本次恢复。支持 `/cancel execution <executionId>` 取消整个目标。

`recoverExecution(sessionId, executionId)` 在创建提交后返回句柄。等待 `completion` 得到恢复记录和交接成功时的 SessionExecution，最终结果另取 `execution.result`。恢复依次经过 CREATED、ANALYZING、PLANNING、EXECUTING。终态为 BLOCKED、FAILED、CANCELLED 或 COMPLETED。恢复自身中断后，下次显式请求会将未完成的旧记录追加为 FAILED 并创建新 ID。已完成的交接不改写。

## 2026-12-15 审查修复与复验

| 审查项               | 复验结果                                                                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-01 · Loop 身份    | 普通提交、Follow-up 和 Steer 转交携带同一策略标记。在消费提交后退出进程，自定义策略被阻断，默认策略可继续。                                                                                                       |
| P1-02 · 已激活 Skill | 使用真实本地 Skill，在激活提交后退出。取消选择前后均返回 SKILL_BINDING_REQUIRED，未发出新请求。                                                                                                                   |
| P1-03 · 工具目录     | RETRY_MODEL 与 NEXT_MODEL 都核对原有效目录和来源。新增可见工具、无法核实版本的同名 Handler 均阻断。白名单外新增工具不影响执行。                                                                                   |
| P2-01 · 重试次数     | maxModelRetries 为 1 时，首次可重试失败落盘后退出。恢复只再调用 1 次，同轮保留两条 FAILURE，温度仍为 0.17。                                                                                                       |
| P2-02 · 旧记录       | 从 `54f6779` 导出 Phase 3.3 源码，用温度 0.17、重试上限 0 生成真实中断记录。创建事实仅有 ID、输入和模型，投影读到请求温度，恢复返回 BLOCKED / UNSUPPORTED_LOOP，调用 0 次。正式测试另覆盖同形状记录和未启动记录。 |
| P2-03 · 依赖下线     | 工具下线后返回已提交回答，不再请求模型。需要继续执行而模型已下线时，在写入前返回 MODEL_UNAVAILABLE，恢复配置后可重新显式发起。                                                                                    |
| P2-04 · 未派发调用   | 在 write_file 的 tool/call 提交后退出，恢复后只有一次 PENDING 和一次 APPROVED，写入内容正确。已派发且结果未知仍阻断。                                                                                             |
| P2-05 · MCP Trace    | 模型跨轮复用 ID 后的参数错误不改变旧调用结果。旧记录重放时，同名同 ID 的两次调用分别展示自己的审批与结果。                                                                                                        |
| 队列一致性           | 在 EXECUTING 设置屏障，Session 摘要与 Queue View 同时指向原 ID，队列显示 RECOVERING。                                                                                                                             |

## 验证

| 命令                                                                                                           | 结果                            |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `npm run typecheck`、`npm run lint`、`npm run build`、`npm run format:check`、`git diff --check`               | 通过                            |
| `node --test tests/phase-3.4-recovery.test.ts`                                                                 | 43/43                           |
| `node --test tests/phase-3.1-inbox.test.ts tests/phase-3.2-queue-cancel.test.ts tests/phase-3.3-steer.test.ts` | 40/40                           |
| `npm test`（含构建、单元、集成和故障注入）                                                                     | 544/544，失败、取消、跳过均为 0 |

[专项测试](../../tests/phase-3.4-recovery.test.ts) 使用临时目录和离线模型。[独立子进程](../../tests/fixtures/recovery-crash.ts) 在响应、调用、审批、结果、Steer 接受、取消及恢复交接处退出。另以真实 PREPARED、投影刷新异常和 COMMITTED 同步失败验证恢复门槛。MCP 未知调用使用含 Binding 的持久化事实。全量 MCP HTTP 测试需要允许本机回环监听。

审查后新增 14 项正式测试。Phase 3.1–3.4 四个测试文件联合运行通过 83/83。首次全量运行通过 543/544，Skill 脚本暂存超时用例在断言 UNSAFE 时读到 NORMAL。该用例的 100 ms 超时包含派发事实写入，注入慢读发生在其后。单独运行和原命令全量复跑均通过，未修改用例、超时或安全规则。首次失败发生在哪个计时边界尚未确认。

## 已知限制

显式重发模型请求可能再次计费且输出可能不同。仅支持能核实默认 Loop 和 GuardedToolExecutor 持久化边界的执行。缺少 Loop 身份证明的旧记录只能查询。缺少工具版本证据、有效目录漂移和不能安全重建的 Skill 状态会阻止继续决策。仅返回最终回答且依赖缺失时不再接受新 Steer，未接受输入由既有终态机制转交。恢复需多次重建投影，未引入 Snapshot、数据库或跨进程并发写。未验证 Linux / Windows 原生矩阵。未开发 Phase 3.5 Approval / HITL、Phase 3.6 分支、HTTP/SSE 或自动续跑。
