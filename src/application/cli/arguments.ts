import type { EasyAgentConfigInput } from '../../composition/index.ts';

export interface ChatArguments {
  filePath?: string;
  overrides: EasyAgentConfigInput;
}

export class CliArgumentError extends Error {
  constructor() {
    super('命令或选项无效，请运行 easy-agent --help 查看用法。');
    this.name = 'CliArgumentError';
  }
}

export const help = `用法：easy-agent chat [选项]
      easy-agent --help
      easy-agent --version

选项：
  --config <path>              读取指定的 JSON 配置文件
  --model <provider/model>     应用默认模型（必须已在配置中注册）
  --max-model-retries <count>  模型失败后的额外重试次数
  --no-stream                 仅显示最终答案

配置优先级：CLI > 环境变量 > 配置文件 > 默认值。
环境变量：EASY_AGENT_DEFAULT_MODEL、EASY_AGENT_MAX_MODEL_RETRIES、
          EASY_AGENT_STREAM、LOG_LEVEL；Provider 字段可引用 \${ENV_NAME}。
交互命令：/model 查看或切换模型；
          /session branch <executionId> 创建分支，/session tree|history [sessionId] 查询，/session switch <id> 切换；
          /sessions 列出 Session，/session <id|前缀> 切换（前缀须唯一）；
          /recover <executionId> 显式恢复，/recovery <recoveryId> [cancel] 查询或取消恢复；
          /executions [id] 查询当前 Session 的历史 Execution；
          /steer <executionId> <instruction> 向运行中 Execution 提交控制输入；
          /queue 查询当前 Session 的运行、排队与 Follow-up；
          /cancel inbox|execution <id> 按明确目标类型取消；
          /workspace status|list|register|create|use|recover；
          /mcp 管理 MCP Server、工具与调用 Trace；
          /skills 管理当前 Session 可见 Skill，/skill 显式执行已选 Skill；
          /tools [name,...|all] 选择下次 /new 的工具集合；
          /new [workspaceId] 新建 Session，/exit 退出，Ctrl+C 取消当前任务。
多行输入：交互粘贴会合并为一轮；也可用行尾 \\ 续行，或三引号（""" / '''）块。
写文件与 Terminal 默认需要审批；Terminal 不是强文件系统沙箱。
配置 persistence.dataDir 时可恢复 Session、Workspace、MCP 与 Skill Registry。
`;

export function parseChatArguments(args: readonly string[]): ChatArguments {
  const result: ChatArguments = { overrides: {} };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--no-stream') {
      result.overrides.cli = { stream: false };
      continue;
    }
    if (!['--config', '--model', '--max-model-retries'].includes(flag ?? ''))
      throw new CliArgumentError();
    const value = args[++index];
    if (value === undefined || !value.trim() || value.startsWith('--'))
      throw new CliArgumentError();
    switch (flag) {
      case '--config':
        result.filePath = value;
        break;
      case '--model':
        result.overrides.defaultModel = value;
        break;
      case '--max-model-retries':
        if (!/^\d+$/.test(value)) throw new CliArgumentError();
        result.overrides.agent = { maxModelRetries: Number(value) };
        break;
    }
  }
  return result;
}
