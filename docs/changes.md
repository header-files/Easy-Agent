# Easy Agent 设计与实现变更记录

> **目的：保留项目级架构、公共规范、阶段范围及跨模块决策的依据与时间线。** 具体模块的功能/实现修改记录位于 `src/<module>/changes.md`。本文件是历史摘要，不取代现行规范或模块 README。

## 记录规则

- 本文件记录**项目级或跨模块**的实质性修改；单一模块内部功能、Bug 修复、局部接口与实现取舍优先记入该模块 `changes.md`，除非其影响公共行为。
- 纯拼写和格式化调整无需记录。
- 每条记录至少包括：**日期/时间、主题 ID、变更前、变更后、修改原因、影响范围**；必要时补充验证依据、方案取舍或关联讨论。
- 同一功能或模块多次修改时，复用稳定的**主题 ID**，按时间持续**追加**记录，不删除历史决定，也不将旧方案伪装成当前方案。
- 日期使用实际发生或确认的时间；不得编造时间。仅知道日期时记录日期即可。记录同日多个变更时可使用顺序编号。
- 对影响多个模块的决策，本文件写**简要原因、取舍、模块范围**并引用各模块变更记录，避免项目级与模块级完整重复。
- 历史记录用于解释「为什么改」；**实际应该怎么开发，以对应的现行文档为准**。
- 若用户尚未批准对已确认整体架构的实质性修改，先说明影响并征求确认，不得将提议直接当作已生效决策。

## 记录模板

```markdown
### YYYY-MM-DD — <变更标题>

- 主题 ID：`module.feature-or-decision`
- 变更前：...
- 变更后：...
- 修改原因：...（触发问题、反馈、约束或收益）
- 影响范围：...（目录、模块、外部用法、阶段任务、测试、文档）
- 验证或依据：...（可选：测试、讨论结论、代码事实）
- 现行规范：...（链接到最新设计文档）
```

## 历史时间线

### 2026-12-14 — Phase 3.3 路线图与当前测试基线同步

- 主题 ID：`documentation.phase-3.3-baseline`
- 变更前：路线图仍把 Phase 3.3 / Steer 标为待授权或未实现；项目首页和 Phase 3.3 验收记录仍停留在新增竞争回归前的 499 项测试。
- 变更后：路线图将 Phase 3.3 纳入已完成工作基线，并保留 Phase 3.4 待授权边界；当前回归基线更新为 501/501，Phase 3.1/3.2/3.3/CLI 联合专项更新为 65/65。
- 修改原因：使现行路线图和验收摘要与已落地代码及实际测试集合一致，同时不改写早期变更记录中的当次历史结果。
- 影响范围：仅项目级现行文档与验收摘要；运行时行为、事务协议和 Phase 3.4 范围均不变。
- 验证或依据：`tests/phase-3.3-steer.test.ts` 13/13；`npm test -- --test-reporter=dot` 501/501。
- 现行规范：[路线图](roadmap.md)、[Phase 3.3](phase-3/phase-3.3.md)。

### 2026-12-10 — Phase 3.3 取消/接受竞争与转交失败重试

- 主题 ID：`delivery.phase-3.3`
- 变更前：运行中取消与接受事务重叠时，可能提交 `steer/accepted` 后既不注入 Loop 也不转 Follow-up；终态转交在 `CREATED` 落盘后失败时可能挂起直至重启。
- 变更后：`canAcceptSteer` + PREPARED precondition 让取消先赢时不接受；接受钩子不再与取消 Promise.race 丢弃已提交结果；转交失败 kick Consumer，`nextClaimableAt` 覆盖终态 PENDING/本 Owner Claim。
- 修改原因：审查发现两处重要正确性缺口，对齐 Phase 3.3 DoD 的竞争裁决与“不得永久 PENDING”。
- 影响范围：[Agent](../src/agent/changes.md)、[Inbox](../src/agent/inbox/changes.md)、[DefaultAgentLoop](../src/execution/loops/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[CLI](../src/application/cli/changes.md)。
- 验证或依据：`tests/phase-3.3-steer.test.ts` 新增两例后全绿；回归见同日验收记录。
- 现行规范：[Phase 3.3](phase-3/phase-3.3.md)。

### 2026-12-10 — Phase 3.3 全量验收与兼容性收口

- 主题 ID：`delivery.phase-3.3`
- 变更前：初版活动 CLI 控制读取会吞掉提前到达的普通输入/审批答案；终态与 Accept 共用生命周期锁后，busy Session 删除会等待终态提交。
- 变更后：CLI 暂存一行并按“后续审批消费，否则归还外层”分流；Manager 对权威内存 busy 状态先快速拒绝、锁内仍复核空闲删除。Steer 的事务、Step 边界和 Accept/Terminal 线性化不变。
- 修改原因：保持 Phase 1.6 管道/审批与 Phase 2.4 busy 删除既有语义，同时完成 Phase 3.3 竞态保证。
- 影响范围：[Agent 时间线](../src/agent/changes.md)、[CLI 时间线](../src/application/cli/changes.md)；无 Phase 3.4 功能。
- 验证或依据：typecheck、Lint、格式、Build 通过；Phase 2.4 35/35，CLI/Phase 1.6/MCP CLI 35/35，全仓 499/499。
- 现行规范：[Phase 3.3](phase-3/phase-3.3.md)。

### 2026-12-09 — Phase 3.3 Steer 运行中控制完成基线

- 主题 ID：`delivery.phase-3.3`
- 变更前：Phase 3.1/3.2 已有可靠 Inbox、Follow-up、Queue/Cancel 与事务竞争裁决，但运行中 Execution 没有安全的控制输入边界；目标终态后的输入也缺少可靠转交协议。
- 变更后：Steer 必须指定目标 Execution；`user/control + STEER CREATED` 记录发送，默认 Loop 只在模型/工具之外的 Step 边界接受，`steer/accepted + CONSUMED` COMMITTED 后才进入后续 Context。接受、取消和终态提交共用 Session Lifecycle 裁决；终态目标以单事务幂等转为派生 Follow-up，并在终态回调和冷启动时对账。
- 修改原因：在不重写 Scheduler、Engine、Inbox 或 Journal 的前提下，区分发送/接受事实并关闭 Accept/Cancel/Terminal、崩溃和重放窗口。
- 影响范围：[Agent](../src/agent/changes.md)、[Inbox](../src/agent/inbox/changes.md)、[Execution](../src/execution/changes.md)、[Application](../src/application/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Composition](../src/composition/changes.md) 及 CLI/Harness 子模块。
- 验证或依据：`tests/phase-3.3-steer.test.ts`、CLI 活动控制测试、Phase 3.1/3.2 专项和全仓质量门禁；不实现 Phase 3.4 Recovery 或 HTTP/SSE。
- 现行规范：[Phase 3.3](phase-3/phase-3.3.md)、[架构说明](architecture.md)。

### 2026-12-09 — Phase 3.2 提交窗口、取消持久性与并发幂等修复

- 主题 ID：`delivery.phase-3.2`
- 变更前：submit 已返回但仍为 PENDING_PERSIST 的 Execution 不在 Queue View；该窗口取消会把内存 `ExecutionResult.CANCELLED` 误报为已持久化取消；非字符串 Inbox cancel reason 可泄漏 TypeError；同一排队 Execution 的并发取消可能重复提交终态。
- 变更后：逻辑 Queue Snapshot 立即包含 PENDING_PERSIST 尾部项；控制结果新增 `CANCELLED_IN_MEMORY` 并以 COMMITTED cancel fact 独立判定 durable `CANCELLED`，默认 Session 通过轻量 ID 墓碑保持内存取消的重复请求幂等；Application 在调用字符串方法前完成 reason 类型校验；同步一次性门闩将并发取消收敛到唯一终态提交和共享 result。
- 修改原因：关闭同步提交后的查询空窗，保证取消结果不夸大持久性，维持稳定应用错误边界，并避免 append-only Event Log 出现重复终态。
- 影响范围：Harness Agent Queue Contract、Agent、Application/CLI 和 Phase 3.2 文档；不改变 Transaction Journal、Execution Engine、FIFO 或 Phase 2.4 创建前取消策略。
- 验证或依据：Phase 3.2 PENDING_PERSIST 查询/取消、CLI、非法输入及并发取消唯一终态专项回归；typecheck、Lint、格式、Build 全部通过，全仓 487/487 测试通过。
- 现行规范：[Phase 3.2](phase-3/phase-3.2.md)、[Agent](../src/agent/README.md)、[Application](../src/application/README.md)。

### 2026-12-08 — Phase 3.2 队列查询与取消完成基线

- 主题 ID：`delivery.phase-3.2`
- 变更前：Phase 3.1 已提供可靠 Inbox/Follow-up，但没有组合 Scheduler、Inbox、Execution 的队列视图；Inbox 不能在消费前持久化取消，布尔 Execution cancel 也不能区分请求受理与最终终态。
- 变更后：在既有 Session FIFO、ExecutionEngine 与 Transaction Journal 上增加只读弱一致 Queue View、append-only Inbox `CANCELLED`、显式 Inbox/Execution 取消入口及 CLI。Cancel 与 Consume 在同一个 per-Session Lifecycle 临界区裁决；消费先赢时保持 Inbox `CONSUMED` 并转交关联 Execution，未决持久化结果不虚报成功。
- 修改原因：补齐队列可观测与安全取消，同时避免第二套 Scheduler、事务协议变化或“取消成功后仍创建 Execution”的 TOCTOU 竞态。
- 影响范围：Agent/Inbox、Harness Agent Contract、Application/CLI、Composition 与 Runtime Persistence；Execution Engine、Journal PREPARED/COMMITTED 和 Roll Forward 语义保持不变。
- 验证或依据：`tests/phase-3.2-queue-cancel.test.ts` 覆盖权威顺序、重复/运行/排队取消、Cancel/Consume 双向竞争、PREPARED 崩溃、Roll Forward、重启和跨 Session 隔离；typecheck、Lint、格式、Build 全部通过，全仓 484/484 测试通过。
- 现行规范：[Phase 3.2](phase-3/phase-3.2.md)、[Agent Inbox](../src/agent/inbox/README.md)、[Application](../src/application/README.md)、[Persistence](../src/runtime/persistence/README.md)。

### 2026-12-04 — Phase 3.1 Inbox / Follow-up 完成基线与 Session 生命周期边界

- 主题 ID：`delivery.phase-3.1`
- 变更前：项目级现行文档仍把持久化 Inbox / Follow-up 标为未实现；初版 Inbox 的 Projection 校验与写入、Session 删除没有共享完整异步临界区，存在提交/删除和 Lease 到期/Consume 两个可靠性竞态。
- 变更后：Phase 3.1 明确成为当前工作基线；Runtime 提供 per-Session Lifecycle Coordinator，Agent Inbox 的读取/校验/提交/入队和 Manager 删除共享同一排他边界。Follow-up 仍进入原 Session FIFO，Journal 仍是唯一事务提交依据。
- 修改原因：修复已接受 Follow-up 永久搁置与 `CONSUMED → CLAIMED` 不可重放日志，并使项目级状态与实际实现一致。
- 影响范围：Agent/Application/Composition/Execution/Harness/Persistence 的 Phase 3.1 公共行为、项目现行文档和故障注入测试；不实现 Phase 3.2 队列增强、Phase 3.3 Steer 或 Phase 3.4 Execution Recovery。
- 验证或依据：`tests/phase-3.1-inbox.test.ts` 覆盖两个确定性竞态及原有崩溃窗口；全仓验证结果记录于本次交付。
- 现行规范：[Phase 3.1](phase-3/phase-3.1.md)、[Agent Inbox](../src/agent/inbox/README.md)、[Persistence](../src/runtime/persistence/README.md)。

### 2026-12-01 — Phase 2.5.8 Context / Capabilities 派生投影

- 主题 ID：`architecture.context-projection.phase-2.5.8`
- 变更前：Phase 2.5.7 已可靠保存完整 ToolResult/Artifact，但模型请求仍使用单一字符串，权威消息恢复不带完整 data。
- 变更后：增加 MCP 无关的 Context Manager、Model Capabilities 与 Token Budget 契约；Loop 在每次请求前生成派生视图，文本/JSON 正常使用且去重，当前内置 Provider 对图片/音频明确降级，权威 Session/Message Projection 保留完整事实。
- 修改原因：落实设计决策 10，并保证大结果裁剪不改 Event/Artifact、文本模型不收到伪 Base64、成功 Execution 重启续聊不丢 ToolResult 事实。
- 影响范围：Harness Context/Model、Runtime Context/Model/Persistence、Execution Loop、Agent、Composition JSON 配置；不实现完整多模态 Provider、复杂压缩或 2.5.9 CLI 管理。
- 验证或依据：`tests/context-manager.test.ts` 及 Loop/Persistence/Provider 回归；[Phase 2.5 §9.3、§12.8](phase-2/phase-2.5.md)。
- 现行规范：[Context Contracts](../src/harness/contracts/context/README.md)、[Runtime Context](../src/runtime/context/README.md)。

### 2026-12-01 — Phase 2.5.7 完整 ToolResult 与 Artifact 可靠边界

- 主题 ID：`architecture.tool-result-artifact.phase-2.5.7`
- 变更前：通用 ToolResult 只有字符串；MCP 富内容无法保存，Session 结果与 Workspace settled 分别提交。
- 变更后：增加不含 MCP/Provider 实现细节的 ArtifactReference 与 ToolResultData；Runtime Artifact Store 原子发布内容寻址 Blob，Persistence 重启校验引用并只读识别孤儿；确认的写结果与 settled 固定在同一 Journal PREPARED 中。
- 修改原因：落实已确认设计决策 10，并满足重启恢复原始多类型结果、Hash 一致、失败不产生成功、Roll Forward 引用不被误删的验收点。
- 影响范围：Harness Artifact/Tool、Runtime Artifact/MCP/Tool/Persistence、Execution Loop 快照、Composition 与文档测试。2.5.8 Context Manager/Model Capabilities 未提前实现。
- 验证或依据：`tests/artifact-store.test.ts`；[Phase 2.5 §9.2、§12.7](phase-2/phase-2.5.md)。
- 模块记录：[Artifact](../src/runtime/artifact/changes.md)、[MCP](../src/runtime/mcp/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Tool](../src/runtime/tool/changes.md)。
- 现行规范：[架构设计](architecture.md)、[Phase 2.5](phase-2/phase-2.5.md)。

### 2026-12-01 — Phase 2.5.6 MCP 可靠调用与正式安全发布

- 主题 ID：`architecture.mcp-reliable-call.phase-2.5.6`
- 变更前：MCP 已有 SDK、Manager、Binding/Generation 与持久化 Registry，但 Workspace 写活动没有可恢复事务边界，Composition 不发布正式 Tool。
- 变更后：MCP Tool 复用通用审批、Workspace 锁和 ToolExecutor 控制；写调用在请求前提交 activity intent，确认结果 settled，不确定结果 UNSAFE 且绝不自动重发。冷启动 open intent 保持 UNSAFE，live activity 阻止人工恢复；有效 dataDir 下的默认 Composition 正式发布 MCP Tool。
- 修改原因：落实 Phase 2.5 已确认的外部副作用可靠执行与安全开放条件。
- 影响范围：Runtime MCP/Tool/Workspace/Persistence、Application recover、Composition 和跨模块测试；通用 Tool/Artifact/Context/Capabilities 契约仍不耦合 MCP，Artifact 留待 2.5.7。
- 验证或依据：`tests/mcp-call-safety.test.ts` 覆盖提交门、零重试、崩溃恢复和真实 stdio 端到端；SDK 兼容测试覆盖 `input_required` 禁止自动履行。
- 现行规范：[Phase 2.5](phase-2/phase-2.5.md)、[MCP 模块](../src/runtime/mcp/README.md)。

### 2026-11-20 — 调整首期实施范围：将工程骨架与 Agent 业务实现拆分

- 主题 ID：`delivery.phase-scope`
- 变更前：原项目文档将工程初始化、Session、Execution Engine、Basic Loop、ModelClient、OpenAI-compatible 适配器和 CLI 交互都列为当前「第一阶段」任务。
- 变更后：**Phase 0** 专注工程初始化、源码目录约定、质量工具与最小离线 smoke test；原最小可运行 Agent 闭环转为后续 **Phase 1**，其余能力继续顺延。
- 修改原因：原阶段任务过多，容易让 Coding Agent 在尚未建立工程骨架时同时设计并实现多个组件，违背当前「先确立整体架构，再逐步编码」的目标。
- 影响范围：README、Coding Agent 入口、架构目标树、工程规范、`phase-0.md`、`phase-1/phase-1.md`、`roadmap.md`、Cursor 规则和阶段验收。
- 依据：用户确认先完成工程目录和规范，不在当前阶段开展 Agent 业务实现。
- 现行规范：[Phase 0](phase-0.md)、[后续路线图](roadmap.md)、[架构设计](architecture.md)。

### 2026-11-20 — 增加设计与实现的变更追踪要求

- 主题 ID：`docs.change-tracking`
- 变更前：项目仅要求文档说明当前有效设计，且不采用时间线叙事。
- 变更后：**现行设计文档**继续描述最新有效方案；另设**独立变更记录**，保留每次实质性修改的日期、变更前后差异、修改原因与影响范围。多次修改使用同一主题 ID，持续追加形成时间线。
- 修改原因：便于人类开发者和 Coding Agent 理解每次调整的背景、约束和取舍，避免反复采纳已被否定的方案，也避免将历史叙事混入现行规范。
- 影响范围：`docs/conventions.md`、`docs/AGENT.md`、`AGENTS.md`、Cursor 规则及后续所有实质性设计/功能变更。
- 依据：用户新增明确文档维护要求。
- 现行规范：[文档规范](conventions.md)、[Coding Agent 工作说明](AGENT.md)。

### 2026-11-20 — 确认整体架构基线（此前讨论成果，首次纳入本变更记录）

- 主题 ID：`architecture.layers-and-composition`
- 变更前：最初使用 Application、Agent、Execution、Harness、Runtime 五个纵向职责层表示整体架构。
- 变更后：改为 **Application / Agent / Execution / Runtime 四个运行职责层 + 横向 Harness 支撑 + Composition / Bootstrap 统一装配**；Runtime 按能力域组织，优先支持单能力替换。
- 修改原因：职责架构不等于调用链；横向契约/治理不应被误解为每次执行的必经中间节点，并需要明确默认组件的装配入口。
- 影响范围：系统架构示意、各组件职责、目录规划和后续扩展方式。
- 依据：此前与用户讨论并确认的整体架构方案；这是已生效基线的追溯记录，不表示今天再次调整架构。
- 现行规范：[架构设计](architecture.md)。

### 2026-11-20 — 将文档结构调整为项目级与模块级两级维护

- 主题 ID：`docs.module-local-documentation`
- 变更前：项目主要依赖根目录 README 与 `docs/` 中的架构、规范和单一 `changes.md`；模块缺少就近背景说明和单独修改时间线。
- 变更后：每个一级职责模块使用本地 `README.md`（当前有效背景、职责、边界和实现状态）及 `changes.md`（该模块的独立修改时间线）。真正形成独立能力域的子模块随实际代码增加文档；项目级 `docs/changes.md` 保留全局与跨模块决策摘要。
- 修改原因：Coding Agent 应能快速获取**当前开发模块**所需的背景及历史，而不用阅读整仓库；同时避免不同模块的修改记录混在单一长日志中。
- 影响范围：项目文档规范、Coding Agent 阅读与维护顺序、Phase 0 工程骨架、六个一级职责模块的本地文档。
- 依据：用户新增的模块化文档与模块独立变更日志要求。
- 现行规范：[文档规范](conventions.md)、[架构与目录](architecture.md)、[Phase 0](phase-0.md)。

### 2026-11-20 — 固化开发协作与交付原则

- 主题 ID：`workflow.development-principles`
- 变更摘要：在 Coding Agent 工作说明中明确 Git 授权、提交规范、重大方案确认、单元测试和交付检查要求。
- 修改原因：让同一仓库的新会话也能读取用户确认的开发原则。
- 影响范围：项目级开发协作规范。
- 现行规范：[Coding Agent 工作说明](AGENT.md)。

### 2026-11-20 — 落地 Phase 0 工程工具链与最小离线验证

- 主题 ID：`engineering.phase-0-toolchain`
- 变更前：仓库已有架构、阶段规范及六个职责模块的本地文档，尚无 npm 工程、TypeScript 配置、可执行质量脚本或 smoke test；目录尚未初始化 Git。
- 变更后：采用 Node.js 26.x LTS、npm 单包、私有 ESM 工程；加入固定版本的 TypeScript、ESLint、typescript-eslint、Prettier 和 Node.js 类型依赖及锁文件。统一严格检查源码和测试，独立构建配置只输出源码到 `dist/`；配置类型检查、lint、格式检查/修复、构建和测试脚本。入口仅用于编译与导入检查，没有 Agent 业务导出。
- 修改原因：将已确认的工程骨架变为可安装和可执行的基础工具链；利用 Node.js 自带测试运行器与类型擦除减少额外依赖。TypeScript 采用 6.0.3，以满足 typescript-eslint 8.73.0 的支持范围，避免工具版本不兼容。
- 验证范围：smoke test 检查源码 ESM 导入和构建输出在 Node.js `--no-strip-types` 模式下加载；不调用外部服务、不读取模型密钥、不模拟 Agent 对话。实际验收结果见 [Phase 0](phase-0.md)。
- Git 配置：初始化 `main`，按用户指定绑定 `origin` 为 `git@github.com:header-files/Easy-Agent.git`；锁文件作为交付文件保留，本次未执行 commit 或 push。
- 授权边界：阶段文档将锁文件交付与 Git commit / push 区分，沿用既有的明确授权规则，避免将工程初始化误解为自动提交或推送。
- 影响范围：根目录工程配置、`src/index.ts`、`tests/smoke.test.ts`、README、工程规范、当前目录说明及阶段验收。整体架构、模块边界和后续阶段范围保持原有确认基线。
- 模块关联：六个模块仍只有文档，没有实质性设计或实现调整，因此不追加虚构模块历史；现行说明与原有日志分别见 [Application](../src/application/README.md) / [changes](../src/application/changes.md)、[Agent](../src/agent/README.md) / [changes](../src/agent/changes.md)、[Execution](../src/execution/README.md) / [changes](../src/execution/changes.md)、[Harness](../src/harness/README.md) / [changes](../src/harness/changes.md)、[Runtime](../src/runtime/README.md) / [changes](../src/runtime/changes.md)、[Composition](../src/composition/README.md) / [changes](../src/composition/changes.md)。
- 依据：[Node.js 官方发布计划](https://github.com/nodejs/Release#release-schedule)、本次用户授权的 Phase 0 范围及实际工程配置。
- 现行规范：[工程规范](conventions.md)、[实际目录与架构](architecture.md)、[Phase 0](phase-0.md)。

### 2026-11-21 — 在 Phase 1 业务前补充统一 Logging 基础设施

- 主题 ID：`infrastructure.logging`
- 变更前：Phase 0 已完成工程工具链与文档骨架，项目无统一日志门面；业务能力仍未实现。
- 变更后：当前只补充 `src/runtime/logging/`：以 Logger 门面隔离 Pino 10.4.0，提供结构化 JSON、默认 stderr、日志级别/LOG_LEVEL 配置、模块 child logger、结构化错误和敏感信息处理。后续模块统一依赖该门面，避免散落 console 调用或直接依赖日志后端。
- 修改原因：在 Phase 1 业务开发前统一运行日志入口和输出约定，减少后续业务重复接入，同时保留模块关联字段的扩展空间。
- 范围与取舍：不改变现有架构层级，不开启 ModelClient、Provider、Loop、Engine、Session、Tool 或 CLI。当前不实现文件轮转、远端日志服务、Session 事件或 trace 系统；child bindings 可携带后续关联字段，不提前定义追踪抽象。
- 影响范围：Runtime Logging 与公共导出、依赖与锁文件、离线测试、README/AGENTS/Cursor、现行架构和日志规范。Phase 0 原验收作为历史保留，当前 Logging 的最终验证以真实执行结果交付。
- 模块记录：[Runtime 变更](../src/runtime/changes.md)、[Logging 变更](../src/runtime/logging/changes.md)；具体接口、配置优先级和脱敏边界由 [Logging README](../src/runtime/logging/README.md) 维护。
- 实际验收：2026-11-21，Node.js `v26.8.2` / npm `11.19.1`；`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test` 全部通过。20 项离线测试通过、0 失败、0 跳过（日志行为 11 项、脱敏 7 项、源码/构建导入 2 项）；包含真实子进程 stderr/stdout 隔离及替代 Logger 契约验证，无需模型密钥或外部服务。
- 现行规范：[工程与统一日志规范](conventions.md)、[当前任务范围](AGENT.md)、[架构](architecture.md)。

### 2026-11-21 — 按用户授权进入 Phase 1.1 Model System

- 主题 ID：`delivery.phase-scope`
- 变更前：Phase 0 工程与统一 Logging 基础设施已完成；模型契约、Provider 和 CLI 等为后续业务计划。
- 变更后：用户明确授权单独实施 Phase 1.1 Model System；当前范围为 Harness Model Contracts、复用既有 Logger 的 Runtime OpenAI-compatible Chat Completions 及离线验证。Phase 0 保留工程基线与历史验收；不自动进入 Phase 1.2，也不实现 Session、Engine、Loop、Tool Runtime 或 CLI。
- 修改原因：将用户确认的模型系统 V1.1 技术方案变为可供后续 Loop 依赖的独立能力，避免一次扩展到完整 Agent 闭环。
- 影响范围：README、AGENTS/Cursor 入口、阶段文件、全局架构/工程规范、路线图，以及六个模块的真实阶段说明。Application、Agent、Execution、Composition 仅同步当前未实现状态，没有追加虚构实现日志。
- 依据：用户提供的《Phase 1.1 Model System 技术方案 V1.1》及明确执行要求。
- 现行规范：[Phase 1.1](phase-1/phase-1.1.md)、[架构](architecture.md)、[工程规范](conventions.md)、[路线图](roadmap.md)。

### 2026-11-21 — 确立模型公共契约与可复用并发实例

- 主题 ID：`model.contracts-and-concurrency`
- 变更前：Harness 尚无模型契约；Runtime 已有 Logging 基础设施，尚无公共模型接口实现或具体 Provider。
- 变更后：Harness 提供统一 ModelClient、消息、请求/响应、工具、事件及错误协议；Runtime 在既有 Logger 基线上实现 generate/stream、映射、工具增量组装、取消、超时及生命周期日志。生成参数统一由 parameters 承载，扩展参数保留原名并拒绝核心字段覆盖与等价参数冲突。单实例复用固定配置，各调用独立持有可变状态，通过隔离支持并发。
- 修改原因：使后续 Loop 依赖 Provider 无关契约，同时正确处理自然并发、请求取消和多个工具调用的增量状态，避免 Harness 成为必经转发层或引入全局串行锁。
- 实现取舍：采用 Node.js 内置 fetch，沿用既有 Pino Logging，不增加模型 SDK 运行时依赖。Provider 配置支持 Logger/fetch 注入与 maxTokensField，以支持离线测试和显式选择 token 限制字段；公共契约保持用户方案。模型能力只产生工具调用，不负责工具执行或参数 JSON 校验；日志仅记录白名单诊断元数据，拒绝消息、工具参数和凭据进入生命周期记录。
- 影响范围：公共入口、Harness Model Contracts、Runtime Model、离线契约/映射/流式/错误/并发测试和模块就近文档；整体架构层级保持原基线。
- 模块记录：[Harness](../src/harness/changes.md)、[Model Contracts](../src/harness/contracts/model/changes.md)、[Runtime](../src/runtime/changes.md)、[Runtime Model](../src/runtime/model/changes.md)。具体行为与验证由模块记录和阶段实际验收维护，不在此重复全文。
- 实际验收：2026-11-21，类型检查、lint、全仓格式检查、构建及全部离线测试通过；75 项通过、0 失败、0 跳过。命令、测试构成与真实 API 未验证的边界见 [Phase 1.1 实际验收](phase-1/phase-1.1.md#实际验收记录)。
- 现行规范：[Phase 1.1](phase-1/phase-1.1.md)、[模型公共契约](../src/harness/contracts/model/README.md)、[Runtime Model](../src/runtime/model/README.md)。

### 2026-11-22 — 将 Tool Runtime 确认为 Phase 1.2 并细化后续实施顺序

- 主题 ID：`delivery.phase-scope`
- 变更前：Phase 1.1 Model System 已完成；现行路线图将 Agent Loop 列为 Phase 1.2，Tool Runtime/工具执行仍在更后阶段，后续 Engine/Agent/Composition 的细分顺序尚未统一。
- 变更后：按用户当前任务书确定 **1.1 Model（已完成）→ 1.2 Tool（当前）→ 1.3 Loop → 1.4 Engine → 1.5 Agent Management → 1.6 Composition + CLI**。当前仅授权独立 Tool Runtime；不实现完整模型—工具—模型循环，也不自动接续 Phase 1.3。
- 修改原因：Agent Loop 需要真实、可替换且可验证的 ToolExecutor；先建立工具注册、校验、执行与结果能力，再实现循环策略，保持 Loop/Engine 以及能力实现的职责分离。
- 影响范围：当前阶段入口、Phase 1 索引、路线图、架构当前目录、工程规范、README 和未实现模块的阶段说明。新增 `docs/phase-1/phase-1.md` 仅作为用户要求维护的阶段顺序索引，不复制完整方案；Phase 1.1 的 76 项历史验收原样保留。
- 依据：用户于 2026-11-22 提供的《Phase 1.2 Tool Runtime 开发任务书》及明确实施要求；本次未改变整体架构层级。
- 现行规范：[Phase 1 索引](phase-1/phase-1.md)、[Phase 1.2](phase-1/phase-1.2.md)、[路线图](roadmap.md)、[架构](architecture.md)。

### 2026-11-22 — 建立工具公共契约、严格执行与轻量模型桥接

- 主题 ID：`tool.contracts-and-execution`
- 变更前：Model System 已能生成工具调用、传递工具结果，但模型模块不负责参数 Schema 校验或工具实际执行；尚无独立 Registry/Executor。
- 变更后：Harness 定义工具声明、Handler、Registry、Executor、结果与执行控制异常；Runtime 提供进程内 DefaultToolRegistry/DefaultToolExecutor、Ajv 8 的 draft-07 严格输入校验、稳定注册快照、并发隔离和两个轻量 Model Bridge。Schema 不补默认值、不转换类型、不删除字段，业务错误返回 ToolResult，取消/超时抛出 ToolExecutionError。
- 修改原因：复用已完成的 Model 和 Logging 基线，为下一阶段 Loop 提供可直接使用的工具执行机制，同时明确注册变化、取消和潜在副作用的边界。
- 设计取舍：声明防御性复制、执行时固定一次快照；协作式取消不承诺强制终止或副作用回滚，无自动重试、全局队列、资源锁或 Sandbox。模型桥接复用实际 ModelToolDefinition、ModelToolCall、ToolResultMessage，不修改 ModelClient 公共契约，不调用模型或执行循环。
- 影响范围：Harness Tool Contracts、Runtime Tool、公共导出、Schema 依赖、离线契约/注册/校验/执行/并发/桥接测试、统一日志和模块文档；其他业务模块仍未实现。
- 模块记录：[Harness](../src/harness/changes.md)、[Tool Contracts](../src/harness/contracts/tool/changes.md)、[Runtime](../src/runtime/changes.md)、[Runtime Tool](../src/runtime/tool/changes.md)。
- 实际验收：2026-11-22，类型检查、lint（0 警告）、全仓格式检查、构建及离线测试全部通过；109 项通过、0 失败、0 跳过（既有 76 项 + Tool 33 项）。Model 源码与公共契约未改的差异检查通过；命令、构成和验证边界见 [Phase 1.2 验收记录](phase-1/phase-1.2.md#实际验收记录)。
- 现行规范：[Tool Contracts](../src/harness/contracts/tool/README.md)、[Runtime Tool](../src/runtime/tool/README.md)、[工程规范](conventions.md)。

### 2026-11-22 — 确认 Phase 1.3 唯一 Agent Loop 设计基线

- 主题 ID：`delivery.phase-scope`
- 变更前：Phase 1.2 Tool Runtime 已完成；Agent Loop 尚无代码实现，架构和阶段索引保留下一阶段的建议定位，部分职责说明使用 Basic Loop 名称。
- 变更后：用户授权以 [Phase 1.3 Agent Loop 技术方案](phase-1/phase-1.3.md) 为唯一阶段依据：Harness 定义算法无关协议，Execution 实现 DefaultAgentLoop；统一异步事件流、默认模型流式调用、串行工具、消息回填和完整上下文。自定义实现不必使用模型或工具，不要求复用默认实现。
- 修改原因：先明确通用 Loop 与默认策略的边界，再形成已有 Model/Tool 能力上的完整循环；避免把旧草案或建议命名与本次已确认设计并列使用。
- 影响范围：阶段入口、架构、工程规范、README、阶段索引/路线图、Harness AgentLoop 与 Execution Loops 文档；Application、Agent、Composition 仅同步当前未实现状态，无虚构业务变更日志。
- 授权范围：只完成 Phase 1.3；Engine 仍属 Phase 1.4，Session 调度、SSE/Event Bus、工具并行、审批与持久化均未实现。Phase 1.1/1.2 历史验收分别保留，不以原 109 项测试代替当前验收。
- 模块记录：[Harness](../src/harness/changes.md)、[AgentLoop Contracts](../src/harness/contracts/agent-loop/changes.md)、[Execution](../src/execution/changes.md)、[Execution Loops](../src/execution/loops/changes.md)。
- 现行依据：[唯一阶段设计](phase-1/phase-1.3.md)、[架构](architecture.md)、[阶段索引](phase-1/phase-1.md)。

### 2026-11-22 — 分离通用 Loop 协议与默认循环策略

- 主题 ID：`execution.agent-loop-baseline`
- 变更前：已有 ModelClient、ToolRegistry/Executor 和桥接数据类型，但尚无串联策略或统一 Loop 输入/事件/结果；早期草案中的 BasicLoop、模式切换和次数限制并未形成已实现行为。
- 变更后：AgentLoopContext 将输入、历史、配置、控制与可选元数据分开；通用 model 配置可选，DefaultAgentLoop 才要求模型名。正常结果仅由最后的 loop_end 携带，默认返回权威文本及完整已确认历史；异常/取消通过迭代抛出。每个 run 的工作消息、模型事件与工具结果独立，同一 run 内多工具严格串行。
- 策略取舍：只使用 ModelClient.stream()；专属选项放在 Context 的 extensions.defaultAgentLoop，模型额外重试默认 2，只有未公开当前尝试的模型/展示事件且错误明确可重试时允许。正常往返不计重试，工具不重试；不设模型调用、工具调用或迭代总上限，不设默认全局超时。
- 资源与依赖：运行使用同步调用方取消状态的有效 signal，传递给两个依赖；提前结束迭代取消内部控制，尽力请求活动模型流关闭并接管迟到拒绝，不无限等待不合作的 finalizer，不修改调用方 signal。单次超时沿用既有 Model/Tool 支持的正整数范围，完整 data 作为不透明只读上下文保留；具体边界见模块说明。
- 兼容处理：已确认的空 assistant 文本可在历史中保留 null；仅传给 ModelClient 的独立请求副本将此空文本转换为空字符串，以兼容已有 Model 请求校验。内部历史、最终 updatedContext 和调用方输入保持原语义，不修改 Phase 1.1/1.2 公共契约。
- 修改原因：使自定义算法保持独立，默认策略可真实验证完整闭环，同时保证流式输出不重复、工具错误语义一致、取消/清理可靠且无隐藏次数上限。
- 影响范围：AgentLoop Contracts、DefaultAgentLoop、离线契约/循环/事件/重试/取消/清理/并发及真实 Adapter 兼容测试；模块细节见 [AgentLoop Contracts](../src/harness/contracts/agent-loop/README.md) 和 [Execution Loops](../src/execution/loops/README.md)。
- 实际验收：2026-11-22，typecheck、lint（0 警告）、全仓格式检查、build 和 test 全部通过；146 项通过、0 失败、0 跳过（既有 109 项 + Agent Loop 37 项）。包含暂停事件后的不合作 finalizer、验证失败清理、原错误保留与真实 Runtime 离线兼容回归；完整构成和能力边界见 [唯一阶段文档的实际验收记录](phase-1/phase-1.3.md#十一实际交付与验收记录)。

### 2026-11-22 — 流式工具片段的空白标识视为尚未提供

- 主题 ID：`runtime.model-system`
- 变更前：OpenAI-compatible 流式解析把工具片段中的 `null`、空字符串或空白 `id` / `function.name` 直接判为 `invalid_response`。
- 变更后：这些空白值不进入增量事件，也不覆盖同一 index 已确定的 id/name。真正冲突的非空值、结束时缺失字段和重复调用 ID 仍拒绝。
- 修改原因：真实兼容服务会在后续工具片段重复空标识，`qwen-max` 的流式工具调用因此无法进入 Agent Loop 的工具执行。
- 影响范围：Runtime Model 的流式组装；Harness 公共契约、非流式映射、Tool Runtime 和 Agent Loop 策略不变。
- 模块记录：[Runtime Model](../src/runtime/model/changes.md)、[Runtime](../src/runtime/changes.md)。
- 审查验证（2026-11-22）：修复后全仓 `npm test` 147 项通过；此前 Phase 1.3 的 146 项交付验收继续保留。
- 验证追记（2026-11-23）：补齐仓库单元测试与真实 Runtime + Loop 离线链路回归，五项工程检查全部成功；全仓 151 项通过、0 失败、0 跳过（既有 147 项 + 单元 3 项 + 集成 1 项）。具体边界、命令与结果见 [Model 修复验证时间线](../src/runtime/model/changes.md)，本轮不新增协议或生产功能。
- 现行规范：[Runtime Model](../src/runtime/model/README.md)、[Phase 1.1](phase-1/phase-1.1.md)。

### 2026-11-23 — 进入 Phase 1.4 并限定 Execution 的内存机制

- 主题 ID：`execution.engine-baseline`
- 变更前：Model、Tool 和 AgentLoop 已形成独立基线；Execution Engine 仍属后续机制，Session 和持久化未实现。
- 变更后：用户授权以 [Phase 1.4](phase-1/phase-1.4.md) 为唯一阶段依据，Harness 定义通用 Execution 协议，Execution 提供驱动任意 AgentLoop 的默认 Engine。execute 惰性且单次消费，启动前错误直接拒绝；启动后包装 Loop 事件，在确认合法结束及 EOF 后发布安全终态，并维护内存快照和取消控制。不修改 Model/Tool/AgentLoop 既有公共契约或默认循环策略。
- 取消与清理边界：接受取消请求不等于执行已终止；仅在公开 Loop 迭代器和 Engine 自身资源完成收尾后确定终态，不承诺强制结束任意更底层能力或回滚副作用。DefaultAgentLoop 既有 best-effort 清理保持原语义；不合作的 CustomLoop.return 不能被伪装为清理成功。
- 用户确认的快照取舍：Engine 自身状态及支持复制的数据图隔离保存，涵盖普通对象/数组、循环引用和受支持内建数据值；外部函数、闭包及带私有状态对象保留引用，其内部状态不属于隔离承诺。不冻结外部能力，也不收窄 Phase 1.3 的不透明数据类型；准确支持范围和默认实现选项由 [Engine README](../src/execution/engine/README.md) 维护。
- 阶段边界：ExecutionEvent 仅为内存实时通知。当前不读取或写入 Session Event Log JSONL，不创建 Transaction Journal、事件重放、恢复、Event Bus/SSE、Session 队列/调度或 Phase 1.5 占位能力。未来日志物理读写归 Runtime/Persistence，可靠提交与事务协议留待后续授权。
- 影响范围：新增 Harness Execution / Execution Engine 及其离线验证；同步项目入口、现行规范、阶段索引和模块说明。Phase 1.3 的设计与历史验收统一位于 [phase-1.3.md](phase-1/phase-1.3.md)，既有 146 项阶段验收和后续 Model 修复 147/151 项验证均保留。
- 模块记录：[Harness Execution](../src/harness/contracts/execution/changes.md)、[Harness](../src/harness/changes.md)、[Execution Engine](../src/execution/engine/changes.md)、[Execution](../src/execution/changes.md)。实际验收见 [Phase 1.4](phase-1/phase-1.4.md#103-实际验收记录)。
- 实际验收：2026-11-23，typecheck、lint、全仓格式检查、build 和 test 全部通过；187 项通过、0 失败、0 跳过（既有 151 项 + Execution 契约 5 项 + Engine 31 项）。包括无 return 钩子/继续 yield 时的真正 EOF、可移除 cancelWaiter、512 事件背压、取消与有界快照、opaque 能力引用及既有 DefaultAgentLoop 离线集成；Phase 1.1–1.3 生产源码和公共契约差异检查为空。原 146/147/151 项历史验证保留，完整命令及边界由阶段验收维护。

### 2026-11-24 — 进入 Phase 1.5 并解耦 Session 执行与事件观察

- 主题 ID：`agent.management-baseline`
- 变更前：Model、Tool、Loop 与 Engine 已完成，187 项历史验收保留；尚无进程内 Session 管理或多轮 FIFO 协调。
- 变更后：用户授权以 [Phase 1.5](phase-1/phase-1.5.md) 为唯一依据，严格按 A 契约 → B Manager → C 上下文/配置 → D 调度/取消/观察 → E 验收推进。当前实施 Harness Agent 管理契约与默认 Agent 实现，复用既有 Engine/Loop，不修改 Phase 1.1–1.4 公共协议或默认策略。
- 跨模块边界：submit 同步登记每 Session FIFO，Agent 内部唯一主动消费惰性 Engine 流；同 Session 串行、不同 Session 可并发。任务实际启动时读取最新上下文，仅 COMPLETED 且 updatedContext 存在时整体提交；先确认 Engine 收尾、提交上下文，再结算 result，之后放行下一项。
- 观察与取消：SessionExecution.events 是有界单消费者观察流，提前退出或溢出不取消/阻塞 Execution，result 独立结算；溢出明确使观察流失败。排队取消不启动 Engine、不伪造事件；运行取消使用独立 signal 并等待协作收尾，不将队列状态添加到 Engine ExecutionStatus。
- 范围与取舍：仅实现内存 Session/上下文及必要 FIFO，不接入 Session Event Log JSONL、Transaction Journal、Write Coordinator、恢复、持久化 Inbox、Runtime Event/SSE、Steer/Follow-up、审批或 Phase 1.6 装配/CLI。未来持久化职责仍归 Runtime/Persistence。
- 影响范围：阶段入口、架构/工程规范、阶段索引和路线图；Application/Composition 仅修正阶段提示，Execution 父文档说明原始消费与 Agent 观察的区别，没有新增底层能力或虚构模块日志。1.3/1.4 技术设计及 146/147/151/187 项历史验证保留。
- 模块记录：[Agent Contracts](../src/harness/contracts/agent/changes.md)、[Harness](../src/harness/changes.md)、[Agent](../src/agent/changes.md)。本阶段实际验收见 [Phase 1.5](phase-1/phase-1.5.md#13-实际交付与验收记录)，187 项仍保留为此前基线。
- 内部兼容修复：真实 Agent/Engine 整链路的 typed array、DataView、Buffer 回归发现，实例覆盖的原生槽属性 getter 可能被快照读取触发；Agent 与 Engine 私有 helper 改用内建原型 getter，四个 shadow getter 保持 0 调用，不改变旧公共契约。记录见 [Engine 2026-11-24 时间线](../src/execution/engine/changes.md) 与 [Agent 时间线](../src/agent/changes.md)。
- 实际验收：2026-11-24，`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test` 均退出码 0；216 项通过、0 失败、0 跳过（既有 187 项 + 新增 29 项：契约 6、Manager 4、真实 Engine 集成 5、错误流边界 4、取消/观察流 9、原生 view 快照 1）。旧 Phase 1.1–1.4 公共契约差异检查为空；保留 146/147/151/187 历史记录，完成后未进入 Phase 1.6。

### 2026-11-24 — 进入 Phase 1.6 并统一应用交互与装配边界

- 主题 ID：`application.composition-cli-baseline`
- 变更前：Model、Tool、Loop、Engine 与内存 Agent Management 已完成，216 项历史验收保留；调用方分别构造依赖，尚无共享应用操作门面、默认 Bootstrap 或本地 CLI。
- 变更后：用户授权以 [Phase 1.6](phase-1/phase-1.6.md) 为唯一阶段依据，按 A 应用服务 → B 配置/装配 → C CLI → D 端到端 → E 验收实施。Application Service 统一委托 Agent 公共能力；Composition 集中配置解析、依赖选择及资源生命周期；CLI 本地通过 Service 交互，未来 HTTP 可复用同一应用实例，不强制 CLI 经 HTTP。
- 修改原因：将已有可替换组件组合成可运行产品，同时避免终端/未来 HTTP 各自复制 Session 调度、上下文、Loop 或工具执行。
- 跨模块决定：配置优先级为 CLI 显式选项 > 环境变量 > 显式配置文件 > 默认值，配置在初始化边界集中解析；Provider 连接信息不进入 Loop 普通上下文。复用 Phase 1.1～1.5 公共契约、串行工具策略与独立 events/result，不增加总调用上限、第二套 FIFO 或事件缓存。
- 生命周期边界：Bootstrap 先取消并等待既有任务协作收尾，再按依赖逆序释放自有资源；初始化中途失败回滚。外部注入共享组件的资源归调用方，dispose 幂等，不把观察结束或取消已受理冒充执行结束。
- 范围限制：本阶段不实现 HTTP Server、Session Event Log、事务、持久化 Inbox、恢复、远程 CLI、正式 SDK、复杂 DI/插件管理或工具并行。旧阶段技术设计与 146/147/151/187/216 项历史验收保留；阶段启动指令中误写的 `phase-1.6-composition-cli.md` 按用户指定统一为 `phase-1/phase-1.6.md`。
- 影响与模块记录：[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Composition](../src/composition/changes.md)；同步项目入口、架构/工程规范、阶段索引及路线图。Harness/Agent/Execution/Runtime 父说明只同步当前装配关系，没有为未改变的实现追加虚构历史。
- 实际验收：2026-11-24，`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test` 全部退出码 0。254 项通过、0 失败、0 跳过（既有 216 项 + 新增 38：Service 7、配置 3、Bootstrap 6、CLI 12、端到端 9、编译后 CLI smoke 1）。`npm run chat -- --help` 与构建 bin 的帮助/版本/无副作用导入也已通过；未执行 npm link 或真实 Provider/API 烟测。完整 AC-01～18 证据见 [阶段验收](phase-1/phase-1.6.md#17-实际交付与验收记录)。
- 兼容与停止点：旧 Harness/Agent/Execution/Runtime 下所有 TypeScript 公共契约与既有实现差异为空，没有重大接口冲突。CLI 按 §6.5 单轮等待，排队的 /exit 在该轮收尾后处理，Ctrl+C 即时请求取消；统一日志配置新增 logging.level，安全启动错误用固定分类和阶段追溯。Phase 1.6 完成后停止，未进入 HTTP/Persistence。
- 现行依据：[Phase 1.6](phase-1/phase-1.6.md)、[架构](architecture.md)、[工程规范](conventions.md)。

### 2026-11-24 — 工具调用中的 null 占位视为尚未提供

- 主题 ID：`runtime.model-system`
- 变更前：兼容适配器遇到 `tool_calls: null`、空白 `type`、`function: null` 或 `arguments: null` 即返回 `invalid_response`。
- 变更后：这些值只表示当前片段没有对应字段。结束时缺少有效 id、name 或 arguments 字符串，以及非数组工具列表和对象形式参数，仍然拒绝。
- 修改原因：通义兼容流用 `null` 占位，真实 `qwen-max` 在调用 Phase 1.6 的 `add` 工具前解析失败。
- 影响范围：Runtime Model 的流式与非流式映射；Harness 公共契约和 Loop 策略不变。
- 模块记录：[Runtime Model](../src/runtime/model/changes.md)、[Runtime](../src/runtime/changes.md)。
- 现行规范：[Runtime Model](../src/runtime/model/README.md)、[Phase 1.1](phase-1/phase-1.1.md)。

### 2026-11-24 — Phase 1 MVP 里程碑收尾并定版 v0.1.0

- 主题 ID：`delivery.phase-1-mvp`
- 变更前：Phase 1.1～1.6 已全部实现并通过各子阶段验收，但包版本仍为 `0.0.0`，项目首页、路线图和 Phase 1 索引仍停留在 Phase 1.6 开发态，缺少 `v0.1.0` Release Notes。
- 变更后：正式将 Phase 1（Phase 1.1～1.6）MVP 里程碑定版为 `v0.1.0`；将 `package.json`、`package-lock.json` 与编译后 CLI `--version` 烟测同步为 `0.1.0`；新增 [v0.1.0 Release Notes](releases/v0.1.0.md)，并更新 `README.md`、`docs/roadmap.md`、`docs/phase-1/phase-1.md` 明确已完成能力与 Phase 2+ 未实现边界。同步修正 `src/composition/changes.md` 过时占位语句并补记 `src/runtime/model/changes.md` 2026-11-24 验证结果。
- 修改原因：Phase 1 全部子阶段与真实模型兼容修复已就绪，需要形成版本一致、文档准确且可追溯的首个 MVP 里程碑基线，为后续打 `v0.1.0` Git Tag 与发布 GitHub Release 做准备。
- 影响范围：版本元数据、里程碑发布说明、项目级文档与 CLI 版本 smoke test；不改动既有架构、公共契约或业务行为，不启动 Phase 2 开发。
- 实际验证：2026-11-24，`npm run typecheck`、`npm run lint`（0 警告）、`npm run format:check`、`npm run build`、`npm test` 全部退出码 0，**256 项离线测试通过、0 失败、0 跳过**（Phase 1.6 254 项 + Model `null` 占位回归 2 项）；源码及构建后 CLI `--help` / `--version`（`easy-agent 0.1.0`）验证通过。
- 现行规范：[README](../README.md)、[Phase 1 索引与总验收](phase-1/phase-1.md)、[v0.1.0 Release Notes](releases/v0.1.0.md)、[路线图](roadmap.md)。

### 2026-11-24 — Phase 2.1：从单模型装配迁移到多模型 Registry/Router

- 主题 ID：`runtime.multi-model-routing`
- 变更前：Composition 使用 Phase 1 单 `model` 配置与单 Provider Bootstrap；Session/CLI 不能在已注册模型间切换；仅有 OpenAI-compatible Adapter。
- 变更后：统一 `providers` / `models` / `defaultModel` 配置；静态 `Provider Type → Factory` 创建独立 Provider 实例；新增 Model Registry、Model Router、OpenAI Responses Provider；Application/Session 在提交时按 Execution > Session > Application 固化模型；CLI 增加 `/model`。删除旧单模型配置与 `--base-url` / `EASY_AGENT_MODEL` 入口，不保留兼容层。
- 修改原因：用户授权 Phase 2.1，要求显式多模型管理、按类型装配 Provider，并接入 Responses 协议，同时保持既有 Loop/Engine/FIFO 语义。
- 影响范围：Runtime Model、Composition、Harness Model Catalog、Agent Session 模型字段、Application Service、CLI、示例配置与离线测试；不进入 Phase 2.2。
- 模块记录：[Runtime Model](../src/runtime/model/changes.md)、[Composition](../src/composition/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Agent](../src/agent/changes.md)、[Model Contracts](../src/harness/contracts/model/changes.md)、[Agent Contracts](../src/harness/contracts/agent/changes.md)。
- 实际验证：2026-11-24，`npm run typecheck` / `lint` / `format:check` / `build` / `test` 全部通过，**266** 项离线测试通过；真实远程 API 待手动验证。
- 现行规范：[Phase 2.1](phase-2/phase-2.1.md)、[Runtime Model](../src/runtime/model/README.md)、[Composition](../src/composition/README.md)、[路线图](roadmap.md)。

### 2026-11-24 — 增加 OpenAI / Qwen / DeepSeek OpenAI-compatible 厂商预设

- 主题 ID：`runtime.vendor-compatible-presets`
- 变更前：多模型装配只有通用 Compatible 与 Responses 两类 type。
- 变更后：新增 `openai` / `qwen` / `deepseek` Provider Type，默认分别对接官方 Chat Completions 兼容端点；仍由 type→factory 选择实现，Provider ID 保持自由命名。
- 修改原因：用户要求查询三家官方文档并落地 OpenAI-compatible Providers。
- 影响范围：Composition 配置/Bootstrap、Runtime presets、示例配置与离线测试。
- 模块记录：[Composition](../src/composition/changes.md)、[Runtime Model](../src/runtime/model/changes.md)。
- 现行规范：[Composition README](../src/composition/README.md)、[Runtime Model README](../src/runtime/model/README.md)。

### 2026-11-24 — Provider 配置收敛为协议 type + 用户 baseURL

- 主题 ID：`runtime.protocol-only-providers`
- 变更前：短暂引入过 `openai` / `qwen` / `deepseek` 厂商预设 type 与默认端点。
- 变更后：仅 `openai-compatible` / `openai-responses`；配置与 Adapter 均要求显式 `baseURL`，不再在代码中预设厂商地址。
- 修改原因：用户反馈厂商预设 type/默认 URL 逻辑混乱。
- 影响范围：Composition、Runtime Model Adapters、示例配置、阶段文档示例。
- 模块记录：[Composition](../src/composition/changes.md)、[Runtime Model](../src/runtime/model/changes.md)。

### 2026-11-24 — 删除 .env.example 并同步规范文档

- 主题 ID：`docs.remove-env-example`
- 变更前：仓库保留 `.env.example`，README / Composition / 阶段文档将其当作环境变量清单。
- 变更后：删除该文件；现行文档改为只说明 JSON 示例、`${ENV}` 与进程环境变量；明确不提供也不自动加载 `.env` 模板。
- 修改原因：运行时从不读取该文件，用户要求删除后补齐文档一致。
- 影响范围：根 README、Composition / CLI 说明、`docs/conventions.md`、`docs/phase-0.md`、`docs/phase-2/phase-2.1.md`。
- 模块记录：[Composition](../src/composition/changes.md)。

### 2026-11-25 — Phase 2.2 内置工具 / Workspace / 审批

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：仅有 demo `add` 与 DefaultToolExecutor；无 Workspace 锁、审批门控或 FileSystem/Terminal 内置工具。
- 变更后：Runtime 新增 WorkspaceManager/AccessCoordinator/PathResolver、ApprovalService、GuardedToolExecutor（审批与 toolTimeout 分离）、FileSystem/Terminal 内置工具；Application/CLI 提供 Workspace 与审批闭环；Composition 装配默认 Workspace 与工具链。不改 Loop/Engine/FIFO 公共语义，不加 `WAITING_APPROVAL` 状态，不实现 Docker/OS 沙箱或 Tool Permission ACL。
- 修改原因：用户授权 Phase 2.2，要求本地受控读写与终端执行能力。
- 影响范围：Runtime workspace/approval/tool、Harness Tool 执行选项最小扩展、Agent Session `workspaceId`、Application/CLI、Composition；完成后停止，不进入 Phase 2.3。
- 模块记录：[Runtime Workspace](../src/runtime/workspace/changes.md)、[Runtime Approval](../src/runtime/approval/changes.md)、[Runtime Tool](../src/runtime/tool/changes.md)、[Composition](../src/composition/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Agent](../src/agent/changes.md)。
- 实际验证：2026-11-25，本机 darwin 上 `npm run typecheck` / `lint` / `format:check` / `test` 全部通过，**280/280** 离线测试通过；Windows/Linux 原生环境标为未验证（见 [Phase 2.2 §14](phase-2/phase-2.2.md)）。
- 现行规范：[Phase 2.2](phase-2/phase-2.2.md)、[路线图](roadmap.md)。

### 2026-11-25 — Phase 2.2 锁/审批/路径竞态修补

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：超时可提前放锁；Terminal 未等待终止；无审批订阅者可能挂起；`write_file` 存在覆盖竞态；CLI 缺少 Workspace/工具选择与充分审批展示。
- 变更后：锁持有至 Handler 结束或宽限+UNSAFE；Terminal 等待清理；无订阅者立即 unavailable；FS `O_EXCL`/`O_NOFOLLOW`；CLI `register/create/use/tools` 与增强审批展示。设计例外写入 [Phase 2.2 §14](phase-2/phase-2.2.md)。
- 修改原因：验收复现的并发与故障关闭缺口。
- 模块记录：[Tool](../src/runtime/tool/changes.md)、[Approval](../src/runtime/approval/changes.md)、[CLI](../src/application/cli/changes.md)。
- 验证：全仓 **283/283** 通过（含 `workspace-lock-hold`）。

### 2026-11-25 — Phase 2.2 二次验收：原子写 / 深冻结 / 展示

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：覆盖可能 `O_TRUNC` 毁原文件；审批参数仅浅冻结；无 `O_NOFOLLOW` 静默降级；审批 UI 截断可批准内容并可能打印敏感正文；`format:check` 与 §14 测试计数不一致。
- 变更后：临时文件 + `rename` 覆盖；`structuredClone`+深冻结；路径逐组件校验失败关闭；CLI 全文 command/path 与敏感键脱敏；文档计数与已知残留 TOCTOU/Windows 未原生验对齐。
- 修改原因：二次复查仍阻塞「完全验收」的正确性与安全缺口。
- 模块记录：[Tool](../src/runtime/tool/changes.md)、[Approval](../src/runtime/approval/changes.md)、[CLI](../src/application/cli/changes.md)、[Application](../src/application/changes.md)。
- 验证：见 [Phase 2.2 §14](phase-2/phase-2.2.md)。

### 2026-11-25 — Phase 2.2 三次修补：list 越界与 command 脱敏

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：`list_directory` 打开句柄后仍按路径 `readdir`，可被换成区外符号链接并返回区外条目；审批完整打印 `terminal.command`。
- 变更后：枚举前后/子项前后做目录 inode 身份校验失败关闭；CLI 对 command 启发式脱敏并保留 `argsHash` 权威绑定。
- 修改原因：三次复查可复现越界；明确「可审阅命令 vs 敏感信息」取舍。
- 模块记录：[Tool](../src/runtime/tool/changes.md)、[CLI](../src/application/cli/changes.md)。
- 验证：见 [Phase 2.2 §14](phase-2/phase-2.2.md)。

### 2026-11-25 — 审批 Authorization 脱敏收窄

- 主题 ID：`application.local-cli`
- 变更前：过宽的 Authorization 正则可隐藏 `&& rm ...` 等后续命令。
- 变更后：仅脱敏单个凭证 token；后续 Shell 语法必须仍可见。
- 模块记录：[CLI](../src/application/cli/changes.md)。

### 2026-11-25 — 脱敏元字符截断与 Terminal 进程组等待

- 主题 ID：`runtime.workspace-tools-approval`
- 变更前：`\S+` 仍吞无空格 `&&`/`;`/`|`；Shell exit 即成功，后台任务可在放锁后写文件。
- 变更后：凭证字符类避开 Shell 元字符；POSIX Terminal 在返回前等待进程组空闲（超时则杀组 / UNSAFE）。
- 模块记录：[CLI](../src/application/cli/changes.md)、[Tool](../src/runtime/tool/changes.md)。

### 2026-11-25 — 移除默认演示工具 add

- 主题 ID：`composition.workspace-tools-bootstrap`
- 变更前：Bootstrap 默认注册纯计算 `add`。
- 变更后：删除演示工具；默认仅内置 FileSystem/Terminal。
- 模块记录：[Composition](../src/composition/changes.md)。

### 2026-11-26 — Phase 2.4 Persistence / Event Log / 冷启动重建落地

- 主题 ID：`delivery.phase-2.4`
- 变更前：Session/Execution/Workspace 状态仅进程内；无 Journal 与 Event Replay。
- 变更后：按十项设计决策实现 Runtime Persistence、Session/Tool/Workspace 严格提交门槛、冷启动 Projection 恢复与中断识别；Phase 2.3 HTTP/SSE 仍暂缓；不实现自动 Loop 恢复。
- 修改原因：用户授权 Phase 2.4 开发与验收。
- 影响范围：runtime/persistence、agent、application、composition、execution/loops、tool、workspace；配置 `persistence.dataDir`；测试与模块文档。
- 验证：`node --test tests/persistence-journal.test.ts tests/phase-2.4-persistence.test.ts` 与全仓回归（darwin）；Windows/Linux 未在本机验证。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Agent](../src/agent/changes.md)、[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)、[Loop](../src/execution/loops/changes.md)、[Tool](../src/runtime/tool/changes.md)、[Workspace](../src/runtime/workspace/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：锁序、幽灵取消、全局冻结、回滚与权限

- 主题 ID：`delivery.phase-2.4`
- 变更前：createSession 锁外校验 Workspace；PENDING_PERSIST 取消可留下无终态创建事实；Journal 故障仅冻 scope；Registry 失败后内存仍可见；dataDir 755/644；部分 README 过时。
- 变更后：锁内重检 Workspace；取消与 persistThenQueue 协调（未落盘则跳过创建，已落盘则写 cancel 终态）；Journal 故障全局冻结；登记失败回滚内存；`0700`/`0600`；Persistence/Composition 现行说明对齐。
- 修改原因：用户稳定复现五项未覆盖场景并要求文档同步。
- 影响范围：application、agent、runtime/persistence、composition 文档与测试。
- 验证：全仓 `npm test` **311/311**；`tsc` / `lint` / `format` 通过（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Agent](../src/agent/changes.md)、[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：删除事实、忙碌门槛、durableCommitted、完整恢复

- 主题 ID：`delivery.phase-2.4`
- 变更前：Session 删除不落盘；PENDING_PERSIST 可被空闲删除；COMMITTED 后刷新失败误回滚；创建已提交+取消无终态；session/created 不保存初始上下文/参数/extensions；architecture/conventions/Application 示例过时。
- 变更后：`session/deleted`；PENDING_PERSIST 忙碌；`durableCommitted` 区分提交后失败；取消/失败写终态；创建载荷与 restore 补全；文档阶段表述对齐 Phase 2.4。
- 修改原因：用户再次稳定复现五项场景。
- 影响范围：persistence、agent、application、composition bootstrap、docs。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Agent](../src/agent/changes.md)、[Application](../src/application/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：路径逃逸、权威 context、uncertain、settling

- 主题 ID：`delivery.phase-2.4`
- 变更前：Session ID 可写出 dataDir；updatedContext 替换重启失效；COMMIT_UNCERTAIN 被当确定失败回滚；终态落盘窗口可删 Session；文档仍称无 Event Log。
- 变更后：安全 Session 存储键；completed 权威 context 替换；uncertain 不 revive/不回滚；`durableSettling`；Application/conventions 对齐。
- 修改原因：用户稳定复现四项高优先级场景与文档过时。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Agent](../src/agent/changes.md)、[Application](../src/application/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：Projection 串行、Session 续聊、审批门槛

- 主题 ID：`delivery.phase-2.4`
- 变更前：并发刷新可覆盖旧 Projection；CLI 无法切回恢复 Session；无 Execution 查询；审批拒绝 resolved 持久化失败被吞。
- 变更后：Projection 刷新串行；`listSessionExecutions`/`getExecution`；CLI `/sessions`/`/session`/`/executions` 与启动续聊；审批 resolved 失败 fail-closed。
- 修改原因：用户按影响排序指出三项差距（对照 §11 与严格提交门槛）。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Tool](../src/runtime/tool/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：悬空 Workspace 引用与 PREPARED 事务绑定

- 主题 ID：`delivery.phase-2.4`
- 变更前：Session 引用缺失 Workspace 仍可写启动；PREPARED 不校验 Operation.record.transactionId。
- 变更后：冷启动 `assertProjectionReferences` + bind 失败拒启；`validatePrepared` 强制事务 ID（及 sessionId）一致。
- 修改原因：用户复现两处恢复完整性漏洞。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Composition](../src/composition/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：live Terminal 恢复边界与 Journal COMMITTED 校验

- 主题 ID：`delivery.phase-2.4`
- 变更前：`recoverWorkspace` 可覆盖仍在运行的 Terminal intent；`indexJournal` 不校验 COMMITTED 相对 PREPARED 的顺序与重复/冲突标记。
- 变更后：Coordinator live Terminal 登记 + recover 拒绝；Journal 顺序/重复 COMMITTED fail-closed。
- 修改原因：用户复现两处（高/中）仍可写启动或掩盖未确认清理进程。
- 验证：全仓回归（darwin）。
- 模块记录：[Workspace](../src/runtime/workspace/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Application](../src/application/changes.md)、[Tool](../src/runtime/tool/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：活跃 Execution 误中断与 Context data 丢失

- 主题 ID：`delivery.phase-2.4`
- 变更前：每次 Projection 刷新把 CREATED/STARTED 标 INTERRUPTED；Session 恢复只拼 messages。
- 变更后：中断仅冷启动 `interruptUnfinished`；Projection/restore 保留 `context.data`。
- 修改原因：用户复现运行期历史查询失真与自定义 Loop 依赖的 data 丢失。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Agent](../src/agent/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-26 — Phase 2.4 复查修复：冷启动中断经 refresh 保留与 JSON 安全载荷

- 主题 ID：`delivery.phase-2.4`
- 变更前：Bootstrap 登记 Workspace 触发的 refresh 冲掉冷启动 INTERRUPTED；Date/Map 经 stableStringify 静默成 `{}`。
- 变更后：先 flush `interrupted_detected` + refresh 重放 coldInterruptPending；不可 JSON 无损值拒绝提交。
- 修改原因：用户复现启动后历史查询为 CREATED，以及报告成功却丢失非 JSON data。
- 验证：全仓回归（darwin）。
- 模块记录：[Persistence](../src/runtime/persistence/changes.md)、[Composition](../src/composition/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)。

### 2026-11-30 — Phase 2.1～2.4 实现复查修复

- 主题 ID：`delivery.phase-2.4.review`
- 变更前：并发 Loop 可能串写持久化归属；Projection refresh 可与在途 Journal 提交竞争；Workspace durable commit 后内存状态可能滞后；未完成 Responses 可能触发工具；部分工具前置失败缺少 result；相对 Workspace 路径无法稳定重启；CLI 粘贴超时会吞下一行。
- 变更后：执行元数据局部化；Commit/Replay 读写协调；durable commit 后同步 Workspace 内存；仅完整 Responses 分派工具；`tool/call` 后普通失败统一落 `tool/result`；Workspace 使用物理路径身份；CLI 保留唯一在途读取。
- 修改原因：对 Phase 2.1～2.4 已实现代码进行并发、故障边界和重启一致性审查，修复可确定复现的问题，不扩展阶段范围。
- 验证：新增七组回归并执行类型检查、Lint、格式、构建与全仓测试，最终结果见本次任务交付。
- 模块记录：[Execution Loop](../src/execution/loops/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)、[Model](../src/runtime/model/changes.md)、[Tool](../src/runtime/tool/changes.md)、[CLI](../src/application/cli/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)；Phase 2.3 与后续能力仍保持暂缓/未实现状态。

### 2026-11-30 — Phase 2.4 补充复查：关闭排空与缺失 Workspace 冷启动

- 主题 ID：`delivery.phase-2.4.review-followup`
- 变更前：Application 关闭只等待 Execution，普通异步变更和 Persistence I/O 可越过写锁释放；公开 Coordinator 可绕过 Commit/Replay Gate；配置中的已登记 Workspace 目录丢失会阻断启动。
- 变更后：关闭前受理的应用操作与 Runtime I/O 全部排空后再释放资源/锁；Coordinator 对外只读；缺失 Workspace 保留持久化登记和历史，不创建替代目录。
- 修改原因：补齐单写 Runtime 的关闭边界，并落实 Phase 2.4 对丢失 Workspace 的既定恢复语义。
- 验证：新增 Application 生命周期、Runtime dispose/锁与缺失 Workspace 重启回归；最终全仓结果见本次任务交付。
- 模块记录：[Composition](../src/composition/changes.md)、[Persistence](../src/runtime/persistence/changes.md)。
- 现行规范：[phase-2.4.md](phase-2/phase-2.4.md)；未扩展 Phase 2.3 或后续阶段范围。

### 2026-11-30 — Phase 2.5.1 MCP SDK、Transport 与协议兼容基础

- 主题 ID：`delivery.phase-2.5.1`
- 变更前：Runtime/Composition 没有 MCP SDK、Transport 或配置模型。
- 变更后：精确集成官方 MCP Client SDK v2.4.0；新增 stdio / Streamable HTTP、Legacy / Auto / Modern、安全凭据引用、最小 Client Capabilities、禁用 `input_required` 自动完成、连接清理和错误归一。Composition 只解析 JSON 初始配置，尚不在 Bootstrap 连接或发布工具。
- 修改原因：按已确认 Phase 2.5 十三项决策先建立 SDK 隔离边界，避免在 Client Manager、Registry 和持久化安全机制完成前开放 MCP Tool 执行。
- 影响范围：Runtime MCP、Composition 配置、公共导出、依赖和协议 Fixture；Phase 2.3 继续暂缓，未实现自动重连、ToolRegistry 集成、热插拔、MCP Registry、Artifact、Context 或 CLI 管理。
- 模块记录：[MCP](../src/runtime/mcp/changes.md)、[Runtime](../src/runtime/changes.md)、[Composition](../src/composition/changes.md)。
- 现行规范：[phase-2.5.md](phase-2/phase-2.5.md)。

### 2026-11-30 — Phase 2.5.2 增加 MCP Client Manager 与原子工具目录

- 主题 ID：`runtime.mcp.client-manager.phase-2.5.2`
- 变更前：MCP 只具备 SDK、Transport、协议策略和单连接生命周期，尚无 Server 级运行状态或工具目录。
- 变更后：Runtime 提供共享 Client Manager，多 Server 独立连接/故障状态、受限并发、有限退避重连、完整分页发现和不可变原子目录；断连立即撤下可用工具，重连只重新发现，不重放调用。
- 修改原因：完成 Phase 2.5.2，并为后续 Tool Adapter 与 Execution Binding 提供稳定但不耦合 MCP SDK 的输入。
- 影响范围：Runtime MCP、根既有 MCP 导出、架构说明和测试；公共 ToolSpec/ToolHandler 契约未变，Composition/Application/CLI 未开放 MCP 执行。
- 验证或依据：[Phase 2.5 §6、§12.2](phase-2/phase-2.5.md)、[MCP 变更记录](../src/runtime/mcp/changes.md)。
- 现行规范：[架构设计](architecture.md)、[MCP Runtime](../src/runtime/mcp/README.md)。

### 2026-11-30 — Phase 2.5.3 MCP Tool Adapter 接入通用执行链

- 主题 ID：`runtime.mcp.tool-adapter.phase-2.5.3`
- 变更前：MCP 目录不能形成 Provider 可调用的通用 ToolSpec，也没有 `tools/call` 执行路径。
- 变更后：增加稳定 `mcp__serverId__toolName` 映射、特殊名摘要/冲突检测、原始名身份、Schema/审批预检和 SDK 无关 Tool Call/Result 边界；一次性发布后的 MCP Tool 复用现有 ToolRegistry、GuardedToolExecutor、Approval、Session Selection 和 DefaultAgentLoop。
- 修改原因：完成 Phase 2.5.3，同时避免 MCP 类型侵入 Harness 或增加专用 Agent Loop 分支。
- 影响范围：Runtime MCP、根公共 MCP 导出、架构说明和测试；通用 ToolSpec/ToolHandler/ToolResult 公共契约不变，Composition/Application/CLI 正式入口继续关闭，2.5.4 Generation/Lease 未提前实现。
- 验证或依据：[Phase 2.5 §7、§8、§12.3](phase-2/phase-2.5.md)、[MCP 变更记录](../src/runtime/mcp/changes.md)。
- 现行规范：[架构设计](architecture.md)、[MCP Runtime](../src/runtime/mcp/README.md)。

### 2026-12-01 — Phase 2.5.4 Execution Tool Binding 与 Server Generation

- 主题 ID：`runtime.mcp.generation.phase-2.5.4`
- 变更前：MCP Tool 只能从一次性目录发布，Execution 的模型声明与调用 Handler/连接可能随实时 Registry 漂移。
- 变更后：增加 MCP 无关的 ToolCatalog/BindingLease/Executor bind；DefaultAgentLoop 在实际启动、首次模型请求前固定 Spec、Handler 与 Generation Lease。Manager/Adapter 原子发布 generation/tool revision，disable/update/remove 将旧代置为 DRAINING，引用归零后关闭。
- 修改原因：落实已确认的 Execution Binding 时点与 2.5.4 动态代次隔离，保证旧执行可排空、新执行不获取已撤下工具。
- 公共契约调整：ToolRegistry/ToolExecutor 仅增加可选通用能力；ToolHandler/ToolResult 增加 `tool_unavailable` / `tool_contract_changed`，用于明确报告绑定资源失效和远端旧 Schema 不兼容，不包含 MCP 类型。
- 影响范围：Harness Tool、Runtime Tool/MCP、Execution Loop、架构与测试；2.5.5 持久化 MCP Registry、Workspace 活动、Artifact、Composition/Application/CLI 正式入口均未实现。
- 验证或依据：[Phase 2.5 §9、§12.4](phase-2/phase-2.5.md)、[MCP 记录](../src/runtime/mcp/changes.md)、[Loop 记录](../src/execution/loops/changes.md)。

### 2026-12-01 — Phase 2.5.5 MCP Registry 纳入全局 Journal

- 主题 ID：`runtime.mcp.registry.phase-2.5.5`
- 变更前：MCP 动态配置和 Manager 增删改启停只存在进程内，Workspace 删除只检查 Session 引用。
- 变更后：`mcp/registry.jsonl` 成为第三类持久化 Operation，仍以 Phase 2.4 全局 Journal COMMITTED 为唯一可见边界；首次空配置也提交初始化标记，之后启动 JSON 不覆盖 Registry；MCP 注册/更新与 Workspace 删除共用 lifecycle 锁，DISABLED 继续保留配置引用，DRAINING Generation 通过进程内 lifecycle Lease 保留旧绑定引用。
- 修改原因：完成 2.5.5 的重启一致性与引用竞态要求，不建立第二套事务或把动态配置写进 Session Event Log。
- 发布边界：Composition 恢复 Registry 并连接 enabled Server，但在 2.5.6 写活动 intent/UNSAFE 完成前不发布到正式 ToolRegistry。
- 影响范围：Runtime MCP/Persistence、Application Workspace 删除、Composition 启动与测试；公共 Harness Tool/Context/Capabilities 契约不引入 MCP 类型。
- 模块记录：[MCP](../src/runtime/mcp/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)。
- 现行规范：[phase-2.5.md](phase-2/phase-2.5.md)。

### 2026-12-02 — Phase 2.5.9～2.5.11 管理、故障矩阵与阶段验收

- 主题 ID：`delivery.phase-2.5.complete`
- 变更前：MCP 连接、Generation、持久化 Registry、UNSAFE、Artifact 与 Context 已实现，但缺少正式 Application/CLI 管理和阶段级故障/回归结论。
- 变更后：统一 Service/CLI 支持动态注册、更新、启停、卸载、重连/刷新、工具查询与安全 Trace；目录发布动态读取 durable Registry。完成纯 CLI 跨重启调用、故障注入矩阵和十三项决策逐项验收。
- 修改原因：完成用户授权的 2.5.9、2.5.10、2.5.11；不通过新 HTTP API 绕开现有架构。
- 公共契约：Application Service 增加 MCP 管理/诊断类型与 `mcp_server_not_found`；Harness 通用 Tool/Artifact/Context 契约不耦合 MCP。
- 首次验收历史快照：darwin Node.js v26.8.2；typecheck、Lint、格式、构建通过；全仓 416/416。最新回归见 [验收报告 §5](phase-2/phase-2.5-acceptance.md#5-2511-完整回归)；Linux/原生 Windows 未实测。
- 模块记录：[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[MCP](../src/runtime/mcp/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Composition](../src/composition/changes.md)。
- 验收报告：[phase-2.5-acceptance.md](phase-2/phase-2.5-acceptance.md)；Phase 2.3 继续暂缓，未进入 Phase 2.6/3。

### 2026-12-02 — Phase 2.5 复查：兼容扩展与可靠事实

- 主题 ID：`phase-2.5.review`
- 变更前：必选 MCP 方法破坏基础 Service 兼容性；豁免与连接代次绑定、视图失真；调用版本、预算与特殊 JSON 有可靠性缺口。
- 变更后：独立管理扩展并检测能力；同契约重连保留 never，变化后可显式重新授权；通用 Runtime provenance 随调用持久化；正文/标记/引用共享预算；特殊 JSON 键跨 Journal 保留。
- 原因与影响：修复用户五项复查，十三项设计决策不变；Harness 无 MCP 耦合，旧 Service/旧 Event 兼容。原必选方法“向后兼容”的表述由本次更正。
- 第一轮复查历史快照：typecheck/lint/build 与完整 420 项通过；最新结果见 [验收报告](phase-2/phase-2.5-acceptance.md)。详细记录：[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)、[Runtime](../src/runtime/changes.md)。

### 2026-12-02 — 第二轮 Phase 2.5 复查与接收加固

- 主题 ID：`phase-2.5.hardening`
- 变更前：特殊配置字典键跨重启丢失；Trace 从结果存在性推断不确定性；HTTP 完整读取、复制与解码后才检查容量；定义扩展无整体限制。
- 变更后：自有属性字典；通用 tool/invocation 与明确 Outcome，confirmed 随结果/写 settled 提交；SDK fetch 边界限制解压后 body/SSE 事件；clone/解码前预检；定义整体字节上限和名称控制字符检查，CLI 转义。
- 原因与兼容：修复用户第二轮五项问题。新增通用事件及可选配置，不把 MCP 放进 Harness；旧日志 Outcome 为 unclassified；外部边界前后的事务窄窗口保守 unknown，绝不重放。
- 最新验收：426/426，0 failed/cancelled/skipped；typecheck/lint/build 通过。首次 416 与第一轮 420 为历史快照，现行文档统一引用最新验收。
- 关联：[MCP](../src/runtime/mcp/changes.md)、[Tool](../src/runtime/tool/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Application](../src/application/changes.md)、[验收报告](phase-2/phase-2.5-acceptance.md)。

### 2026-12-02 — Phase 2.6.1 Agent Skills Parser / Validator

- 主题 ID：`delivery.phase-2.6.1`
- 变更前：Skill 只存在于架构职责和 Phase 2.6 设计，没有本地输入解析实现。
- 变更后：新增独立 Runtime Skill 模块，按 Agent Skills 规范安全读取和验证 `SKILL.md`，提供受限 YAML 1.2、Markdown Instructions、标准字段、目录入口检查和结构化诊断。
- 原因与边界：正式开始 Phase 2.6，但严格停在 2.6.1；解析不会发现、注册、信任、启用、激活或执行 Skill，`allowed-tools` 不改变 Tool/Approval 安全语义。
- 影响范围：Runtime Skill、根公共导出、`yaml` 生产依赖、架构现状和单元测试；其他公共契约不变。
- 关联：[Phase 2.6](phase-2/phase-2.6.md)、[Skill README](../src/runtime/skill/README.md)、[Skill 变更记录](../src/runtime/skill/changes.md)。

### 2026-12-02 — Phase 2.6.2～2.6.12 本地 Agent Skills 全链路

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：仅有 2.6.1 Parser/Validator。
- 变更后：完成受限发现、不可变 Generation、事务 Registry/信任、Execution Binding/Lease、统一激活、Resource Reader、审批式 Staging、受保护 Context、Application/CLI 和故障/端到端测试。
- 十一项决策：正式管理要求 dataDir；UUID Registration；Generation 不自动 GC；控制工具按 Execution Snapshot 条件可见；整体预算可配置并保守估算；不实现远程安装、自动更新、依赖管理、独立 Sandbox、HTTP API 或 Phase 3。
- 状态：代码和测试已进入 2.6.12 验收，按设计要求仅在项目负责人确认后标记 Phase 2.6 完成。
- 关联：[Phase 2.6](phase-2/phase-2.6.md)、[Skill](../src/runtime/skill/README.md)、[Persistence](../src/runtime/persistence/changes.md)、[Context](../src/runtime/context/changes.md)、[Tool](../src/runtime/tool/changes.md)、[Application](../src/application/changes.md)、[Composition](../src/composition/changes.md)。

### 2026-12-03 — Phase 2.6 依赖安全复核与负责人确认进展

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：锁文件解析到 `cross-spawn@7.0.6`，命中 GHSA-ghv9-86vm-4v8m；Phase 2.6 的 Generation GC、Token 估算默认值和跨平台验收状态仍待确认。
- 变更后：在既有 `^7.0.5`/`^7.0.6` 兼容范围内将传递依赖更新到 `cross-spawn@7.1.2`，不升级 MCP SDK、不新增顶层依赖；负责人接受前三项设计/验收取舍，正式里程碑状态仍待最终确认。
- 修改原因：负责人明确授权修复第 4 项安全告警，并接受第 1～3 项待确认事项。
- 影响范围：`package-lock.json`、Phase 2.6 验收记录；运行时公共契约、十一项设计决策和功能范围不变。
- 验证：`npm audit --omit=dev` 为 0 vulnerabilities；完整工程检查和回归测试结果见 [Phase 2.6 验收报告](phase-2/phase-2.6-acceptance.md)。

### 2026-12-03 — Phase 2.6 契约阻断与安全复查修复

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：Skill Registry 可能在 COMMITTED 后刷新失败时继续使用旧 Projection；Skill 控制工具绕过 `allowedNames`；脚本逐文件写最终目录；FIFO 可阻塞发现；CLI 信任流程缺少完整清单、差异和交互确认。
- 变更后：Registry 在 Journal 重放成功前冻结并 fail-closed；Execution Tool Scope 只能收窄 allowlist；Staging 临时目录完整校验后原子发布；特殊文件 non-blocking 拒绝；Application 提供完整候选文件/失败诊断，CLI 展示内容和 Refresh diff 后绑定 digest 确认。
- 修改原因：修复复查确认的两个 P1 契约问题和三个 P2 安全/验收缺口，恢复 Transaction Journal、Tool Selection 和 Phase 2.6 信任边界。
- 影响范围：Runtime Skill/Persistence、Execution Loop、Application/CLI、专项测试和阶段验收；无 Event/Journal 格式迁移，不扩大 Phase 2.6 范围。
- 关联：[Skill](../src/runtime/skill/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Execution](../src/execution/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)。

### 2026-12-03 — Phase 2.6 第二轮复验：预算一致性、根诊断与故障矩阵

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：激活预算漏算真实受保护消息包装，可能先提交激活再在模型投影失败；Runtime 根级发现诊断未穿透 Application/CLI；Resource、Staging、Activation、Lease 的专项故障矩阵不完整。
- 变更后：Skill 激活与 Default Loop 共享 Context 投影实现并在提交前校验完整受保护内容；发现返回原子候选/根诊断快照；补齐故障注入与并发测试。测试又发现并修复 Staging activity 登记晚于 intent I/O 的超时竞态，复制/发布边界现协作检查取消。
- 修改原因：关闭一个 P1 验收阻断和两个 P2 验收完整性缺口，并以真实故障路径验证 fail-closed。
- 影响范围：Runtime Skill、Application/CLI、Composition、架构/阶段文档和专项测试；无 Journal 格式迁移，不扩展 Phase 2.6 范围。
- 验证：Skill 专项 26/26、全仓 455/455，typecheck/lint/format/build、`git diff --check` 与 `npm audit --omit=dev` 全部通过；0 vulnerabilities。
- 关联：[Skill](../src/runtime/skill/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Composition](../src/composition/changes.md)、[验收报告](phase-2/phase-2.6-acceptance.md)。

### 2026-12-03 — Phase 2.6 第三轮复验：Context 协议、动态 Workspace 根与 Source

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：总预算可删除当前 user 与 assistant tool call，只留孤立 Tool Result；Workspace Skill 根冻结在 Bootstrap；CLI list/info 不展示 Source 路径。
- 变更后：当前用户任务到请求末尾成为不可拆协议段，超限 fail-closed；模型激活预检加入最小 Tool 往返；Workspace 根按当前 Registry 动态派生；CLI 分开显示 Source 与 Source State。
- 修改原因：修复两个 P1 运行契约问题和一个 P2 管理验收缺口。
- 影响范围：Runtime Context/Skill、Application/CLI、Composition、专项测试和阶段文档；Journal、权限、安全决策与阶段范围不变。
- 验证：Skill 专项 27/27、全仓 457/457，typecheck/lint/format/build 全部通过；0 failed / cancelled / skipped / todo。
- 关联：[Context](../src/runtime/context/changes.md)、[Skill](../src/runtime/skill/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Composition](../src/composition/changes.md)、[验收报告](phase-2/phase-2.6-acceptance.md)。

### 2026-12-03 — Phase 2.6 第四轮复验：精确候选批次与 Session 可见范围

- 主题 ID：`delivery.phase-2.6.2-2.6.12`
- 变更前：注册把动态派生的全部 Skill 根一次提交给 Runtime，超过 16 根后精确候选被清空；CLI `/skills list` 展示所有 Workspace Registration。
- 变更后：Application 按单次根限制分批匹配 `discoveryId`，不放宽 Runtime 安全上限；CLI 列表与注册预览限定 Global + 当前 Session Workspace。
- 修改原因：修复一个 P1 可用性阻断和一个 P2 Workspace 信息隔离缺口。
- 影响范围：Application/CLI、架构/阶段文档和专项测试；Runtime Discovery、Journal、权限与阶段范围不变。
- 验证：Skill 专项 28/28、CLI 23/23、全仓 459/459，typecheck/lint/build 通过；0 failed / cancelled / skipped / todo。
- 关联：[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[验收报告](phase-2/phase-2.6-acceptance.md)。

### 2026-12-03 — Phase 2 第二个 MVP 收尾并定版 v0.2.0

- 主题 ID：`milestone.phase-2.v0.2.0`
- 变更前：Phase 2.1、2.2、2.4、2.5 已完成，Phase 2.6 代码和四轮复验通过但仍标记等待负责人确认；包版本和首页仍为 `0.1.0`，缺少 Phase 2 总验收与 Release Notes，部分现行文档仍把 Skills 写成未完成或显示过期的 447 项测试。
- 变更后：项目负责人确认 Phase 2.6 和 Phase 2 正式完成；Phase 2.1、2.2、2.4、2.5、2.6 共同构成第二个 MVP `v0.2.0`。`package.json` / `package-lock.json`、CLI 版本烟测与 MCP Client handshake 元数据升至 `0.2.0`，新增 [Phase 2 总验收](phase-2/phase-2.md) 与 [v0.2.0 Release Notes](releases/v0.2.0.md)，同步更新 README、路线图、架构、开发规范和 Runtime/Skill 现行状态。
- 范围说明：Phase 2.3 HTTP/SSE 是经确认延期项，不属于 `v0.2.0` 已实现能力；本轮不创建/推送 Git Tag，不发布 GitHub Release，也不进入后续阶段。
- 已知限制：darwin 完成原生端到端与故障矩阵；Linux/Windows 未完成原生矩阵。没有 OS Sandbox、自动 Loop/队列恢复、Inbox/Steer、Memory、多 Agent、MCP 高级能力或远程 Skill 管理。
- 验证：里程碑收尾执行 typecheck、lint、format、build、全仓测试、Skill 专项、生产依赖审计、源码/构建 CLI `--help` 与 `--version`；最终结果记录于 [Phase 2 总验收](phase-2/phase-2.md)。
- Git 状态：收尾时 `main` 的 HEAD 为 `7164e54`（与 `origin/main` 一致），Phase 2.6 及里程碑文档仍为未提交工作区变更；必须先形成经确认的提交，才具备在该提交上创建 `v0.2.0` Tag 的条件。

### 2026-12-04 — Phase 3.1 跨 Session Inbox 身份可靠性修复

- 主题 ID：`phase-3.1.inbox.reliability`
- 变更前：Follow-up 创建只受 per-Session 锁保护；不同 Session 的自定义 ID 工厂碰撞可各自通过旧 Projection 检查并提交相同 `inboxItemId`，使全局 Inbox Projection 在当前进程或重启时损坏。
- 变更后：复用 Session Write Coordinator 增加仅供 Inbox `CREATED` 使用的全局身份 scope，在 PREPARED 前判重并保留 ID；Persistence 冷启动从所有 committed `CREATED` 重建索引。普通 Claim/Lease/Consume 仍按 Session 并发。
- 修改原因：`inboxItemId` 同时是 Execution Metadata 的 `sourceInboxItemId` 幂等键，唯一性必须在事务准备边界保证，不能依赖异步 Projection 扫描。
- 影响范围：Agent Inbox 与 Runtime Persistence；不修改 Journal 格式、事务语义或 Phase 3.2/3.3/3.4 边界。
- 验证：双 Session 故障屏障确定性复现，断言一个提交成功、一个在 PREPARED 前冲突；重启后重复 ID 仍拒绝。详细记录：[Inbox](../src/agent/inbox/changes.md)、[Persistence](../src/runtime/persistence/changes.md)。

### 2026-12-15 — Phase 3.4 显式 Execution Recovery

- 主题 ID：`phase-3.4.execution-recovery`
- 变更前：冷启动能识别中断，缺少单次恢复的持久化状态、边界分析和原 ID 交接能力。
- 变更后：在 Session Event Log 追加恢复与取消事实，以已有事件 ID 投影 Attempt。Session 预留原活动槽，Recovery 校验历史、审批、Workspace 与工具安全后将原 ID 交给既有 Engine 和 Loop。
- 原因与影响：支持显式恢复并避免重复副作用。Journal 提交协议、Inbox 幂等键、Steer 接受事务和 Engine 状态集合不变。新增可选 Application 扩展及 CLI 命令。
- 核查与验证见 [验收记录](phase-3/phase-3.4-acceptance.md)。关联 [Agent](../src/agent/changes.md)、[Recovery](../src/execution/recovery/changes.md)、[Loop](../src/execution/loops/changes.md)、[Persistence](../src/runtime/persistence/changes.md)、[Tool](../src/runtime/tool/changes.md)、[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md)、[Composition](../src/composition/changes.md)。

### 2026-12-15 — Phase 3.4 恢复交接与审计契约修正

- 主题 ID：`phase-3.4.recovery-handoff`
- 原有提交路径的策略证据不统一，恢复占槽在队列中不可见，工具为不同轮次复用同一调用 ID 时可能混淆审计事实。
- [Agent 契约](../src/harness/contracts/agent/changes.md) 和 [Inbox](../src/agent/inbox/changes.md) 补齐策略标记，Queue View 增加 RECOVERING。[默认 Loop](../src/execution/loops/changes.md) 在交接前核验有效工具目录并延续同轮预算。[Tool](../src/runtime/tool/changes.md) 与 [Persistence](../src/runtime/persistence/changes.md) 通过独立调用标识关联事实。
- [恢复边界](../src/execution/recovery/README.md) 保留原 FIFO、审批和提交规则。缺少原策略证据的历史记录保留查询能力，禁止猜测后续执行策略。详见[复验记录](phase-3/phase-3.4-acceptance.md)。

### 2026-12-15 — Phase 3.5 Approval / HITL

- 原流程依赖进程内决策，Tool 在唤醒后补写事件。现在请求和决定由 ApprovalService 通过原 Session Journal 提交后通知。取消和终态共享串行边界，工具启动仍以独立派发意图为准。
- 显式恢复可在未派发证据完整时重新申请，旧 PENDING 作废、新调用和新申请同事务。未知副作用继续阻断。Application 决策改为异步，注入工具默认需审批。
- [核查及验证](phase-3/phase-3.5-acceptance.md) · [Approval](../src/runtime/approval/changes.md) · [Persistence](../src/runtime/persistence/changes.md) · [Tool](../src/runtime/tool/changes.md) · [Agent](../src/agent/changes.md) · [Recovery](../src/execution/recovery/changes.md) · [Loop](../src/execution/loops/changes.md) · [Application](../src/application/changes.md) · [CLI](../src/application/cli/changes.md) · [Composition](../src/composition/changes.md)

### 2026-12-15 — Phase 3.5 审查修正与组合故障复验

- 初次验收遗漏了决定提交后的连续读取故障和跨提示输入。现在 [Session 协调](../src/runtime/persistence/changes.md) 在复核成功前阻止再次裁决，[CLI](../src/application/cli/changes.md) 按输入时序匹配已展示的请求并统一取消回执。
- [Workspace](../src/runtime/workspace/changes.md) 区分写锁内活动和冷启动遗留 Intent，修复 [MCP](../src/runtime/mcp/changes.md) 自阻断和跨 Session 误取消。[Approval](../src/runtime/approval/changes.md) 补齐 Basic 脱敏与 [Skill](../src/runtime/skill/changes.md) 路径摘要。[Recovery](../src/execution/recovery/changes.md) 对已确认未调用的拒绝和到期显示 FAILURE。
- 原有 Journal 提交依据与 Recovery 阻断条件保留。macOS 全量 573/573，专项 24/24。详见[复验与限制](phase-3/phase-3.5-acceptance.md)。

### 2026-12-16 — Phase 3.5 写锁覆盖结算窗口

- 前次修正验证了 Handler 执行期间的活动归属，遗漏了 Handler 返回到联合事务提交之间的时间。此时提前释放锁会使其他 Session 的审批误报中断。
- [Tool](../src/runtime/tool/changes.md) 将写工具结果钩子移到锁内，覆盖 [MCP](../src/runtime/mcp/changes.md) 和 [Skill](../src/runtime/skill/changes.md)。[Workspace](../src/runtime/workspace/changes.md) 继续要求写锁和活动 ID 匹配。两条并发测试在修复前重现误判，修复后均通过，详见[复验](phase-3/phase-3.5-acceptance.md)。

### 2026-12-16 — Phase 3.6 Session Tree

此前 Session 只有自身最新已提交上下文。为支持历史分支，[Persistence](../src/runtime/persistence/changes.md) 用完成事件 ID 保留不可变引用，[Agent](../src/agent/changes.md) 分开处理直接血缘与可见历史。在父会话生命周期内提交子会话，阻止悬挂引用。[Application](../src/application/changes.md)、[CLI](../src/application/cli/changes.md) 和 [Composition](../src/composition/changes.md) 增加创建、查询、切换和停机排空。共享同一 Workspace，保留原有 FIFO、审批和恢复边界。见[核查与验收](phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 审查修正

仅核对完成事件会遗漏配置损坏和子会话日志缺失。[Persistence](../src/runtime/persistence/changes.md) 在严格重放时比对全部固定操作，保留原事务协议。[Runtime](../src/runtime/changes.md) 和 [Skill](../src/runtime/skill/changes.md) 提供实际绑定与条件工具信息，[Agent](../src/agent/changes.md) 保留显式限制，避免并发选择漂移。[Application](../src/application/changes.md) 和 [CLI](../src/application/cli/changes.md) 可追溯旧增量来源。专项 23/23，全量 598/598，见[复验及兼容限制](phase-3/phase-3.6-acceptance.md)。

### 2026-12-16 — Phase 3.6 普通刷新与冷启动校验

普通刷新和冷启动曾接受借用已提交事务 ID 的未登记删除。[Runtime](../src/runtime/changes.md) 与 [Persistence](../src/runtime/persistence/changes.md) 统一重放校验，异常时保留原投影或拒绝启动。原提交协议与未决事务隔离规则保持不变。[联合专项 42/42，全量 600/600](phase-3/phase-3.6-acceptance.md)。

### 2026-12-18 — Phase 3.7 集成验收与里程碑收尾

主题 `phase-3.acceptance`。此前 3.1～3.6 分别验收，本次通过[统一矩阵](phase-3/phase-3-acceptance.md)复核跨功能交接、进程退出和重放。[Agent](../src/agent/changes.md) 修正终态通知后的取消竞争，[Runtime Tool](../src/runtime/tool/changes.md) 修正取消清理时的资源残留。保留原有架构与 Journal 语义。全量 626/626，[Phase 3 COMPLETE](phase-3/phase-3.md)。HTTP/SSE 继续延期，版本和发布状态不变。

### 2026-12-18 — Phase 3 第三个 MVP 定版 v0.3.0

主题 `milestone.phase-3.v0.3.0`。[Phase 3.1～3.7](phase-3/phase-3.md) 完成集成验收后，包版本从 `0.2.0` 升至 `0.3.0`，同步 CLI 冒烟断言和 [MCP 客户端标识](../src/runtime/mcp/changes.md)。[里程碑复验](phase-3/phase-3-acceptance.md)全量 626/626，含 Phase 3 专项 158/158。审批默认值、历史兼容与延期范围见 [Release Notes](releases/v0.3.0.md)。Phase 2.3 HTTP/SSE 继续延期。
