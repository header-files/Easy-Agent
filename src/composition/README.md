# Composition / Bootstrap — 配置与应用装配

## 职责与当前状态

MCP JSON 的 Streamable HTTP Server 可配置 maxResponseBytes，默认 64 MiB，旧 Registry 未配置时使用同一默认值；限制在 SDK fetch 注入边界实施。MCP 工具发现的整体定义限制由 Manager 构造选项 maxDefinitionBytes 控制，默认 2 * maxSchemaBytes + 64 KiB。

Bootstrap 的默认 Service 实现 MCP/Skill 管理、Phase 3.1 Follow-up、Phase 3.2 Queue Control 与 Phase 3.3 Steer 扩展；通用 `EasyAgentApplication.service` 仍允许旧 `AgentApplicationService`。Lifecycle 按能力检测后包装扩展方法，保留旧实现兼容性，并把异步取消和 Steer 提交纳入关闭前操作排空。

已实现统一配置解析、多 Provider 静态工厂装配、Model Registry / Router 注入、可选 Persistence 打开与冷启动恢复、Inbox Consumer 装配，以及应用生命周期。它是初始化边界，不是新的业务运行层：不实现 Loop 算法、Session FIFO、Inbox 状态机、上下文提交或 HTTP。

入口 [index.ts](index.ts) 导出 `resolveConfig`、`loadConfig`、`bootstrap`、配置/应用类型及安全错误。项目根入口也提供这些导出。

## 配置

`resolveConfig({ fileConfig?, env?, overrides? })` 是纯函数；`loadConfig({ filePath?, env?, overrides? })` 异步读取显式指定的 JSON 文件，默认在此边界读取 `process.env`。不自动查找配置、不加载 `.env`。优先级：**overrides（CLI） > env > 文件 > 默认值**。参数按键合并，其嵌套值整体替换，返回独立 JSON 数据。

| 配置                          | 环境变量                       | 默认值 / 规则                                                                                                                                             |
| ----------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.<id>.type`         | —                              | 必填协议实现：`openai-compatible` 或 `openai-responses`（不是厂商名）                                                                                     |
| `providers.<id>.baseURL`      | 可用 `${ENV}` 整串引用         | **必填**；由用户显式填写，代码不预设厂商地址                                                                                                              |
| `providers.<id>.apiKey`       | 可用 `${ENV}` 整串引用         | Compatible 可选；Responses 必填                                                                                                                           |
| `models`                      | —                              | 必填显式列表，格式 `providerId/modelId`                                                                                                                   |
| `defaultModel`                | `EASY_AGENT_DEFAULT_MODEL`     | 必须已在 `models` 中注册                                                                                                                                  |
| `agent.maxModelRetries`       | `EASY_AGENT_MAX_MODEL_RETRIES` | `2`                                                                                                                                                       |
| `agent.maxToolResultTokens`   | —                              | `4096`；正安全整数，限制模型请求中的派生 ToolResult 文本，不裁剪持久化事实                                                                                |
| `cli.stream`                  | `EASY_AGENT_STREAM`            | `true`                                                                                                                                                    |
| `logging.level`               | `LOG_LEVEL`                    | `info`                                                                                                                                                    |
| `workspace.path`              | —                              | 可选默认 Workspace 根目录；存在则 register，否则 create；若持久化登记已存在但目录丢失则保留登记且不重建；支持前导 `~/`；相对路径/链接按物理路径判重与恢复 |
| `workspace.approvalTimeoutMs` | —                              | 可选审批等待上限（与 toolTimeout 独立）                                                                                                                   |
| `terminal.shell`              | —                              | 可选覆盖默认 Shell（POSIX `/bin/sh`，Windows `ComSpec`→`cmd.exe`）                                                                                        |
| `persistence.dataDir`         | —                              | 可选本地数据目录；配置后启用 Journal/Event Log/Registry 与冷启动恢复；支持前导 `~/`                                                                       |
| `mcp.servers.<id>`            | 字段内使用 `${ENV}` 引用       | 可选 MCP 首次 Bootstrap 配置；要求 `persistence.dataDir`，Registry 初始化后不再覆盖动态事实                                                               |
| `mcp.approval`                | —                              | 默认 `always`；`tools` 可按工具名设 `always` / `never`，仅持久化策略                                                                                      |

Provider ID 只表示配置实例身份，**不能**决定协议实现；实现由 `type` 选择。模型标识按第一个 `/` 拆分，上游 Model ID 可继续含 `/`。未知 `type`、未知 Provider、重复模型、未注册默认模型、非法 URL/密钥在启动时拒绝。不保留 Phase 1 单 `model` 配置兼容层。

布尔环境值支持 true/false/1/0，日志级别忽略大小写和首尾空白。配置错误只返回固定字段说明，不回显原值、文件路径或 JSON 正文。

示例见 [JSON 配置](../../easy-agent.config.example.json)。密钥可用配置明文或 `${ENV}` 引用进程环境变量，不写入会提交的示例或日志；本地 `easy-agent.config.json`、`easy-agent.config.local.json` 与 `.env` 已被 Git 忽略，仍需通过 `--config` 显式选取 JSON。连接信息不会进入 Session Context。

MCP 配置使用项目现有 JSON Loader。stdio 默认 `legacy`，Streamable HTTP 默认 `auto`，可显式覆盖为 `legacy` / `auto` / `modern`；MCP Header/stdio env 只保存环境引用，不保存解析后的凭据。Bootstrap 必须有有效 `persistence.dataDir` 才接受 MCP 配置：先完成全局 Journal Roll Forward 与 Workspace 恢复，再首次导入或恢复 MCP Registry、校验 Workspace 绑定、构建 Manager 并连接 enabled Server。Registry 一旦写入初始化标记，后续启动 JSON 变化不会静默覆盖它。

## 装配与替换

```typescript
import { bootstrap, loadConfig } from './src/index.ts';

const config = await loadConfig({
  filePath: './easy-agent.config.example.json',
});
const app = await bootstrap(config);
try {
  const { sessionId } = await app.service.createSession();
  const execution = app.service.submit(sessionId, '请计算 2 加 3');
  const result = await execution.result; // 不观察 events 也照常执行
} finally {
  await app.dispose();
}
```

默认关联链路：

`Provider Type → Factory → Provider Instance → Model Registry → Model Router → Text-only Capabilities / Context Manager → DefaultAgentLoop`

内置工厂（**按协议 type 选实现，绝不按 Provider ID 推断厂商；不内置厂商 baseURL**）：

| type                | 实现                          | 备注                               |
| ------------------- | ----------------------------- | ---------------------------------- |
| `openai-compatible` | `OpenAICompatibleModelClient` | Chat Completions 兼容；apiKey 可选 |
| `openai-responses`  | `OpenAIResponsesModelClient`  | 原生 Responses；apiKey 必填        |

同一协议 type 可按不同 Provider ID + 各自 `baseURL`/`apiKey` 创建独立实例（例如 OpenAI、Qwen、DeepSeek 都用 `openai-compatible`，只改地址与密钥）。Router 按完整模型标识路由，并向 Provider 发送去掉 Provider ID 后的上游 Model ID。Application 默认 Session 模型为 `config.defaultModel`。

默认注册内置 FileSystem/Terminal 工具；多工具执行继续由默认 Loop 串行完成。Bootstrap 装配 `WorkspaceManager`、`WorkspaceAccessCoordinator`、`ApprovalService` 与 `GuardedToolExecutor`（校验→审批→锁→Handler；审批不计入 toolTimeout）。配置了 `workspace.path` 时创建默认 Workspace 并在新建 Session 时绑定。`bootstrap(config, options)` 可注入 `providerFactories`、`loop`、`engine`、`manager`、`logger`，或用 `tools` 注册额外 ToolSpec/Handler（注入工具默认 `approval=always`）。注入上层组件时跳过它覆盖的下层默认创建；无复杂容器或热插拔体系。

离线测试可直接：

```typescript
bootstrap(config, {
  providerFactories: {
    'openai-compatible': () => ({ client: mock }),
  },
  logger,
});
```

## 生命周期与所有权

应用只暴露统一 `service` 与 `dispose()`。Composition 包装 Service，登记经它提交且尚未结算的 Execution 句柄和异步变更操作用于关闭，不复制 Session 历史、Inbox、队列或调度状态。有效 `persistence.dataDir` 且 Manager 支持 Follow-up Scheduler 时，Bootstrap 在恢复 Session 后构造 Inbox Service/Consumer，将同一 Consumer 接到默认 Session 的 Step Boundary Controller，并启动 PENDING/过期 Lease drain 与终态 Steer 对账；同一对象向默认 Application 提供 Inbox 查询、取消和 Steer 提交/查询。Queue View 仍直接读取 Agent 既有 Scheduler，不在 Composition 保存状态。

`dispose()` 同步关闭应用操作入口、返回同一个 Promise，然后等待关闭前已受理操作，逆序停止 Inbox Consumer（取消并等待其已创建的 Execution）、释放 Persistence 与自有 Provider。清理采用既有协作语义，不设置隐藏超时。重复 dispose 不会重复释放。

共享注入项及 Logger 输出目标由调用方所有。需要由本次装配拥有的 Provider 时，工厂可返回 `{client, dispose?}`；即使返回的 client 非法，已移交的 dispose 也会在启动失败回滚时执行一次。

初始化错误归一为 `BootstrapError(initialization_failed, stage)`，保留失败阶段且不暴露原始第三方异常；回滚失败附带 cleanupFailed 标记。释放函数失败不重复运行，最终返回安全 `cleanup_failed`。

## 文件、验证与边界

- [config.ts](config.ts)、[load-config.ts](load-config.ts)：优先级、校验和显式文件读取。
- [bootstrap.ts](bootstrap.ts)：工厂映射、Registry/Router 装配与所有权；[lifecycle.ts](lifecycle.ts)：Service 关闭门及活跃句柄收尾。
- [配置测试](../../tests/composition-config.test.ts)、[装配测试](../../tests/bootstrap.test.ts)：离线优先级、装配、失败回滚、自有资源、幂等/重入及协作清理。

执行 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test`。已完成基线见 [Phase 2.5](../../docs/phase-2/phase-2.5.md) §17 与 [验收报告](../../docs/phase-2/phase-2.5-acceptance.md)，历史决策见 [changes.md](changes.md)。

配置 `persistence.dataDir` 时，Bootstrap 打开 Journal/Artifact Store、**先**完成 Roll Forward 与已提交 Artifact 完整性校验并落盘冷启动 `interrupted_detected`，再登记 Workspace、恢复 Session、MCP/Skill 以及 Inbox Projection。Session 恢复完成后才启动 Inbox Consumer，避免把旧 Context 冻结到 Inbox Item；Phase 3.3 同时对账旧终态目标的待处理 Steer，幂等转成 Follow-up。HTTP Server、Provider 热更新与复杂上下文压缩未实现；未完成 Execution 仍不会自动重新入队。

Phase 2.6 在同一持久化启动边界初始化 Skill Generation Store/Registry、校验所有已发布 Generation、建立默认 Global 发现根，并把 Skill Execution Runtime 同时注入默认 Loop、Agent 准备 Hook 和三个受控 Tool。Workspace Skill 根不在 Bootstrap 冻结；Application 按当前 WorkspaceManager 在每次发现/注册时生成。Bootstrap 为 Default Loop 与 Skill 激活预检注入同一 Context Manager 和 Model Capabilities Resolver，避免预算算法或受保护消息包装漂移。无 `persistence.dataDir` 时普通 Agent 路径不变，Skill 管理调用 fail-closed；不启动远程安装、更新器、依赖管理或额外 Sandbox。`agent.maxInputTokens` 与 `agent.inputSafetyMarginTokens` 默认分别为 32768/1024，用于请求派生视图与 Skill 激活预检。

## Phase 3.4 显式恢复

Bootstrap 暴露恢复扩展。Lifecycle 在关闭时排空恢复请求和交接，取消并等待已交回 Engine 的执行。启动仍先完成本地 Roll Forward。

防止交接期间提前释放持久化资源，不在冷启动自动继续执行。

## Phase 3.5 Approval / HITL

Bootstrap 为 ApprovalService 注入共享 Bridge，冷启动收敛已过期申请。注入工具沿用 always 默认值，可信免审工具需显式设置 approval 为 never。生命周期包装跟踪异步决定。

[审批验收与限制](../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

Bootstrap 在默认服务上提供 SessionTreeApplicationService，注入当前工具目录和契约摘要校验。manageLifecycle 按能力包装查询和创建，关闭后拒绝新操作，等待已受理的创建完成。冷启动继续依赖 Journal 校验和现有 restoreSession、bindSession，未添加新的配置项或 Agent Instance 注册表。

[核查、专项测试与限制](../../docs/phase-3/phase-3.6-acceptance.md)
