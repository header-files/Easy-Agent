# Persistence — Transaction Journal、Event Log 与 Projection

> Runtime 能力域。实现 Phase 2.4 本地文件持久化；不负责 LLM/Tool 副作用重放或 HTTP 事件订阅。

## 职责

- 全局 **Transaction Journal**（唯一提交依据）：`PREPARED` → Operations → `COMMITTED`。
- **Session Write Coordinator**：每 Session FIFO、Sequence 分配、跨 Session 可并发；Inbox `CREATED` 额外通过全局身份 scope 在 PREPARED 前保证 `inboxItemId` 唯一，并从 committed facts 冷启动重建该索引；Runtime 对外仅暴露冻结/提交状态查询，写入必须经过 Commit / Replay Gate。
- **Session Event Log** / **Session Inbox Log** / **Workspace Registry** / **MCP Registry** / **Skill Registry**：JSONL 追加，fsync 持久化。
- **Roll Forward**：仅补写已固化的本地 Operations；不执行 LLM/Tool。
- **Projection 重放**：Session / Execution / Message / Inbox committed facts / Tool Call / Approval / Tool Result / Artifact Reference / Workspace / MCP Server / Skill Registration / Selection / Activation；未 COMMITTED 不可见。Inbox `PENDING / CLAIMED / CONSUMED / CANCELLED` 业务状态由 Agent reducer 构建。
- **Commit / Replay Gate**：不同 Session 提交可重叠；Projection 读取取得独占静默窗口，禁止把在途 JSONL 尾部误判为崩溃残片并截断。
- **Workspace Lifecycle Coordinator**：Session 创建、MCP Server 配置/Generation 绑定与 Workspace 删除引用协调；支持 DRAINING Generation 的长生命周期共享 Lease（≠ AccessCoordinator）。
- **Session Lifecycle Coordinator**：按 Session 串行 Inbox 的读取/业务校验/提交/入队与 Session 删除，补足单纯 Write Coordinator 无法覆盖的异步校验窗口；不同 Session 仍可并行。
- **PersistenceBridge**：业务侧 fail-closed 提交门槛。

## 不负责

- Snapshot、数据库、多进程共享写。
- Event Replay 重新调用模型或工具。
- 未完成 Execution 的自动恢复 / 重新入队。
- Phase 2.2 文件读写锁（仍由 `WorkspaceAccessCoordinator` 负责）。

## 布局

```text
<dataDir>/
  journal/transactions.jsonl
  sessions/<session-id>/events.jsonl
  sessions/<session-id>/inbox.jsonl
  workspaces/registry.jsonl
  mcp/registry.jsonl
  skills/registry.jsonl
  skills/generations/<sha256>/
  artifacts/<sha256>.blob
  .write.lock
```

配置：`persistence.dataDir`（Composition；支持前导 `~/`，与 `workspace.path` 相同）。同一 dataDir 仅允许一个写 Runtime。

## 启动顺序

1. 获取写锁 → Roll Forward → 用恢复后的 Journal 索引核验并重放 Registry / Event Log → 重建 Projection 并校验所有已提交 Artifact 引用（**仅此冷启动路径**将未终态 CREATED/STARTED 升为 INTERRUPTED）。
2. Bootstrap **先**幂等写入 `execution/interrupted_detected`，再登记默认 Workspace / 恢复 Session；Runtime 在 `interrupted_detected` 落盘前对冷启动中断集合在每次 refresh 后重放，避免被普通刷新冲回 CREATED/STARTED。
3. 恢复或首次初始化 MCP Registry，校验 MCP→Workspace 引用，再构建 MCP Client Manager。
4. 重放 Skill Registry/Selection/Activation，校验 Skill→Workspace 引用及已发布 Generation 完整性。
5. 再接受 CLI / Application 新操作。进程内新产生的 CREATED/STARTED **不会**被标为中断。

## 关键提交门槛（摘要）

新增通用 tool/invocation 事实：tool/call 的 prepared/not_invoked 表示尚未进入调用边界，dispatching/outcome_unknown 必须在外部调用前 COMMITTED，确认分类随 tool/result 提交。Tool Call Projection 重放明确阶段/Outcome，Trace 不从 tool/result 是否存在推断；旧记录保持 unclassified。外部发包与本地事务不能原子提交，dispatching 后的崩溃窗口保守 unknown；不重放外部调用。Workspace 写结果与 settled 的既有原子边界保持不变。

新 tool/call 的可选 binding 保存执行快照的通用来源、原始工具名、Generation 和 toolRevision，安全 Projection/Trace 保留这些字段但不复制 argumentsJson；旧事件缺失版本字段仍可重放。MCP Server Projection 的 authorizationId 由注册/显式审批更新记录 ID 派生，启停和重连不改变它。稳定 JSON 序列化以自有数据属性保留合法 `__proto__` 键，适用于 Journal、Event 与 Registry，不触发原型 setter。

| 阶段                  | 必须先 COMMITTED                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| Execution 入队        | `user/message` + `execution/created`                                                                        |
| Follow-up 原子消费    | `user/message` + 带 `sourceInboxItemId` 的 `execution/created` + Inbox `CONSUMED`                           |
| LLM 调用              | `llm/request`                                                                                               |
| Tool 执行 / 审批生效  | `tool/call`、`approval/resolved`                                                                            |
| 下一步 Agent Step     | `tool/result`                                                                                               |
| Terminal 启动         | `workspace/terminal_intent`                                                                                 |
| Workspace MCP 写调用  | `workspace/mcp_call_intent`                                                                                 |
| MCP 写活动确认结束    | 与 Session `tool/result` 同一 PREPARED 中的 `workspace/mcp_call_settled`；无 Session 的直接调用单独可靠提交 |
| Skill 注册/Refresh    | `skill_registry` 的 Generation/信任/启用事实；Generation Blob 先发布                                        |
| 模型 Skill 激活       | 与 Session `tool/result` 同一 PREPARED 中的 `skill/activated`                                               |
| Skill Script Staging  | 写前 `workspace/skill_stage_intent`；结果与 `workspace/skill_stage_settled` 同一 PREPARED                   |
| Workspace 恢复 NORMAL | `workspace/recovered`                                                                                       |

## 测试

- `tests/persistence-journal.test.ts`：JSONL / Journal / Roll Forward / 锁 / Registry。
- `tests/phase-2.4-persistence.test.ts`：续聊、中断、Message Projection、UNSAFE、引用删除。
- `tests/phase-3.1-inbox.test.ts`：Inbox append-only facts、跨 Session 身份冲突、跨目标原子消费、Roll Forward、Lease 与重启恢复。
- `tests/mcp-call-safety.test.ts`：MCP 写 intent/settled、提交失败、冷启动 UNSAFE 与人工恢复。
- `tests/artifact-store.test.ts`：Artifact 完整性、跨目标事务、Roll Forward 与孤儿审计。
- `tests/mcp-application.test.ts`：Tool Call / Approval 安全投影与进程内 refresh 可见性。
- `tests/skill-runtime.test.ts`：Skill Registry、Roll Forward、Selection/Activation、Generation 与 Staging。

## 访问保护

- 数据目录与子目录创建为 `0700`，Journal / Event Log / Registry / 锁文件为 `0600`（owner-only）。
- Event Log 可含对话与工具结果，不得把 `dataDir` 放在共享可写位置；Windows 上 mode 位可能被忽略，需依赖 NTFS ACL。
- Artifact Blob 使用内容寻址、临时文件 fsync + 原子发布并限制为 owner-only；Event 只保存 Hash/Size/Media Type 引用，不重复保存大 Base64。
- 不在 Event Log 中写入 API Key；模型/工具正文按业务需要保留以便恢复。

## 已知限制

- 单写进程；不扫描历史 PID 接管 Shell。
- Application `createSession` / `setSessionModel` / `deleteSession` 为 async；创建与模型切换仅在对应事件 COMMITTED 后对外确认；删除与 Inbox 操作共享 Session 生命周期锁，存在未消费 Item 时拒绝删除，提交 `session/deleted` 后冷启动不再恢复。
- `session/created` 保存模型参数、extensions 与初始 context；`execution/completed` 写入权威 `context` 快照（完整替换 Message Projection）。
- COMMITTED 后 Projection 刷新失败抛出 `durableCommitted`；`commit_uncertain` 不得当作「未发生」回滚。Bridge 提供受协调的显式 Projection 重放；Skill Registry 在该重放成功前冻结同步视图和新 Binding。
- Session ID 仅允许安全单段路径字符，事件文件不得逃出 `dataDir/sessions`。
- Journal 追加故障冻结**全部**新事务；单 Session Event Log 故障仅冻结该 Session。
- Projection 刷新串行执行，并与全部在途提交共享/独占协调；避免跨 Session 并发提交后旧重放覆盖新视图或读取修复截断正在追加的 JSONL。
- Runtime `dispose()` 先关闭新 Commit/Replay 入口、等待已受理 I/O 结算，再释放 dataDir 写锁；关闭后新操作返回 `unavailable`，重复 dispose 复用同一 Promise。
- 冷启动校验 Session→Workspace 引用；PREPARED 内 Operation/record 的 `transactionId` 必须与事务一致，否则 `corrupt_store` 拒绝可写启动。
- 冷启动同样校验未移除 MCP Server→Workspace 引用；DISABLED Server 仍计入引用，MCP 动态配置不写入 Session Event Log。
- 冷启动同样校验未移除 Workspace Skill→Workspace 引用；Disabled Registration 仍阻止删除。Skill Registry 使用独立 sequence/scope，Session Selection/Activation 留在对应 Event Log。
- `commitSessionAndWorkspace` 在一个固定 PREPARED 中固化 Session 与 Workspace Operations，并同时冻结涉及 scope；用于确保确认的 MCP 写结果和 settled 不产生分裂可见性。
- `commitInboxRecords` 的 `CREATED` 同时取得 Session scope 与全局 Inbox ID scope，在 PREPARED 前拒绝重复 `inboxItemId`；只有身份创建使用该全局 scope，其他 Session 的 Inbox 生命周期写入仍可并发。冷启动从全部 committed `CREATED` 重建身份集合，历史重复值 fail-closed。
- Inbox `CANCELLED` 复用普通 Session scope 与既有 Journal/Inbox Log，不新增事务协议；Agent 的 Session Lifecycle 临界区保证它与原子 Consume PREPARED 的状态校验形成同一确定顺序。
- `commitSessionEventsAndInbox` 在同一 Session scope 和固定 PREPARED 中固化 Event Log 与 Inbox Log Operations；Coordinator 在 PREPARED 前保留已消费 `sourceInboxItemId`，Projection 再拒绝其映射到两个 Execution。
- Artifact 先于引用事务发布，失败或未提交可能留下孤儿；`listArtifactOrphans` 只做非破坏性识别。Roll Forward 先于 Projection/孤儿判断，系统不自动删除恢复事务仍可能引用的 Blob。
- 已提交 Artifact 缺失、长度或 SHA-256 不符时以 `corrupt_store` 拒绝启动/刷新；原始 ToolResultData 由 tool result Projection 跨重启恢复。
- Journal `indexJournal`：同事务 `COMMITTED` 不得出现在其 `PREPARED` 之前；拒绝内容冲突或重复的 `COMMITTED` 标记（`corrupt_store` / `conflict`）。
- Session Projection 保留 `initialContext.messages` 与 `initialContext.data`；权威 `execution/completed.context` 另存 `committedContextData`。Tool 消息中的通用 `ToolResultData` 同步进入 Message Projection，重启后仍可由 Context Manager 派生新请求；临时裁剪不写回 Event Log。
- 持久化载荷仅接受 JSON 安全值（`null` / boolean / 有限 number / string / 数组 / 纯对象）；`Date`/`Map`/`Set`/class / `undefined` / 非有限数字在 `stableStringify` 处以 `invalid_record` 拒绝，禁止静默写成 `{}`。
- Windows / Linux 持久化路径未在本阶段做完整原生验收（darwin 本地验证）。
- Phase 3.2 仍不自动恢复已创建/启动的 Execution；COMMITTED 后、内存入队前崩溃会保留 CONSUMED + INTERRUPTED。CANCELLED Inbox 与已提交 Execution cancel 重启后不复活，运行中取消意图不承诺跨进程继续。
- Phase 3.3 复用同一个 `commitSessionEventsAndInbox` 门槛处理三种原子形状：Steer 提交的 `user/control + CREATED`、边界接受的 `steer/accepted + CONSUMED`、终态转交的 `steer/rerouted + 原 CONSUMED + 派生 CREATED`。Coordinator 在 PREPARED 前按类型验证固定关联并保留新增 Inbox ID；Projection 以 `steerResultsByInboxItem` 重建唯一结果。accepted COMMITTED 后崩溃只保留事实并将旧执行标为 INTERRUPTED，不自动继续。
- §13 真实工具往返/Terminal 清理故障的专项覆盖仍可继续加强。

## Phase 3.4 显式恢复

recovery/created 同一事实同时建立 Recovery 和 RECOVERING。后续 analyzing、planning、executing、blocked、failed、cancelled、completed 按状态机重放。llm/request 和 tool/call 事件 ID 即 Attempt ID，冷启动把未完成尝试投影为 UNKNOWN。verifyRecoveryJournal 在 Commit/Replay Gate 内拒绝未决事务，沿用独占打开时的 Roll Forward。

保留历史与 COMMITTED 单一依据，记录 Context 的提交序号，支持取消优先和多次显式恢复。

llm/request 投影保留参数、工具数量和有序契约摘要。激活记录通过 skillActivations 按 Session 与 Execution 查询。新工具事件使用 invocationId 关联，投影通过 callEventId 和 resultEventId 连接审批与结果。旧串行事实仅关联最近且未闭合的匹配调用。

## Phase 3.5 Approval / HITL

保留审批事件数组供 Trace，并按 ID 重建 approvalById。approvalVersion=1 通过 invocationId 关联调用事件 ID。Session 单日志写入在分配 Sequence 前检查可选条件，条件不进入固定 Operations。旧格式只作历史证据。

审批 COMMITTED 后刷新失败会使共享 Session 生命周期协调器标记该会话。下次进入临界区必须先复核 Journal 并重建投影，失败继续阻断。Workspace 投影区分仅由未闭合 Intent 引起的 UNSAFE 和显式标记。补记已拒绝或过期的未派发结果时，按同一调用事件核对 Attempt。

[审批验收与限制](../../../docs/phase-3/phase-3.5-acceptance.md)

## Phase 3.6 会话分支

[session-tree.ts](session-tree.ts) 在所有 Session 日志读完后校验直接父链、实际锚点、事件 ID、可见范围及 Workspace。session/created 的可选 origin 为不可变引用，createdAt 从该事件派生。重放期间临时索引完整完成上下文，分支只持有自己的独立初始副本。readBranchBase 在读写互斥窗口核对 Journal 与目标记录。旧 messages 增量继续重放，不能单独作为锚点。引用保留依赖现有追加日志及父会话删除保护。

[核查、专项测试与限制](../../../docs/phase-3/phase-3.6-acceptance.md)

所有 Projection 重放都将已提交事务的固定操作与 Session Event、Inbox、Workspace、MCP 和 Skill 日志双向比对。每条记录必须与 Journal 中对应操作的目标、归属、ID 及内容一致，且恰好出现一次。即使使用有效事务 ID，未登记的删除事件也会触发 `corrupt_store`。冷启动失败会释放写锁，刷新失败保留上一次投影。核验成本随全库日志增长。

进程内刷新核对 Journal 与协调器已确认的提交集合。普通刷新只核验已提交部分，其他 Session 的未决 PREPARED 保持不可见。分支、删除等生命周期检查还要求 Journal 未冻结且没有未决事务。仅在独占打开目录时执行 Roll Forward。

`historySequence` 标记完整提交或非空旧消息增量的历史顺序。只有完整提交生成 `contextCommit`。其中的 Skill ID 优先使用完成事件的 `boundSkillIds`，包括空数组。缺少该字段的旧事件沿用开始时选择，缺开始记录时取完成时选择。
