/**
 * M4 的工具装配：只装一个 `list_devices`，但**是真的工具**——参数走 TypeBox schema，
 * 结果由 `DeviceService` 查库得到，执行结果再回灌给模型。
 *
 * 对应真实源码：apps/agent-gateway/src/agent/capabilities.ts（M5/LU-06 会扩到 20+ 个工具）
 *
 * 为什么 M4 只做一个工具：验收要证的是「工具回灌链路真实存在」，
 * 而不是工具数量。工具数量必须动态（AGENTS.md 红线：禁止写死 22/25），
 * 所以这里的 `createAgentTools()` 返回数组，由调用方数出来。
 *
 * 工具名与描述来自 `packages/shared` 的描述符注册表，保证
 * `/api/tool-catalog`（M7）、控制台开关、模型看到的工具名三处一致。
 */

import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import type { DeviceService } from "@device-agent/persistence/device-service";
import type { WorkflowService } from "@device-agent/persistence/workflow-service";
import { getAgentToolDescriptor } from "@device-agent/shared/agent-tool-descriptor";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { A2AToolService } from "../a2a/service";
import { createA2ADelegateTool } from "../a2a/tools";
import type { TimerManager } from "../automation/timers/timer-manager";
import type { CommandDispatcher } from "../devices/command-dispatcher";
import { scopedDeviceTools } from "../tools/device-tools";
import { getDynamicTools } from "../tools/extensions/registry";
import { createMemoryTools } from "../tools/memory-tools";
import { createServiceLogTools } from "../tools/service-log-tools";
import { createSkillTool } from "../tools/skill-tool";
import { createTimerTools } from "../tools/timer-tools";
import type { AgentToolsDeps as ToolProviderDeps } from "../tools/tool-provider";
import { createWorkflowTools } from "../tools/workflow-tools";
import { createWorkspaceTools } from "../tools/workspace-tools";
import type { Logger } from "../utils/logger";
import {
  gatewayAllows,
  guardTool,
  ToolError,
  type ToolScope,
  toolAllowed,
} from "./capability-policy";
import type { SkillCatalog } from "./skills/index";
import { type ApprovalHandler, assertNoDynamicToolNameConflicts } from "./tool-approval";

/** 工具名常量：mock 模型、系统提示词、测试断言都引用这里，避免三处写死字符串。 */
export const LIST_DEVICES_TOOL = "list_devices";

/** 工具成功返回的结构化形状（同时作为 `structuredContent`/`details` 的类型）。 */
export interface ListDevicesDetails {
  productIds: string[];
  count: number;
  devices: Array<{
    deviceId: string;
    productId: string;
    name: string;
    status: string;
    lastSeenAt: number;
  }>;
}

const ListDevicesParameters = Type.Object(
  {
    productId: Type.Optional(
      Type.String({
        description: "Product id to scope the query. Omit to list devices of every product.",
      }),
    ),
  },
  { additionalProperties: false },
);

export interface AgentToolsDeps {
  allowedTools?: readonly string[];
  service: DeviceService;
  scope?: ToolScope;
  dispatcher?: CommandDispatcher;
  logger: Logger;
  /**
   * 以下为 M5–M8 工具组的可选依赖。**缺什么就不装配哪一组**，
   * 而不是装配一个"调用必失败"的空壳——否则模型会看到一批假装存在的工具。
   */
  database?: DatabaseHandle;
  sessionId?: string;
  skills?: SkillCatalog;
  allowedSkillNames?: readonly string[];
  timerManager?: TimerManager;
  workspaceRoot?: string;
  workflows?: WorkflowService;
  requestApproval?: ApprovalHandler;
  preauthorizedTools?: readonly string[];
  finalToolNames?: () => readonly string[];
  /** A2A 协作：存在启用中的远端 Agent 时装配 `a2a_delegate` */
  a2a?: A2AToolService;
  /** 运行态根目录：存在时装配 `query_service_logs`，读 `<logDir>/logs/*.log` */
  logDir?: string;
}

/**
 * 组装本回合可用的工具。
 *
 * 返回的数组长度即"当前工具数量"——上下文提示词必须**基于它**生成，
 * 不能在提示词里写死数字（否则裁剪/扩展后必然对不上）。
 */
export function createAgentTools(deps: AgentToolsDeps): AgentTool[] {
  const descriptor = getAgentToolDescriptor(LIST_DEVICES_TOOL);

  const listDevices: AgentTool<typeof ListDevicesParameters, ListDevicesDetails> = {
    name: LIST_DEVICES_TOOL,
    label: descriptor?.title ?? "List devices",
    description:
      `${descriptor?.description ?? "List registered devices."} ` +
      'Returns JSON: {"productIds":string[],"count":number,"devices":[{"deviceId","productId","name","status","lastSeenAt"}]}.',
    parameters: ListDevicesParameters,
    execute: async (_toolCallId, params, signal) => {
      guardTool(deps.service, deps.scope ?? {}, LIST_DEVICES_TOOL, params, deps.allowedTools);
      if (signal?.aborted)
        throw new ToolError("TOOL_ABORTED", "Tool invocation was cancelled.", 409);
      const productId = deps.scope?.productId ?? params.productId?.trim();
      const productIds: string[] = [];

      if (productId) {
        if (!deps.service.getProduct(productId)) {
          throw new ToolError("PRODUCT_NOT_FOUND", "Product does not exist.", 404);
        }
        productIds.push(productId);
      } else {
        for (const product of deps.service.listProducts())
          if (toolAllowed(deps.service, product.id, LIST_DEVICES_TOOL)) productIds.push(product.id);
      }

      const devices: ListDevicesDetails["devices"] = [];
      for (const id of productIds) {
        for (const row of deps.service.listDevices(id)) {
          if (deps.scope?.deviceId && row.id !== deps.scope.deviceId) continue;
          devices.push({
            deviceId: row.id,
            productId: row.productId,
            name: row.name,
            status: row.status,
            lastSeenAt: row.lastSeenAt,
          });
        }
      }

      const details: ListDevicesDetails = { productIds, count: devices.length, devices };
      deps.logger.debug("list_devices executed", {
        productIds,
        count: details.count,
      });

      return {
        // content 是给模型看的（唯一进入上下文的字段），details 只给 UI/日志
        content: [{ type: "text", text: JSON.stringify(details) }],
        details,
      };
    },
  };

  const dynamic = getDynamicTools();

  if (deps.scope?.productId && !deps.service.getProduct(deps.scope.productId)) {
    const statics = gatewayAllows(deps.allowedTools, LIST_DEVICES_TOOL) ? [listDevices] : [];
    assertNoDynamicToolNameConflicts(statics, dynamic);
    return [...statics, ...dynamic].filter((tool) => gatewayAllows(deps.allowedTools, tool.name));
  }
  const base = [listDevices, ...scopedDeviceTools(deps)].filter(
    (tool) =>
      gatewayAllows(deps.allowedTools, tool.name) &&
      (!deps.scope?.productId || toolAllowed(deps.service, deps.scope.productId, tool.name)),
  );
  const statics = [...base, ...extendedTools(deps)];
  // 动态工具与内置/保留名冲突必须抛错，不能静默覆盖。
  assertNoDynamicToolNameConflicts(statics, dynamic);
  return [...statics, ...dynamic].filter((tool) => gatewayAllows(deps.allowedTools, tool.name));
}

/**
 * M5–M8 的工具组：记忆 / 工作区 / 技能 / 定时 / 工作流。
 *
 * 每组只在**依赖齐备**时装配。缺依赖时宁可少一个工具，
 * 也不要给模型一个"看起来能调、一调就报没有通道"的壳子。
 */
function extendedTools(deps: AgentToolsDeps): AgentTool[] {
  const tools: AgentTool[] = [];

  // 记忆 + 工作区：两者都要直连 SQLite（memory_items 没有 DeviceService 门面）
  if (deps.database && deps.workspaceRoot && deps.sessionId) {
    const providerDeps: ToolProviderDeps = {
      service: deps.service,
      database: deps.database,
      logger: deps.logger,
      sessionId: deps.sessionId,
      scope: deps.scope ?? {},
      workspaceRoot: deps.workspaceRoot,
      ...(deps.dispatcher ? { dispatcher: deps.dispatcher } : {}),
      ...(deps.requestApproval ? { requestApproval: deps.requestApproval } : {}),
      ...(deps.preauthorizedTools ? { preauthorizedTools: deps.preauthorizedTools } : {}),
      ...(deps.skills ? { skills: deps.skills } : {}),
      ...(deps.allowedSkillNames ? { allowedSkillNames: deps.allowedSkillNames } : {}),
      ...(deps.timerManager ? { timerManager: deps.timerManager } : {}),
      ...(deps.finalToolNames ? { finalToolNames: deps.finalToolNames } : {}),
    };
    tools.push(...createMemoryTools(providerDeps), ...createWorkspaceTools(providerDeps));
  }

  if (deps.skills) {
    tools.push(
      createSkillTool({
        skills: deps.skills,
        ...(deps.allowedSkillNames ? { allowedSkillNames: deps.allowedSkillNames } : {}),
        logger: deps.logger,
      }),
    );
  }

  if (deps.timerManager && deps.sessionId) {
    tools.push(
      ...createTimerTools({
        manager: deps.timerManager,
        sessionId: deps.sessionId,
        ...(deps.scope?.productId ? { productId: deps.scope.productId } : {}),
        ...(deps.scope?.deviceId ? { deviceId: deps.scope.deviceId } : {}),
        toolNames: deps.finalToolNames ?? (() => toolNamesOf(tools)),
        ...(deps.allowedSkillNames ? { skillNames: () => deps.allowedSkillNames } : {}),
        logger: deps.logger,
      }),
    );
  }

  if (deps.workflows) {
    tools.push(
      ...createWorkflowTools({
        service: deps.service,
        logger: deps.logger,
        workflows: deps.workflows,
        ...(deps.scope ? { scope: deps.scope } : {}),
      }),
    );
  }

  // 服务日志：只有知道日志目录时才装配（缺目录不造空壳）
  if (deps.logDir) {
    tools.push(
      ...createServiceLogTools({
        service: deps.service,
        scope: deps.scope ?? {},
        logDir: deps.logDir,
        ...(deps.allowedTools ? { allowedTools: deps.allowedTools } : {}),
      }),
    );
  }

  // A2A：只有登记并启用了协作 Agent 才装配，避免给模型一个“没有对象可委派”的空壳。
  if (deps.a2a?.listAgents().some((agent) => agent.enabled)) {
    tools.push(createA2ADelegateTool(deps.a2a));
  }

  return tools;
}

/** 当前工具名列表（系统提示词与工具签名都用它，顺序稳定）。 */
export function toolNamesOf(tools: AgentTool[]): string[] {
  return tools.map((tool) => tool.name);
}
