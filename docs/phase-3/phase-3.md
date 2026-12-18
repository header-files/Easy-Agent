# Phase 3 — 可靠交互、显式恢复与会话分支

**Phase 3 COMPLETE** · 第三个 MVP [v0.3.0](../releases/v0.3.0.md) · 2026-12-18 · macOS / Node.js 26.8.2

[正式验收报告](phase-3-acceptance.md)记录 14 条系统不变量、故障注入和复跑命令。全仓 626/626 通过，含新增 26 项。在 [Phase 2](../phase-2/phase-2.md) 的 `v0.2.0` 基础上，包版本、CLI 和 MCP 客户端标识已统一为 `0.3.0`。[GitHub Release](https://github.com/header-files/Easy-Agent/releases/tag/v0.3.0)。

| 阶段                | 已交付能力                                             | 状态与证据                                         |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------- |
| [3.1](phase-3.1.md) | Inbox 持久化、Claim / Lease、Follow-up 原子创建和 FIFO | [通过](../../tests/phase-3.1-inbox.test.ts)        |
| [3.2](phase-3.2.md) | 队列查询、取消与消费竞争、执行取消确认                 | [通过](../../tests/phase-3.2-queue-cancel.test.ts) |
| [3.3](phase-3.3.md) | Steer 在模型决策边界接受，终态目标转交 Follow-up       | [通过](../../tests/phase-3.3-steer.test.ts)        |
| [3.4](phase-3.4.md) | 显式恢复原执行、Attempt 追踪、复用结果和安全阻断       | [通过](phase-3.4-acceptance.md)                    |
| [3.5](phase-3.5.md) | 持久化审批、一次性终态、派发复核与恢复后重新申请       | [通过](phase-3.5-acceptance.md)                    |
| [3.6](phase-3.6.md) | Session Tree、不可变历史引用、多级分支及删除保护       | [通过](phase-3.6-acceptance.md)                    |
| [3.7](phase-3.7.md) | 集成回归、确定性退出、重放、稳定性与缺陷修复           | [通过](phase-3-acceptance.md)                      |

同一 Session 只有一个活动执行，等待审批和恢复交接时也保留该槽位。冷启动先补齐本地事务，未完成的执行需显式恢复。提交过的工具结果只复用，副作用不明或 Workspace 不安全时阻断。对话分支按锚点继承历史，父子会话共享实时文件和 Workspace 锁。

HTTP API / SSE 继续延期。其余限制与延期项见[验收报告](phase-3-acceptance.md)和[路线图](../roadmap.md)。后续阶段需另行授权。
