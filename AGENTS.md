# Easy Agent — Coding Agent 指令入口

> 供 Codex 等 Coding Agent 自动发现。详细规则以 [`docs/AGENT.md`](docs/AGENT.md) 为准。Cursor 同样引用这套统一规范。

## 开始工作前

1. 先阅读 `docs/AGENT.md`、**`docs/phase-2/phase-2.md`**、**`docs/phase-3/phase-3.1.md`**、**`docs/phase-3/phase-3.2.md`**、`docs/phase-3/phase-3.3.md`、`docs/phase-3/phase-3.4.md`、`docs/phase-3/phase-3.5.md`、`docs/phase-3/phase-3.6.md`、`docs/phase-3/phase-3.md` 和当前任务对应的阶段文档，确认范围；Phase 0 / Logging / Phase 1 / Phase 2 与 Phase 3.1–3.7 是已完成基线（`v0.1.0` / `v0.2.0` / `v0.3.0`）；Phase 2.3 HTTP/SSE 经确认延期且未计入 `v0.2.0`；涉及日志时先读 `src/runtime/logging/README.md` 与 `changes.md`。
2. 阅读 `docs/architecture.md`、`docs/conventions.md`，按需参考 `docs/roadmap.md`。
3. **定位本次变更所属模块**，先读对应 `src/<module>/README.md` 和 `src/<module>/changes.md`；如存在更深一层的能力子模块，优先读该子模块文档，并按需阅读父模块。
4. 修改全局架构或跨模块行为时，再阅读 `docs/changes.md` 中相关决策记录。
5. 先检查仓库实际内容，不覆盖有效代码，不把尚未实现的规划写成已完成。

## 必须遵守

- **Phase 2（2.1、2.2、2.4、2.5、2.6）已完成并定版为第二个 MVP `v0.2.0`；Phase 3.1 Inbox / Follow-up、Phase 3.2 队列查询/取消与 Phase 3.3 Steer、Phase 3.4 显式 Execution Recovery 与 Phase 3.5 Approval / HITL、Phase 3.6 Session Tree 和 3.7 集成验收均已完成，构成第三个 MVP `v0.3.0`；Phase 2.3 HTTP/SSE 经确认延期且未实现。未获用户明确授权前不得进入 Phase 4；不实现自动 Execution Recovery、Snapshot 或数据库。**
- Transaction Journal 是唯一事务提交依据；PreparedTransaction 固定 Operations/ID/Sequence；Roll Forward 仅恢复本地持久化操作；Event Replay 不重新执行 LLM/Tool；持久化失败严格 fail-closed；Workspace UNSAFE 跨重启保留；未完成 Execution 不自动恢复或重新入队。配置项 `persistence.dataDir`。
- Easy Agent 定位为开箱即用、灵活可扩展的通用 Agent；原则为 Easy to Use / Easy to Extend。
- 架构：Application / Agent / Execution / Runtime 四个运行职责层；Harness 横向支撑；Composition / Bootstrap 统一装配。
- 保留 Agent Loop（策略）与 Execution Engine（机制）的设计分离；不把 Harness 做成请求必经层，不强制逐层调用。
- 按能力域组织 Runtime；不提前进行全组件插件化、复杂 DI 或分布式改造。
- AgentLoop 契约允许自定义实现不使用模型/工具；通用 Context.model 可选，DefaultAgentLoop 运行时才要求有效模型配置。默认策略仅使用 ModelClient.stream()，工具按返回顺序串行，正常 loop_end 返回权威结果和完整上下文。
- 默认策略配置只在 Context 的 extensions.defaultAgentLoop 中读取：maxModelRetries 默认 2，仅在当前模型尝试尚未公开事件且 ModelError.retryable 时重试；主动取消和工具调用不自动重试。无模型/工具/迭代总次数上限，无默认全局超时。
- Phase 0、Logging、Phase 1.1–1.6 与 Phase 2.1 是已完成基线。尽量保持 ModelClient / Loop / Engine / Tool / Session FIFO 既有公共契约与执行语义；复用 `allowedNames` 工具选择，**不**新增 Tool Permission ACL。
- Engine 驱动任意 AgentLoop，负责内存生命周期、实时事件、取消、结果与有界快照。execute 是单消费者、单次消费、惰性启动的 AsyncIterable；只有收到合法 loop_end 且迭代自然结束后才能提交成功终态。
- cancel 返回 true 只代表已发出取消请求，不代表已终止；消费者提前退出后清理并维护内部终态，不承诺该消费者还能收到 execution_end。
- Session submit 同步入队；同 Session FIFO、不同 Session 可并发。模型在提交时固化（Execution > Session > Application）；任务实际启动时读取最新已提交上下文，仅 COMPLETED 且 updatedContext 存在时整体替换历史；失败/取消不提交。
- SessionAgent 内部唯一消费 Engine 流，events 仅是单消费者观察流；观察者退出或缓存溢出不取消/阻塞执行，result 独立 resolve 为最终 ExecutionResult。排队取消不启动 Engine，也不伪造 Engine 事件。
- CLI 本地模式只通过统一 AgentApplicationService 使用 Agent 能力，Composition / Bootstrap 负责配置与生命周期；支持 `/model`、Workspace、审批与 `/mcp` 管理，不复制 Loop、Engine 或 FIFO。
- Phase 2.5：正式 MCP 管理必须依赖有效 `persistence.dataDir`；两类 Transport、协议策略、Generation/Binding、Registry、UNSAFE、Artifact、Context 与 CLI 边界以 `docs/phase-2/phase-2.5.md` 为准；不得自动重放 Tool Call 或把 MCP 类型耦合到通用 Tool/Artifact/Context 契约。
- Phase 2.6：正式 Skill 管理依赖有效 `persistence.dataDir`；受限本地发现、不可变 Generation、摘要确认信任、Session Selection、Execution Binding/Lease、统一激活、Resource Reader、审批式 Staging 和受保护 Context 以 `docs/phase-2/phase-2.6.md` 为准；不得实现远程安装/自动更新/依赖管理/独立 Sandbox，也不得把 `allowed-tools` 当作权限。
- Phase 2.2 的既有语义保持：审批独立于工具超时；Workspace 锁操作粒度、写优先；Terminal 清理不确定先 UNSAFE 再解锁；文件工具禁止符号链接。Docker/OS 沙箱、HTTP Server 与 Workspace 文件快照 仍未实现；Persistence/MCP/本地 Skills/Inbox Follow-up/队列控制/Steer 已分别在 Phase 2.4/2.5/2.6/3.1/3.2/3.3 落地。
- Phase 3.6 从已成功提交完整上下文的可见 Execution 分支，保留不可变完成事件引用。禁止删除有未删除子分支的父会话。共享实时 Workspace，祖先历史只读，不继承活动状态。
- **每个一级职责模块必须有就近 `README.md` 和 `changes.md`**，目前为 `src/application`、`src/agent`、`src/execution`、`src/harness`、`src/runtime`、`src/composition`。它们是有效说明文档，不是业务功能占位实现。
- 新增职责独立的子模块/能力域时，随着实际功能落地创建对应 `README.md` 与 `changes.md`，不要求每个文件、工具类或普通子目录都有独立文档。
- 不为未来能力批量创建空实现、无用接口或占位类。
- 运行日志通过 `src/runtime/logging` 的统一 Logger 门面输出到 stderr，不散落 `console.log` 或直接依赖 Pino；禁止记录密钥、认证头和完整敏感载荷。
- 不提交密钥、`.env`、生成产物；不要凭空宣称测试通过。
- **模块级实质性变更**：更新受影响的模块 `README.md` 并追加其 `changes.md`，记录时间、修改前后、原因、影响，多次修改保留时间线。
- **全局/跨模块实质性变更**：再更新项目级现行规范，追加 `docs/changes.md` 的决策摘要并关联模块日志；不要重复粘贴多份完整历史。

## 结束任务时

汇报：变更文件、已执行的验证命令及结果、尚未实现的功能、是否更新了对应模块的现行说明和变更时间线、以及需要用户确认的设计问题。
