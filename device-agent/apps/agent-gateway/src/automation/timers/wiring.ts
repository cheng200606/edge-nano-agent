/**
 * 定时任务接线助手：把「4 个部件 + 起停」压成一次调用，网关侧只需 3 行。
 *
 * 为什么单独放一个文件：`gateway.ts` / `routes.ts` 属于别的里程碑的接线文件，
 * 本单元只提供**可直接嵌入**的工厂，避免为了接线而复制 30 行构造代码。
 *
 * 用法（网关）：
 * ```ts
 * const timers = createTimerAutomation({ handle, turns: turn, logger: createLogger("Timers") });
 * await timers.start();                       // 启动即对齐 + 5 秒重查
 * // createApiRouter 里：...createTimerRoutes({ manager: timers.manager })
 * // 优雅关闭第 2 步：await timers.stop()
 * ```
 */
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { TimerService } from "@device-agent/persistence/timer-service";

import type { Logger } from "../../utils/logger";
import type { TimerEventHub } from "./timer-events";
import { TimerEventHub as TimerEventHubImpl } from "./timer-events";
import { TimerExecutor, type TimerTurnRunner } from "./timer-execution";
import { TimerManager } from "./timer-manager";
import {
  DEFAULT_RECHECK_MS,
  MAX_CONCURRENT_EXECUTIONS,
  MAX_TIMERS_PER_WAKE,
  TimerRunner,
} from "./timer-runner";
import type { TimerExecutionPolicy } from "./types";

export interface TimerAutomationOptions {
  /** 与 DeviceService 共用的同一个连接（WAL 下不开第二个连接） */
  handle: DatabaseHandle;
  /** 通常是 `TurnService`（结构上只需要 runTurn） */
  turns: TimerTurnRunner;
  logger: Logger;
  /** 默认时区：不传则 env → Asia/Shanghai */
  defaultTimeZone?: string;
  /** REST 创建任务时的默认执行策略快照；不传 = 空工具集（fail-closed） */
  defaultExecutionPolicy?: () => TimerExecutionPolicy;
  clock?: () => Date;
  events?: TimerEventHub;
  recheckMs?: number;
  maxTimersPerWake?: number;
  maxConcurrentExecutions?: number;
}

export interface TimerAutomation {
  timers: TimerService;
  manager: TimerManager;
  executor: TimerExecutor;
  runner: TimerRunner;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createTimerAutomation(options: TimerAutomationOptions): TimerAutomation {
  const timers = new TimerService(options.handle);
  const events = options.events ?? new TimerEventHubImpl();
  const manager = new TimerManager({
    timers,
    logger: options.logger.child("manager"),
    clock: options.clock,
    defaultTimeZone: options.defaultTimeZone,
    events,
    defaultExecutionPolicy: options.defaultExecutionPolicy,
  });
  const executor = new TimerExecutor({
    timers,
    turns: options.turns,
    logger: options.logger.child("executor"),
    clock: options.clock,
    events,
  });
  const runner = new TimerRunner({
    timers,
    executor,
    logger: options.logger.child("runner"),
    events,
    clock: options.clock,
    recheckMs: options.recheckMs ?? DEFAULT_RECHECK_MS,
    maxTimersPerWake: options.maxTimersPerWake ?? MAX_TIMERS_PER_WAKE,
    maxConcurrentExecutions: options.maxConcurrentExecutions ?? MAX_CONCURRENT_EXECUTIONS,
  });

  return {
    timers,
    manager,
    executor,
    runner,
    start: () => runner.start(),
    stop: () => runner.stop(),
  };
}
