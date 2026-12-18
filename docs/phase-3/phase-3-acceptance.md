# Phase 3 集成验收

**Phase 3 COMPLETE** · 2026-12-18 · [阶段总览](phase-3.md)

本机工程门槛全部通过，无未解决阻塞。Phase 1、2、3 分组分别通过 279、189、158 项。实际仓库全量 `npm test` 通过 **626/626**，失败、取消、跳过及待办均为 0。范围止于 3.7，未进行版本发布。

## 3.7.0 基线审计

2026-12-18，darwin，Node.js 26.8.2，npm 11.19.1。基线 `28e36c3`，`node --test tests/*.test.ts` 600/600，失败、取消、跳过及待办均为 0。未跟踪的 [3.7 方案](phase-3.7.md) 基线格式检查未通过，收尾仅用 Prettier 补足空行。仓库以 package.json 脚本为入口，未配置单独的 CI workflow。`npm test` 先构建，再执行所有顶层 `tests/*.test.ts`，包含单元、模块集成和进程退出测试。沿用现有离线夹具和本机 MCP 回环端口。

逐项核对设计、完成记录、模块说明及变更时间线。3.1 的设计清单仍保留空框，实际完成依据为 Inbox / Persistence 日志及专项测试。3.2、3.3 的验收在各自设计末尾，3.4～3.6 有独立验收记录。现有专项已覆盖关键线性化点和分支创建的四个退出窗口。缺口集中于组合运行、恢复交接前后的崩溃、多类事实一起重放与持续使用后的资源检查。源码与测试未检出 TODO 或 FIXME 标记。未发现需要提前实现下一阶段能力的前置项。

## 3.7.1 统一验收矩阵

各行复用 `tests/phase-3.N-*.test.ts`，新增组合证据集中在 3.7。取消列对无独立取消接口的分支检查控制权隔离。

| 能力                                    | 正常                 | 取消              | 崩溃                 | 重启             | 并发                 | 重放                   | 跨功能                       |
| --------------------------------------- | -------------------- | ----------------- | -------------------- | ---------------- | -------------------- | ---------------------- | ---------------------------- |
| [3.1 Inbox](phase-3.1.md)               | FIFO、启动时 Context | Pending / Claimed | Consume 三窗口       | 到期重领、待消费 | 跨会话 drain         | sourceInboxItemId 唯一 | Follow-up → Approval         |
| [3.2 Queue](phase-3.2.md)               | 去重、过渡态         | 排队与运行        | 取消不误报           | 已取消不复活     | Consume 双向竞争     | 不改写 CONSUMED        | 迟到批准无效                 |
| [3.3 Steer](phase-3.3.md)               | 下一决策边界         | 终态转交          | Accept 三窗口        | 已接收只注入一次 | 模型及工具不中断     | accepted 与消费同事务  | 新参数重新审批               |
| [3.4 Recovery](phase-3.4-acceptance.md) | 原 Execution         | 两类 Cancel       | 三态与新 Attempt     | 只显式继续       | 占槽时接收 Follow-up | 已提交结果复用         | 历史推进阻断、分支隔离       |
| [3.5 Approval](phase-3.5-acceptance.md) | 冻结绑定             | 超时、迟到        | 决定提交前后与派发前 | 旧批准不授权     | 单终态、等审批无锁   | 未派发重新申请         | 写入、Terminal、MCP 未知阻断 |
| [3.6 Tree](phase-3.6-acceptance.md)     | 锚点截断             | 祖先只读          | 创建全有或全无       | 多级来源         | 父子并发、锁互斥     | 完整上下文引用         | 共享实时文件与 UNSAFE        |

## 3.7.2 跨功能验收

[集成测试](../../tests/phase-3.7-integration.test.ts)通过离线 ModelClient 调用真实 Bootstrap、Application Service、Session、默认 Loop、工具、锁与文件持久化。下表字母对应[设计 §7](phase-3.7.md)。全部通过。

| 场景 | 验证结果                                                                                                          | 主要证据                                                                                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A    | E1 运行时提交三条 Follow-up。第一条进入审批后取消，迟到批准被拒，无写入。后两条按来源顺序执行，Context 排除取消项 | 集成 A、[取消竞争](../../tests/phase-3.2-queue-cancel.test.ts)                                                                  |
| B    | 审批期间提交 Steer，当前工具完成后新决策读取一次控制文本。即使模型复用调用 ID，新参数仍需不同的审批与 Attempt     | 集成 B、[模型和工具运行窗口](../../tests/phase-3.3-steer.test.ts)                                                               |
| C、D | 旧 PENDING 或已批准且确认未派发时，显式恢复重新申请。工具已可能派发时禁止自动重试。已提交结果直接复用             | [审批退出与工具结果](../../tests/phase-3.5-approval.test.ts)、[未知写入、Terminal、MCP](../../tests/phase-3.4-recovery.test.ts) |
| E、F | Steer 在显式恢复后只接受一次。旧 Claim 到期后可重领，后继 Pending 不丢失，原子消费按来源去重                      | [故障注入](../../tests/phase-3.7-faults.test.ts)、[Inbox](../../tests/phase-3.1-inbox.test.ts)                                  |
| G、I | RECOVERING 时受理 Follow-up，恢复先在原 ID 上完成。后续输入见恢复结果，子会话仍只见锚点历史                       | 集成 G/I                                                                                                                        |
| H    | 父子同时等待审批时尚未申请写锁。批准后第二个写者必须等第一个释放。授权后遇到 UNSAFE 或取消均无法派发              | 集成 H、批准后 UNSAFE、3.5 的 cancel after committed approval                                                                   |
| J    | 后续执行推进历史后，旧执行返回 BLOCKED / SESSION_HISTORY_ADVANCED，已有分支数不变                                 | 集成 J                                                                                                                          |

### 系统不变量

| 编号    | 可重复核对的断言                                                                                       | 测试位置                           |
| ------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| 1、2    | 运行、等审批和恢复共用一个活动槽。三个 Session 可同时进入模型屏障                                      | 3.7 A、G/I、H 和稳定性测试         |
| 3       | 同一来源至多一个 Execution。Cancel 先赢时为 CANCELLED 且无执行，Consume 先赢时保留 CONSUMED 和唯一执行 | 3.1、3.2、3.7 F                    |
| 4       | 同一 Steer 至多一个 accepted，模型输入中只出现一次。终态转交与接受互斥                                 | 3.3、3.7 B、E                      |
| 5、6    | 同向重复、反向决定、超时和取消只结算一次。取消后不能派发或恢复正常执行，已确定的成功不追加迟到取消     | 3.4、3.5、3.7 A 和清理测试         |
| 7、8、9 | 未知副作用阻断，已提交的工具结果不重做，恢复只增加 Recovery / Attempt 身份                             | 3.4、3.5、3.7 C 与 Recovery 退出组 |
| 10、11  | E2 锚点含 E1、E2，排除创建前的 E3、创建后的 E4 和父恢复。孙会话只追加本支历史                          | 3.6、3.7 G/I 与重放测试            |
| 12      | 已提交的 Journal、Session 事件（含审批、恢复、分支来源）及 Inbox 保持前缀不变，状态变化追加新事实      | 3.7 故障注入与重放测试             |
| 13、14  | UNSAFE 跨重启和分支生效。父子共享同一目录与读写锁，孙会话能读取稍后修改的文件                          | 3.4～3.6、3.7 H 与重放测试         |

## 3.7.3 Fault Injection

[退出夹具](../../tests/fixtures/phase-3.7-crash.ts)按事件类型定位固定事务，再按 transactionId 匹配提交点。子进程命中指定位置时退出码为 77。父进程核对落盘边界、冷启动结果、原 Journal 前缀及每笔 PREPARED 对应唯一 COMMITTED。租约测试控制时钟，不依赖随机退出或抢占时机。分支复用[原独立进程夹具](../../tests/fixtures/branch-crash.ts)。

| 对象              | 确定性退出点                                                            | 通过 | 重开目录后的结果                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Follow-up consume | PREPARED 前、PREPARED 后、COMMITTED 后调度通知前                        | 3/3  | 未准备的重新领取，已准备的沿用固定 ID。已创建未入队者为 INTERRUPTED，后继 Pending 仍可调度                                              |
| Steer accept      | 接受事务前、PREPARED 后、COMMITTED 后投递前                             | 3/3  | 事务前的用例在旧租约仍有效时显式恢复，交接时推进时钟使其到期。后两项从提交事实重建。每项均只有一条 accepted、一个目标执行和一次控制输入 |
| Approval          | 决定操作已落盘但未 COMMIT、COMMITTED 后、派发意图 PREPARED 前           | 3/3  | 旧批准保留，未写文件。重新审批后原执行只派发一次                                                                                        |
| Recovery          | CREATED、ANALYZING、PLANNING 各自提交后，新模型 Attempt PREPARED 前、后 | 5/5  | 不自动调用模型。下一次显式请求关闭旧未交接记录，保留已完成交接和 UNKNOWN Attempt，使用不同 ID 续跑                                      |
| Session Branch    | 事务前、PREPARED 后、COMMITTED 后注册前，另测操作写完而未提交           | 4/4  | 创建前无子会话，其余窗口经两次冷启动只有一个完整可执行分支，父删除保护有效                                                              |

共覆盖指定 17 个位置和 1 个额外分支窗口。3.4 的 EXECUTING / COMPLETED、3.5 的请求与决定 PREPARED、已派发未结算等既有故障测试另行保留。

## 3.7.4 Persistence / Replay

[重放测试](../../tests/phase-3.7-replay.test.ts)在同一目录生成已审批的写入、Follow-up、父子孙三层来源与显式恢复。独立打开 Runtime 重建 Session、Inbox、Approval、Recovery、Session Tree 投影。预期值只用于比对，不回注运行时。

向 Journal、父 Inbox 及三份 Session 事件日志分别追加无换行半条 JSON。两次重开后五份文件与完整版本逐字节相等，投影一致。继续提交父和孙会话后，完整旧前缀仍然不变，已完成工具只在历史中出现一次。未决事务由 Roll Forward 补齐，未检测到隐式执行。中间损坏与非法引用仍由 [Journal](../../tests/persistence-journal.test.ts) 和 [Session Tree](../../tests/phase-3.6-session-tree.test.ts) 用例验证拒绝加载。

## 3.7.5 回归与复跑方法

在仓库根目录使用 Node.js 26 与锁定依赖执行。已安装依赖时可离线运行。MCP SDK 夹具需要 127.0.0.1 随机端口，Terminal 用例需要本机子进程能力。无需外部模型、凭据或数据库。

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build
npm test
git diff --check
```

`npm run typecheck`、`npm run lint`（0 警告）、`npm run format:check`、`npm run build`、`npm test` 和 `git diff --check` 均通过。单元、集成、故障注入与重启验收随同一套 Node 测试运行。

按文件归入三个互不重叠的回归组。公共测试按主要职责计入一个组，数字只计算一次。以下命令使用 zsh 或 Bash 的大括号展开，先完成构建。

```sh
node --test tests/{agent-*,bootstrap,cli,composition-*,default-*,execution-*,logging*,model-contracts,model-integration,model-logging,model-runtime,phase-1.*,smoke,tool-*}.test.ts
node --test tests/{approval-*,artifact-*,context-*,filesystem-*,mcp-*,model-routing,openai-*,persistence-*,phase-2.*,safe-fs-*,skill-*,terminal-*,workspace*}.test.ts
node --test tests/phase-3.*.test.ts
```

| 组别               | 覆盖范围                                                                                                                                                              | 通过    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Phase 1 与工程基线 | 模型适配、流式与工具调用、校验、超时和取消、串行工具、Loop、Engine、Session FIFO 与跨会话并发、CLI、Application Service、配置、日志、构建产物                         | 279/279 |
| Phase 2            | 多 Provider、Router、Responses 与模型选择、Workspace 路径与锁、UNSAFE 和恢复、Terminal、MCP 发现与调用及断连、Skill 管理与资源隔离、Artifact、Context、Journal 与投影 | 189/189 |
| Phase 3            | 3.1～3.6 原有 132 项，3.7 新增 26 项                                                                                                                                  | 158/158 |

### 3.7 专项入口

```sh
node --test tests/phase-3.7-integration.test.ts
node --test tests/phase-3.7-faults.test.ts
node --test tests/phase-3.6-session-tree.test.ts
node --test tests/phase-3.7-replay.test.ts
node --test tests/phase-3.7-cleanup.test.ts
```

3.7 新增组合 6 项、故障退出 14 项、重放和稳定性 2 项、缺陷复现 4 项。分支退出包含在 3.6 原有 25 项中。新增测试在首轮组装时修正了 Journal 比对晚于临时目录删除的夹具顺序问题。修复产品缺陷之前，全量 622/622。随后新增的 4 项最小复现单独运行全部失败，修复后 4/4 通过。未跳过、删除或放宽既有测试。

## 3.7.6 缺陷与稳定性

[复现测试](../../tests/phase-3.7-cleanup.test.ts)覆盖以下三类问题。

| 触发条件                          | 修复前                                               | 修复后                                                                                                   |
| --------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 观察者收到 execution_end 立即取消 | 成功执行同时写入 cancel_requested 和 completed       | [Session](../../src/agent/changes.md) 在发布事件前记录 Engine 终态，并在准备前复核。成功历史重启后仍可见 |
| Handler 协作取消并提前收尾        | 宽限计时器仍保持事件循环活动                         | [Tool](../../src/runtime/tool/changes.md) 在结算后清除计时器，外部 abort 监听归零                        |
| Terminal 退出与清理等待竞争       | 先退出时留下超时计时器，到期时留下 exit / error 监听 | 任一路径均清理等待资源。无法确认退出时仍报 unsafe                                                        |

稳定性用例让 3 个 Session 同时进入模型屏障，在单个 Session 提交 6 条 Follow-up 和 3 条 Steer，读取队列 60 次，完成 3 次审批，并重启全部会话继续执行。检查了已撤销的审批订阅无回调、模型信号无残留 abort 监听、Tool Binding Lease 归零、9 个 Inbox Item 已消费且无 Lease、待审列表为空。配合多级分支重放、锁竞争、恢复和超时测试，未发现残留写锁、活动 Recovery 或被检查的计时器、监听。未做堆对象可回收性证明、长时间压测或性能指标评估。

## 3.7.7 完成状态与边界

| 阶段     | 实际状态                                                            |
| -------- | ------------------------------------------------------------------- |
| 3.1～3.3 | Inbox、Queue / Cancel、Steer 均已完成并通过组合复验                 |
| 3.4～3.6 | 显式 Recovery、Approval / HITL、Session Tree 均已完成并通过组合复验 |
| 3.7      | 集成、故障恢复、回归、修复及文档收尾通过                            |

### 已知限制

- 本轮在 macOS 和 Node.js 26.8.2 执行。未验证 Linux、Windows 原生环境或真实外部模型。MCP 未知副作用使用带绑定的持久化事实，传输和断连另由 Phase 2 本地夹具验证。
- 仅支持单进程独占数据目录。测试模拟进程退出和未完成尾行，不推断设备断电、磁盘永久损坏或多写者可安全恢复。完整历史必须保留，重放成本随日志量增长。
- 队列查询按来源组合，存在过渡态。未消费项可按租约规则重领。已创建但中断的执行需显式恢复，历史推进、无法核实绑定、未知写入及 UNSAFE 会阻断。显式重试模型可能产生不同输出及额外费用。
- 取消无法回滚外部副作用。Session 分支仅隔离对话历史，Workspace 目录与安全状态实时共享。

### Deferred Items

Phase 2.3 HTTP API / SSE 继续暂缓，不列入验收门槛。Web UI、Memory、Multi-Agent、定时任务、分布式调度和恢复、Workspace 快照及文件系统分支、自动执行恢复、高级可观测性、性能专项与其他 Phase 4 能力均未实施。3.7 验收时保留原版本，未创建标签或发布。后续阶段等待单独授权。

## v0.3.0 里程碑复验 · 2026-12-18

在 `73b2629` 基础上同步第三个 MVP 的包版本、CLI 版本断言和 MCP 客户端标识。两项定向检查先复现了旧版本残留，修正后 2/2 通过。源码与构建产物的 `--help` 正常，`--version` 均输出 `easy-agent 0.3.0`。

本机重新执行 `npm test` 通过 626/626，独立运行 `node --test tests/phase-3.*.test.ts` 通过 158/158。两次运行均无失败、取消、跳过或待办。专项包含上表全部 18 个退出位置、重启重放及稳定性测试，已计入全量。详见 [v0.3.0 Release Notes](../releases/v0.3.0.md)。本轮未创建 Git Tag 或发布 GitHub Release。
