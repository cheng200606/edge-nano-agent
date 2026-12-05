/**
 * 工具描述符注册表：给前端与语音场景看的元数据。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/tool-descriptor.ts
 *
 * 这张表被三处消费：`/api/tool-catalog`、控制台工具开关页、
 * 语音场景的 voiceToolNames 裁剪。**新增工具时必须同时登记**，
 * 否则前端看不到、也无法按产品禁用。
 */

export const TOOL_GROUPS = [
  "device",
  "workflow",
  "memory",
  "workspace",
  "a2a",
  "timer",
  "mqtt",
  "vision",
  "im",
  "skill",
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export type ToolApproval = "never" | "once" | "always";

export interface AgentToolDescriptor {
  name: string;
  /** 人类可读名，如"执行设备命令" */
  title: string;
  /** 与工具自身的 description 保持一致 */
  description: string;
  /** 写文件/执行命令类工具需要审批 */
  approval?: ToolApproval;
  group: ToolGroup;
}

const REGISTRY = new Map<string, AgentToolDescriptor>();

export function registerAgentToolDescriptor(descriptor: AgentToolDescriptor): void {
  REGISTRY.set(descriptor.name, descriptor);
}

export function registerAgentToolDescriptors(descriptors: AgentToolDescriptor[]): void {
  for (const d of descriptors) registerAgentToolDescriptor(d);
}

export function getAgentToolDescriptor(name: string): AgentToolDescriptor | undefined {
  return REGISTRY.get(name);
}

export function listAgentToolDescriptors(group?: ToolGroup): AgentToolDescriptor[] {
  const all = [...REGISTRY.values()];
  return group ? all.filter((d) => d.group === group) : all;
}

export function clearAgentToolDescriptors(): void {
  REGISTRY.clear();
}

/**
 * 内置工具清单。
 *
 * **只登记真实实现的工具**：这张表会被 `/api/tool-catalog`、控制台开关页、
 * 语音裁剪与技能加载（`requires.tools` 校验）消费。登记不存在的工具会让
 * 前端打开一个永远失败的开关，也会让技能误判「工具齐全」而启用。
 *
 * 因此这里的名字必须是 `apps/agent-gateway/src/tools/**` 里 `defineTool({name})`
 * 真实产出的名字；新增工具时两处一起改。
 */
export const BUILTIN_TOOL_DESCRIPTORS: AgentToolDescriptor[] = [
  // ---- device：设备组（需要产品/设备作用域才会装配）----
  {
    name: "inspect_device",
    title: "查看设备状态",
    description: "读取设备当前属性、在线状态与最近事件，不产生副作用。",
    approval: "never",
    group: "device",
  },
  {
    name: "use_command",
    title: "执行设备命令",
    description: "向指定设备下发一条命令并等待响应，结果写入命令台账。",
    approval: "never",
    group: "device",
  },
  {
    name: "query_metric_page",
    title: "查询遥测分页",
    description: "按游标分页读取设备的遥测事件，返回时间窗口与指标值。",
    approval: "never",
    group: "device",
  },
  {
    name: "query_event_page",
    title: "查询事件分页",
    description: "按游标分页读取设备事件（告警、状态变更、命令回执等）。",
    approval: "never",
    group: "device",
  },
  {
    name: "aggregate_device_history",
    title: "聚合设备历史",
    description: "把遥测与事件聚合成一段时间内的故障排查视图。",
    approval: "never",
    group: "device",
  },
  {
    name: "update_device_state",
    title: "更新设备期望状态",
    description: "写入设备的 desired 影子状态，由设备侧拉取后生效。",
    approval: "once",
    group: "device",
  },
  {
    name: "log_event",
    title: "写入设备事件",
    description: "向设备事件表追加一条人工/代理产生的事件记录。",
    approval: "never",
    group: "device",
  },
  {
    name: "query_service_logs",
    title: "查询服务日志",
    description: "读取网关或设备侧的服务日志片段，用于定位失败原因。",
    approval: "never",
    group: "device",
  },
  {
    name: "list_product_devices",
    title: "列出产品设备",
    description: "列出指定产品下的全部设备及其在线状态。",
    approval: "never",
    group: "device",
  },
  {
    name: "list_devices",
    title: "列出设备（兼容名）",
    description: "list_product_devices 的历史别名，保留给旧会话与提示词兼容。",
    approval: "never",
    group: "device",
  },

  // ---- workflow：工作流组 ----
  {
    name: "save_workflow",
    title: "保存工作流",
    description: "创建或更新一条事件触发的自动化工作流。",
    approval: "once",
    group: "workflow",
  },
  {
    name: "list_workflows",
    title: "列出工作流",
    description: "列出已保存的工作流及其启用状态与最近运行结果。",
    approval: "never",
    group: "workflow",
  },
  {
    name: "set_workflow_enabled",
    title: "启停工作流",
    description: "启用或停用一条已保存的工作流。",
    approval: "once",
    group: "workflow",
  },
  {
    name: "delete_workflow",
    title: "删除工作流",
    description: "删除工作流及其运行历史与去重键。",
    approval: "once",
    group: "workflow",
  },

  // ---- timer：定时组 ----
  {
    name: "schedule_task",
    title: "设置定时任务",
    description: "创建 cron / interval / once 定时任务，到点后在独立会话执行。",
    approval: "never",
    group: "timer",
  },
  {
    name: "list_scheduled_tasks",
    title: "列出定时任务",
    description: "列出当前作用域内的定时任务及其下次触发时间。",
    approval: "never",
    group: "timer",
  },
  {
    name: "update_scheduled_task",
    title: "更新定时任务",
    description: "修改定时任务的说明、调度表达式或暂停恢复。",
    approval: "never",
    group: "timer",
  },
  {
    name: "cancel_scheduled_task",
    title: "取消定时任务",
    description: "软删除定时任务，保留已产生的执行记录。",
    approval: "never",
    group: "timer",
  },

  // ---- skill ----
  {
    name: "use_skill",
    title: "调用技能包",
    description: "加载 .agents/skills/<name>/SKILL.md 并把其中的指引注入当前轮次。",
    approval: "never",
    group: "skill",
  },

  // ---- memory ----
  {
    name: "remember_memory",
    title: "写入记忆",
    description: "把一条事实写入当前作用域的长期记忆。",
    approval: "never",
    group: "memory",
  },
  {
    name: "search_memory",
    title: "检索记忆",
    description: "按关键词检索当前作用域的长期记忆。",
    approval: "never",
    group: "memory",
  },
  {
    name: "list_memories",
    title: "列出记忆",
    description: "分页列出当前作用域写入过的记忆条目。",
    approval: "never",
    group: "memory",
  },
  {
    name: "forget_memory",
    title: "删除记忆",
    description: "按 id 删除一条记忆并留下审计事件。",
    approval: "never",
    group: "memory",
  },

  // ---- workspace ----
  {
    name: "read_file",
    title: "读取工作区文件",
    description: "读取 workspace 目录或技能包内的文本文件。",
    approval: "never",
    group: "workspace",
  },
  {
    name: "write_file",
    title: "写工作区文件",
    description: "在 workspace 目录下创建或覆盖文件，需用户确认。",
    approval: "always",
    group: "workspace",
  },
  {
    name: "list_directory",
    title: "列出目录",
    description: "列出 workspace 目录下的文件与子目录。",
    approval: "never",
    group: "workspace",
  },
  {
    name: "execute_command",
    title: "执行命令",
    description: "在 workspace 目录执行一条 shell 命令，需用户确认。",
    approval: "always",
    group: "workspace",
  },
];

// 模块加载即登记内置工具，保证 /api/tool-catalog 不依赖别处初始化
registerAgentToolDescriptors(BUILTIN_TOOL_DESCRIPTORS);
