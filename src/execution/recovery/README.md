# Execution Recovery

[设计](../../../docs/phase-3/phase-3.4.md) · [时间线](changes.md) · [离线测试](../../../tests/phase-3.4-recovery.test.ts)

## 决策与交接

`analyze.ts` 只读取 Journal 已提交的投影。Session 在创建恢复前检查归属、终态、唯一活动请求和空闲槽位。分析优先处理已提交取消，再比较 Session 最新 Context 提交与原启动的 Sequence（未启动时用创建 Sequence），检查 Workspace、Skill、Loop 和审批事实。较新的上下文会阻止恢复，即使新旧内容相同。

`planRecovery` 按同一 Execution 的事件顺序核对模型轮次、调用顺序和结果。它从 Session 的权威上下文或初始上下文与已提交增量开始。默认 Loop 负责加入原输入一次，随后拼接已完成的 assistant、tool 和 accepted user 消息。它不复制历史请求中的裁剪消息或 token delta。工具批次中断时只传递已完成前缀和剩余调用位置，允许不同轮次复用同一 toolCallId。

| 恢复点          | 正常 Loop 接手的工作                                       |
| --------------- | ---------------------------------------------------------- |
| NEXT_MODEL      | 从下一轮模型决策继续                                       |
| RETRY_MODEL     | 同轮创建新请求，保留旧 Attempt 的 UNKNOWN 或 FAILURE       |
| NEXT_TOOL       | 沿用已提交响应，只执行未开始的后缀                         |
| RETRY_SAFE_TOOL | 旧调用明确标记可重试，当前固定 Binding 也通过校验          |
| FINISH_RESPONSE | 复用已提交的终止响应，仍执行原有 stop 边界与 loop_end 协议 |

SessionRecovery 在原 Session 内协调。执行计划经验证后用原 ID 构造惰性 Engine 流，只有 recovery/completed 提交并刷新成功后才由原调度器消费。此时 Execution 投影为 STARTED。最终结果和 Session Context 仍按 Engine 自然结束与 Session 终态事务确认。

## 策略和依赖

- 普通提交、Follow-up 和 Steer 转交都保留原策略。创建事件及已有启动事件均须证明默认 Loop。Phase 3.3 缺少标记的记录返回 UNSUPPORTED_LOOP，即使存在 llm/request。已激活 Skill 按 Session 和 Execution 查询 skillActivations，取消选择不能解除阻断。
- 模型参数优先使用最后的 llm/request，首个请求前使用创建快照。llm/failed 中允许重试的失败消耗同轮预算，收到响应后才重置。后续必须使用的原模型缺失时返回 MODEL_UNAVAILABLE。
- 已发出模型请求时，核对每次请求的有效工具目录、顺序和契约摘要。摘要覆盖 Spec、运行元数据及绑定来源。无稳定版本的注入 Handler、缺失摘要或目录变化会阻断继续决策，返回 UNVERIFIED_BINDING。allowedNames 范围外的变化不影响恢复。尚无请求时按原配置首次绑定。
- FINISH_RESPONSE 可在模型或工具已下线时只返回已提交的回答。此时不接受新 Steer，未接受项沿用终态转交。已经接受的 Steer 是后续决策输入，仍要求可核验的绑定。

## 调用安全

仅有 prepared 和 not_invoked 且未进入审批或派发的调用走 NEXT_TOOL，仍由原执行器校验参数和审批。缺少可信绑定的审批、UNSAFE 或未确认的副作用会阻止交接。RETRY_SAFE_TOOL 需要原调用与当前绑定共同证明安全。已提交结果按批内顺序复用。

状态迁移和 Attempt 归属由 [Persistence](../../runtime/persistence/README.md) 投影。进程内提交不确定时，重新打开数据目录后由既有 Roll Forward 处理。冷启动不执行恢复计划。

## Phase 3.5 Approval / HITL

版本化审批核对模型响应、调用原参摘要、绑定、Workspace 与 Attempt。仅 prepared 且 not_invoked 的 PENDING 或 APPROVED 进入 NEXT_TOOL 重新申请。旧记录证据不足仍阻断。派发后无结果返回 UNSAFE_UNKNOWN，已提交结果按原顺序消费。

若中断后发现同一 Attempt 已拒绝或过期且确认未派发，显式恢复补记 error/not_invoked 后，查询显示 FAILURE。中断事件仍保留。已派发而无结果的 Attempt 继续 UNKNOWN，对应恢复为 BLOCKED。

[审批验收与限制](../../../docs/phase-3/phase-3.5-acceptance.md)
