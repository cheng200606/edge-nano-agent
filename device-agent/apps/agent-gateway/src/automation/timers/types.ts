/**
 * 定时任务的对外类型（网关层）：视图、事件、执行策略快照。
 *
 * 放在单独文件里是为了让 HTTP 层 / 工具层 / 调度器都依赖「契约」而不是彼此：
 * `timer-manager` 生产它们，`timers-api` 与 `timer-tools` 只消费它们。
 */
import type { MisfirePolicy, ScheduleKind } from "./schedule";

export const TIMER_EVENT_TYPES = [
  "timer.created",
  "timer.updated",
  "timer.paused",
  "timer.resumed",
  "timer.deleted",
  "timer.started",
  "timer.run.completed",
  "timer.run.failed",
  "timer.skipped",
] as const;

export type TimerEventType = (typeof TIMER_EVENT_TYPES)[number];

export interface TimerEventView {
  type: TimerEventType;
  timerId: string;
  at: number;
  status?: string;
  runId?: string;
  /** 执行会话：`cron:<timerId>:<runId>` */
  sessionId?: string;
  originSessionId?: string;
  instruction?: string;
  summary?: string;
  error?: string;
  nextRunAt?: number;
  occurrences?: number;
}

/**
 * 执行策略快照（指南 9.4.1）：创建任务时把「当时能用什么」冻结下来。
 *
 * 与 `agent/capability-policy.ts` 的 `ExecutionPolicySnapshot` 结构兼容
 * （toolNames / skillNames 是执行裁剪真正消费的两个字段），额外字段只做审计。
 */
export interface TimerExecutionPolicy {
  principalId?: string;
  toolNames: string[];
  skillNames?: string[];
  a2a?: {
    agentIds?: string[];
    devices?: string[];
    sceneIds?: string[];
  };
  /** 错过执行的策略（9.3.1），默认 run_once */
  misfirePolicy?: MisfirePolicy;
  /** 快照生成时刻（毫秒时间戳），便于排查"权限为什么变了" */
  capturedAt?: number;
}

export interface TimerA2aPolicy {
  agentIds: string[];
  devices: string[];
  sceneIds: string[];
}

export interface TimerView {
  timerId: string;
  originSessionId: string;
  productId?: string;
  deviceId?: string;
  namespace?: string;
  status: string;
  instruction: string;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone: string;
  /** 下一次执行（毫秒时间戳）；completed/deleted 为 0 */
  nextRunAt: number;
  lastRunAt: number | null;
  lastError: string | null;
  executionPolicy: TimerExecutionPolicy;
  createdAt: number;
  updatedAt: number;
}

export interface TimerRunView {
  runId: string;
  timerId: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  sessionId: string;
  /** 最终回复的前 72 字符（列表展示用） */
  summary: string;
  resultText: string;
  error: string | null;
}

/** 创建定时任务的入参（REST 与工具共用）。 */
export interface CreateTimerRequest {
  instruction: string;
  scheduleKind: unknown;
  scheduleExpr: unknown;
  timezone?: unknown;
  originSessionId?: string;
  productId?: string;
  deviceId?: string;
  namespace?: string;
  executionPolicy?: Partial<TimerExecutionPolicy>;
  misfirePolicy?: unknown;
}

/** 修改定时任务的入参（REST 与工具共用）。 */
export interface UpdateTimerRequest {
  instruction?: string;
  scheduleKind?: unknown;
  scheduleExpr?: unknown;
  timezone?: unknown;
  /** `active` = 恢复，`paused` = 暂停；其它状态不允许从这里进 */
  status?: unknown;
}
