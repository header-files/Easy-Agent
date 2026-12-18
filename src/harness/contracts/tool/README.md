# Tool Contracts — 工具注册与执行公共契约

## 定位与当前状态

**Phase 1.2 已实现基础工具公共契约；Phase 2.5.4 补充通用 Execution Binding，Phase 2.5.7 补充通用富结果事实。** 本模块定义可替换的工具调用接口，由 Runtime 提供具体注册、参数校验和执行实现；不依赖 Provider/MCP SDK、Agent Loop、具体工具或日志后端。

公共入口为 [`index.ts`](index.ts)。Phase 1.1 的 [Model Contracts](../model/README.md) 保持不变；工具执行与模型访问是独立能力，不在本模块形成模型—工具—模型循环。

## 五组核心契约

| 契约与文件                         | 字段及行为                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [`ToolSpec`](tool-spec.ts)         | name、description、parameters；仅工具元数据和对象型 JSON Schema，不包含执行函数或 MCP/Skill/Sandbox 来源字段 |
| [`ToolHandler`](tool-handler.ts)   | 接收已校验参数与 ToolExecutionContext；返回文本投影及可选通用 ToolResultData / isError                       |
| [`ToolRegistry`](tool-registry.ts) | register、unregister、get、list；可选 acquireBindings 原子取得只读 ToolBindingLease                          |
| [`ToolExecutor`](tool-executor.ts) | execute 返回 Promise<ToolResult>；可选 bind 将后续调用固定到指定 ToolCatalog                                 |
| [`ToolResult`](tool-result.ts)     | status 区分 success/error；content 是安全文本投影，data 可保留文本、Artifact、资源与结构化 JSON 完整事实     |

ToolExecutionContext 包含当前 `toolCallId` 与有效 `AbortSignal`；每次调用都有自己的上下文。ToolExecutionOptions 包含可选 signal 与 timeoutMs，用于执行控制，不属于工具业务参数。

## 注册与执行约定

Registry 注册时校验声明与 Schema，重复名称必须明确报错，不能静默覆盖。注册参数、get 和 list 返回的声明不应允许外部修改影响内部状态。支持 Binding 的 Registry 在 Execution 实际启动时原子返回 ToolSpec、ToolHandler 与资源引用的只读快照；`release()` 幂等释放相关 Lease。旧 Execution 不受随后 unregister/replace 影响，新 Execution 只能看到最新目录。

Executor 负责查找工具、解析 argumentsJson、Schema 校验、创建上下文、调用 Handler 和转换结果。校验遵循严格输入语义：不补默认值、不转换类型、不删除字段；是否接受额外字段由工具 Schema 决定。解析结果必须是符合声明的参数对象，校验失败不得调用 Handler。

Handler 不负责注册、参数校验或调度，只提供实际工具函数。`content` 始终是当前模型链可消费的安全文本投影；可选 `data` 是不丢失原始事实的通用内容块，支持内联文本、不可变 Artifact 引用、Resource Link、Embedded Resource 和 JSON `structuredContent`。Artifact 只含 ID/Hash/Size/Media Type，不含路径或存储实现。`isError` 表示已确认的业务错误；绑定资源仍可额外报告稳定的 `tool_unavailable` / `tool_contract_changed`。这些契约没有 MCP/SDK/Provider 字段，模型能力适配留给 Context 层。

## 业务错误与执行控制

普通失败返回 `status: 'error'` 的 ToolResult，并包含可理解的 content 与 error.message：

| ToolErrorCode         | 语义                            |
| --------------------- | ------------------------------- |
| tool_not_found        | 找不到当前工具                  |
| invalid_arguments     | 调用参数无法解析或不满足 Schema |
| tool_unavailable      | 已绑定资源不再可用              |
| tool_contract_changed | 远端契约与绑定快照不再兼容      |
| execution_failed      | Handler 的业务执行失败          |

取消与超时通过 [`ToolExecutionError`](tool-execution-error.ts) 异常传播，构造方式为 `new ToolExecutionError(code, message)`，code 仅为 aborted 或 timeout。它们不是普通 ToolResult，不伪装为工具业务错误。构造器使用显式 readonly code 字段赋值，保持与 Node.js 原生 TypeScript 擦除及工程 `erasableSyntaxOnly` 兼容。

AbortSignal 是协作式取消：执行器应及时停止调用方等待并尽可能通知 Handler，但不能保证不合作的 Handler 立即停止，也不能宣称已回滚副作用。每次调用独立管理取消、超时和清理；不自动重试。

## 实例复用与并发

Registry 与 Executor 是可复用组件。一个 Executor 必须支持同工具或不同工具的自然并发，不通过全局锁强制串行，也不在实例上保存当前调用的可变参数、结果或取消状态。一个请求取消或失败不影响其他请求。

Executor 的并发隔离不等于任意 Handler 自动线程安全；Handler 访问共享资源时自行遵守并发约束。工具执行控制不承担 Session 调度、全局并发队列、资源锁、自动重试或事务补偿。

## 与 Model System 的关系

ToolCall 与 ModelToolCall 的字段一致，ModelToolCall 可以直接传入 ToolExecutor，不修改或重新定义模型契约。Runtime 的轻量桥接将 ToolSpec 转换为既有 ModelToolDefinition，将 ToolResult 转换为 ToolResultMessage；失败结果通过 isError 保留语义。

这些转换不调用 ModelClient，也不负责决定何时执行工具。只有后续 Agent Loop 才组织完整循环。Runtime 实现与配置见 [Tool Runtime](../../../runtime/tool/README.md)。

## 使用示例

```typescript
import type {
  ToolExecutor,
  ToolHandler,
  ToolRegistry,
  ToolSpec,
} from './src/harness/contracts/tool/index.ts';

const spec: ToolSpec = {
  name: 'echo',
  description: 'Return the supplied text',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
};

const handler: ToolHandler = (args, context) => ({
  content: `${context.toolCallId}: ${String(args.text)}`,
});

function registerEcho(registry: ToolRegistry): void {
  registry.register(spec, handler);
}

async function invokeEcho(executor: ToolExecutor) {
  return executor.execute({
    id: 'call_echo',
    name: 'echo',
    argumentsJson: '{"text":"hello"}',
  });
}
```

Registry 与 Executor 的实际实例由调用方创建并注入；Harness 不提供占位执行实现。

## 验证与非目标

`tests/tool-contracts.test.ts` 验证模型调用结构兼容、同步/异步 Handler、Registry 方法形态、结果联合收窄、类/对象 Executor 替换以及 ToolExecutionError。公共契约基础验证先于 Runtime 开发完成：

```bash
npm run typecheck
node --test tests/tool-contracts.test.ts
```

不实现 Agent Loop、Execution Engine、Session、CLI、MCP、Skill、Sandbox、Approval、Artifact 存储、持久化、能力投影、复杂调度或完整插件框架。

相关资料：[Harness](../../README.md)、[阶段范围](../../../../docs/phase-1/phase-1.2.md)、[架构](../../../../docs/architecture.md)、[本模块变更记录](changes.md)。
