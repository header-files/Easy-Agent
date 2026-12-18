# Agent — 会话与任务管理层

> 模块级现行说明。Session/FIFO 基线见 [`docs/phase-1/phase-1.5.md`](../../docs/phase-1/phase-1.5.md)，持久化 Follow-up 见 [`docs/phase-3/phase-3.1.md`](../../docs/phase-3/phase-3.1.md)。

## 职责与入口

本模块已实现 Phase 1.5 Agent Management、Phase 3.1 Inbox / Follow-up、Phase 3.2 队列查询/取消与 Phase 3.3 Steer。`DefaultAgentManager` 管理 Session；Session 管理既有 FIFO、已提交上下文、配置、取消和结果。`InboxService` 管理持久化输入生命周期，`FollowUpConsumer` 将原子创建完成的 Execution 交回同一个 Session FIFO，并承担 Step Boundary Steer 协调，不建立平行 Scheduler。

公共入口为 [`index.ts`](index.ts)，同时导出 `InboxService`、`FollowUpConsumer`、Inbox 类型及 Projection；完整边界见 [Inbox README](inbox/README.md)。`AgentManager`、`SessionAgent`、`SessionExecution` 与 Follow-up Scheduler 契约由 [Harness Agent Contracts](../harness/contracts/agent/README.md) 定义。内部 `DefaultSessionAgent` 无需由调用方直接构造。

```typescript
import { DefaultAgentManager } from './src/agent/index.ts';

// engine、loop 是符合 Harness 契约的共享实例。
const manager = new DefaultAgentManager(engine, loop, {
  eventBufferCapacity: 512,
});
const session = manager.createSession();
const execution = session.submit('你好');
const result = await execution.result;
// 可独立观察 execution.events；不读取事件也会执行并得到 result。
```

构造选项：

| 选项                  | 默认值与语义                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `eventBufferCapacity` | `512`，每提交尚未消费的事件条数上限；接受大于等于 1 的安全整数                                                                |
| `sessionIdFactory`    | `randomUUID`；同步返回非空字符串                                                                                              |
| `executionIdFactory`  | `randomUUID`；同步返回非空字符串                                                                                              |
| `logger`              | 统一 Logger 门面的 `agent.session` 子 Logger；省略时创建同名默认 Logger                                                       |
| `persistence`         | 可选 `PersistenceBridge`；启用后 submit 经 PENDING_PERSIST 再入队，并支持 `restoreSession`（恢复 messages 与 `context.data`） |

Manager 在本实例内保留已发放 ID 的字符串集合，拒绝重复 ID，删除 Session 后也不复用旧值；不保留已结算的内部任务。自定义 ID 工厂须由调用方保证跨 Manager、跨共享 Engine 的唯一性；默认 UUID 不引入额外的全局注册状态。工厂失败或返回非法/重复值时同步抛出固定错误，不将任务入队。

## Session 生命周期与 FIFO

- `createSession()` 同步注册 Session；`getSession()` 对存活 ID 返回同一实例。创建时可固定自定义 Loop、上下文和默认配置；未指定上下文为 `{ messages: [] }`。
- `listSessions()` 返回按创建顺序排列的独立摘要，包含创建时间、队列长度及当前运行 ID。摘要不暴露内部 Map 或队列。
- `submit()` 同步校验、生成 ID 并返回冻结的句柄。无持久化时立即入队；启用 Persistence 时先 `PENDING_PERSIST`（同事务提交 user/message + execution/created）成功后再入队。Queue Snapshot 从 submit 返回起即把该逻辑排队项显示在既有 FIFO 尾部，但不把它伪装成已持久化 Execution。Session 自己启动单个调度泵，唯一地持续消费 Engine；外部何时读取事件或等待结果均不改变 FIFO。
- 同 Session 仅有一个执行中的任务，不同 Session 的泵可并发。每个任务真正出队时才读取最新已提交上下文，构建独立输入、配置、signal 和 `{ sessionId, executionId }` 元数据。
- 有运行中/排队任务或未消费 Inbox Item 时，`deleteSession()` 返回 `false`。Follow-up 接收、Claim、Consume 和删除共享 Session 生命周期锁，因此删除不能穿过已受理但尚未写入 Projection 的提交，也不能发生在原子消费 COMMITTED 与既有 FIFO 入队之间。空闲删除后返回 `true`，Manager 释放管理引用；仍被外部持有的旧 Session 拒绝新的提交，已结算句柄不受影响。

Agent 不重复拼接当前输入，不解析模型策略，不新增 Loop 次数、模型调用或工具调用上限。

## Inbox / Follow-up

- `submitFollowUp` 先将 `CREATED` 事实可靠提交，只返回 `{ sessionId, inboxItemId }`，此时不要求已有 ExecutionId。`inboxItemId` 在整个 Persistence Runtime 中全局唯一：`CREATED` 的 PREPARED 前门槛会拒绝不同 Session 的并发碰撞，冷启动从 committed facts 恢复该约束。
- 同 Session 只 Claim 最早未消费 Item；Lease 未过期时阻止越过，过期后不新增状态即可重新 Claim。不同 Session 的 drain 可并发。
- 原子消费同时写 `user/message`、带 `sourceInboxItemId` 的 `execution/created` 与 Inbox `CONSUMED`；COMMITTED 后才调用既有 FIFO。
- Follow-up 提交时固化有效 Execution 配置，但不固化 Session Context；实际出队仍读取此前 Execution 成功提交后的最新历史。
- 冷启动恢复 PENDING/CLAIMED/CONSUMED Projection；CONSUMED 不重复创建 Execution。已创建但中断的 Execution 不自动恢复。
- Phase 3.2 增加 `CANCELLED` 终态；Pending/Claimed Cancel 与 Consume PREPARED 在同一 Session Lifecycle 临界区裁决。Queue View 只读组合 Inbox、原 Session FIFO 和 Execution Projection，不维护第二份队列。
- Phase 3.3 的 Steer 必须指定活动 `targetExecutionId`。Session 只给显式声明 `supportsSteer` 的 Loop 提供可选 `acceptSteers` Hook；DefaultAgentLoop 在安全边界调用。接受与 Execution 终态提交共享 Session Lifecycle 临界区，接受先赢则继续下一步，终态先赢则由 Inbox 原子转 Follow-up。

## 上下文与配置

只有唯一合法的 Engine `execution_end` 且迭代确认 EOF/完成清理后，任务才能结算。`COMPLETED` 且 `loopResult.updatedContext` 存在时，先原子替换**完整**上下文，再 resolve `result`，然后放行下一项。成功但没有更新时保留旧上下文；`FAILED`、`CANCELLED` 和 Loop stopped 的更新均不提交。不依赖 `Engine.getSnapshot()`，兼容终态快照保留量为 0 的 Engine。

创建输入、默认配置、提交配置、Loop 工作上下文、观察事件、最终结果和 `getContext()` 各有独立副本。已知消息、ToolCall、富 ToolResultData、上下文及结果字段校验类型并单次物化；不把 DefaultAgentLoop 的历史配对、模型名或工具参数规则施加给自定义 Loop。权威 completed context 中的富 ToolResult 会由 Persistence Message Projection 恢复，供续聊重新派生模型视图。

配置按“本次提交覆盖 > Session 默认值”解析，并在 **submit 入队时固化**：

1. `model.name` 覆盖或继承；`model.parameters` 按参数键合并。
2. `tools.allowedNames` 显式提供时整组替换，`[]` 保持为空名单。
3. `extensions` 按命名空间键合并，覆盖的命名空间值整体替换。
4. 未提供的字段继承默认值；每次执行的有效配置再次复制，不改变默认值或提交对象。
5. `getModel()` / `setModel(modelId)` 读写 Session 默认模型；后续切换不影响已排队/运行中的 Execution。

Phase 2.6 为 `SessionSubmitOptions` 增加可选 `activateSkillId`，并为默认 Manager 增加通用 `ExecutionPreparationProvider`。Session 在已提交 `execution/started` 后、调用 Engine 之前执行准备；准备失败按既有 FAILED 路径收敛，成功取得的资源在任何终态 finally 释放。该 Hook 不属于 Harness 强制 Loop 策略，自定义 Loop 仍可完全不使用模型或 Skill。

自定义 Loop 可以完全省略 model。创建级 `config.model` 沿用 `AgentLoopContext` 的必需 name 形状；提交级 `model: {}` 表示无变化。提交若仅提供 parameters，却无可继承或显式提供的 model name，会同步安全拒绝，避免构造不符合既有契约的上下文。默认 Loop 的模型名和专属扩展校验仍由 Loop 负责；已注册模型校验由 Application 在提交/切换边界完成。

快照延续既有 Engine 的 unknown 值边界：普通对象/数组、循环与别名、Date、Map、Set、RegExp、ArrayBuffer 和 typed view 复制数据图，保留 BigInt、Symbol、undefined 等值。函数、闭包、带未知内部状态的实例和 Proxy 保留为外部能力引用；未知 accessor 按描述符保留，不主动调用 getter 或 `toJSON`。这些 opaque 能力的内部可变状态无法通用隔离，调用方须自行管理。此边界保留已有 CustomLoop 契约语义，不要求 JSON 化。上下文 `data`、结果 `details` 的不透明数据不因 Agent 调度而被删减。启用 Persistence 时，写入 Event Log 的 `context.data` 必须是 JSON 安全子集；`Date`/`Map` 等无法无损落盘的值会在提交边界被拒绝。

## 观察流与缓冲

`SessionExecution.events` 是单消费者、只允许遍历一次的 Agent 观察流，不是 Engine 的原始迭代器。可晚读容量内的历史事件；正常结算后仍可读完缓冲，再收到 EOF。重复遍历和并发 `next()` 明确拒绝。

观察者 `break`/`return()` 仅关闭观察流、兑现待处理 reader 并释放缓冲；不取消任务、不阻塞结果。缓冲按未消费**事件条数**计，发布不等待 reader。超过上限时清空缓冲并停止后续缓存，后续读取抛出可识别的 `SessionEventBufferOverflowError`；任务、上下文提交和下一项仍继续。退出后无需显式读取剩余事件。

事件按 Engine 实际顺序发布，不补造 Engine 未产生的 start/end。Engine 抛错、无终止事件、重复终止、终止后额外事件、错误 executionId 或非法结果形状时，观察流仅保留已收到的实际事件并关闭，`result` resolve 固定的 `FAILED/internal_error`。结果顶层仅物化公开 union 字段，额外根 `then` 无法接管 Promise；嵌套不透明数据保持原有语义。

## 取消、清理与故障

- 排队取消原子移除任务，立即 resolve `{ status: 'CANCELLED', reason: 'cancelled_while_queued' }`；空事件流正常完成，不启动 Engine。
- 运行中取消首先 abort 每提交独立的控制器，再 best effort 调用 `Engine.cancel()`。即使 Engine 尚未惰性注册或暂时返回 `false`，signal 仍能传达取消。
- `true` 表示已受理；活动任务重复取消可返回 `true`，非本 Session/未知/已结算 ID 返回 `false`。最后结果以 Engine 真实终态为准；晚到的取消不覆写 Engine 已确定的成功。
- `SessionQueueController.cancelExecution()` 在既有 `cancel()` 之上提供 Phase 3.2 结果：已创建的排队任务等待 durable `execution/cancelled` 后返回 `CANCELLED`；同一排队任务的并发取消由同步门闩收敛到唯一终态提交并共享 result；尚未形成创建事实或未启用 Persistence 时返回 `CANCELLED_IN_MEMORY`，并以仅保存 ID 的 Session 内墓碑保证重复请求幂等，不冒充持久化终态；运行中只返回 `CANCEL_REQUESTED`；持久化未确认返回 `TRANSITIONING_RETRY`。
- 流异常时请求取消并等待迭代器 `return()`/实际 EOF 清理确认，之后才能结算和启动同 Session 下一项。无 return hook 时继续驱动至 EOF。清理不合作时任务仍活动、删除仍被拒绝，不添加隐藏超时或提前假装结束。

`result` 的“总是 resolve”指运行失败映射成标准 `ExecutionResult`，不把正常失败变成 Promise rejection；不是对不合作依赖的强制终止承诺。内部调度和诊断异步结果均接管拒绝，不泄露原始异常。诊断仅经统一 Logger 输出固定文本及 `internal_error` 代码，不记录输入、历史、参数、结果内容或原始错误；Logger 初始化/写入故障不改变结果和清理。

## 文件与验证

- [`default-agent-manager.ts`](default-agent-manager.ts)：Session 注册、ID、列表、删除及 Inbox 到既有 FIFO 的桥接。
- [`default-session-agent.ts`](default-session-agent.ts)：FIFO、上下文提交、取消、Engine 消费与结果收敛。
- [`session-event-buffer.ts`](session-event-buffer.ts)：有界单消费者观察流。
- [`session-config.ts`](session-config.ts)、[`session-protocol.ts`](session-protocol.ts)、[`snapshots.ts`](snapshots.ts)：配置解析、Engine 结果验证及本模块快照边界。
- [`inbox/`](inbox/README.md)：持久化事实 Projection、Claim/Lease、原子消费与 Consumer。

离线基础测试为 [`tests/default-agent-manager.test.ts`](../../tests/default-agent-manager.test.ts)，独立集成与控制回归见项目 tests 目录。可执行 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm test`、`npm run build`。实际验收记录见 [changes.md](changes.md)。

本模块复用 Runtime Persistence 的 Session Event Log、Inbox Log、Transaction Journal 与恢复投影，不自行实现第二套事务系统、Memory、Workspace、复杂调度或 CLI/HTTP/UI。统一 Application Service 和 Bootstrap 负责应用交互与装配。

## Phase 3.4 显式恢复

SessionRecovery 在 Session Lifecycle 临界区内预留原 FIFO 活动槽，按阶段让出临界区供取消裁决。后续提交等待交接或释放。运行中取消补记 execution/cancel_requested，取消排队项的收尾只释放自己的活动槽。

同一 Session 的恢复、删除与普通执行不能重叠。恢复使用已有提交和终态路径，取消请求在冷启动后仍优先。

普通提交与 Follow-up 共享 Loop 身份判定。恢复时优先使用已提交请求的模型参数，沿用提交时的策略配置。Session 在交接事务前取得已验证的工具租约，交接失败或执行收尾时释放。占槽期间，Session 摘要与队列都显示原 Execution。

## Phase 3.5 Approval / HITL

运行取消和 Execution 终态在同一事务关闭剩余待审项。取消一次 Recovery 不关闭目标审批。显式恢复发现已拒绝或过期且尚无结果时，补记 not_invoked 的失败结果后重新规划。

Session 生命周期在审批提交后投影失效时先重新核实 Journal。复核失败时无法使用旧 PENDING 作出相反决定或写入冲突的关闭事件。

[审批验收与限制](../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

[session-tree.ts](session-tree.ts) 负责锚点校验和历史来源。DefaultAgentManager 在来源生命周期锁内预留 ID，等待提交和刷新，绑定 Workspace 后同步发布独立 Session。分支使用 Manager 的同一 Loop，单会话覆盖无法可靠重建时拒绝。首次使用 initialContext，后续成功提交按原规则整体替换。恢复优先使用完整 committedMessages，保留 system、工具数据及 context.data。直接子分支未删、仍有活动、Inbox 未清或日志未结清时拒绝删除。

[核查、专项测试与限制](../../docs/phase-3/phase-3.6-acceptance.md)

分支工具范围优先取执行显式的 `allowedNames`，与直接父限制相交。无显式限制时按请求目录和运行时的条件工具恢复，未选择 Skill 时临时隐藏的控制工具可在后续选择后使用。SessionAgent 在成功完成事件中保存准备阶段返回的实际 Skill 注册 ID。来源查询按祖先的历史提交序号截断，旧格式增量可见但没有独立锚点。

## Phase 3.7 终态与取消

Session 校验到 Engine 的 `execution_end` 后，在通知观察者之前记住终态。此后首次发起的取消不再追加 `execution/cancel_requested`。若取消在途，分配固定操作前仍会复核 Engine 终态。Session 必须等到自然 EOF 和终态持久化完成才能提交 Context。应用查询在该窗口可返回 `TRANSITIONING_RETRY`，成功落盘后返回 `ALREADY_TERMINAL`。见[迟到取消复现](../../tests/phase-3.7-cleanup.test.ts)与[集成验收](../../docs/phase-3/phase-3-acceptance.md)。
