/**
 * 工具能力装配：五层叠加（指南 6.3）。
 *
 * 对应真实源码：apps/agent-gateway/src/agent/capabilities.ts
 *
 *   1. 静态组       workspace 4 + memory 4 + 设备组（随产品/设备作用域与 DeviceSpec 变化）
 *   2. 动态工具     tools/extensions/registry.ts（M5 只留接口，默认空）
 *   3. 能力裁剪     product metadata.agentCapabilities.toolNames + 部署级 config.permissions.tools
 *   4. 场景裁剪     voiceToolNames（语音）、executionPolicy 快照（定时）
 *   5. 冲突校验     动态工具与内置重名 / 保留名 → 抛错，绝不静默覆盖
 *
 * 返回的工具数量必须是**算出来的**：不写死 22/25，也不假设设备组一定有 9 个
 * （产品没声明命令时 use_command 不会被装配）。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createDeviceTools } from "../tools/device-tools";
import { getDynamicTools } from "../tools/extensions/registry";
import { createMemoryTools } from "../tools/memory-tools";
import { createProductDeviceTools } from "../tools/product-device-tools";
import { createSkillTool } from "../tools/skill-tool";
import { createTimerTools } from "../tools/timer-tools";
import { type AgentToolsDeps, loadDeviceSpec } from "../tools/tool-provider";
import { createWorkflowTools } from "../tools/workflow-tools";
import { createWorkspaceTools } from "../tools/workspace-tools";
import {
  applyScheduledTaskPolicy,
  applyVoiceToolPolicy,
  assertNoDynamicToolNameConflicts,
  assertUniqueToolNames,
  type ExecutionPolicySnapshot,
  filterToolsByRuntimeCapabilities,
  readAllowedSkillNames,
  restrictAgentCapabilities,
} from "./capability-policy";

/** 每层裁剪后的数量，既用于日志也用于自证"数量是动态的"。 */
export interface ActiveToolLayers {
  static: number;
  dynamic: number;
  afterCapability: number;
  afterScenario: number;
}

export interface ActiveToolsInput {
  deps: AgentToolsDeps;
  /** 产品 metadata：agentCapabilities / voiceToolNames 都从这里读 */
  metadata?: unknown;
  isVoiceTurn?: boolean;
  /** 定时任务创建时的策略快照；存在即严格生效 */
  executionPolicy?: ExecutionPolicySnapshot;
  /** 测试注入；不传则读动态工具注册表 */
  dynamicTools?: readonly AgentTool[];
  /** 部署级白名单（config.permissions.tools）；空数组 = 不裁剪 */
  globalToolNames?: readonly string[];
}

export interface ActiveToolsResult {
  tools: AgentTool[];
  layers: ActiveToolLayers;
  /** undefined = 不限制技能；数组 = 产品/场景声明的技能白名单 */
  skillNames?: string[];
}

/** 第一层：静态组。设备组是否存在、use_command 是否装配，都由作用域与 DeviceSpec 决定。 */
function buildStaticTools(deps: AgentToolsDeps): AgentTool[] {
  const tools: AgentTool[] = [...createWorkspaceTools(deps), ...createMemoryTools(deps)];

  // 列表类工具只在没有设备作用域时暴露（指南 6.2）
  if (!deps.scope.deviceId) tools.push(...createProductDeviceTools(deps));

  // 单设备/命令类工具必须有产品上下文；没有产品作用域时设备组为 0
  if (deps.scope.productId) {
    const productId = deps.scope.productId;
    const product = deps.service.getProduct(productId);
    if (product) {
      const spec = loadDeviceSpec(productId, product.deviceSpec);
      tools.push(...createDeviceTools(deps, productId, spec));
    } else {
      // 作用域里的产品不存在时不装配设备组：让列表工具/模型给出可读错误，
      // 而不是在装配期抛 500（M4 的 chat 测试就依赖这条回灌路径）
      deps.logger.warn("device tools skipped: product not found", { productId });
    }
  }

  // 工作流组：只依赖 DeviceService 与 logger，REST 与工具共用同一套校验与存储
  tools.push(
    ...createWorkflowTools({
      service: deps.service,
      logger: deps.logger,
      scope: deps.scope,
    }),
  );

  // 定时组：没有 TimerManager 就不装配（未接线时宁可没有，也不给假实现）
  if (deps.timerManager) {
    tools.push(
      ...createTimerTools({
        manager: deps.timerManager,
        sessionId: deps.sessionId,
        productId: deps.scope.productId,
        deviceId: deps.scope.deviceId,
        toolNames: deps.finalToolNames ?? (() => tools.map((tool) => tool.name)),
        skillNames: () => deps.allowedSkillNames,
        logger: deps.logger,
      }),
    );
  }

  // 技能：没有目录就不装配 use_skill（避免模型调用一个必然失败的工具）
  if (deps.skills) {
    tools.push(
      createSkillTool({
        skills: deps.skills,
        allowedSkillNames: deps.allowedSkillNames,
        logger: deps.logger,
      }),
    );
  }

  return tools;
}

export function getActiveCapabilities(input: ActiveToolsInput): ActiveToolsResult {
  const { deps } = input;

  // 定时工具在"创建任务"时要把本回合真实可用的工具冻结成快照，
  // 但那一刻工具列表还没装配完，所以先给一个可写的 holder，装配完再回填。
  const holder: { names: readonly string[] } = { names: [] };
  const effectiveDeps: AgentToolsDeps = { ...deps, finalToolNames: () => holder.names };

  // 1) 静态组
  const staticTools = buildStaticTools(effectiveDeps);

  // 2) 动态工具（默认从注册表取；注册表为空时是 0 个）
  const dynamicTools = input.dynamicTools ? [...input.dynamicTools] : getDynamicTools();

  // 5) 冲突校验要尽早：重名/保留名不能等到过滤后才发现
  assertNoDynamicToolNameConflicts(staticTools, dynamicTools);
  const merged = [...staticTools, ...dynamicTools];
  assertUniqueToolNames(merged);

  // 3) 能力裁剪：部署级白名单先叠，再叠产品白名单（交集）
  let metadata: unknown = input.metadata;
  if (input.globalToolNames && input.globalToolNames.length > 0) {
    metadata = restrictAgentCapabilities(metadata, input.globalToolNames);
  }
  const afterCapability = filterToolsByRuntimeCapabilities(merged, metadata);

  // 4) 场景裁剪：语音 + 定时快照，都在同一份 metadata 上求交集
  let scenarioMetadata = applyVoiceToolPolicy(metadata, input.isVoiceTurn === true);
  scenarioMetadata = applyScheduledTaskPolicy(scenarioMetadata, input.executionPolicy);
  const finalTools = filterToolsByRuntimeCapabilities(afterCapability, scenarioMetadata);

  // 防御：上面任何一步都不允许引入重名
  assertUniqueToolNames(finalTools);

  // 回填"本回合最终工具名"：定时工具此后创建任务时读到的就是这份快照
  holder.names = finalTools.map((tool) => tool.name);

  return {
    tools: finalTools,
    layers: {
      static: staticTools.length,
      dynamic: dynamicTools.length,
      afterCapability: afterCapability.length,
      afterScenario: finalTools.length,
    },
    skillNames: readAllowedSkillNames(scenarioMetadata),
  };
}

/** 只要工具数组时的便捷入口。 */
export function getActiveTools(input: ActiveToolsInput): AgentTool[] {
  return getActiveCapabilities(input).tools;
}
