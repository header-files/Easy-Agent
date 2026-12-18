# Easy Agent — Phase 2.5：MCP Tools 集成、动态管理与可靠执行

> **状态**：**Phase 2.5.0～2.5.11 已于 2026-12-02 完成 darwin 验收**；十三项设计决策保持不变。完整证据与未验证平台见 [`phase-2.5-acceptance.md`](phase-2.5-acceptance.md)。
> **日期**：2026-11-30  
> **仓库目标路径**：`docs/phase-2/phase-2.5.md`\
> **前置基线**：项目负责人确认 Phase 1、Phase 2.1、Phase 2.2、Phase 2.4 已开发完成；**Phase 2.3 HTTP API / SSE 仍暂缓**。本阶段通过现有 CLI / Application Service 验收，不要求 HTTP 服务端。  
> **核验边界**：本文依据已确认的设计与此前 Phase 2.1 / 2.2 / 2.4 方案编写，**没有直接审查当前仓库源码**。目录名、接口、枚举、CLI 命令、依赖版本与测试脚本应由 Coding Agent 先对照实际代码核查。本文的类型与配置均为**逻辑示例，不是强制新增同名公共接口**。  
> **设计准则**：Harness 提供通用契约与协作边界；Runtime 提供 MCP Client、适配与生命周期实现；Agent Loop 只使用既有 Tool 契约；Composition / Bootstrap 负责装配。**不为 MCP 重建第二套 ToolExecutor / Approval / Event Log / Context Manager**。

## 1. 阶段目标、交付与非目标

### 1.1 目标

让 Easy Agent 连接外部 MCP Server，发现与调用其 Tools，并做到：

1. 同时支持 `stdio`（本地受管理子进程）和 `Streamable HTTP`（远程 Client），支持 MCP Legacy / Modern 两代协议。
2. Runtime 启动时加载已启用 MCP Server 配置、建立连接、发现 Tools 并统一注册到现有 ToolRegistry；连接失败按 Server 隔离。
3. MCP Tool 与内置 Tool 共用 ToolSpec、ToolHandler、ToolRegistry、ToolExecutor、Tool Approval、超时取消、Agent / Session 工具选择和 Agent Loop。
4. Runtime 级支持动态注册、配置更新、启用、禁用和卸载；在途 Execution 使用能力快照，旧 Generation 延迟释放。
5. 在 Phase 2.4 已有全局 Transaction Journal 上持久化 MCP Server Registry；保留工具调用的完整事实与完整多类型 ToolResult，大结果使用 Artifact Store。
6. 支持显式 Workspace 绑定和读写协调；MCP 写调用执行结果不确定时按保守策略阻断 Workspace，重启后保持 `UNSAFE`。
7. 客户端只声明真实实现的能力；未实现的 Sampling、Elicitation、Roots 等请求明确失败，不自动开启多轮输入或模型调用。
8. CLI / Application Service 可管理 MCP Server、查看状态/工具并在 Session 中选用 MCP Tool；实际入口遵循仓库已有交互结构。

### 1.2 非目标（禁止未经确认提前开发）

- **不实现 Phase 2.3**：Easy Agent 对外提供的 HTTP API / SSE / Web 服务端；**MCP Streamable HTTP 客户端与之无依赖**。
- **不实现 Phase 3**：Follow-up、Steer、持久化队列恢复、自动恢复历史 Execution、任务自动补偿/重试。
- 不实现 MCP Resources API 的独立发现/读取/订阅、Prompts API、Sampling、Elicitation UI、Roots、Tasks 扩展、MCP Apps、Skills over MCP 或完整交互式 OAuth。
- 不自动拉取 ToolResult 中的资源链接；**保留资源链接本身**属于本阶段 ToolResult 处理范围。
- 不为 MCP 新增独立 Tool Permission 体系，不使用 MCP 注解自动授权；不把 Approval 或 Workspace 写锁宣称为隔离外部 MCP Server 的 Sandbox。
- 不建立数据库/Redis、分布式多进程协调、Snapshot 或复杂 Secret Vault；凭据引用可对接现有安全配置/环境变量。
- 不以 MCP 集成为理由统一重写 Model Provider 多模态协议；以现有模型 Capabilities 做能力适配与明确降级。

## 2. 十三项已确认设计决策（强制基线）

| #   | 主题           | 已确认结论                                                                                                                                            |
| --- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Transport      | 同时实现 **stdio**、**Streamable HTTP**。                                                                                                             |
| 2   | 初始化         | Runtime 启动时连接已启用 Server、发现 Tools，并通过 MCP Tool Adapter 发布到现有 ToolRegistry；MCP Client Runtime 级共享。                             |
| 3   | 故障与重连     | 每个 Server 独立故障隔离、自动退避重连；**连接恢复不等于自动重放 Tool Call**。                                                                        |
| 4   | Tool 命名      | 统一 `mcp__serverId__toolName`，内部保留原始 MCP Tool Name 映射；规范化需检测冲突与长度。                                                             |
| 5   | Approval       | 所有 MCP Tool 默认 `always`；用户可显式配置 `never`；不依赖 MCP annotations 自行免审批。                                                              |
| 6   | Workspace      | MCP Tool 默认不关联 Workspace；可信 Server 可显式绑定**固定 Workspace** 并声明 `read` / `write`，复用现有 WorkspaceAccessCoordinator。                |
| 7   | 取消、不确定性 | 复用 ToolExecutor 超时与取消；结果不确定不自动重试；关联 Workspace 的 MCP **写**调用持久化活动记录，不确定结束或重启发现未结束活动 → `UNSAFE`。       |
| 8   | 热插拔         | 支持运行时注册/启用/禁用/卸载；Execution 固定 ToolSpec / Handler / Generation，旧资源引用归零后延迟释放；外部 Server 不兼容旧 Schema 时返回明确错误。 |
| 9   | 配置持久化     | **独立 MCP Registry + 全局 Transaction Journal**；初始文件用于首次 Bootstrap，后续 Registry 为动态配置事实来源；重启后重建连接和工具目录。            |
| 10  | ToolResult     | 保留完整文本、图片、音频、结构化内容、资源链接等结果；大内容进 Artifact Store；Context Manager 根据能力和预算生成模型可见内容。                       |
| 11  | 协议范围       | 本阶段只实现 **MCP Tools 闭环**，高级能力暂不实现。                                                                                                   |
| 12  | SDK/版本       | 使用官方 TypeScript SDK **v2**（`@modelcontextprotocol/client`），兼容 Legacy / Modern；HTTP 默认 `auto`、stdio 默认 `legacy`，可显式选择协议模式。   |
| 13  | 服务端主动交互 | Client 只声明已实现能力；关闭 `input_required` 自动完成；不支持的交互请求明确拒绝，**调用级隔离**，保留持久化和 UNSAFE 约束。                         |

以上均为已确认决策；**遇到真实代码冲突或后续阶段范围时，先提交影响分析、请求项目负责人确认，不得擅自修改阶段目标。**

## 3. 设计分层与模块职责

```mermaid
flowchart TD
    CLI["CLI / Application Service"] --> S["Session / Execution Engine"]
    S --> L["Agent Loop"]
    L --> TR["既有 ToolRegistry + ToolExecutor"]
    TR --> AP["既有 ApprovalService / Timeout / Cancel"]
    AP --> TH["ToolHandler"]
    TH --> BT["Builtin Tools"]
    TH --> MT["MCP Tool Adapter / Handler"]
    MT --> CM["MCP Client Manager"]
    CM --> SD["SDK v2 Client / Protocol Negotiation"]
    SD --> ST["stdio"]
    SD --> HT["Streamable HTTP"]
    ST --> LS["Local MCP Server"]
    HT --> RS["Remote MCP Server"]
    CM --> TD["可发布的 Tool Directory / Generation"]
    TD --> TR
    MR["MCP Registry"] --> CM
    J["Phase 2.4 Global Transaction Journal"] --> MR
    TR --> EV["Session Event Log"]
    TR --> WA["WorkspaceAccessCoordinator"]
    WA --> WR["Workspace Registry / MCP Activity"]
    TR --> AR["Artifact Store"]
    EV --> CX["Message Projection / Context Manager"]
    AR --> CX
    CX --> L
```

| 组件（建议职责）                | 负责                                                                    | 不负责                               |
| ------------------------------- | ----------------------------------------------------------------------- | ------------------------------------ |
| MCP Config / Registry           | Server 配置、启用状态、凭据引用、Workspace 绑定及审批配置；Journal 提交 | 保留连接对象/网络临时状态/明文密钥   |
| MCP Client Manager              | Server 生命周期、失败隔离、重连、Transport、连接代次、优雅关闭          | 模型推理策略、独立工具执行引擎       |
| MCP SDK Adapter                 | 统一 SDK v2 Client 接口、Legacy/Modern、分页、工具变化通知、协议错误    | 自行实现 MCP 协议或替代 SDK          |
| MCP Tool Adapter                | 名称映射、Schema 验证、ToolSpec/Handler/Result 转换                     | 绕过 ToolExecutor、Approval、Journal |
| Tool Directory / Generation     | 原子发布可用工具定义；Execution 固定能力快照；旧代次生命周期            | 悄悄更新在途执行的工具契约           |
| Workspace Integration           | 配置级固定关联、读写锁、持久化写操作 intent、UNSAFE                     | 提供外部 Server 文件系统强隔离       |
| Artifact Store / Result Adapter | 持久化二进制与超大结果，返回不可变引用；提供模型内容投影                | 静默删减原始业务结果                 |
| Composition / CLI               | 恢复配置、装配、管理命令、展示 Server/工具状态                          | 直接控制协议重连、直接记录 Journal   |

**优先复用**现有工具定义、调度、审批、Session Write Coordinator、Journal、Workspace 生命周期锁、Message Projection 和 Context Manager；最小化公共契约变更，避免 MCP 细节泄漏进入 Harness 核心。

## 4. SDK、Transport 与协议兼容

### 4.1 依赖和环境

- 使用 `@modelcontextprotocol/client` **v2 稳定线**。文档整理时官方包文件标记为 **2.4.0**，`engines.node >=20`；实际安装时以锁文件可解析版本为准，锁定并验证已安装 SDK 的导出和行为，不使用未经测试的浮动升级。
- Stdio SDK 入口示例：`@modelcontextprotocol/client/stdio`；Streamable HTTP 使用 SDK 提供的客户端 Transport。不要自行启动一个与 SDK Stdio Transport 重复的子进程。
- 配置内部语义：`protocol.mode = auto | legacy | modern`。具体映射到 SDK v2 的 `versionNegotiation.mode`：`'auto'`、`'legacy'`、`{ pin: '2026-07-28' }`。
- 默认：`stdio` → `legacy`；`streamable-http` → `auto`。stdio `auto` 探测可能额外启动短期子进程，必须验证资源清理。
- Legacy 使用 `initialize`；Modern 通过 `server/discover` 等新版协议流程；全部委托 SDK。**不要用 MCP Client Manager 硬编码握手、请求 `_meta` 或特殊 HTTP Header。**
- `2025-11-25` 及更早已协商版本属于 Legacy；`2026-07-28` 属于 Modern。旧 HTTP+SSE Transport **不在本阶段范围内**。

### 4.2 最小内部连接抽象（伪代码）

```typescript
interface McpConnection {
  listTools(): Promise<readonly McpToolDefinition[]>; // 处理分页和上限
  callTool(input: {
    originalName: string;
    arguments: Record<string, unknown>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<McpCallOutcome>;
  onToolsChanged(listener: () => void): Unsubscribe;
  close(): Promise<void>;
}
```

这是 Easy Agent 自己的**SDK 适配边界**；不要求 SDK 恰有同名方法。分页、取消、通知、错误和结构化结果必须由实现映射，SDK 类型不要直接扩散到 Agent Loop。

### 4.3 服务端主动交互 / 能力声明

- Client 仅声明 SDK/当前实际已实现的客户端能力。未实现 Elicitation、Sampling、Roots 时，不注册它们的业务 Handler，也不声称支持。
- Modern 连接显式配置 `inputRequired.autoFulfill = false`；不使用 `allowInputRequired` 绕过本阶段限制，不自动发起额外交互轮次。
- Legacy 收到未支持的 server→client 请求时，按照 SDK/协议返回明确方法或能力错误；单个 Tool Call 失败，不默认禁用整个 Server。
- Modern `input_required` 转明确不支持错误；记录“请求已发出但结果可能不确定”，尤其写工具要遵守 UNSAFE。
- 正常 Progress、工具变化通知及 SDK 协议维护逻辑不是 Elicitation，不应误阻断。

## 5. MCP Server 配置、Registry 与启动

### 5.1 示例配置（字段需适配仓库现有 Config Loader）

```yaml
mcp:
  servers:
    filesystem:
      transport: stdio
      command: npx
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/projects/demo']
      protocol: { mode: legacy }
      enabled: true
      workspace:
        id: project-a
        defaultAccess: write
        toolAccess:
          read_file: read
          list_directory: read
          write_file: write
    github:
      transport: streamable-http
      url: https://example.com/mcp
      protocol: { mode: auto }
      enabled: true
      headers:
        Authorization: 'Bearer ${MCP_GITHUB_TOKEN}' # 保存变量表达式，不保存解析后的值
  approval:
    default: always
    tools:
      mcp__github__search: never
```

**配置安全**：命令、工作目录、URL、Header、凭据引用必须由受信任的本地配置或管理操作提供；模型**不能**通过 Tool 参数自行注册 MCP Server 或动态选择任意可执行命令/URL。日志与 Event Log 严格脱敏 Token、认证 Header、敏感环境变量，不传递任意宿主环境到 stdio 子进程；远程 URL 采用明确的目标限制/重定向与凭据转发策略（至少禁止跨来源转发凭据），必要时拒绝不安全配置。

### 5.2 Registry 记录

建议存储位置：`data/mcp/registry.jsonl`，由 Phase 2.4 全局 Journal 做**唯一提交判定**。记录仅为示例：

```text
mcp/server_registered
mcp/server_updated
mcp/server_enabled
mcp/server_disabled
mcp/server_removed
```

要求：

1. 固化 Server ID、Transport、参数、协议模式、启用状态、凭据**引用**、Workspace 关联、工具访问/审批配置及必要 schemaVersion。
2. **不持久化** Client 对象、连接瞬态、`CONNECTING/RECONNECTING`、本次自动探测的协议选择、运行中的 Generation 引用计数；这些在启动后重新建立。
3. 不把动态 MCP 配置事实写进任何一个 Session Event Log；Session Event Log 仍记录真实的 `tool/call`、`tool/result`、Execution 事实以及执行时确定的工具标识/代次/参数 Schema 版本等追溯信息。
4. 首次启动的初始配置可导入 Registry；一旦 Registry 已初始化，动态状态由它决定；之后修改初始 YAML 不得静默覆盖 Registry，配置更新必须走显式管理操作。
5. 操作严格遵循 Journal 的 `PREPARED → Operations → COMMITTED`，提交未确认不更新已发布目录；提交结果不确定先恢复/核查原事务，不重复生成新事务。
6. Workspace 删除前同时检查 Session 与 MCP 配置绑定引用。**即使 Server 为 DISABLED，也保留绑定引用**；正处于 DRAINING 的旧 Generation 也不得释放仍在使用的资源引用。

### 5.3 冷启动顺序

```mermaid
flowchart TD
    A["Bootstrap"] --> B["Phase 2.4 Journal Roll Forward"]
    B --> C["恢复 Workspace Registry + Session Event Logs"]
    C --> D["恢复/初始化 MCP Registry"]
    D --> E["校验 Workspace 引用及配置"]
    E --> F["构建 MCP Client Manager"]
    F --> G["并发连接 ENABLED Servers（受限）"]
    G --> H["Tools 分页发现/验证/规范化"]
    H --> I["原子发布 Tool Directory"]
    I --> J["开放 CLI / Application Service 接收任务"]
```

- 本阶段首次 Registry 初始化需要与 Workspace 引用检查/提交协调，防止导入时引用已删除 Workspace。
- 单个 MCP Server 连接失败**不妨碍其他 Server 和内置工具使用**；Server 保留 `UNAVAILABLE` 并自动重连。
- **全局 Journal 未恢复/不可用**时不能绕过它开始依赖新持久化事实的执行。Workspace UNSAFE 未确认恢复前阻断其读写。
- 已中断的 Execution **不会恢复运行**，也不会恢复旧 Generation 的进程/HTTP 请求；Execution 快照在运行中使用，历史仅保留可追溯事实。

## 6. MCP Client Manager、连接状态和重连

### 6.1 连接生命周期

```mermaid
stateDiagram-v2
    [*] --> CONNECTING
    CONNECTING --> CONNECTED: tools/list 完成并校验
    CONNECTING --> UNAVAILABLE: connect/list 失败
    CONNECTED --> UNAVAILABLE: 连接失效
    UNAVAILABLE --> RECONNECTING: 退避计时/人工触发
    RECONNECTING --> CONNECTED: 重新发现并发布
    RECONNECTING --> UNAVAILABLE: 重连失败
    CONNECTED --> DRAINING: 用户禁用/卸载/配置替换
    DRAINING --> CLOSED: 引用释放且活动安全清理
    UNAVAILABLE --> CLOSED: Runtime 结束/已移除
    CLOSED --> [*]
```

- 状态是**逻辑运行时状态**，与 MCP Registry 中的 ENABLED/DISABLED/REMOVED 持久化配置状态不同。
- Streamable HTTP 不一定存在长驻 TCP 连接；不能把一次 HTTP 响应完成视作 Server 断连。应依据 SDK 状态/请求错误判定失效。
- 重连采用有上限指数退避及抖动，限制同时重连数量，避免无限紧循环；用户可从现有交互层显式发起重连。
- `401/403` 等认证失败单独分类并显示清楚原因，避免把认证失败误认成协议版本不兼容或无限高频重试。
- 连接恢复后必须重新发现工具并校验版本，原调用的 `tools/call` **绝不自动重发**。
- Server 重新启动时需清理旧 Transport/stdio 子进程；关闭失败记录可观测错误，不能直接声称资源全部清理。

### 6.2 分页与工具目录变化

- 完整处理 `tools/list` 分页、下一页游标异常/循环、最大页数/工具数、单项 Schema 限制；失败时不可发布半成品目录。
- 监听 SDK 可用的 Tools List Changed 机制；刷新时构建新目录，校验通过后**原子发布**，不原地修改模型已持有的 ToolSpec。
- **新增 Tool**：新 Execution 可选择；**移除 Tool**：新 Execution 不可选，历史选择保留；**Schema 变化**：发布新版本，运行中 Execution 固定旧定义，服务器不兼容旧版时明确失败。
- 连接断开期间：保留用于诊断/历史的旧描述，但新 Execution 不应将不可调用的 Tool 宣称为可用；重新连接后再发布。

## 7. Tool 命名、映射、Execution 快照与热插拔

### 7.1 命名约束

统一语义名称：`mcp__{serverId}__{toolName}`。不能简单假定所有 serverId/toolName 都符合模型函数名限制：

- 在**注册时**统一验证可用字符、长度（例如兼容仅允许有限字符、64 长度上限的 Provider）、空名、保留前缀和规范化冲突；在同一模型 Tool Registry 中保证唯一。
- 优先要求用户配置可用的稳定 Server ID；对原始 Tool Name 的特殊字符按一个**固定、可逆或确定性带冲突检测**的规范化策略处理，必要时使用稳定摘要；不进行静默截断，也不因其他 Server 加入而改变既有工具名称。
- 一直保留 `registeredName → serverId + originalToolName + generationId/toolRevision` 映射；发送 MCP 请求使用 **originalToolName**，不向 Server 发送带前缀的 Easy Agent 名称。
- 工具名称映射需要经过测试覆盖 `a.b` / `a-b` / `a_b`、大小写、超长 Unicode 与摘要碰撞处理，不能仅凭简单字符替换认为安全。

### 7.2 能力快照与原子发布

```typescript
interface ExecutionToolBinding {
  registeredName: string;
  serverId: string;
  originalName: string;
  generationId: string;
  toolRevision: string;
  toolSpec: ToolSpec;
  handler: ToolHandler;
}
```

- **Execution 创建/开始时固定工具集合**，其 ToolSpec、Schema、调用 Handler 与 Generation 引用保持稳定；具体快照形成时点须与现有 Execution 创建流程和模型首次请求对齐。
- ToolExecutor 调用不可重新按名称查找**最新** Handler。优先在通用 ToolExecutor/ExecutionContext 增加只读 Binding 机制；不要为 MCP 新造并行执行器。
- 动态注册/更新：验证配置，持久化，再连接和发现，最后原子发布。发布与新 Execution 取快照需互斥或使用一致性版本快照。
- 禁用：提交事实后停止对**新** Execution 发布；旧 Execution 使用已固定 Binding；不是强制中止/安全撤销。紧急停止或凭据泄露等强制撤销属于不同的安全操作，不得与普通 disable 混淆。
- 卸载：停止新引用，旧 Generation 标记 DRAINING；引用归零、在途请求结束且 Workspace 安全清理达标后关闭；不能无限等待而无超时和错误呈现。因故未能清理时记录并按保守状态处理。
- 对远程 HTTP Server 无法保证旧协议版本/Schema 仍可用；不兼容时返回专门的 Tool Contract Changed/Unavailable 错误，**不自动转换旧参数或重试**。
- MCP Server 发生故障不意味着该 Server 所有 Execution 必须失败；只影响实际需要调用不可用工具的步骤，仍由通用 Agent Loop 错误策略决定后续流程。

## 8. Approval、Tool Executor、Timeout/Cancel

### 8.1 统一执行链

```mermaid
flowchart TD
    A["Agent Loop Tool Call"] --> V["ToolExecutor 参数解析 + Schema 校验"]
    V --> AP["ApprovalService（默认 always）"]
    AP --> LOCK["WorkspaceAccessCoordinator（如有绑定）"]
    LOCK --> INTENT["按 Phase 2.4 提交 tool/call / MCP write intent 等前置事实"]
    INTENT --> CALL["MCP Tool Handler → SDK callTool"]
    CALL --> END["统一 Outcome + 持久化 tool/result / activity settled 或 unsafe"]
    END --> REL["按安全条件释放锁与返回 ToolResult"]
```

**说明**：逻辑图用于表达前置提交与权限/安全边界，不代替实际 Phase 2.4 对 `tool/call` 和活动意图的原子事务设计。凡需同时提交的前置事实优先采用**一个全局 Journal 事务**，不要对执行顺序作出不存在的原子性保证。

- MCP Tool 默认 `always`，可信管理员可显式配置 `never`。未配置、无效配置、工具 Schema/来源信任前提实质变更时必须保守处理，不默默保留过期豁免。
- 实现使用通用 tool/invocation 持久化阶段：请求前 not_invoked，外部边界前先提交 dispatching/outcome_unknown，确认分类随 tool/result（及写 settled）原子提交；旧日志缺少阶段时标记 unclassified。不能从结果是否存在推断不确定性。
- 审批绑定具体 Tool Call/参数；审批等待期不持有 Workspace 操作锁；Session 选择工具不等于批准每次调用。
- 统一 ToolExecutor 的排队超时、执行超时、AbortSignal、Execution 取消；取消传到 SDK 但**不保证 Server 已停止运行**。
- `isError: true` 表示 Server 确认返回工具错误；网络中断、超时、取消和某些协议异常属于 `OUTCOME_UNKNOWN` 或基础设施故障；不能混为普通工具结果。
- `ToolExecutor` 已实现的 Session Event Log 严格持久化规则必须继续生效：调用事实未 COMMITTED 不能发外部请求；结果提交失败不进入下一 Step。

### 8.2 Workspace 绑定与保守活动处理

- 默认 `workspaceAccess: none`；只有可信配置显式设置 `workspaceId` 及访问声明时才参与 WorkspaceAccessCoordinator。
- Server 配置关联的是**固定** Workspace；使用该 MCP Tool 的 Session 应与 Workspace 绑定匹配，不允许根据模型参数或 Session 动态改绑 Server 进程。
- `read` / `write` 声明来自 Easy Agent 可信配置，不采信 Server 自称只读；未知声明保守按 `write` 处理。
- 关联 Workspace 的 MCP 写操作：**先持久化 intent，再真正发出 MCP 调用**；正常结束且确认无未受管理的后台工作时，可靠提交 `tool/result` + `mcp_call_settled` 等终结事实后解锁；确认不了结束时写入 `workspace/unsafe`，在进程内立即阻断后续 Workspace 读写。
- `UNSAFE` 必须保留失败语义：即使活动状态写入失败，也不能在内存放行；Journal 故障按 Phase 2.4 fail closed。
- 冷启动重放 Workspace Registry，存在尚未 settled 且未被**后续经用户确认的恢复事实**覆盖的 intent → UNSAFE；后续新 intent 仍可再次触发 UNSAFE。复用 Phase 2.4 对 Terminal intent 的恢复标记/时间线规则。
- 对未绑定 Workspace 的 MCP Tool：保留结果不确定与审计，不自动重试；不凭空声称能锁定外部 DB、GitHub、远程文件系统。
- 对可信只读 MCP Tool：结果不确定可以不触发 Workspace UNSAFE，但不能假定可安全重试未确认请求。
- 仅收到 MCP 响应不一定证明所有服务器后台写入已结束；对于明确异步写入工具，必须有可信“工作已结束”的约定，否则走不确定/UNSAFE 分支。

### 8.3 活动记录逻辑结构

```typescript
interface McpWorkspaceActivity {
  activityId: string;
  workspaceId: string;
  executionId: string;
  toolCallId: string;
  serverId: string;
  originalToolName: string;
  generationId: string;
  access: 'write';
}
```

活动记录属于 **Workspace Registry 上已提交的业务事实**（或与现有 Registry 兼容的持久化结构），不另外设计一套提交协议；开始/结束/UNSAFE 与 Session 的 `tool/call` / `tool/result` 需要在 Journal 上形成明确、一致、可审计的事务边界。

## 9. ToolResult、Artifact Store 与模型可见内容

### 9.1 结果表示

- 原样保留 MCP 的 `content` 块顺序、类型与必要元数据，包括 Text、Image、Audio、Resource Link、Embedded Resource；保留 `structuredContent`（可为任意 JSON 值）与 `isError`。
- 完整结果是事实，**模型投影是派生视图**：Context Manager 决定是否注入文本、JSON、图片或降级占位；不能为了节省上下文而修改已提交 ToolResult 事实。
- 如果 content 中 JSON 文本与 structuredContent 重复，保留两份原始信息，但模型投影尽量避免重复注入。
- 如果 Provider 不支持某种模态，返回有事实依据的占位说明与 Artifact 引用，不让模型误以为已经理解图片/音频；不将 Base64 原样塞进文本。
- MCP Resource Link 不触发自动 `resources/read`，不跨阶段引入 Resources API。
- 大小、块数量、JSON 深度、二进制内容类型与单次操作总容量需要显式限制；超过接收上限时报告真实的**结果处理错误/不确定性**，不能静默截断后伪称完整持久化。

### 9.2 推荐文件组织

```text
data/
├── journal/transactions.jsonl
├── workspaces/registry.jsonl
├── mcp/registry.jsonl
├── sessions/<sessionId>/events.jsonl
└── artifacts/
    └── <artifactId>             # 不可变 Blob，配合哈希/长度/媒体类型元数据
```

大内容和二进制内容以 Artifact Store 为归宿；Event Log 保存结构化 ToolResult 以及不可变 Artifact ID / Hash / Size / MIME 信息。小文本可直接在事件中内联（阈值统一配置，并在验收中固定）。避免在 JSONL 中重复保存巨大 Base64。

**写入顺序（严格持久化）**：

1. 先对结果进行容量、数据合法性与类型验证；超额时保留调用已发生事实并报告无法可靠接收完整结果。
2. 大结果写临时文件，校验 Hash/Size，文件持久化并原子发布不可变 Artifact；必要时持久化父目录元数据。
3. 将完整结果元数据、Artifact 引用与 Session Event Log 业务事件（以及关联 Workspace 活动的终结事实）放入同一个或明确排序的全局 Journal 事务。
4. 仅在 Journal **COMMITTED** 后对 Agent Loop 宣称该工具结果可可靠使用。
5. 未提交/不确定事务留下的 Artifact 可能成为孤儿。GC 只对**已证实无任何 Prepared / Committed 事务引用**的对象执行；不能因事务结果不确定删除其可能正在被 Roll Forward 引用的数据。
6. 重启时投影应能校验 Artifact 引用与文件实际完整性；缺失或 Hash 错误 fail closed/显式报错，不能把空内容冒充原结果。

### 9.3 与 Context Manager 的接口

- Message Projection 遵循 Phase 2.4：跨 Execution 的对话历史只纳入**已成功提交完成**的 Execution；当前 Execution 使用已可靠提交的本次 ToolResult 推动下一 Step。
- Context Manager 使用现有 Token Budget 和 Model Capabilities 做裁剪、占位和多模态输入组织。
- 工具结果裁剪、缩略、摘要属于 Context 或正式提交摘要的范畴，**不能覆盖原始已提交结果**。
- 存在隐私与密钥泄露风险的工具输出必须在日志/展示层脱敏或受访问控制；完整保留 ToolResult 不表示可以无条件向模型、日志或任何 Session 公开内容。

## 10. 错误分类、事务与故障隔离

| 类别                    | 示例                                      | 行为                                                              |
| ----------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| Tool 业务错误（已确认） | MCP `isError: true`                       | 转换为 ToolResult 错误并持久化；是否继续由既有 Loop 策略判断      |
| 参数/Schema 错误        | 原始 Tool 不存在、参数无效                | 不执行外部调用；按现有 ToolExecutor 约束处理                      |
| Server 不可用           | 连接失败、Server 退出                     | 该 Server UNAVAILABLE；其他工具可用，退避重连                     |
| 结果不确定              | 超时、取消、传输断开                      | 不自动重放，保留不确定事实；关联 Workspace 的写调用按 UNSAFE 处理 |
| 能力不支持              | Sampling/Elicitation/Roots/input_required | 返回明确不支持错误；仅隔离本次调用；写副作用不确定时联动 UNSAFE   |
| Contract 已变化         | Server 不再支持旧 Schema                  | 旧 Execution 返回明确契约不兼容错误，不无声切新版                 |
| Artifact 持久化失败     | Blob 无法持久化、Hash 错误                | 停止依赖结果的后续 Execution Step；不能伪称成功                   |
| MCP Registry 提交失败   | server_disabled COMMITTED 未确定          | 不发布未确认变更；恢复/核查事务，停止冲突操作                     |
| Global Journal 故障     | PREPARED 或 COMMITTED 失败                | 遵守 Phase 2.4 fail closed，禁止绕过 Journal 继续运行             |

**绝对不能混淆**：

- “SDK 请求被取消”≠“Server 已停止执行”≠“外部副作用不存在”。
- “连接已重连”≠“原 Tool Call 应自动再执行”。
- “Workspace 已获得写锁”≠“MCP Server 被 OS 级沙箱限制在 Workspace 中”。
- “ToolResult 写入失败”≠“外部 Tool 没有执行”。
- “Server Disabled”≠“紧急安全撤销已发出的调用”。

## 11. CLI / Application Service 最小交互闭环

不能在 Phase 2.5 新建独立 HTTP API；管理入口复用现有 Application Service + CLI。建议至少提供以下**语义操作**（命令拼写应对照现有 CLI 风格确定）：

| 管理操作                         | 要求                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------- |
| Server List / Detail             | 查看 Server ID、Transport、协议策略、ENABLED/DISABLED、连接状态、错误摘要；不展示凭据明文 |
| Server Register / Update         | 校验可信配置、固定 Workspace 引用；事务提交后尝试连接并发现                               |
| Server Enable / Disable          | 正确持久化、发布/移除新 Execution 可见工具目录，旧代次正常排空                            |
| Server Remove                    | 正确处理已引用的 Generation、Registry 和 Workspace 绑定引用                               |
| Server Reconnect / Refresh Tools | 支持显式重连和工具列表刷新；不得重发旧 Tool Call                                          |
| Tool List / Detail               | 展示统一名字、来源、可用性、Approval、Workspace 关联和 Schema（可脱敏）                   |
| Session Tool Selection           | 复用原来 Session 工具选择；被禁用工具保留历史选择，新 Execution 不可使用                  |
| Tool Call Trace                  | 展示调用事实、错误类别、结果不确定性、Artifact 引用与审批历史                             |

MCP Server 配置与可用能力的变化不得自动更改 Session 既有历史事实；重启后未完成 Execution 仍按 Phase 2.4 识别为中断。

## 12. 推荐实施计划（每步独立验收）

> 推荐任务编号 **2.5.0～2.5.11**。每步必须先对照现有代码，复用既有能力，提交真实测试结果，再推进下一步。没有覆盖源码的情况下，以下文件路径与类名均为建议，实际代码由 Coding Agent 依据仓库检查决定。

### 2.5.0 — 基线核查与影响分析（必须先做）

- 阅读 `AGENTS.md`、项目架构/开发规范、Phase 1 / 2.1 / 2.2 / 2.4 的文档与模块 `README.md`、`changes.md`。
- 审查 ToolSpec / Handler / Registry / Executor、Execution 快照形成点、Session Tool Selection、Approval、Workspace 锁、UNSAFE 活动记录、Journal Operations、Message Projection/Context Manager、CLI/Composition。
- 确认 Node/TS/包管理器、Monorepo 依赖方向、当前 SDK/Provider 能力、已有 Storage、错误类型和模块职责。
- 输出**影响矩阵、复用清单、最小契约改造方案、现有测试基线**。如必须更改已确认设计，先请求确认。

**验收**：报告真实代码路径/接口与 Phase 2.5 改动点；标明已有功能、缺失能力及不改动范围。不得直接凭文档假设代码实现。

### 2.5.1 — MCP 配置模型与 SDK/Transport Adapter

- 添加官方 SDK v2 依赖并锁版本；定义配置 Schema、Client Adapter、Transport Factory。
- 实现 stdio / Streamable HTTP，protocol.mode: legacy / auto / modern、凭据引用解析/安全日志、受限初始化与连接关闭。
- 对 Legacy / Modern 建立 Mock/Fixture 连接测试；配置 `inputRequired.autoFulfill: false`，不声明未支持能力。

**验收**：两种 Transport 都能在 CLI/本地集成环境连接到测试 Server；legacy/modern 协商符合配置；认证失败清楚；可关闭资源且无未管理 stdio 进程。

### 2.5.2 — MCP Client Manager 与工具发现

- 实现 Server 级连接管理、状态、退避重连、故障隔离；按 Runtime 生命周期共享 Client。
- 工具发现处理全部分页、上限、变化通知、刷新/原子目录发布；断连时工具不对新 Execution 冒充可用。

**验收**：三 Server 中一个失败不影响其他两个；连接恢复后刷新目录且不会自动重放旧 Tool Call；分页异常不发布半成品。

### 2.5.3 — Tool Adapter、名称映射与通用 Executor 集成

- 统一命名、冲突与长度检查、原始名映射；实现 MCP Tool Handler、Schema 校验、ToolSpec/ToolResult 适配。
- MCP Tool 经过现有 ToolRegistry / ToolExecutor / Approval / Session Tool Selection；不单独写 Agent Loop 分支。
- 验证跨不同 Provider 的模型可调用工具名兼容性，参数在 ToolExecutor 统一校验。

**验收**：一轮真实的 `LLM → ToolExecutor → MCP tools/call → ToolResult → LLM` 闭环；两个 Server 同名工具不冲突；未批准不调用 Server。

### 2.5.4 — Execution 能力快照与热插拔

- 改造或复用通用 Execution Tool Binding 快照；Handler 与 ToolSpec 同版本绑定。
- 实现 Server Generation、更新、禁用、卸载与 DRAINING 引用管理；新 Execution 使用新目录，旧 Execution 保持自己的能力契约。
- 区分新 Execution 对已禁用工具的不可用与老 Execution 的既有引用；处理远程 Schema 演进失配。

**验收**：旧 Execution 在禁用后仍可正常结束；新 Execution 不再获取禁用工具；卸载不提前破坏在途调用；结束后资源正确关闭；外部不兼容不自动迁移参数。

### 2.5.5 — MCP Registry 与 Workspace 引用协调

- 复用 Phase 2.4 Journal，新增 MCP Registry、Replay 和 Projection；首次 Bootstrap 导入、显式动态变更。
- 与 Workspace 生命周期协调串联注册/更新/删除，检查 Session 与 MCP Server 双重引用。
- 验证 disabled Server 的 Workspace 绑定保留、Registry 变更提交失败与并发创建/删除冲突。

**验收**：注册、禁用、更新后重启状态一致；不从 YAML 偷偷覆盖 Registry；Journal 未 COMMITTED 的操作对外不可见；无法删除被 MCP Server 引用的 Workspace。

### 2.5.6 — Tool Timeout / Cancel / UNSAFE 与活动记录

- 调用统一 ToolExecutor 超时取消，不重复实现 Tool 队列。
- 区分普通 `isError`、连接错误、超时/取消及结果不确定；不自动重新发送请求。
- 关联 Workspace 的 MCP 写 Tool：持久化意图和终结/UNSAFE，遵循现有 Workspace 锁和 Journal；冷启动识别未结活动。

**验收**：崩溃在 intent 后触发 UNSAFE；调用超时、断连、取消后禁止再次自动执行；Journal 失败时 fail closed；经人工确认恢复后重启不误判已覆盖旧活动。

### 2.5.7 — ToolResult 模型与 Artifact Store

- 转换/保存 Text、Structured JSON、Image、Audio、Resource Link / Embedded Resource 以及 `isError`。
- 大结果不可变 Blob 持久化、Hash/Size/Content Type、Event 引用、原子发布、容量限制与孤儿清理安全边界。
- 保证 Session tool/result 与关联 Workspace 的活动终结在可靠提交边界内相互一致；保留完整原始数据。

**验收**：重启后可恢复原始多类型结果且 Hash 一致；写失败不会产生成功事件；未引用/未提交 Blob 可被安全识别但不错误删除 Roll Forward 需引用的内容。

### 2.5.8 — Context Manager 多内容类型投影

- 根据模型 Capabilities 和 Token Budget 构建模型可见工具结果。
- Text/JSON 正常使用；图片/音频在当前 Provider 支持时传递，否则明确降级并保留 Artifact；避免 JSON 重复注入。
- 严格沿用 Phase 2.4 Message Projection 与正式摘要规则。

**验收**：大结果裁剪不修改 Artifact/原始 Event；不支持图片的模型不会收到 Base64 冒充文字；成功 Execution 重启续聊不丢 ToolResult 事实。

### 2.5.9 — CLI / Application Service 管理与可观测性

- 在既有交互入口提供 Server 注册/查看/更新/启停/卸载/重连/工具列表与错误查询；Session 能选择 MCP Tool。
- 操作和日志对凭据脱敏；展示实际连接/工具版本与不可用原因，不向用户虚报已连接或持久化成功。

**验收**：可纯 CLI 完成配置 → 连接 → 工具选择 → 审批 → 调用 → 查看历史 → 退出重启 → 再次调用；无需 Phase 2.3 HTTP API。

### 2.5.10 — 故障注入、安全与跨平台验收

- 覆盖两类 Transport/两代协议、连接故障/自动重连、schema 变化、审批拒绝、超时取消、进程清理、UNSAFE、Registry/Journal 崩溃窗口、Artifact 损坏、未知能力请求。
- stdio 在 macOS/Linux/Windows 原生环境验证：进程启动、退出、超时清理和工具可用性；不能将 WSL 作为 Windows 的必选条件。
- HTTP 验证静态认证引用、401/403、超时、凭据重定向保护、不支持协议场景。

**验收**：提交可复现测试记录和故障注入报告；未实际运行的平台标注未验证，不得宣称已通过。

### 2.5.11 — 文档、回归与阶段验收

- 完整通过仓库构建、类型检查、Lint、单测、核心集成测试。
- 回归 Phase 1 Agent Loop/Tool、Phase 2.1 Provider、Phase 2.2 Terminal/Approval/Workspace、Phase 2.4 Journal/Replay/UNSAFE。
- 更新本阶段任务清单、架构文档、各模块 `README.md` / `changes.md` 和全局 `docs/changes.md`。
- 形成逐项对应**十三项设计决策**的验收报告与剩余风险，不未经确认自动开启 Phase 2.6 或 Phase 3。

**验收**：测试结论可追溯；文档明确每项修改的日期、变更前后、原因、影响与兼容性。

### 12.1 建议的任务依赖

```mermaid
flowchart LR
    A["2.5.0 代码基线"] --> B["2.5.1 SDK/Transport"]
    B --> C["2.5.2 连接/发现"]
    C --> D["2.5.3 Tool Adapter"]
    D --> E["2.5.4 快照/热插拔"]
    E --> F["2.5.5 MCP Registry"]
    F --> G["2.5.6 超时/UNSAFE"]
    G --> H["2.5.7 Artifact Store"]
    H --> I["2.5.8 Context Projection"]
    I --> J["2.5.9 CLI"]
    J --> K["2.5.10 故障测试"]
    K --> L["2.5.11 验收文档"]
```

依赖图是**推荐开发/验收顺序**，不意味着必须让单个 PR 承担所有工作；可以在各步骤完成后分别提交、测试与更新文档。跨模块前置依赖如 Registry/Workspace intent 事务契约应在对应阶段同步明确。

## 13. 必测集成与故障注入矩阵

| 测试域           | 关键用例                                                                     | 预期                                                  |
| ---------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------- |
| 协议与 Transport | legacy stdio、modern stdio、legacy HTTP(auto)、modern HTTP(auto)、不兼容 pin | 选定/协商正确；不兼容有明确错误                       |
| SDK 主动请求     | Legacy Elicitation/Sampling/Roots、Modern `input_required`                   | 明确拒绝；不调用模型/自动补充输入；只影响调用         |
| 工具发现         | 多页结果、空列表、变更通知、游标循环、部分错误                               | 完整稳定目录；异常不发布半成品                        |
| 名称             | 内置同名、不同 Server 同名、特殊字符、超长                                   | 唯一稳定，原始名称映射正确                            |
| Approval         | 默认 always、显式 never、拒绝、审批超时、配置变更                            | 未批准不调用；策略安全；不绕过审批                    |
| 容量与多模态     | JSON + text 重复、图片、音频、链接、超大结果                                 | 原始数据保存，Context 按能力投影，无静默数据丢失      |
| 连接管理         | 启动 1/3 Server 失败、运行断开、401/403、退避重连                            | 部分失败不拖垮 Runtime，不重放旧 Tool Call            |
| 工具版本         | 运行中禁用、卸载、Schema 升级、HTTP 旧 Schema 不再兼容                       | E1 固定 Binding，E2 使用新目录；明确失配错误          |
| Workspace        | 同 Workspace 内置写 + MCP 写并发；固定关联跨 Session                         | 写写互斥，不越过 Workspace 限制，不误用不同绑定       |
| MCP 写中断       | intent 后崩溃、发送后超时、取消、Server 后台未结束                           | Workspace UNSAFE；不可继续访问，不自动重试            |
| 人工恢复         | 恢复成功再重启、新 intent 又失败                                             | 旧未结活动被正确覆盖，新活动仍触发 UNSAFE             |
| MCP Registry     | 注册/更新/禁用/卸载事务各阶段崩溃                                            | Roll Forward 幂等，提交边界一致，状态正确             |
| Workspace 引用   | MCP 绑定注册与 Workspace 删除竞争；DISABLED 引用                             | 不产生悬空引用，不误删 Workspace                      |
| Artifact         | Blob 部分写、fsync 失败、Journal COMMITTED 不确定、Hash 损坏                 | 不出现“已成功结果却缺失 Blob”；错误显式且不重发副作用 |
| Session 恢复     | MCP ToolResult 已提交后进程退出；活动 Execution 中断                         | 历史可重建，不恢复旧 Tool Call，不恢复队列            |
| 回归             | Model Router、Builtin Tools、Approval、Terminal、Event Replay                | 既有行为不退化                                        |
| 跨平台           | macOS、Windows、Linux stdio 进程管理                                         | 逐平台真实证据，未测明确注明                          |

**至少支持的注入点**：MCP Registry PREPARED / 各 Operation / COMMITTED 前后；Workspace MCP write intent 持久化前后；`tools/call` 发送前/已发出/收响应途中；Tool Result 事件写入；Artifact 临时文件、fsync、rename、哈希校验；Server 断连与重连；disable 与 Execution 快照形成并发。不得以“测试没有报错”代替对**外部工具未自动重复执行**的计数断言。

## 14. 架构边界、限制与需要明确披露的风险

1. **不保证外部操作 exactly-once**：本地事务管理的是持久化事实；远端或子进程的副作用无法由 Journal 自动回滚或重演。发生不确定结果时停止并报告。
2. **热插拔不保证远程服务契约冻结**：Execution 固定本地 ToolSpec/Handler，不代表远端 Server 一定保留旧 Schema。
3. **Workspace 锁不等于 Sandbox**：本地 stdio MCP 具有进程权限；远程 HTTP MCP 可能访问它自己的系统。Approval 是用户授权而非 OS 强制隔离。
4. **Server 不可用与 Config DISABLED 不同**：自动重连只作用于已启用 Server；禁用/卸载后不得继续重连发布新工具。
5. **ToolResult 完整存储不等于无限资源**：必须通过可配置容量上限防止磁盘耗尽，不允许悄悄截断并报告完整成功。
6. **MCP Tool Result 的 Resource Link 不自动抓取**：不将 URI 跟进网络访问，也不认为其内容已经被持久化。
7. **凭据引用不是凭据保险箱**：SDK/Transport/CLI/日志中应避免泄露解析后的秘密；静态凭据支持不代表实现完整 OAuth。
8. **本阶段不支持交互式 Server 请求**：相关 Tool 可能调用失败，结果不确定的写操作仍触发 UNSAFE。
9. **单 Runtime 持久化写入边界不变**：不得让两个独立进程在未经现有 Journal/文件锁支持的情况下共享写数据目录。
10. **原阶段规划不可私改**：任何计划中后置的功能，如需提前开发，必须先向项目负责人确认。

## 15. 模块文档与变更记录规范

建议按**已有模块或包边界**维护说明文档，不为每个单文件创建 README：

- MCP Client/Transport、MCP Registry、MCP Tool Adapter、Artifact Store、Context Integration 等责任明确的模块各有 `README.md` 和 `changes.md`，或者依实际仓库包结构纳入对应模块文档。
- README 说明模块定位、契约、上下游依赖、生命周期、错误与安全语义、配置、调试、测试和已知限制；使 Coding Agent 能独立快速定位模块背景。
- `changes.md` **追加时间线**：日期、改动内容、修改前方案、修改后的方案、**为什么修改**、影响/兼容性与测试记录；不得只保留最终版本而擦除修改原因。
- 跨包的 ToolExecutor 能力快照、Journal 跨目标事务、Workspace UNSAFE、模型可见投影等同步更新项目级 `docs/changes.md` 和相关架构文档。
- 本文件为设计基线，编码阶段发现的差异应记录实际代码证据；需要改变十三项已确认决策时，先取得负责人确认。

## 16. 方案形成及修订记录

| 日期       | 变更                                                                   | 原因与影响                                                         |
| ---------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 2026-11-30 | 汇总 Phase 2.5 十三项确认决策并固化开发边界                            | 防止实现时扩大到 MCP 高级能力或重建工具/审批/存储子系统            |
| 2026-11-30 | 将 SDK v2 的 Legacy/Modern 协商与 input_required 关闭要求落实为验收点  | 避免在 MCP Client Manager 中硬编码旧握手或误触发交互流程           |
| 2026-11-30 | 明确 MCP 写活动与 Workspace UNSAFE、Artifact Store 与 Journal 提交边界 | 保持 Phase 2.4 的可靠持久化和不重放副作用约束                      |
| 2026-11-30 | 增加 Execution 快照、Generation 排空与 Workspace 引用的一致性检查      | 避免动态配置/卸载破坏正在运行的 Execution 或删除已引用的 Workspace |
| 2026-12-01 | 完成 2.5.8 最小 Context/Capabilities 实现并记录文本-only 边界          | 权威 ToolResult 跨重启保留；模型请求按预算派生且不伪造多模态支持   |
| 2026-12-02 | 完成 2.5.9～2.5.11 管理、故障矩阵、全量回归与阶段验收                  | 首次验收历史快照 416/416；最新回归见 §17；Linux/Windows 未验证     |

## 17. 实施与验收记录

| 任务   | 状态           | 主要证据                                              |
| ------ | -------------- | ----------------------------------------------------- |
| 2.5.0  | 完成           | 代码基线核查与影响分析，经项目负责人确认              |
| 2.5.1  | 完成           | 官方 SDK v2、两类 Transport、协议策略与资源清理       |
| 2.5.2  | 完成           | Client Manager、发现、故障隔离、退避与原子目录        |
| 2.5.3  | 完成           | Tool Adapter、稳定命名、Approval 与通用 Loop 闭环     |
| 2.5.4  | 完成           | Execution Binding、Generation Lease 与排空            |
| 2.5.5  | 完成           | 严格持久化 MCP Registry 与 Workspace 引用协调         |
| 2.5.6  | 完成           | 写活动 intent/settled、取消/断连零重放与 UNSAFE       |
| 2.5.7  | 完成           | 多类型 ToolResult、Artifact 与跨目标结果事务          |
| 2.5.8  | 完成           | 最小通用 Context Manager / Model Capabilities         |
| 2.5.9  | 完成           | Application/CLI 管理、安全 Trace、纯 CLI 跨重启闭环   |
| 2.5.10 | 完成（darwin） | 故障注入矩阵；Linux/原生 Windows 未实测               |
| 2.5.11 | 完成           | 最新回归：类型/Lint/格式/构建通过，`npm test` 426/426 |

验收详情、十三项决策逐项映射、故障注入索引和剩余风险统一记录于 [`phase-2.5-acceptance.md`](phase-2.5-acceptance.md)。Phase 2.3 HTTP/SSE 继续暂缓；本次未自动开启 Phase 2.6 或 Phase 3。

## 18. 官方参考（供 Coding Agent 核验 SDK API；非仓库内部设计事实）

- MCP TypeScript SDK v2 Client：<https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/client/>
- MCP TypeScript SDK 协议兼容：<https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions>
- MCP TypeScript SDK Client Options：<https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/client/client/client.html>
- 官方 TypeScript SDK GitHub：<https://github.com/modelcontextprotocol/typescript-sdk>
- 2026-07-28 MCP Tools 规范：<https://modelcontextprotocol.io/specification/2026-07-28/server/tools>

> 提醒：工具具体 API 签名以已锁定 SDK 版本、实际 TypeScript 类型和官方对应版本文档为准；示意 TypeScript 不等于 SDK 真实实现。
