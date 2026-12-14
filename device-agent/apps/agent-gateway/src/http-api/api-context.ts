/**
 * API 层的依赖集合。
 *
 * 显式注入而不是全局单例：HTTP 层只依赖这几个门面，单测可以直接塞临时库、
 * 假 health，不需要起整个网关。
 */
import type { AiUsageService } from "@device-agent/persistence/ai-usage-service";
import type { DeviceService } from "@device-agent/persistence/device-service";
import type { DeviceAgentConfig } from "@device-agent/shared/device-agent-config";
import type { A2AService } from "../a2a/service";
import type { SkillCatalog } from "../agent/skills/index";
import type { TimerManager } from "../automation/timers/timer-manager";
import type { CommandDispatcher } from "../devices/command-dispatcher";
import type { HealthRegistry } from "../standalone/health";
import type { Logger } from "../utils/logger";

export interface ApiDeps {
  service: DeviceService;
  managedDemoMqtt?: boolean;
  powerCatalog?: () => import("../devices/power-knowledge").PowerCatalog;
  config: DeviceAgentConfig;
  health: HealthRegistry;
  dispatcher: CommandDispatcher;
  logger: Logger;
  /** 网关版本（/api/health 里回显，与 /api/version 一致） */
  version: string;
  /** 运行态目录（只读回显，便于前端排查） */
  home: string;
  /** 进程启动时刻（毫秒），用于 uptimeMs */
  startedAt: number;
  /**
   * 技能目录。存在时 `/api/tool-catalog` 会多出 `use_skill`，
   * 否则工具目录与真实装配结果不一致（控制台会漏掉一个开不了/关不掉的开关）。
   */
  skills?: SkillCatalog;
  /** 定时管理器。存在时工具目录会多出定时组 4 个工具。 */
  timerManager?: TimerManager;
  /** 日志目录（运行态 home）。存在时工具目录会多出 `query_service_logs`。 */
  logDir?: string;
  /**
   * AI 用量计量（LU-13）。不传 = 计量未接线，
   * `/api/usage/summary` 明确返回 501 `USAGE_METERING_UNAVAILABLE`。
   */
  usage?: AiUsageService;
  /**
   * A2A 协作服务。不传 = 路由明确 501 `A2A_UNAVAILABLE`，
   * 而不是返回一个看起来能用、实际永远空的 Agent 列表。
   */
  a2a?: A2AService;
}
