/**
 * Agent 工具装配入口（M5 起转发到 `agent/capabilities.ts` + `tools/`）。
 *
 * 对应真实源码：apps/agent-gateway/src/agent/capabilities.ts
 *
 * 保留这层薄封装是为了：
 *   - `turn.ts` 只依赖一个函数，不关心工具分组与五层裁剪的实现；
 *   - 旧调用方（M4 的测试 / 未来 M7 的 tool-catalog）仍能从同一路径拿到工具名。
 *
 * ⚠️ 工具数量必须动态：本文件不出现任何 "22 / 25 / 36" 之类的常量。
 */
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import type { DeviceService } from "@device-agent/persistence/device-service";
import { resolveWorkspaceRoot } from "@device-agent/shared/workspace-env";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TimerManager } from "../automation/timers/timer-manager";
import { LEGACY_LIST_DEVICES_TOOL } from "../tools/product-device-tools";
import {
  type AgentScope,
  type AgentToolsDeps,
  type CommandDispatcherLike,
  resolveDatabaseHandle,
} from "../tools/tool-provider";
import type { Logger } from "../utils/logger";
import { getActiveCapabilities, getActiveTools } from "./capabilities";
import type { ApprovalHandler, ExecutionPolicySnapshot } from "./capability-policy";
import type { SkillCatalog } from "./skills/index";

export type { AgentScope, CommandDispatcherLike } from "../tools/tool-provider";
export { getActiveCapabilities, getActiveTools } from "./capabilities";

/**
 * M4 的 mock 模型固定产出 `list_devices` 调用，因此保留该别名。
 * 新代码请使用 LIST_PRODUCT_DEVICES_TOOL。
 */
export const LIST_DEVICES_TOOL = LEGACY_LIST_DEVICES_TOOL;

export interface CreateAgentToolsOptions {
  service: DeviceService;
  logger: Logger;
  /** 不传时从 DeviceService 的底层连接取（memory_items 需要 drizzle） */
  database?: DatabaseHandle;
  /** 不传时 use_command 会返回"下发通道不可用"的可读错误 */
  dispatcher?: CommandDispatcherLike;
  sessionId?: string;
  scope?: AgentScope;
  workspaceRoot?: string;
  metadata?: unknown;
  isVoiceTurn?: boolean;
  executionPolicy?: ExecutionPolicySnapshot;
  dynamicTools?: readonly AgentTool[];
  globalToolNames?: readonly string[];
  preauthorizedTools?: readonly string[];
  requestApproval?: ApprovalHandler;
  approvalTimeoutMs?: number;
  now?: () => number;
  /** 技能目录；不传则不装配 use_skill（技能系统未接线） */
  skills?: SkillCatalog;
  /** 产品/场景技能白名单 */
  allowedSkillNames?: readonly string[];
  /** 定时管理器；不传则不装配定时组（定时系统未接线） */
  timerManager?: TimerManager;
}

export interface AgentCapabilitiesResult {
  tools: AgentTool[];
  /** 五层裁剪后各层的数量，用于日志自证"数量是动态的" */
  layers: { static: number; dynamic: number; afterCapability: number; afterScenario: number };
  /** 场景/产品声明允许的技能；undefined = 不限制 */
  skillNames?: readonly string[];
}

function buildDeps(options: CreateAgentToolsOptions): AgentToolsDeps {
  return {
    service: options.service,
    database: options.database ?? resolveDatabaseHandle(options.service),
    logger: options.logger,
    sessionId: options.sessionId ?? "agent",
    scope: options.scope ?? {},
    workspaceRoot: options.workspaceRoot ?? resolveWorkspaceRoot(),
    dispatcher: options.dispatcher,
    preauthorizedTools: options.preauthorizedTools,
    requestApproval: options.requestApproval,
    approvalTimeoutMs: options.approvalTimeoutMs,
    now: options.now,
    skills: options.skills,
    allowedSkillNames: options.allowedSkillNames,
    timerManager: options.timerManager,
  };
}

/** 装配工具并返回完整结果（含技能白名单与各层数量）。 */
export function createAgentCapabilities(options: CreateAgentToolsOptions): AgentCapabilitiesResult {
  return getActiveCapabilities({
    deps: buildDeps(options),
    metadata: options.metadata,
    isVoiceTurn: options.isVoiceTurn,
    executionPolicy: options.executionPolicy,
    dynamicTools: options.dynamicTools,
    globalToolNames: options.globalToolNames,
  });
}

export function createAgentTools(options: CreateAgentToolsOptions): AgentTool[] {
  return createAgentCapabilities(options).tools;
}

/** 当前工具名列表（系统提示词与工具签名都用它，顺序稳定）。 */
export function toolNamesOf(tools: AgentTool[]): string[] {
  return tools.map((tool) => tool.name);
}
