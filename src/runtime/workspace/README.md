# Runtime Workspace — 工作区注册与访问协调

## 定位

Phase 2.2 进程内 Workspace 管理：注册/创建根目录、Session 引用、重叠路径拒绝、读写锁（写优先）与 `UNSAFE` 显式恢复。不提供 OS 文件锁、跨进程协调或强隔离沙箱。

## 入口

```typescript
import {
  WorkspaceAccessCoordinator,
  WorkspaceManager,
} from './src/runtime/workspace/index.ts';

const coordinator = new WorkspaceAccessCoordinator();
const manager = new WorkspaceManager({ coordinator });
const ws = await manager.register('docs', '/absolute/existing');
manager.bindSession(ws.id, sessionId);
await coordinator.run({
  workspaceId: ws.id,
  access: 'read',
  signal,
  task: async () => {
    /* FileSystem / Terminal handlers */
  },
});
```

## 规则摘要

| 能力          | 行为                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `register`    | 已存在目录；经 `realpath` 规范到物理根做身份/重叠比较；物理根不得仍是符号链接                 |
| `create`      | 路径不得已存在；父目录须真实存在且非链接                                                      |
| 重叠          | 同一物理根或父子嵌套拒绝（Windows 上比较忽略大小写）                                          |
| 删除          | 仅移除注册；有 Session 引用时拒绝；不删磁盘文件                                               |
| 锁            | 读共享；读/写与写/写互斥；写排队时新读不插队                                                  |
| `UNSAFE`      | Terminal、MCP 写调用或 Skill Staging 结果不确定时标记；阻断后续读写；`recover` 显式恢复       |
| live activity | Terminal、MCP 写和 Skill 暂存在 intent 写入前登记，结算或失败时释放。活动访问期间拒绝人工恢复 |

审批等待不持锁。MCP 写调用和 Skill 暂存的写锁覆盖 Handler、结果与 settled 的原子提交以及活动登记清理。结算失败先标记 UNSAFE 再解锁。

## 验证

```bash
node --test tests/workspace.test.ts
```

## 已知限制

- 锁和活动登记只在进程内有效。配置持久化后，显式 `UNSAFE` 和遗留 Intent 在重启时继续阻断访问。人工恢复无法证明残留进程已消失。
- 锁不阻止编辑器或其他进程访问同一目录。
- 允许通过符号链接路径注册，但身份固定到 `realpath` 物理目录；若解析后仍是链接则拒绝。工具路径组件级链接规则见 PathResolver。

在线复核只接受本进程持有写锁、协调器 NORMAL、全部开放 Intent 都有对应活动且没有显式 UNSAFE 的情况。其他 Session 可在此期间批准请求，实际访问仍按读写锁排队。重启不会恢复活动登记。

## Phase 3.6 会话分支

父子会话分别引用同一 Workspace ID。创建持有共享生命周期锁，每个存活分支单独计入 sessionRefs。共享目录的即时内容、操作锁、路径限制和 UNSAFE 状态，审批仍绑定具体调用。删除叶子仅释放该会话引用。

[核查、专项测试与限制](../../../docs/phase-3/phase-3.6-acceptance.md)
