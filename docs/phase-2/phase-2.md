# Phase 2 — 本地可靠 Agent 第二个 MVP 总验收（v0.2.0）

> **Phase 2 已完成，对应第二个 MVP 里程碑版本 `v0.2.0`。** 本里程碑包含 Phase 2.1、2.2、2.4、2.5 与 2.6；Phase 2.3 HTTP/SSE 经项目负责人确认延期，不属于 `v0.2.0` 已实现范围。

Phase 2 在 `v0.1.0` 的最小 Agent 闭环上补齐本地产品运行所需的多模型、本地受控工具、可靠持久化、MCP Tools 与本地 Agent Skills。各子阶段的设计决策、故障注入和历史验收仍以对应文档为准。

## 阶段交付

| 阶段                      | 主要交付                                                                 | 状态                        |
| ------------------------- | ------------------------------------------------------------------------ | --------------------------- |
| [Phase 2.1](phase-2.1.md) | 多 Provider 配置、Model Registry/Router、Responses、Session/CLI 模型切换 | 已完成                      |
| [Phase 2.2](phase-2.2.md) | FileSystem/Terminal、Workspace、Approval、锁与 UNSAFE                    | 已完成；darwin 原生验收     |
| **Phase 2.3**             | HTTP Server / REST / SSE                                                 | 经确认延期；`v0.2.0` 未实现 |
| [Phase 2.4](phase-2.4.md) | Transaction Journal、Event Log、Projection、冷启动事实重建               | 已完成；darwin 原生验收     |
| [Phase 2.5](phase-2.5.md) | MCP SDK/Transport、Tool Binding、Artifact、Context 与 CLI 管理           | 已完成；darwin 故障矩阵验收 |
| [Phase 2.6](phase-2.6.md) | 本地 Skill 发现、Generation、Registry、Lease、激活、资源、Staging 与 CLI | 已完成；darwin 故障矩阵验收 |

## v0.2.0 能力总结

- **多模型与 Provider**：静态 Provider 工厂、显式模型目录、Registry/Router、OpenAI-compatible 与 Responses Adapter；Session/Execution 模型固化和 CLI `/model` 切换。
- **本地受控工具**：Workspace 注册与 Session 绑定，安全 FileSystem 工具、Terminal、独立 Approval、读写锁、写优先、取消/超时与清理不确定时的 `UNSAFE` 阻断。
- **可靠事实与冷启动**：`persistence.dataDir` 下的 Global Transaction Journal、Session Event Log、Workspace/MCP/Skill Registry、Projection 与 Roll Forward；提交失败严格 fail-closed，未完成 Execution 只标记中断，不自动恢复或重放副作用。
- **MCP Tools**：官方 SDK v2，stdio / Streamable HTTP，两代协议策略、Client Manager、原子 Tool Directory、Generation/Binding/Lease、统一审批/Workspace/Artifact/Context 链、动态管理和安全 Trace。
- **本地 Agent Skills**：受限本地发现、规范 Parser、内容寻址不可变 Generation、摘要确认信任、Session Selection、Execution Binding/Lease、模型/用户统一激活、Resource Reader、审批式原子 Staging 与受保护 Context。
- **统一本地产品入口**：Application Service 与 Composition/Bootstrap 统一装配；CLI 提供 Session、Model、Workspace、MCP、Skill、工具选择、审批、取消和历史查询，不复制 Loop/Engine/FIFO。

## 端到端验收

2026-12-03 在 darwin / Node.js 26 环境执行里程碑收尾检查：

| 检查命令                                                             | 结果                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------- |
| `npm run typecheck`                                                  | 通过                                                    |
| `npm run lint`                                                       | 通过，0 warning / 0 error                               |
| `npm run format:check`                                               | 通过                                                    |
| `npm run build`                                                      | 通过                                                    |
| `npm test`                                                           | **459/459 通过**；0 failed / cancelled / skipped / todo |
| `node --test tests/skill-parser.test.ts tests/skill-runtime.test.ts` | 28/28 通过                                              |
| `npm audit --omit=dev`                                               | 0 vulnerabilities                                       |
| 源码与构建后 CLI `--help` / `--version`                              | 通过；版本为 `easy-agent 0.2.0`                         |

完整测试通过官方 MCP loopback Fixture 验证 HTTP Transport，因此在允许绑定 `127.0.0.1` 随机端口的本机环境执行；不访问公网、不需要模型密钥或数据库。Phase 2.5 与 2.6 的详细端到端场景、并发竞态、崩溃窗口和安全故障注入分别见其验收报告。

## 已知边界与尚未实现能力

- **未实现 Phase 2.3**：没有 HTTP Server、REST/SSE、远程 CLI、Web UI 或正式 npm SDK 发布；当前包保持 `private: true`。
- **没有自动执行恢复**：冷启动只重建已提交事实并标识中断，不自动继续 Loop、重放 Tool Call、恢复排队任务或旧 Approval。
- **没有强隔离**：Workspace 锁、审批和 `UNSAFE` 不是 Docker/OS Sandbox；已批准的 Terminal、stdio MCP Server 或暂存脚本仍具有宿主用户权限。
- **没有高级调度与记忆**：未实现 Runtime Event Bus、持久化 Inbox、Follow-up/Steer、Snapshot、数据库/Redis、Memory、多 Agent 或工具并行。
- **能力边界**：内置 Provider 仍为文本-only；Token 预算是带安全余量的确定性字符估算；未实现复杂上下文压缩、完整多模态 Provider 或 Provider tokenizer。
- **MCP/Skill 后续项**：未实现 MCP Resources/Prompts/Sampling/Elicitation/Roots/Tasks/OAuth；未实现远程 Skill 安装、自动更新、依赖管理、Marketplace、自动 Generation GC 或独立 Skill Sandbox。
- **平台范围**：本里程碑原生运行验收在 darwin 完成。Linux/Windows 路径、Shell、进程树与链接差异有 fail-closed 设计和单元覆盖，但不能宣称已通过原生平台矩阵。

## 版本与发布状态

- `package.json` 与 `package-lock.json` 已更新为 `0.2.0`。
- Release Notes 已准备于 [releases/v0.2.0.md](../releases/v0.2.0.md)。
- 本文记录的是里程碑验收结果，不代表 Git Tag 或 GitHub Release 已创建；两者须在工作区变更提交并经负责人确认后单独执行。

相关现行说明见 [项目 README](../../README.md)、[路线图](../roadmap.md)、[架构](../architecture.md) 与各模块就近 README；跨模块决策时间线见 [项目变更记录](../changes.md)。
