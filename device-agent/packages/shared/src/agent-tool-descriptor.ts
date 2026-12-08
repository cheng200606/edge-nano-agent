/**
 * 工具描述符注册表：给前端与语音场景看的元数据。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/tool-descriptor.ts
 *
 * 这张表被三处消费：`/api/tool-catalog`、控制台工具开关页、
 * 语音场景的 voiceToolNames 裁剪。**新增工具时必须同时登记**，
 * 否则前端看不到、也无法按产品禁用。
 *
 * ⚠️ 历史坑（2026-12-06 修）：这张表曾长期只有 10 条，而实际装配 19 个工具，
 * 导致控制台「工具与技能」页有 12 个工具的 `group` 显示 `unknown`、
 * `approval` 全部回落成 `never`——包括 `write_file` / `execute_command`。
 * 而运行时 `agent/tool-approval.ts` 对这两个工具是**强制审批**的，
 * UI 与运行时因此自相矛盾。`contract.test.ts` 里现在有一条「已知工具名全覆盖」的断言锁住它。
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
  execution?: "read" | "effect";
  group: ToolGroup;
}

const REGISTRY = new Map<string, AgentToolDescriptor>();

export function registerAgentToolDescriptor(descriptor: AgentToolDescriptor): void {
  registerAgentToolDescriptors([descriptor]);
}

export function registerAgentToolDescriptors(descriptors: AgentToolDescriptor[]): void {
  const names = new Set(REGISTRY.keys());
  for (const { name } of descriptors) {
    if (names.has(name))
      throw Object.assign(new Error(`Tool name already registered: ${name}`), {
        code: "TOOL_NAME_CONFLICT",
      });
    names.add(name);
  }
  for (const d of descriptors) REGISTRY.set(d.name, d);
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

/** 紧凑构造：`[name, title, description, execution?, approval?]` */
function deviceTool(
  name: string,
  title: string,
  description: string,
  execution: "read" | "effect" = "read",
): AgentToolDescriptor {
  return { name, title, description, group: "device", approval: "never", execution };
}

function groupedTool(
  group: ToolGroup,
  name: string,
  title: string,
  description: string,
  approval: ToolApproval = "never",
  execution: "read" | "effect" = "read",
): AgentToolDescriptor {
  return { name, title, description, group, approval, execution };
}

/**
 * 内置工具的最小集合。
 *
 * 覆盖两类：
 *   1. **目录工具**（19 个）—— 无设备作用域时也能装配，`/api/tool-catalog` 直接列出
 *   2. **设备作用域工具**（8 个）—— 选中产品/设备后才装配，但描述符必须常驻，
 *      否则前端拿不到分组，语音裁剪也认不出它们
 */
export const BUILTIN_TOOL_DESCRIPTORS: AgentToolDescriptor[] = [
  // ---------------- 设备组（10） ----------------
  deviceTool(
    "inspect_device",
    "查看设备状态",
    "读取设备当前属性、在线状态与最近事件，不产生副作用。",
  ),
  deviceTool(
    "use_command",
    "执行设备命令",
    "向指定设备下发一条命令并等待响应，结果写入命令台账。",
    "effect",
  ),
  deviceTool("list_devices", "列出设备", "按产品列出设备清单及其在线状态。"),
  deviceTool("list_product_devices", "列出本产品设备", "列出当前产品下已注册的设备。"),
  deviceTool("query_metric_page", "查询遥测", "分页读取设备遥测，按游标向前翻页。"),
  deviceTool("query_event_page", "查询事件", "分页读取设备事件。"),
  deviceTool(
    "aggregate_device_history",
    "聚合历史",
    "在时间窗内对数值型遥测做均值/最大/计数聚合。",
  ),
  deviceTool("update_device_state", "更新期望状态", "写入设备期望状态，不触发设备动作。", "effect"),
  deviceTool("log_event", "写本地事件", "向设备事件流追加一条本地事件。", "effect"),
  deviceTool(
    "query_service_logs",
    "查询服务日志",
    "读取网关最近的 JSONL 日志，可按级别或子串过滤。",
  ),

  // ---------------- 记忆组（4） ----------------
  groupedTool(
    "memory",
    "remember_memory",
    "写入记忆",
    "把一条事实写入当前作用域的长期记忆；同作用域同 key 覆盖。",
    "never",
    "effect",
  ),
  groupedTool(
    "memory",
    "search_memory",
    "搜索记忆",
    "按 key/value 的大小写不敏感子串检索长期记忆。",
  ),
  groupedTool("memory", "list_memories", "列出记忆", "列出当前作用域的长期记忆，可按 kind 过滤。"),
  groupedTool(
    "memory",
    "forget_memory",
    "遗忘记忆",
    "按 key 删除一条长期记忆；不存在时返回 deleted=false。",
    "never",
    "effect",
  ),

  // ---------------- 工作区组（4） ----------------
  // 注意：write_file / execute_command 是 **always 审批**，与 agent/tool-approval.ts 的
  // APPROVAL_REQUIRED_TOOLS 必须一致。改这里要同步改那边，否则 UI 会骗人。
  groupedTool("workspace", "read_file", "读文件", "读取工作区内一个 UTF-8 文本文件，只读。"),
  groupedTool(
    "workspace",
    "write_file",
    "写文件",
    "在工作区内创建或覆盖 UTF-8 文件，需要用户确认。",
    "always",
    "effect",
  ),
  groupedTool("workspace", "list_directory", "列目录", "列出工作区某路径下的文件与目录，只读。"),
  groupedTool(
    "workspace",
    "execute_command",
    "执行命令",
    "在工作区内以参数数组运行一个可执行文件，不经 shell，需要用户确认。",
    "always",
    "effect",
  ),

  // ---------------- 定时组（4） ----------------
  groupedTool(
    "timer",
    "schedule_task",
    "创建定时任务",
    "创建 cron / interval / once 定时任务，到点在独立会话执行。",
    "once",
    "effect",
  ),
  groupedTool("timer", "list_scheduled_tasks", "列出定时任务", "按下次执行时间倒序列出定时任务。"),
  groupedTool(
    "timer",
    "update_scheduled_task",
    "更新定时任务",
    "修改指令或调度表达式，或暂停/恢复；创建时冻结执行策略快照。",
    "once",
    "effect",
  ),
  groupedTool(
    "timer",
    "cancel_scheduled_task",
    "取消定时任务",
    "软删除一个定时任务，立即停止触发并保留执行历史。",
    "once",
    "effect",
  ),

  // ---------------- 工作流组（4） ----------------
  groupedTool(
    "workflow",
    "save_workflow",
    "保存工作流",
    "创建或替换一条自动化规则（触发器 + 条件 + 动作/流程图）。",
    "once",
    "effect",
  ),
  groupedTool(
    "workflow",
    "list_workflows",
    "列出工作流",
    "列出已保存的自动化规则，可按启用状态过滤。",
  ),
  groupedTool(
    "workflow",
    "set_workflow_enabled",
    "启停工作流",
    "启用或停用一条规则，不改变其定义。",
    "once",
    "effect",
  ),
  groupedTool(
    "workflow",
    "delete_workflow",
    "删除工作流",
    "删除一条规则及其运行历史，不可撤销，需先与用户确认。",
    "always",
    "effect",
  ),

  // ---------------- 技能组（1） ----------------
  groupedTool(
    "skill",
    "use_skill",
    "调用技能包",
    "加载 .agents/skills/<name>/SKILL.md 并把其中的指引注入当前轮次。",
  ),

  // ---------------- A2A 协作组（1） ----------------
  groupedTool(
    "a2a",
    "a2a_delegate",
    "委派协作 Agent",
    "把任务发给已登记的协作 Agent，并返回其回答；未配置协作 Agent 时不装配。",
    "never",
    "effect",
  ),
];

// 模块加载即登记内置工具，保证 /api/tool-catalog 不依赖别处初始化
registerAgentToolDescriptors(BUILTIN_TOOL_DESCRIPTORS);
