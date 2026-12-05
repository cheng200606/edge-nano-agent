/**
 * 行 → 视图的显式投影（与 `http-api/resources.ts` 同一纪律）：
 * 不直接 `...row`，否则 DB 加一列就会无声改掉 HTTP 契约。
 */
import {
  TIMER_SCHEDULE_KINDS,
  type TimerRow,
  type TimerRunRow,
  type TimerScope,
} from "@device-agent/persistence/timer-service";
import type { MisfirePolicy, ScheduleKind } from "./schedule";
import { isMisfirePolicy } from "./schedule";
import type { TimerExecutionPolicy, TimerRunView, TimerView } from "./types";

export const SUMMARY_MAX_CHARS = 72;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length === value.length ? items : undefined;
}

/** 从 JSON 列解析作用域（脏数据一律当空对象，不让一条坏行炸掉列表）。 */
export function readScope(value: unknown): TimerScope {
  if (!isRecord(value)) return {};
  const scope: TimerScope = {};
  if (typeof value.productId === "string" && value.productId.length > 0) {
    scope.productId = value.productId;
  }
  if (typeof value.deviceId === "string" && value.deviceId.length > 0) {
    scope.deviceId = value.deviceId;
  }
  if (typeof value.namespace === "string" && value.namespace.length > 0) {
    scope.namespace = value.namespace;
  }
  return scope;
}

/**
 * 从 JSON 列解析执行策略快照。
 * **缺快照 = 空工具集（fail-closed）**：绝不当成「全量权限」，那是一条权限提升路径。
 */
export function readExecutionPolicy(value: unknown): TimerExecutionPolicy {
  if (!isRecord(value)) return { toolNames: [] };
  const toolNames = readStringArray(value.toolNames) ?? [];
  const skillNames = readStringArray(value.skillNames);
  const misfirePolicy: MisfirePolicy | undefined = isMisfirePolicy(value.misfirePolicy)
    ? value.misfirePolicy
    : undefined;
  const policy: TimerExecutionPolicy = { toolNames };
  if (skillNames !== undefined) policy.skillNames = skillNames;
  if (misfirePolicy !== undefined) policy.misfirePolicy = misfirePolicy;
  if (typeof value.principalId === "string" && value.principalId.length > 0) {
    policy.principalId = value.principalId;
  }
  if (typeof value.capturedAt === "number" && Number.isFinite(value.capturedAt)) {
    policy.capturedAt = value.capturedAt;
  }
  if (isRecord(value.a2a)) {
    policy.a2a = {
      agentIds: readStringArray(value.a2a.agentIds) ?? [],
      devices: readStringArray(value.a2a.devices) ?? [],
      sceneIds: readStringArray(value.a2a.sceneIds) ?? [],
    };
  }
  return policy;
}

function readScheduleKind(value: string): ScheduleKind {
  return (TIMER_SCHEDULE_KINDS as readonly string[]).includes(value)
    ? (value as ScheduleKind)
    : "cron";
}

export function toTimerView(row: TimerRow): TimerView {
  const scope = readScope(row.scope);
  const view: TimerView = {
    timerId: row.id,
    originSessionId: row.originSessionId,
    status: row.status,
    instruction: row.instruction,
    scheduleKind: readScheduleKind(row.scheduleKind),
    scheduleExpr: row.scheduleExpr,
    timezone: row.timezone,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt ?? null,
    lastError: row.lastError ?? null,
    executionPolicy: readExecutionPolicy(row.executionPolicy),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (scope.productId !== undefined) view.productId = scope.productId;
  if (scope.deviceId !== undefined) view.deviceId = scope.deviceId;
  if (scope.namespace !== undefined) view.namespace = scope.namespace;
  return view;
}

/**
 * 摘要：取 Agent 最终回复的前 72 字符并压成单行（指南 9.4.3）。
 * 不截断 code block 之外的语义也没关系——列表只用来「一眼看出跑了什么」。
 */
export function summarizeTimerResult(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const single = (text ?? "").replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars)}…`;
}

export function toTimerRunView(row: TimerRunRow): TimerRunView {
  const finishedAt = row.finishedAt ?? null;
  return {
    runId: row.id,
    timerId: row.timerId,
    status: row.status,
    startedAt: row.startedAt,
    finishedAt,
    durationMs: finishedAt === null ? null : Math.max(0, finishedAt - row.startedAt),
    sessionId: row.sessionId,
    summary: summarizeTimerResult(row.resultText),
    resultText: row.resultText,
    error: row.error ?? null,
  };
}
