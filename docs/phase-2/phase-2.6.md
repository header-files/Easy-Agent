# Easy Agent — Phase 2.6：本地 Skills 系统、渐进式激活与可靠执行

> **日期**：2026-12-02
> **实现状态**：2.6.1～2.6.12 已完成并通过本机验收；项目负责人于 2026-12-03 确认纳入 Phase 2 / `v0.2.0` 里程碑。
> **仓库目标路径**：`docs/phase-2/phase-2.6.md`
> **前置基线**：项目负责人已确认 Phase 2.5 完成；Phase 2.3 HTTP API 仍暂缓，Phase 3 Follow-up / Steer / 自动任务恢复等不提前开发。
> **核验边界**：Coding Agent 必须先完成 2.6.0 核查，按照真实代码调整实现位置，并记录理由。
> **顶层原则**：**Harness 定义统一契约；Runtime 实现 Skill Registry、Generation、Activation、Resource Reader 和 Staging；Context Manager 负责模型可见上下文；Agent Loop 不实现 Skill 专用策略；所有实际执行操作继续经过既有 ToolExecutor / Approval / Workspace / Persistence。**

---

## 1. 产品定位、目标与非目标

### 1.1 产品目标

在 Easy Agent 内实现**本地 Skill 的完整生命周期**：发现、注册、校验与信任、启用、Session 选择、Execution 固定版本、模型自主/用户显式激活、按需读取资源、准备脚本、通过原有 Terminal 执行、上下文持续有效和严格持久化。

最小可见用户流程：

```mermaid
flowchart TD
    A[扫描 Global / Workspace Skill] --> B[验证 SKILL.md 和资源]
    B --> C[生成不可变 Generation]
    C --> D[用户确认版本信任并注册/启用]
    D --> E[Session 显式选择 Skill]
    E --> F[Execution 启动并固定 Skill Snapshot + Lease]
    F --> G[Context Manager 注入轻量 Catalog]
    G --> H{激活方式}
    H -->|模型| I[activate_skill]
    H -->|用户| J[显式激活意图]
    I --> K[Skill Activation Service]
    J --> K
    K --> L[受保护的 Skill Instructions]
    L --> M[read_skill_resource 按需加载]
    M --> N[prepare_skill_script 按需暂存]
    N --> O[现有 Terminal + Approval 执行]
    O --> P[ToolResult / Event Log / Context Manager]
```

### 1.2 必须交付

1. 兼容 Agent Skills 开放规范：`SKILL.md`、标准 YAML Frontmatter、Markdown 正文、可选 `scripts/`、`references/`、`assets/` 与其他资源文件。
2. Runtime 级 Skill Registry，区分 Global / Workspace 作用域，支持受限扫描及明确的重名处理。
3. 不可变 Skill Generation：内容快照、完整 Manifest、内容哈希、容量校验、可靠发布、引用管理。
4. 独立的 Skill 注册和版本信任，支持显式 Refresh；源目录缺失时不向新 Execution 发布该 Skill。
5. Session Skill Selection；Execution 启动前固定 Skill Snapshot，原子获得 Generation Lease；更新、禁用、普通卸载不破坏运行中的 Execution。
6. 模型自主激活（通用 `activate_skill` 工具）和用户显式激活（Application Service / CLI），统一 Skill Activation Service。
7. `read_skill_resource` 读取当前 Execution 已激活且固定版本的受管理资源。
8. `prepare_skill_script` 只负责 Workspace 受控暂存；**实际执行必须由既有 TerminalExecutor 完成**。
9. Context Manager 提供轻量 Catalog、Execution 级受保护 Instructions、激活去重、资源内容预算控制。
10. 使用 Phase 2.4/2.5 现有 Transaction Journal、Session Event Log、Workspace 锁、Approval、ToolResult、Artifact Store；不得另建执行和事务机制。
11. Application Service 和 CLI 实现完整管理、选择、显式激活能力；安全、崩溃恢复和全量回归测试。

### 1.3 非目标：未经用户批准不得提前实现

- GitHub / URL 远程安装、Skill Marketplace、在线分发、远程同步、自动更新、文件 Watcher 自动发布。
- 自动安装 Python / Node / Shell 依赖，自动部署解释器或创建复杂运行环境。
- 新增独立 Script Runner、Skill Sandbox、Skill Permission ACL、自动免除 Terminal/MCP Approval。
- Skill 语义检索/自动推荐服务、Skill 自动生成、子 Agent、多 Agent 或后台自治任务。
- Phase 2.3 HTTP API / Web 服务端；Phase 3 Follow-up、Steer、Inbox / 队列恢复和中断 Execution 自动恢复。
- 数据库、Redis、分布式锁、快照等非必要基础设施。
- 为实现 Skills 统一重写 Provider、多模态传输协议或 Agent Loop 核心状态机。

**范围原则**：支持本地真实可用的 Skill 闭环；遇到外部 Skill 缺少解释器/依赖时，明确报错或使用**已有 Terminal 且经过审批**的用户授权操作，不让 Skill Runtime 静默安装。

## 2. 十一项已确认的架构决策（强制基线）

| #   | 主题   | 已确认结论                                                                                                                                                                     |
| --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 格式   | 兼容 **Agent Skills** 开放规范，以 `SKILL.md` 为入口，支持标准元数据、Markdown、可选资源目录。                                                                                 |
| 2   | 作用域 | **Global + Workspace** 双作用域；统一 Registry、作用域隔离、内部 ID 唯一；发现不等于启用；Session 从已注册可用 Skill 中选择。                                                  |
| 3   | 激活   | 模型自主激活 + 用户显式激活共用 Skill Activation Service；通用 `activate_skill`；Catalog / Instructions / Resources 三级渐进式加载。                                           |
| 4   | 版本   | 不可变 **Generation + Execution Lease**，覆盖 `SKILL.md` 与受管理资源；显式 Refresh 发布新版本，在途 Execution 不受影响。                                                      |
| 5   | 持久化 | **独立 Skill Registry + Global Transaction Journal**；Generation 先可靠保存再事务发布；源文件变化不自动发布；源目录缺失禁止新 Execution 使用，旧 Execution 保留固定版本。      |
| 6   | 资源   | 独立 `read_skill_resource`，使用 Execution Skill Snapshot + Generation Manifest，校验相对路径与大小；读取脚本与执行脚本分离。                                                  |
| 7   | 脚本   | `prepare_skill_script` 受控 Staging 至 Workspace，复用 ToolExecutor、Approval、Workspace 写锁及严格持久化；实际执行仍走 TerminalExecutor，**不新增 Script Runner**。           |
| 8   | 上下文 | Context Manager 维护受保护 Skill Context Projection；Catalog 轻量、Instructions 去重并在 Execution 内有效、Resources 可裁剪；激活事实可靠持久化；新 Execution 不自动继承激活。 |
| 9   | 管理   | 所有管理操作统一通过 Application Service；CLI 完整覆盖 discover/register/enable/disable/refresh/remove/select 和显式 activate；正式状态变更严格持久化。                        |
| 10  | 信任   | **按 Generation 信任**，新版本必须明确确认；Skill 指令不提升权限；Resource Reader/Staging/Terminal 受 Runtime 既有安全边界强制约束；不新增 Skill Permission / Sandbox。        |
| 11  | 范围   | 聚焦本地 Skill 完整闭环，不提前实现远程安装/更新、依赖管理、Marketplace、独立 Sandbox 和多 Agent。                                                                             |

发生设计与实际源码冲突时，先做兼容影响分析；改变上述决策或提前开发下一阶段功能，必须事先征求项目负责人意见，不可静默更改。

## 3. 架构分层与模块职责

```mermaid
flowchart TB
    CLI[CLI / 将来其他入口] --> APP[Application Service]
    APP --> SESS[Session / Execution Service]
    APP --> SM[Skill Management Service]
    SM --> SR[Skill Registry / Projection]
    SM --> SV[Parser / Validator / Discovery]
    SM --> GS[Immutable Generation Store]
    SM --> TJ[Global Transaction Journal]

    SESS --> SS[Execution Skill Binding Snapshot + Lease]
    SS --> SA[Skill Activation Service]
    SA --> R[Skill Resource Reader]
    SA --> CS[Skill Context Provider]
    GS --> R
    GS --> CS
    CS --> CM[Context Manager]
    SESS --> LOOP[既有 Agent Loop]
    CM --> LOOP
    LOOP --> TE[既有 ToolExecutor]
    TE --> ACT[activate_skill]
    TE --> READ[read_skill_resource]
    TE --> PREP[prepare_skill_script]
    ACT --> SA
    READ --> R
    PREP --> WS[WorkspaceAccessCoordinator]
    WS --> ST[Skill Script Staging]
    ST --> GS
    TE --> TERM[既有 Terminal Tool / Executor]
    TE --> SEL[Session Event Log]
    SA --> SEL
    SEL --> CM
```

| 层 / 组件                                | 职责                                                                 | 不负责                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Harness Skill 契约（按现有项目布局决定） | 通用 Skill 描述、Context Provider、Snapshot/Lease 协作等最小公共契约 | 存放 Skill 文件、SDK/CLI 命令细节、强行把 Skill 变成 Agent Loop 状态 |
| Skill Discovery / Parser                 | 从受控目录发现 `SKILL.md`、解析标准 Frontmatter、报告诊断            | 自动注册、启用、信任或执行脚本                                       |
| Skill Registry / Manager                 | 注册关系、作用域、发布版本、信任、启停、Refresh、卸载、查询          | 每 Session 独立扫描；直接修改 Projection 绕过事务                    |
| Immutable Generation Store               | 文件快照、Manifest、哈希、容量、不可变内容、完整性校验、孤儿回收     | 直接从可变源目录向执行中的模型提供资源                               |
| Execution Skill Binding / Lease          | 固定可用 Skill 的 Generation，跨更新保持内容稳定，结束释放引用       | 决定模型是否使用 Skill；永久持有旧内容                               |
| Skill Activation Service                 | 校验选择/信任/作用域/固定版本、记录激活、幂等                        | 提权、自动改 Session 工具选择、自动启动脚本                          |
| Skill Resource Reader                    | 按已激活 Skill ID + 相对路径读取 Manifest 内资源                     | 任意路径读取或执行代码                                               |
| Skill Staging                            | 在 Workspace 安全写入固定版本脚本及必要资源、返回受控相对路径        | 启动进程、安装依赖、绕开 Terminal Approval                           |
| Skill Context Provider                   | Catalog、受保护 Instructions、去重/分预算/来源包装                   | 赋予 Skill 高于 Harness 的指令优先级                                 |
| Application Service / CLI                | 用户管理操作、明确授权确认、Session Selection、显式激活              | 内置第二套 Registry / Loop / 持久化执行逻辑                          |

**不要假定实际目录必然等于此处示例**。2.6.0 应确认 2.5 中通用 Tool Binding、Context Manager、Artifact Store、Persistence Targets 的真实接口并就近扩展。

## 4. Agent Skills 格式、解析与发现

### 4.1 格式与验证

- Skill 必须为包含 `SKILL.md` 的目录；其正文是 Markdown，Frontmatter 使用 YAML。
- 必填 `name`、`description`；接受规范规定的可选 `license`、`compatibility`、`metadata`、`allowed-tools`。`allowed-tools` 不转化为 Easy Agent 的权限/免审批配置。
- 校验规范的 `name` 长度、字符集、首尾连字符、连续连字符及目录同名要求；`description` 不可空、长度符合规范。兼容性宽松解析（如特殊 YAML）若有必要，应**作为可记录诊断的明确策略**，不能悄悄放宽安全/路径/容量检查。
- `metadata.version` 不是可信的内容版本标识；以整棵受管理文件树的内容哈希得出 Generation Revision。
- `compatibility` 是 Skill 作者描述的运行要求，**不自动安装**指定依赖。

标准规范：<https://agentskills.io/specification>（实现前应再次核对规范）。

### 4.2 默认受限发现目录

```text
Global:
  ~/.easy-agent/skills/<skillName>/SKILL.md
  ~/.agents/skills/<skillName>/SKILL.md

Workspace (仅属于该 Workspace):
  <workspaceRoot>/.agents/skills/<skillName>/SKILL.md
```

- 不自动遍历 `.claude/skills` 或 Workspace 的任意祖先目录；允许后续显式配置其他受控发现根目录，不能隐式扩大扫描范围。
- Workspace 发现根必须从当前 Workspace Registry 动态派生；运行期登记或删除 Workspace 后立即反映，不能冻结为 Bootstrap 启动快照。
- 扫描受严格的根目录范围、深度、目录数量、单文件大小、文件数量、总大小和时间限制。诊断单个无效 Skill，原则上不阻塞其他 Skill。
- 不跟随会越过发现根目录的符号链接；对可疑链接/特殊文件采取 fail-closed，不把设备文件、Socket、FIFO 等当作普通资源快照。
- 全局与不同 Workspace 可出现相同的规范 `name`；使用稳定 Registration ID 区分来源。同一个 Session 同时遇到可用同名 Skill 时必须明确选择，**不静默覆盖或按目录优先级偷换**。
- 同一作用域内不同根目录产生重名时应返回冲突诊断，要求显式指定 Registration 或来源；具体稳定 ID 编码方式经 2.6.0 检查后确定，不能依赖易碰撞的路径截断。

### 4.3 注册状态 vs 运行时可用状态

逻辑关系：`DISCOVERED → REGISTERED (未信任/禁用) → TRUSTED Generation → ENABLED → SELECTED → ACTIVATED`。

`DISCOVERED` 只是扫描结果，默认不写 Registry；没有完成用户确认的 Workspace Skill 不应自动注册为已启用，也不能出现在可激活 Catalog 中。状态轴需要分离：

- **管理状态**：注册/启用/禁用/卸载、当前发布 Generation、Generation 信任事实。
- **源状态**：`READY`、`SOURCE_MODIFIED`、`SOURCE_MISSING`、读取失败。
- **Generation 状态**：有效、完整性失败、候选未发布、可回收。
- **Execution 状态**：已固定 Binding、已激活、Lease 活动中。

这些可以是 Projection / 查询结果，不必全部写成持久化的独立枚举或事件。

## 5. Registry、Generation、信任、事务与启动恢复

### 5.1 推荐数据组织

```text
data/
├── journal/
│   └── transactions.jsonl
├── workspaces/
│   └── registry.jsonl
├── mcp/
│   └── registry.jsonl
├── skills/
│   ├── registry.jsonl
│   └── generations/
│       ├── <contentDigestA>/
│       │   ├── SKILL.md
│       │   ├── references/...
│       │   ├── scripts/...
│       │   └── manifest.json
│       └── <contentDigestB>/...
├── artifacts/                 # 复用 2.5 已有实现，实际路径以仓库为准
└── sessions/
    └── <sessionId>/events.jsonl
```

以上目录只代表职责，最终数据路径与 schemaVersion 应服从既有持久化设计和迁移方式。

### 5.2 Registry 事实

建议事件（**示例名，统一按现有 Event 命名规范实现**）：

```text
skill/registered
skill/generation_published
skill/generation_trusted
skill/enabled
skill/disabled
skill/refreshed
skill/removed
```

持久化字段原则：`registrationId`、`scope`、`workspaceId?`、`sourcePath`、标准元数据、`currentGenerationId`、信任确认关联的精确 digest、管理状态、schemaVersion 与时间等。**不持久化**进程内 Lease、文件监听状态、`SOURCE_MISSING` 等临时观测事实。

Skill Registry 与 Session Event Log 分离：前者是 Runtime 级管理事实；后者记录 Session 的 Skill 选择、Execution 激活和实际 Tool Call / Result。Journal 仍是唯一提交依据；不另造独立文件事务协议。

### 5.3 可靠发布顺序（先数据，后引用）

1. 从已确认范围的源目录读取 SKILL.md 和受管理资源，验证全部路径、类型、大小、总容量与 Frontmatter。
2. 把**整棵受管理文件树**复制到独立 staging 目录；读写过程防链接逃逸、检测源文件并发变化，构建确定性 Manifest（路径、大小、摘要、必要类型等）。
3. 核实副本内容与 Manifest 一致；将内容和必要目录元数据可靠持久化。使用不可变内容存储的原子发布方式（例如同文件系统内 rename + 必要 fsync）。**不可用源文件符号链接或硬链接替代真正的不可变副本。**
4. 向用户展示来源、差异、脚本清单、Revision / digest 并获得**对新 Generation 的明确信任确认**。批准与发布原子事实应在 Journal 管辖下可靠记录，避免“信任了一个摘要，实际提交另一个摘要”。
5. 准备包含注册/Refresh、信任/启用事实的事务；写 Journal `PREPARED`、目标记录、`COMMITTED` 后才更新正式 Registry Projection 并发布给新 Execution。
6. `PREPARED` 后遇到提交结果不确定，先按 Phase 2.4 Roll Forward 恢复/确认原事务，不生成新事务绕开；不让 Registry 引用尚未持久化的 Generation。
7. 已创建但未被已提交事务引用的 Generation 为**候选孤儿**：只可在确认无 PREPARED/COMMITTED 引用及 Lease/历史保留需求后回收，不能在事务未决时删除。

> 重要：Runtime Lease 归零不代表可以立即删掉 Generation。需要考虑 Registry 的当前/历史引用、Session 已提交的 Skill 使用事实及约定保留期；至少不得因单纯 Lease 归零立即破坏已提交事件所引用的内容。回收策略要安全、可测试、可观测。

### 5.4 源目录变化/缺失的已确认语义

| 情况                         | 新 Execution                  | 已开始 Execution                               | Registry                                            |
| ---------------------------- | ----------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| 源文件未变化                 | 使用当前已发布可信 Generation | 使用固定 Generation                            | 不变                                                |
| 源文件被修改，未 Refresh     | 仍使用已发布的旧 Generation   | 不变                                           | 标记运行时 `SOURCE_MODIFIED` 可观测，不自动提交新版 |
| 源目录缺失 / 不可访问        | **不允许**新 Execution 使用   | 仍可读取已固定且完整的 Generation              | 保留注册历史与 Generation；显示 `SOURCE_MISSING`    |
| 已发布 Generation 缺失/损坏  | 不允许使用并报告完整性错误    | 无法提供损坏内容时明确失败，不能退回可变源文件 | 保留故障证据、按存储策略阻断                        |
| 注册被禁用/卸载              | 新 Execution 不可选择/绑定    | 旧 Lease 引用继续可用，待安全释放              | 提交正式变更事实                                    |
| 新 Generation 正式发布并信任 | 新 Execution 使用新版本       | 旧 Execution 继续使用旧版本                    | 当前指针更新，旧版本仍按保留策略管理                |

### 5.5 Workspace 生命周期引用

- Workspace Skill Registration 和持有旧 Generation 的活动 Execution 均应纳入资源引用检查；禁用但仍注册的 Workspace Skill 不能被忽略。
- 注册或变更绑定范围时，通过已有 Workspace 生命周期协调机制检查 Workspace 存在与可用、持锁覆盖提交；删除 Workspace 前同时检查 Session、MCP、Skill 的引用。
- Workspace 根目录丢失不等于直接删除其 Registry；不自动把历史 Workspace Skill 迁移到其他目录。
- 依赖 Phase 2.4 同一进程生命周期协调；不引入分布式锁。

### 5.6 冷启动顺序

```mermaid
flowchart TD
    A[Bootstrap] --> B[Journal Roll Forward]
    B --> C[恢复 Workspace / MCP / Sessions 既有 Projection]
    C --> D[重放 Skill Registry 已提交事实]
    D --> E[验证 Generation 存在与摘要]
    E --> F[恢复 Scope / Trust / Source Availability]
    F --> G[建立当前可用 Skill Directory]
    G --> H[恢复 Session Skill Selection]
    H --> I[接受新的 Execution]
```

- 冷启动不恢复任何旧 Execution 的模型调用、Tool Call、Skill 激活运行态或 Staging 执行过程；旧 `RUNNING/QUEUED` 仍按 Phase 2.4 识别为中断。
- 进程内 Generation Lease 不持久化；恢复时依靠已提交持久化事实判断哪些内容必须保留。
- 不自动 `Refresh`，不自动重新信任源文件变化，不用文件目录扫描覆盖 Registry 决策。
- 如果 Journal 无法可靠恢复，按照现有 fail-closed 规则拒绝新的需要事务的操作；不得降级为纯内存 Skill 状态。

## 6. Session Selection、Execution Snapshot 与模型/用户激活

### 6.1 Selection 与 Binding

- Session 持久化 **Skill Selection**（稳定 Registration ID 列表），不持有 Client、文件句柄或可变源内容。
- Session 只能选择已注册、已启用、受信任、作用域匹配且源目录仍可用的 Skill。Workspace Skill 不跨 Workspace 选择；同名不隐式消歧。
- 按 Phase 2.5 Tool Binding 的习惯：**Execution 实际开始、首次模型请求前**，从已提交的 Session Selection 原子获得不可变 Skill Binding Snapshot 和 Generation Lease。
- 快照至少固定：`registrationId`、`generationId`、`manifestDigest`、`name`、`description`、受控内容读取句柄/能力；**不能只固定 Revision，读取时却回到可变 sourcePath。**
- 版本解析和 Lease 获取必须原子化，防止“读取旧版本后，尚未加 Lease 就被卸载清理”。
- 当前 Execution 中 Refresh / 禁用 / 卸载不会更换其已固定 Generation；通过 `finally` 释放 Lease；已中断 Execution 冷启动不重新获得运行 Lease。
- 如果 Session 选择的 Skill 在启动前变得不可用，返回明确配置错误；不得悄悄替换为同名 Skill、自动信任新版本或静默省略显式请求的 Skill。

### 6.2 通用模型激活 Tool

逻辑 Tool（参数仅示例）：

```typescript
interface ActivateSkillArgs {
  skillId: string; // 已绑定 Registration ID，不接受路径
}
```

调用路径：`Agent Loop → ToolExecutor → activate_skill → Skill Activation Service → 固定 Generation → 激活事实/结果事务 → Context Manager`。

- 仅本次 Execution 有可用 Skill 时向模型提供该 Tool；只允许激活其 Snapshot 内的 Skill。
- 默认只读，无额外授权效果；不修改 `allowedNames`、Approval Policy、Workspace 安全状态。
- 同一 Execution 同一 Skill / Generation 重复激活**幂等**，只返回小型 `alreadyActivated` 确认，不在一次模型请求重复注入正文；普通 Tool Call 事实仍如实记录。
- 首次 `skill/activated` 的业务事实与 `activate_skill` 的 `tool/result` 一起可靠提交；失败时不视为激活成功。维持模型 Tool Call / Tool Response 配对的协议一致性，不能因 Context 去重丢失必要响应。
- 不创建每 Skill 一个 Tool，也不向模型暴露不可变 Generation 的宿主绝对路径。

### 6.3 用户显式激活

建议 CLI 语义：`/skill <skillId> <用户任务>`。

- CLI 解析到 Application Service，不直接调用 SkillRuntime 写入 Session 状态。
- 应检查 Skill 已属于当前 Session Selection；用户没有选择时**明确提示先选择**，不隐式添加。
- 为提交的 Execution 保存**显式激活意图**，Execution 实际启动并固定 Snapshot 后，在第一次模型请求前可靠提交 `skill/activated` 事实并注入指令。
- 模型自主激活与用户显式激活**共用同一** Skill Activation Service；不可拥有两套激活语义。
- 不能为显式激活伪造模型工具调用，也不能把它升级成系统级指令。

## 7. Skill Resource Reader 与 Script Staging

### 7.1 Resource Reader

建议通用 Tool：

```typescript
interface ReadSkillResourceArgs {
  skillId: string;
  path: string; // Generation Manifest 中的相对路径
}
```

校验链：本次 Execution Snapshot → Skill 已激活 → Generation 固定 → 相对路径标准化 → Manifest 文件白名单 → 安全打开文件并校验哈希/大小 → 按既有 ToolResult / Artifact 机制返回。

- 拒绝绝对路径、`..`、NUL、路径分隔符混淆、符号链接及非普通文件；处理大小写敏感度和平台差异，不能只用字符串前缀判断包含关系。
- 只读取本次 Execution 绑定的已激活 Skill；不得通过参数读取其他 Workspace 的 Skill、未注册的目录或任意宿主文件。
- Markdown、JSON、脚本源码等文本可以返回文本结果；图片/二进制按 Phase 2.5 富 ToolResult、Artifact Store 能力适配；大文本受容量限制或明确可控的分段读取，不悄悄丢数据。
- 可以列出**有限**资源清单（来自 Manifest）；不支持 `*` 一次读整棵目录。
- 内容来自 Generation Store，不从源 Skill 目录重新加载；记录 Skill ID、Generation ID、相对路径、ToolResult 事实。Context Budget 裁剪模型可见内容，不篡改原始结果。

### 7.2 Script Staging

建议通用 Tool（仅示意）：

```typescript
interface PrepareSkillScriptArgs {
  skillId: string;
  scriptPath: string;
  includePaths?: string[];
}
```

要求：

1. 仅接受已激活、已固定、受信任 Generation 的 `scripts/` 下脚本；`includePaths` 必须是 Manifest 中已验证的必要相对资源，数量/容量受限。
2. **ToolExecutor** 先完成参数校验和 `always` 审批，再经过 Workspace 写锁与持久化的工具调用事实；必须在写入前检测 Workspace `UNSAFE`。
3. 从 Generation 可靠复制到 Workspace 中的**Execution 专属、受控临时目录**，例如 `.easy-agent/runs/<executionId>/skills/<registrationDigest>/`；实际目录以项目现有内置目录规范为准。不得覆盖已有用户文件、越界写入、以链接共享可变源文件或静默修改 `.gitignore`。
4. 在 Workspace 写锁保护下以临时文件安全创建、校验 hash，原子发布 staged 文件，必要时记录/清理中间文件；保持相对资源目录结构。
5. 输出受控 Workspace **相对路径**、固定 Generation ID、摘要等最小必要元数据；不能返回“已执行”的假象。
6. 实际执行通过既有 Terminal Tool，由模型另行发起命令，并执行**独立的 Terminal Approval**。不自动执行脚本、不自动安装依赖。
7. Staging 不提供 OS Sandbox 保证；项目用户/外部进程可能改写暂存副本。执行前尽量验证摘要，但不可宣称消除所有 TOCTOU 竞态；不能绕开 Terminal 的宿主权限边界。
8. Staging 被取消或失败时只清理可确认安全的文件；不能确定状态或 Workspace 为 UNSAFE 时，遵循既有 fail-closed 和人工恢复语义。不要在进程或 Terminal 仍可能使用文件时递归清理。
9. Execution 结束后可以安排受控清理；重启后只恢复资源记录和安全状态，不自动执行残留脚本；不可在当前 Phase 2.6 引入通用后台任务调度。

**例子**：

```text
Global Skill: pdf-processing / Generation G1
  scripts/extract.py
  assets/config.json
           ↓
prepare_skill_script(skillId, scripts/extract.py, [assets/config.json])
           ↓
Workspace/.easy-agent/runs/E1/skills/<id>/...
           ↓
terminal("python .easy-agent/runs/E1/skills/<id>/scripts/extract.py")
```

Staging 执行本身是 Workspace 写操作，不可绕过 Phase 2.4 的 `tool/call` 与 `tool/result` 可靠持久化语义。

## 8. Skill Context Provider、预算与历史边界

### 8.1 三层内容

| 层次         | 何时加载                           | 生成方式                                            | Context 预算行为                                                 |
| ------------ | ---------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------- |
| Catalog      | Execution 启动首次模型请求前       | 从当次 Skill Snapshot 获取 name/description/稳定 ID | 轻量、计入预算；超限要明确失败或调整 Selection，不静默漏掉 Skill |
| Instructions | 本次 Execution 首次激活后          | 从固定 Generation 读取 SKILL.md                     | **受保护**、每次模型请求至多注入一份、不能在普通历史裁剪中消失   |
| Resources    | 模型按需调用 `read_skill_resource` | 普通 ToolResult + Artifact                          | 可按照现有 Context 策略裁剪；必要时重新读取固定版本              |

- Context Manager 应维护或消费 **Execution 级 Skill Context Projection**。持久化的 `skill/activated` 事件是激活事实；内存中的激活集合是派生视图。
- 已激活 Instructions 不等于 System Message 的安全级别；以清晰来源边界标注为第三方任务指导，不得覆盖 Harness 安全指令、Tool Approval 或 Session Tool Selection。
- ToolResult 与 Skill Context Provider 不得把同一份完整 Instructions 注入两次；保留工具响应配对所需结构及精简确认消息，历史投影不能错误丢掉 Tool Response。
- 相同 Skill / Generation 在一次 Execution 中激活幂等；不自动跨 Execution 延续激活。
- Message Projection 跨 Execution 历史仍只包含 Phase 2.4 规则认定的成功 Execution，且**不会把前一次 Execution 的完整 Skill Instructions 当作当前 Execution 的激活态重新注入**。如需要，保留“曾使用某 Skill”的摘要事实。

### 8.2 Token Budget 和溢出

- 使用 Phase 2.5 已有通用 Context Manager 和 Model Capabilities / Token Budget 机制；不要新造 Skill Tokenizer，也不要以此为由重写 Provider。
- 优先保留 Harness 固定边界、当前用户任务、已激活完整 Skill Instructions、工具调用协议必需消息、最低可用 Catalog/工具描述；最近用户任务及其后的 assistant tool call / tool result 是不可拆协议段，不得裁成孤立 Tool Result。普通历史与 Resources 可以在现有安全裁剪机制内调整。
- 激活**之前**预检完整 Instructions 是否能纳入预算。必要时先裁剪允许裁剪的普通历史；如果仍然超限，明确激活失败、不得截断半篇 `SKILL.md` 却宣称成功。
- 之后某次模型请求无法容纳已激活 Skill Instructions 时，停止该次请求并报告预算错误，不静默移除指令。
- 模型输入预算的估算可能与实际 Tokenizer 有误差，应保留安全余量；不能因溢出无限循环激活/裁剪/重试。

### 8.3 激活持久化边界

- Session Event Log 中记录 `skill/activated`（或项目一致命名），最少包含 Execution ID、Registration ID、Generation ID、激活来源 `model/user` 和必要提交时间。
- 模型主动激活的事实与对应 `activate_skill` 工具结果必须保证事务一致性和执行顺序；用户显式激活在第一次模型请求前可靠提交。
- 重复激活不能产生重复首次激活事实，但每个真实 Tool Call / Result 仍须按现有日志规则记录。
- 不要求跨崩溃自动重放旧 Execution 的 Skill 激活。已提交日志应可审计、可重放查询；同一 Execution 运行时从固定 Generation 获得内容。

## 9. Application Service、CLI 和持久化边界

### 9.1 推荐应用逻辑 API（非硬性签名）

```typescript
interface SkillManagementService {
  discoverSkills(query?: {
    scope?: 'global' | 'workspace';
    workspaceId?: string;
  }): Promise<DiscoveredSkill[]>;
  listSkills(query?: SkillQuery): Promise<SkillSummary[]>;
  getSkill(skillId: string): Promise<SkillDetail>;
  registerSkill(input: RegisterSkillInput): Promise<SkillSummary>;
  enableSkill(skillId: string): Promise<void>;
  disableSkill(skillId: string): Promise<void>;
  refreshSkill(input: RefreshSkillInput): Promise<SkillSummary>;
  removeSkill(skillId: string): Promise<void>;
  setSessionSkills(
    sessionId: string,
    skillIds: readonly string[],
  ): Promise<void>;
  // 显式激活意图通过统一 Execution 提交入口，不额外开一条 Loop。
}
```

更新型接口必须支持明确的用户确认及 Generation 内容 digest 绑定，避免仅凭布尔参数信任未经展示的文件变化；实际 UI/CLI/API 类型按现有应用风格设计。

精确 `discoveryId` 注册不能因为合法 Workspace 根总数超过单次 Discovery 的 `maxRoots` 而变成 `not_found`；Application 应把重新定位限制在候选所属可见范围，或按单次限制分批定位，同时保留每批目录数、超时和 digest 二次校验。CLI `/skills` 默认视图只包含 Global 与当前 Session 绑定 Workspace 的 Skill，不展示其他 Workspace Registration。

### 9.2 CLI 命令（建议，精确名称对照现有 CLI）

```text
/skills                         # 当前 Session 可见的 Skill
/skills list
/skills discover
/skills info <skillId>
/skills register <sourcePath>   # 受控路径与信任确认
/skills enable <skillId>
/skills disable <skillId>
/skills refresh <skillId>       # 先显示 digest/变更，再确认
/skills remove <skillId>
/skills select <skillId>        # 更新 Session Selection
/skills unselect <skillId>
/skill <skillId> <userMessage>   # 显式激活本次 Execution
```

CLI 应展示：名称、Registration ID、Scope、Workspace、Source、当前已发布 Generation、是否信任该 Generation、管理启用状态、源状态、资源列表与异常诊断。重名时必须使用准确 ID；缺源、未信任、损坏、禁用等要显示可理解的拒绝原因。

### 9.3 管理写入归属

| 操作                                             | 事务目标                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| Skill 注册、信任、发布、启停、Refresh、卸载      | Skill Registry（配合不可变 Generation Store）                       |
| Workspace Skill 创建 / 卸载与 Workspace 删除竞态 | Skill Registry + Workspace 生命周期协调；必要时利用既有混合事务协议 |
| Session Skill Selection                          | Session Event Log                                                   |
| Execution Skill Activation                       | Session Event Log                                                   |
| Resource Reader / Staging / Terminal 操作及结果  | Session Event Log；必要时涉及 Workspace 活动和 Artifact 引用        |

严格遵守 `PREPARED → Operations → COMMITTED` 与结果未知的 fail-closed 规则。不得在提交未确认前向用户报告管理操作成功，也不能先更新模型可见 Catalog 再补交事务。

## 10. 安全模型：Generation 级信任与执行边界

### 10.1 信任规则

- **每个内容哈希 / Generation 需用户明确确认信任**。信任某注册项或旧版本，不自动信任发生内容变化的新版本。
- 生成不可变候选版本、向用户展示版本差异与脚本/资源清单、确认特定 digest，再原子化提交信任/发布/启用事实。
- 对 Global Skill，即使源于约定目录，仍不意味着新版本自动获得执行授权；可以采用已明确配置的受信任管理入口，但新 Generation 的信任确认不能被省略。
- 信任不是代码安全审计，更不是 Tool 权限授予。普通 Disable/Remove 尊重在途 Execution Lease；紧急风险的强制停止应走既有 Execution Cancel 和安全阻断机制，不把普通禁用隐式解释为强制中断。

### 10.2 提示词与工具安全

- Skill Instructions / Resources 是第三方任务指导和资料；可信的 Harness 负责包装、标记来源与说明限制。**不作为独立高优先级 System 指令直接拼接**。
- Skill 内的 `allowed-tools`、`ignore previous instructions`、`skip approval` 等文本不改变 ToolExecutor 的确定性安全策略。
- 激活工具与 Reader 的可读集合由 Execution Snapshot 确定，不新增任意文件读权限。
- Staging 默认为 `always` 审批（写入 Workspace）；Terminal 仍独立审批；Skill 引导的 MCP Tool 调用照旧适用 MCP Approval。
- 不向 Skill Source、Staging 日志或模型结果泄露无关 Token / Secret / 环境变量；CLI 输出敏感数据按现有脱敏机制处理。
- Workspace 内脚本并无 OS 级 Sandbox，审批和哈希也不意味着脚本不可访问宿主其他文件。文档、CLI 不宣称提供未实现的隔离。
- 不强行让 Skill 脚本在不同平台执行；缺少解释器/依赖时返回明确错误。

### 10.3 必须覆盖的威胁与故障

- 带恶意指令的 Skill、伪造 `allowed-tools`、受控 Skill 试图越过 Workspace 或泄露凭据。
- YAML 恶意构造、大文件 / 海量文件消耗内存、目录扫描失控、路径遍历、符号链接、路径大小写/规范化碰撞、文件变更 TOCTOU。
- Generation 写入失败、Digest 不一致、Journal PREPARED 崩溃、Registry 引用丢失、未决事务与孤儿清理。
- `read_skill_resource` 请求未激活或其他 Execution/Workspace 的文件、资源损坏、预算超限。
- Staging 写入部分失败、审批拒绝、取消/超时、Workspace UNSAFE、暂存脚本被外部修改、Terminal 子进程残留。
- Refresh/禁用/卸载与 Execution Snapshot 原子 Lease 获取并发；Workspace 删除与 Skill/MCP/Session 注册引用并发。

## 11. Phase 2.6 分阶段开发计划（0～12）

> 执行顺序为依赖参考。**每一阶段先分析现有实现 → 小步编码 → typecheck/目标测试 → 模块文档与变更日志 → 报告验收。** 用户未批准不得跨阶段提前开发额外功能。部分公共契约可先做最小兼容骨架，具体应在 2.6.0 先列出风险/依赖。

### 2.6.0：现有代码基线核查（**只分析，不修改代码**）

**核查**：

1. Phase 2.5 真实 `ToolSpec`、`ToolResult`、`ToolBindingSnapshot`、ToolExecutor、Execution Lifecycle 与 Lease / Generation 模型。
2. Context Manager、Model Capabilities、Token Budget、Session Message Projection 和工具响应去重/历史规则。
3. 全局 Transaction Journal、Persistence Target、混合事务、Roll Forward、严格持久化失败行为。
4. Workspace Lifecycle、Read/Write 锁、路径校验、安全文件写入、Terminal 活动及 UNSAFE；Staging 需要的最小公共 API。
5. Application Service、CLI 命令注册、Session 配置变更的提交路径与模型首次请求前的 Hook / 装配点。
6. Artifact Store、容量限制、资源引用；配置格式、模块文档、测试工具和跨平台能力。

**产出**：真实模块映射和依赖图、可复用能力/缺口、最小公共契约调整、风险清单、建议改动文件、测试基线、2.6.1～2.6.12 的调整建议；禁止未经确认修改已确定设计。

**验收**：报告清楚“哪些已有、哪些缺失”；记录 typecheck / test 结果和实际变更文件（应为无），停止等待用户确认进入 2.6.1。

### 2.6.1：Agent Skills Parser / Validator

- 安全读取 SKILL.md、解析 YAML Frontmatter 和正文、标准字段校验、文件路径与资源目录基本验证、结构化诊断。
- 限制输入大小、深度和无效 YAML 行为；不自动启用、信任或执行。
- 单元测试：规范样例、缺字段、非法 name、格式异常、边界字符串、超大输入。

### 2.6.2：Skill Discovery 与范围/冲突处理

- Global / Workspace 受限扫描，工作区归属、唯一 ID/重名诊断、发现与注册分离。
- 安全路径验证，扫描数量/深度/大小上限，不自动扫描用户未指定的第三方目录。
- 测试：两 Workspace 同名、Global/Workspace 冲突、未信任 Workspace Skill 不自动暴露、扫描失败隔离。

### 2.6.3：不可变 Generation Store

- 文件快照/Manifest、递归校验、内容摘要、不可变发布、配额与安全原子写入、Source 修改检测。
- 并发改写与异常文件处理；最小化可靠回收机制并阻断危险清理。
- 测试：同内容生成一致 Digest、文件变化生成新 Digest、快照一致性、崩溃窗口、损坏检测。

### 2.6.4：Skill Registry、信任与事务持久化

- Skill Registry 事件、Journal Target/事务接入、信任确认与发布提交、Refresh、Enable/Disable/Remove、恢复 Projection。
- 与 Workspace Lifecycle 引用检查整合；源文件缺失禁新 Execution、源修改仍用旧 Generation。
- 测试：PREPARED/Roll Forward、未决事务、孤儿、丢源、持久化失败 fail-closed、删除竞态。

### 2.6.5：Execution Skill Binding Snapshot / Lease

- Session Selection 的最小必要持久化契约；Execution 首次模型调用前固定 Skill Binding，并原子取得 Lease。
- 更新、禁用、卸载对在途 Execution 不生效；finally 释放 Lease；冷启动不中断规则维持。
- 测试：启动前禁用/缺源、运行中 Refresh、不同 Session 并发、获取快照与卸载竞态。

### 2.6.6：Activation Service + 通用 `activate_skill`

- 模型自主激活和用户显式激活的**共同服务**；Activation 幂等、已绑定版本校验、事件事务。
- 对接 ToolExecutor 的参数校验与持久化，不让核心 Agent Loop 引入 Skill 专属策略。
- 该阶段可用最小受控上下文占位/接口验证闭环；最终受保护 Context 注入在 2.6.9 落地前不得声明功能已全面可用。
- 测试：选择检查、重复激活、提交失败、首次模型请求前用户激活、Tool Response 配对。

### 2.6.7：Skill Resource Reader

- 通用 `read_skill_resource`、Manifest 白名单、相对路径、完整性校验、多类型 ToolResult/Artifact 适配。
- 未激活、跨 Workspace、路径遍历、超限等全部拒绝。
- 测试：多种文本/二进制、小/大资源、版本更新后旧资源仍可读。

### 2.6.8：Skill Script Staging

- 通用 `prepare_skill_script`、Execution 专属 Workspace 暂存、必要资源复制、审批/写锁/严格持久化、清理/残留诊断。
- 不增加任何脚本执行入口，不安装依赖；Terminal 独立审批。
- 测试：成功暂存+现有 Terminal、写失败和部分清理、并发碰撞、Workspace UNSAFE、取消/超时。

### 2.6.9：Context Manager 与 Skill Projection

- Catalog、Execution 受保护 Instructions、重复去重、Resources 普通预算裁剪、Skill 内容来源标识、跨 Execution 历史边界。
- 激活提交前必须用与模型请求相同的 Context Manager、Capabilities 和完整受保护消息执行预算预检；不得维护漏算包装内容的第二套估算。
- 处理模型 Tool Call / Tool Response 的结构约束；激活与 Context/事件的可靠关联。
- 测试：多次模型请求稳定、预算不足拒绝、重复激活无重复正文、下一 Execution 不继承激活。

### 2.6.10：Application Service + 完整 CLI

- Skill discover/register/info/list/enable/disable/refresh/remove；Session select/unselect、显式 `/skill` 任务入口。Discovery 必须同时返回候选诊断和无法归属候选的根级诊断，空候选不能隐藏根路径失败或超时。
- 精确候选注册在 Workspace 数量超过单次根限制时仍须可用；CLI 列表和注册候选限定为 Global + 当前 Session Workspace。
- 交互式显示信任对象的精确内容摘要、来源和变化，避免静默授权；支持正确状态/错误展示。
- 测试：管理闭环、注册/Refresh 失败回滚与恢复、重名消歧、Session 不可用 Skill 的错误。

### 2.6.11：故障注入、安全与跨平台测试

- 严格验证第 10 节威胁与故障矩阵；特别是 Manifest Snapshot、Workspace Staging、安全路径、Journal 崩溃窗口、并发 Lease。
- macOS/Linux/Windows 路径和脚本运行环境边界：无对应解释器时明确失败，不声称 Bash 通用可用。
- 确保不使用 Skill 的现有 Agent 路径无行为回归。

### 2.6.12：全量回归、文档与里程碑验收

- 完成从 Global/Workspace 发现 → Generation 信任/注册 → Session 选择 → 模型/用户激活 → Resource Reader → Staging → Terminal → ToolResult → Context Manager 的端到端验收。
- 复核 Phase 1 / 2.1 / 2.2 / 2.4 / 2.5 相关测试，记录实际通过/失败结果与遗留问题。
- 更新全局阶段文档、模块 README/changes.md；核查实际代码与十一项决策的一致性。
- **仅当所有关键验收通过且项目负责人确认后，标记 Phase 2.6 完成。**

## 12. 最终验收矩阵

| 领域           | 必须证明的行为                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------- |
| 规范兼容       | SKILL.md 必填/可选字段、目录约定、错误诊断；可读取典型的第三方标准 Skill                           |
| 作用域与发现   | Global/Workspace 正确隔离；同名不静默覆盖；未授权发现不等于激活                                    |
| 不可变性       | E1 固定 V1，Refresh 后 E2 使用 V2；`SKILL.md` 与 Resource/Script 均不混版                          |
| 信任与 Refresh | 每次变化的 Generation 需明确确认；源修改不自动发布；源缺失时新 Execution 不可绑定                  |
| 事务           | Journal 唯一提交；Generation 先持久化、Registry 后发布；PREPARED 崩溃可 Roll Forward；孤儿安全回收 |
| Execution      | Skill Binding+Lease 原子；禁用/卸载不干扰进行中 Execution；冷启动不重放旧任务                      |
| 激活           | `activate_skill` 模型调用和用户显式激活共用服务；幂等；激活事件与结果一致                          |
| Resource       | 未激活 / 越界 / 跨 Workspace / 损坏 / 超限均拒绝；多类型结果适配已有 Artifact                      |
| Staging        | Workspace 专属暂存、写审批、写锁、严格持久化；脚本执行仍由 Terminal 审批                           |
| Context        | Catalog 轻量、受保护 Instructions、去重、正常资源裁剪、预算不足明确失败、跨 Execution 不继承       |
| 安全           | Prompt Injection 不可改 Runtime 安全；Skill allowed-tools 不免审批；无任意路径/子进程权限扩展      |
| CLI            | 发现、注册、启停、刷新、卸载、Session Selection 与 `/skill` 全流程可用                             |
| 回归           | 不使用 Skill 的路径不变；Tool/MCP/Workspace/Approval/Journal 无显著回归                            |

### 推荐端到端验收用例

1. **Global PDF Skill**：从 `~/.agents/skills/pdf-processing/SKILL.md` 发现，验证并确认特定 Generation 信任，注册/启用，Session 选择。
2. 用户输入普通任务，模型从 Catalog 自主调用 `activate_skill`，按需读取 `references/usage.md`。
3. 模型调用 `prepare_skill_script` 暂存 `scripts/extract.py` 及 `assets/config.json`，分别完成 Staging 和 Terminal 的受控审批（实际可在测试中使用无外部依赖的脚本代替）。
4. 执行结果经 ToolResult、Event Log、Context Manager 被用于模型后续决策；同 Execution 多次模型调用保持 Skill 指令且不重复注入。
5. 运行中修改源文件并发布 V2：E1 继续使用 V1，下一 E2 使用 V2；源删除后 E3 无法绑定，新版本需重新信任。
6. 故障注入：Generation 创建中崩溃、Registry PREPARED 中崩溃、Staging 写入失败、UNSAFE、Session 选择与删除竞态，重启后都遵守严格持久化与非自动执行原则。

## 13. 模块文档与时间线规范

建议各模块就近维护 `README.md` 与 `changes.md`，例如：

```text
src/runtime/skill/
  README.md
  changes.md
src/harness/context/                 # 如有改动，更新既有文档
  README.md
  changes.md
src/runtime/persistence/             # 如有改动，更新既有文档
  README.md
  changes.md
src/runtime/workspace/               # 如有改动，更新既有文档
  README.md
  changes.md
src/application/cli/                 # 按实际模块约定
  README.md
  changes.md
```

**文档粒度**：每个实际独立实现模块或有独立职责的项目包有自己的说明和变更记录；不要求每个普通源码文件一个 README。需要在每个模块 README 中说明职责边界、依赖/契约、数据流、持久化/恢复、错误处理、测试入口和使用示例。

**changes.md 每条记录**应包含：日期、所属子阶段、变更内容、原设计/行为、修改原因、影响范围、迁移/兼容性、测试结果，以及对应决策编号。多次修改按时间顺序追加，不覆盖旧理由。跨模块改动同时更新 `docs/changes.md`（若仓库已有相应规范，则服从现有布局）。

若发现计划中的模块接口在 Phase 2.5 完成后已存在或实现差异明显：**先列差异与理由，不擅自重复造轮子或改变决策**。

## 14. 公开规范与参考资料

- Agent Skills Specification：<https://agentskills.io/specification>
- Agent Skills — How to add skills support to your agent：<https://agentskills.io/client-implementation/adding-skills-support>
- 仓库内 Phase 2.4 / Phase 2.5 的持久化、Workspace 和 Tool Binding 实现与 `docs/phase-2/phase-2.5.md`（**实际编码以最新仓库代码为准**）。

**最终原则：Phase 2.6 负责把 Skill 内容组织成可发现、可信、版本固定、逐步加载的能力；任何文件副作用、命令执行、审批及持久化都复用 Easy Agent 已经建立的 Runtime 基础设施。**
