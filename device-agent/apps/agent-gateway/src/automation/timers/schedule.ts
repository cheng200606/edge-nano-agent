/**
 * 三种调度类型（指南 9.1）：cron / interval / once 的解析与「下一次时间」。
 *
 * | 类型     | 示例                                | 最小粒度 |
 * |----------|-------------------------------------|----------|
 * | cron     | `0 8 * * *`                         | 1 分钟   |
 * | interval | `60s` / `15m` / `2h` / `1d`         | 60 秒    |
 * | once     | `2026-11-08T20:00:00+08:00` 或 `2026-11-08 20:00` | 秒 |
 *
 * 两条纪律：
 *   1. **表达式非法在创建时就报**（不是等第一次执行才炸）：`resolveTimerSchedule` 是
 *      REST / 工具创建前的唯一入口，失败抛带 code 的 `TimerError`。
 *   2. **interval 下限 60 秒且回写表达式**：存 `5s` 跑 `60s` 会让人以为是 bug，
 *      所以夹紧后把 `schedule_expr` 一起改写成 `60s`（指南 9.1）。
 *
 * misfire（9.3.1）：进程停机期间错过的执行按策略处理，默认 `run_once`：
 *   skip（只算下一次）/ run_once（补跑一次）/ catch_up（逐次补跑，有上限）
 */
import {
  computeNextCronRunAt,
  FALLBACK_TIME_ZONE,
  isValidTimeZone,
  parseCronExpression,
  zonedLocalDateTimeCandidates,
} from "./cron";
import { TIMER_ERRORS, timerError } from "./errors";

export const SCHEDULE_KINDS = ["cron", "interval", "once"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

/** interval 下限：Agent 执行本身要几秒到几十秒，间隔太短会堆积。 */
export const MIN_INTERVAL_MS = 60_000;
/** interval 上限：一年。再长就该用 once。 */
export const MAX_INTERVAL_MS = 365 * 24 * 60 * 60 * 1000;

export const MISFIRE_POLICIES = ["skip", "run_once", "catch_up"] as const;
export type MisfirePolicy = (typeof MISFIRE_POLICIES)[number];
export const DEFAULT_MISFIRE_POLICY: MisfirePolicy = "run_once";

/** 过期超过「2 个周期」才算 misfire：单次调度抖动不该被当成停机残留。 */
export const MISFIRE_THRESHOLD_PERIODS = 2;
/** catch_up 单次最多补跑几次：账单类任务要完整，但不能一次拉起几百次。 */
export const MAX_CATCH_UP_RUNS = 3;
/** 统计错过次数时的扫描上限，超过就按上限处理（我们只需要「够多」这个事实）。 */
export const MAX_MISSED_SCAN = 100;

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export interface TimerSchedule {
  kind: ScheduleKind;
  /** 规范化后的表达式（interval 夹紧后回写；once 归一成 ISO UTC） */
  expr: string;
  /** IANA 时区 */
  timeZone: string;
}

export interface ResolvedTimerSchedule extends TimerSchedule {
  /** 下一次执行的毫秒时间戳 */
  nextRunAt: number;
}

export function isScheduleKind(value: unknown): value is ScheduleKind {
  return typeof value === "string" && (SCHEDULE_KINDS as readonly string[]).includes(value);
}

export function assertScheduleKind(value: unknown): ScheduleKind {
  if (!isScheduleKind(value)) {
    throw timerError(
      TIMER_ERRORS.SCHEDULE_KIND_INVALID,
      `scheduleKind must be one of: ${SCHEDULE_KINDS.join(", ")}`,
    );
  }
  return value;
}

export function isMisfirePolicy(value: unknown): value is MisfirePolicy {
  return typeof value === "string" && (MISFIRE_POLICIES as readonly string[]).includes(value);
}

export function assertMisfirePolicy(value: unknown): MisfirePolicy {
  if (!isMisfirePolicy(value)) {
    throw timerError(
      TIMER_ERRORS.MISFIRE_POLICY_INVALID,
      `misfirePolicy must be one of: ${MISFIRE_POLICIES.join(", ")}`,
    );
  }
  return value;
}

/**
 * 时区解析顺序：显式配置 → 环境变量 → `Asia/Shanghai`。
 * 非法时区直接抛错（启动失败），绝不静默退回 UTC（指南 9.2.2 边界一）。
 */
export function resolveDefaultTimeZone(configured?: string): string {
  const candidates = [
    configured?.trim(),
    (process.env.DEVICE_AGENT_TIMEZONE ?? "").trim(),
    FALLBACK_TIME_ZONE,
  ];
  for (const candidate of candidates) {
    if (candidate && isValidTimeZone(candidate)) return candidate;
  }
  throw timerError(
    TIMER_ERRORS.TIMEZONE_INVALID,
    `Failed to resolve a valid default time zone (tried ${candidates.filter(Boolean).join(", ")}). Set an IANA name such as "Asia/Shanghai".`,
  );
}

export function assertTimeZone(timeZone: string | undefined): string {
  const value = (timeZone ?? "").trim();
  if (value.length === 0) {
    throw timerError(TIMER_ERRORS.TIMEZONE_INVALID, "timeZone must not be empty");
  }
  if (!isValidTimeZone(value)) {
    throw timerError(
      TIMER_ERRORS.TIMEZONE_INVALID,
      `Invalid time zone "${value}". Use an IANA name such as "Asia/Shanghai".`,
    );
  }
  return value;
}

// ---------------------------------------------------------------- interval

export interface ParsedInterval {
  intervalMs: number;
  /** 规范化后的表达式（夹紧时会被改写） */
  expr: string;
  clamped: boolean;
}

/**
 * `60s` / `15m` / `2h` / `1d`；也接受裸数字（按秒解释）。
 * 小于 60 秒 → 夹紧成 `60s` 并回写表达式。
 */
export function parseIntervalExpression(expression: string): ParsedInterval {
  const text = (expression ?? "").trim();
  const match = /^(\d+)\s*(ms|s|m|h|d)?$/i.exec(text);
  if (!match) {
    throw timerError(
      TIMER_ERRORS.INTERVAL_INVALID,
      `Invalid interval expression: ${text || "<empty>"}. Expected a value like 60s, 15m, 2h or 1d.`,
    );
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const unitMs = unit === "ms" ? 1 : UNIT_MS[unit];
  if (!unitMs) {
    throw timerError(
      TIMER_ERRORS.INTERVAL_INVALID,
      `Invalid interval unit "${unit}" in ${text}. Expected one of s, m, h, d.`,
    );
  }
  const intervalMs = value * unitMs;
  if (intervalMs <= 0) {
    throw timerError(
      TIMER_ERRORS.INTERVAL_INVALID,
      `Invalid interval expression: ${text}. Interval must be greater than zero.`,
    );
  }
  if (intervalMs > MAX_INTERVAL_MS) {
    throw timerError(
      TIMER_ERRORS.INTERVAL_OUT_OF_RANGE,
      `Interval ${text} exceeds the maximum of 365d.`,
    );
  }
  if (intervalMs < MIN_INTERVAL_MS) {
    return { intervalMs: MIN_INTERVAL_MS, expr: "60s", clamped: true };
  }
  // 能整除就用大单位表达，便于人读（120s → 2m）
  const normalized = unit === "ms" ? `${Math.ceil(intervalMs / 1000)}s` : `${value}${unit}`;
  return { intervalMs, expr: normalized, clamped: false };
}

// ---------------------------------------------------------------- once

export interface ParsedOnce {
  instant: Date;
  /** 规范化表达式：ISO UTC，避免「存本地时间、跑另一个时区」 */
  expr: string;
}

const LOCAL_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const OFFSET_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/i;

function assertDatePart(
  value: number,
  min: number,
  max: number,
  field: string,
  text: string,
): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw timerError(
      TIMER_ERRORS.ONCE_INVALID,
      `Invalid once expression: ${text}. ${field} must be between ${min} and ${max}.`,
    );
  }
  return value;
}

/**
 * once 表达式：
 *   - 带偏移/`Z` 的 ISO 时间 → 直接取绝对时刻
 *   - `YYYY-MM-DD HH:mm[:ss]` / `YYYY-MM-DDTHH:mm[:ss]` / `YYYY-MM-DD` → 按**任务时区**解释
 * 结果统一归一成 ISO UTC 字符串。
 */
export function parseOnceExpression(expression: string, timeZone: string): ParsedOnce {
  const text = (expression ?? "").trim();
  if (text.length === 0) {
    throw timerError(TIMER_ERRORS.ONCE_INVALID, "once expression must not be empty");
  }
  const zone = assertTimeZone(timeZone);

  if (OFFSET_TIME_PATTERN.test(text)) {
    const parsed = new Date(text.replace(" ", "T"));
    if (Number.isNaN(parsed.getTime())) {
      throw timerError(
        TIMER_ERRORS.ONCE_INVALID,
        `Invalid once expression: ${text}. Expected an ISO timestamp with an offset.`,
      );
    }
    return { instant: parsed, expr: parsed.toISOString() };
  }

  const match = LOCAL_TIME_PATTERN.exec(text);
  if (!match) {
    throw timerError(
      TIMER_ERRORS.ONCE_INVALID,
      `Invalid once expression: ${text}. Expected "2026-11-08T20:00:00+08:00" or "2026-11-08 20:00".`,
    );
  }
  const year = assertDatePart(Number(match[1]), 1970, 2999, "year", text);
  const month = assertDatePart(Number(match[2]), 1, 12, "month", text);
  const day = assertDatePart(Number(match[3]), 1, 31, "day", text);
  const hour = assertDatePart(Number(match[4] ?? "0"), 0, 23, "hour", text);
  const minute = assertDatePart(Number(match[5] ?? "0"), 0, 59, "minute", text);
  const second = assertDatePart(Number(match[6] ?? "0"), 0, 59, "second", text);

  const candidates = zonedLocalDateTimeCandidates({ year, month, day, hour, minute, second }, zone);
  if (candidates.length === 0) {
    throw timerError(
      TIMER_ERRORS.ONCE_INVALID,
      `Invalid once expression: ${text}. That local time does not exist in ${zone} (daylight-saving gap).`,
    );
  }
  const instant = candidates[0];
  return { instant, expr: instant.toISOString() };
}

// ---------------------------------------------------------------- 统一入口

export interface ResolveScheduleInput {
  kind: unknown;
  expr: unknown;
  /** 不传则用 defaultTimeZone */
  timeZone?: unknown;
}

function readScheduleExpr(expr: unknown): string {
  const text = typeof expr === "string" ? expr.trim() : "";
  if (text.length === 0) {
    throw timerError(
      TIMER_ERRORS.SCHEDULE_EXPR_REQUIRED,
      "scheduleExpr must be a non-empty string",
    );
  }
  return text;
}

function readTimeZone(value: unknown, fallback: string): string {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }
  if (typeof value !== "string") {
    throw timerError(TIMER_ERRORS.TIMEZONE_INVALID, "timeZone must be a string");
  }
  return assertTimeZone(value);
}

/**
 * 创建任务前的**唯一**校验入口：表达式非法 → 抛错，不留到执行时才炸。
 * 返回规范化表达式 + 首次执行时间。
 */
export function resolveTimerSchedule(
  input: ResolveScheduleInput,
  defaultTimeZone: string,
  now: Date,
): ResolvedTimerSchedule {
  const kind = assertScheduleKind(input.kind);
  const expr = readScheduleExpr(input.expr);
  const timeZone = readTimeZone(input.timeZone, defaultTimeZone);

  if (kind === "cron") {
    const cron = parseCronExpression(expr);
    return {
      kind,
      expr: cron.raw,
      timeZone,
      nextRunAt: computeNextCronRunAt(cron, timeZone, now),
    };
  }

  if (kind === "interval") {
    const parsed = parseIntervalExpression(expr);
    return {
      kind,
      expr: parsed.expr,
      timeZone,
      nextRunAt: now.getTime() + parsed.intervalMs,
    };
  }

  const parsed = parseOnceExpression(expr, timeZone);
  if (parsed.instant.getTime() <= now.getTime()) {
    throw timerError(
      TIMER_ERRORS.ONCE_IN_PAST,
      `Invalid once expression: ${expr}. The scheduled time is not in the future (now = ${now.toISOString()}).`,
    );
  }
  return { kind, expr: parsed.expr, timeZone, nextRunAt: parsed.instant.getTime() };
}

/** 从数据库行还原调度描述（不校验，行里的值创建时已校验过）。 */
export function scheduleFromRow(row: {
  scheduleKind: string;
  scheduleExpr: string;
  timezone: string;
}): TimerSchedule {
  return {
    kind: assertScheduleKind(row.scheduleKind),
    expr: row.scheduleExpr,
    timeZone: row.timezone,
  };
}

export function intervalMsOf(expression: string): number {
  return parseIntervalExpression(expression).intervalMs;
}

/** 下一次执行时刻（严格晚于 `after`）；once 返回它自己的时刻。 */
export function computeNextRunAt(schedule: TimerSchedule, after: Date): number {
  if (schedule.kind === "cron") {
    return computeNextCronRunAt(parseCronExpression(schedule.expr), schedule.timeZone, after);
  }
  if (schedule.kind === "interval") {
    return after.getTime() + intervalMsOf(schedule.expr);
  }
  return parseOnceExpression(schedule.expr, schedule.timeZone).instant.getTime();
}

/**
 * 执行之后的下一次时间：
 *   - once → 0（没有下一次，由调用方转 completed）
 *   - interval → 保持节奏：上一个计划点 + N 个周期，跨过 now（不错位、不补跑）
 *   - cron → now 之后的下一个匹配点（停机期间的积压不补）
 */
export function nextRunAfterExecution(
  schedule: TimerSchedule,
  previousNextRunAt: number,
  now: Date,
): number {
  if (schedule.kind === "once") return 0;
  if (schedule.kind === "cron") {
    return computeNextCronRunAt(parseCronExpression(schedule.expr), schedule.timeZone, now);
  }
  const period = intervalMsOf(schedule.expr);
  let next = previousNextRunAt + period;
  if (next <= now.getTime()) {
    const missed = Math.floor((now.getTime() - previousNextRunAt) / period) + 1;
    next = previousNextRunAt + missed * period;
  }
  return next;
}

/** 恢复（paused → active）时的下一次时间；once 的任务时刻已过就报错，要求改表达式。 */
export function nextRunOnResume(schedule: TimerSchedule, now: Date): number {
  const next = computeNextRunAt(schedule, now);
  if (schedule.kind === "once" && next <= now.getTime()) {
    throw timerError(
      TIMER_ERRORS.ONCE_IN_PAST,
      "Cannot resume a once task whose scheduled time has already passed; update the schedule expression first.",
    );
  }
  return next;
}

/**
 * 估算周期长度（毫秒），用于 misfire 阈值：
 * cron 用「相邻两次」的间隔，interval 用固定周期，once 用 0（任何过期都算 misfire）。
 */
export function estimatePeriodMs(schedule: TimerSchedule, fromMs: number): number {
  if (schedule.kind === "interval") return intervalMsOf(schedule.expr);
  if (schedule.kind === "once") return 0;
  const next = computeNextCronRunAt(
    parseCronExpression(schedule.expr),
    schedule.timeZone,
    new Date(fromMs),
  );
  return Math.max(0, next - fromMs);
}

/** `fromNextRunAt`（含）到 `now`（含）之间错过的执行次数，最多数到 `limit`。 */
export function countMissedOccurrences(
  schedule: TimerSchedule,
  fromNextRunAt: number,
  now: Date,
  limit = MAX_MISSED_SCAN,
): number {
  const nowMs = now.getTime();
  if (fromNextRunAt > nowMs) return 0;
  if (schedule.kind === "once") return 1;
  if (schedule.kind === "interval") {
    const period = intervalMsOf(schedule.expr);
    return Math.min(limit, Math.floor((nowMs - fromNextRunAt) / period) + 1);
  }
  const cron = parseCronExpression(schedule.expr);
  let cursor = fromNextRunAt;
  let count = 0;
  while (cursor <= nowMs && count < limit) {
    count += 1;
    const next = computeNextCronRunAt(cron, schedule.timeZone, new Date(cursor));
    if (next <= cursor) break; // 防御：绝不因为时间函数异常而卡死
    cursor = next;
  }
  return count;
}

export interface TimerWakePlan {
  action: "run" | "skip";
  /** 本次要执行几次（run_once = 1，catch_up 可以 > 1） */
  occurrences: number;
  misfired: boolean;
  overdueMs: number;
  missedOccurrences: number;
  /** skip 时要把 next_run_at 推到这里（once = 0 表示终态） */
  nextRunAt: number;
  policy: MisfirePolicy;
}

export interface PlanWakeInput {
  schedule: TimerSchedule;
  nextRunAt: number;
  now: Date;
  policy?: MisfirePolicy;
}

/**
 * 决定一次「被抢到的任务」怎么跑：正常执行、跳过一次、还是补跑几次。
 * 纯函数，不碰数据库——策略与副作用分离，才好在单测里穷举。
 */
export function planTimerWake(input: PlanWakeInput): TimerWakePlan {
  const policy = input.policy ?? DEFAULT_MISFIRE_POLICY;
  const overdueMs = input.now.getTime() - input.nextRunAt;
  const periodMs = estimatePeriodMs(input.schedule, input.nextRunAt);
  const missedOccurrences = countMissedOccurrences(input.schedule, input.nextRunAt, input.now);
  const misfired = overdueMs > periodMs * MISFIRE_THRESHOLD_PERIODS;
  const nextRunAt = nextRunAfterExecution(input.schedule, input.nextRunAt, input.now);

  if (!misfired) {
    return {
      action: "run",
      occurrences: 1,
      misfired: false,
      overdueMs,
      missedOccurrences,
      nextRunAt,
      policy,
    };
  }

  if (policy === "skip") {
    return {
      action: "skip",
      occurrences: 0,
      misfired: true,
      overdueMs,
      missedOccurrences,
      nextRunAt,
      policy,
    };
  }

  const occurrences =
    policy === "catch_up" ? Math.max(1, Math.min(missedOccurrences, MAX_CATCH_UP_RUNS)) : 1;

  return {
    action: "run",
    occurrences,
    misfired: true,
    overdueMs,
    missedOccurrences,
    nextRunAt,
    policy,
  };
}
