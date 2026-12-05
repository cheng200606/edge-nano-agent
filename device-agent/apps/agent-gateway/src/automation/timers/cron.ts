/**
 * cron 解析与「下一次执行时间」计算：**自己写，不引第三方库**（指南 9.2）。
 *
 * 支持 5 字段（分 时 日 月 周），每字段支持：
 *   `*`、`n`、`a-b`、`* /n`、`a-b/n`、`a,b,c`（逗号列表可与其它形式混用）
 *
 * 三条容易写错的语义：
 *   1. **日与周的「或」**（9.2.1）：两者都是通配 → AND（每天都匹配）；至少一个受限 → OR。
 *      不实现这条，`0 0 1 * 1`（每月 1 号**或**每周一）会退化成「每月 1 号**且**是周一」。
 *      `wildcard` 按 cronie 的口径：字段**以 `*` 开头**即算通配（`*​/2` 也算），
 *      因为 cronie 的 DOM_STAR / DOW_STAR 就是这么置位的。
 *   2. **时区**（9.2.2）：用户设的是本地墙上时间，不能拿 `Date` 直接加毫秒。
 *      这里用 Intl 反解「某时区的墙上时间 → 绝对时刻」，并返回**多个候选**：
 *      夏令时回拨那一小时里同一个本地时间会出现两次，必须两个都给出。
 *   3. **有界搜索**：永不匹配的表达式（如 `0 0 31 2 *`）扫 400 年后抛 `CRON_NO_MATCH`，
 *      绝不死循环；夏令时被跳过的那一小时（本地时间不存在）继续找下一个匹配。
 */
import { TIMER_ERRORS, timerError } from "./errors";

export interface CronField {
  readonly raw: string;
  readonly min: number;
  readonly max: number;
  readonly values: ReadonlySet<number>;
  /** 字段是否以 `*` 开头（用于日/周的 OR 规则，cronie 语义） */
  readonly wildcard: boolean;
}

export interface CronExpression {
  readonly raw: string;
  readonly minutes: CronField;
  readonly hours: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

export const CRON_FIELD_NAMES = ["minute", "hour", "day-of-month", "month", "day-of-week"] as const;

/** 400 年的日扫描上限：覆盖 1900–2400 的全部闰年与星期组合。 */
const MAX_DAYS_TO_SCAN = 366 * 400;

// ---------------------------------------------------------------- 字段解析

interface FieldBounds {
  min: number;
  max: number;
  name: string;
}

function parseInteger(text: string, bounds: FieldBounds, expression: string): number {
  if (!/^\d+$/.test(text)) {
    throw timerError(
      TIMER_ERRORS.CRON_FIELD_INVALID,
      `Invalid cron expression: ${expression}. Field "${bounds.name}" contains "${text}", which is not an integer or "*".`,
    );
  }
  const value = Number(text);
  if (value < bounds.min || value > bounds.max) {
    throw timerError(
      TIMER_ERRORS.CRON_VALUE_OUT_OF_RANGE,
      `Invalid cron expression: ${expression}. Field "${bounds.name}" value ${value} is out of range ${bounds.min}-${bounds.max}.`,
    );
  }
  return value;
}

function parseCronField(raw: string, bounds: FieldBounds, expression: string): CronField {
  const text = raw.trim();
  if (text.length === 0) {
    throw timerError(
      TIMER_ERRORS.CRON_FIELD_INVALID,
      `Invalid cron expression: ${expression}. Field "${bounds.name}" is empty.`,
    );
  }

  const values = new Set<number>();
  for (const rawTerm of text.split(",")) {
    const term = rawTerm.trim();
    if (term.length === 0) {
      throw timerError(
        TIMER_ERRORS.CRON_FIELD_INVALID,
        `Invalid cron expression: ${expression}. Field "${bounds.name}" has an empty list item.`,
      );
    }

    const slashParts = term.split("/");
    if (slashParts.length > 2) {
      throw timerError(
        TIMER_ERRORS.CRON_STEP_INVALID,
        `Invalid cron expression: ${expression}. Field "${bounds.name}" term "${term}" has more than one "/".`,
      );
    }
    const rangePart = slashParts[0].trim();
    const stepPart = slashParts.length === 2 ? slashParts[1].trim() : undefined;

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw timerError(
          TIMER_ERRORS.CRON_STEP_INVALID,
          `Invalid cron expression: ${expression}. Field "${bounds.name}" step "${stepPart}" must be a positive integer.`,
        );
      }
      step = Number(stepPart);
      if (step < 1) {
        throw timerError(
          TIMER_ERRORS.CRON_STEP_INVALID,
          `Invalid cron expression: ${expression}. Field "${bounds.name}" step must be >= 1.`,
        );
      }
    }

    let from: number;
    let to: number;
    if (rangePart === "*") {
      from = bounds.min;
      to = bounds.max;
    } else if (rangePart.includes("-")) {
      const rangeParts = rangePart.split("-");
      if (rangeParts.length !== 2) {
        throw timerError(
          TIMER_ERRORS.CRON_RANGE_INVALID,
          `Invalid cron expression: ${expression}. Field "${bounds.name}" range "${rangePart}" is malformed.`,
        );
      }
      from = parseInteger(rangeParts[0].trim(), bounds, expression);
      to = parseInteger(rangeParts[1].trim(), bounds, expression);
      if (from > to) {
        throw timerError(
          TIMER_ERRORS.CRON_RANGE_INVALID,
          `Invalid cron expression: ${expression}. Field "${bounds.name}" range "${rangePart}" is reversed.`,
        );
      }
    } else {
      from = parseInteger(rangePart, bounds, expression);
      // `n/step` 的语义：从 n 开始，按 step 一直走到字段上界（Vixie cron 兼容）
      to = stepPart === undefined ? from : bounds.max;
    }

    for (let value = from; value <= to; value += step) {
      values.add(value);
    }
  }

  if (values.size === 0) {
    throw timerError(
      TIMER_ERRORS.CRON_FIELD_INVALID,
      `Invalid cron expression: ${expression}. Field "${bounds.name}" matches no value.`,
    );
  }

  return {
    raw: text,
    min: bounds.min,
    max: bounds.max,
    values,
    // cronie：字段以 `*` 开头就置 DOM_STAR/DOW_STAR，`*/2` 也算通配
    wildcard: text.startsWith("*"),
  };
}

/**
 * 解析 5 字段 cron 表达式。
 *
 * 星期允许 0-7，其中 **0 与 7 都表示周日**（解析后 7 归一成 0），与指南一致。
 */
export function parseCronExpression(expression: string): CronExpression {
  const text = typeof expression === "string" ? expression.trim() : "";
  if (text.length === 0) {
    throw timerError(TIMER_ERRORS.SCHEDULE_EXPR_REQUIRED, "cron expression must not be empty");
  }
  const fields = text.split(/\s+/);
  if (fields.length !== 5) {
    throw timerError(
      TIMER_ERRORS.CRON_FIELD_COUNT,
      `Invalid cron expression: ${text}. Expected 5 fields: minute hour day month weekday, got ${fields.length}.`,
    );
  }

  const dayOfWeekField = parseCronField(fields[4], { min: 0, max: 7, name: "day-of-week" }, text);

  return {
    raw: text,
    minutes: parseCronField(fields[0], { min: 0, max: 59, name: "minute" }, text),
    hours: parseCronField(fields[1], { min: 0, max: 23, name: "hour" }, text),
    dayOfMonth: parseCronField(fields[2], { min: 1, max: 31, name: "day-of-month" }, text),
    month: parseCronField(fields[3], { min: 1, max: 12, name: "month" }, text),
    dayOfWeek: {
      ...dayOfWeekField,
      values: new Set([...dayOfWeekField.values].map((value) => (value === 7 ? 0 : value))),
    },
  };
}

// ---------------------------------------------------------------- 日匹配（AND / OR）

/**
 * 日与周的匹配规则（指南 9.2.1）：
 *   - 两个字段都是通配 → 两者都匹配（即每天都匹配）
 *   - 至少一个受限 → 任一匹配（OR）
 *
 * 注意：这里的 `wildcard` 是「字段以 * 开头」，所以 `0 0 * /2 * 1` 走 AND；
 * 这是 cronie 的实测行为，也是本实现的契约（见 cron.test.ts）。
 */
export function matchesCronDay(
  cron: CronExpression,
  dayOfMonth: number,
  dayOfWeek: number,
): boolean {
  const dom = cron.dayOfMonth.values.has(dayOfMonth);
  const dow = cron.dayOfWeek.values.has(dayOfWeek);
  if (cron.dayOfMonth.wildcard || cron.dayOfWeek.wildcard) return dom && dow;
  return dom || dow;
}

// ---------------------------------------------------------------- 时区数学

export const FALLBACK_TIME_ZONE = "Asia/Shanghai";

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      numberingSystem: "latn",
    });
  } catch {
    throw timerError(
      TIMER_ERRORS.TIMEZONE_INVALID,
      `Invalid time zone "${timeZone}". Use an IANA name such as "Asia/Shanghai".`,
    );
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** 时区合法性：非法时区必须在**启动/创建时**报错，不能静默退回 UTC。 */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.trim().length === 0) return false;
  try {
    zonedFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface ZonedDateParts {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = 周日 … 6 = 周六 */
  weekday: number;
}

/** 把绝对时刻投影成某时区的墙上时间。 */
export function getZonedDateParts(date: Date, timeZone: string): ZonedDateParts {
  const formatter = zonedFormatter(timeZone);
  const parts = formatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value ?? "0";
    return Number(value);
  };
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  return {
    year,
    month,
    day,
    hour: pick("hour") % 24,
    minute: pick("minute"),
    second: pick("second"),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

export interface WallClock {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** 某时刻该时区相对 UTC 的偏移（毫秒，东为正，如 Asia/Shanghai = +8h）。 */
function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = getZonedDateParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // 抹掉毫秒，否则 offset 会带上亚秒尾数
  const truncated = date.getTime() - (((date.getTime() % 1000) + 1000) % 1000);
  return asUtc - truncated;
}

function matchesWallClock(date: Date, wall: WallClock, timeZone: string): boolean {
  const parts = getZonedDateParts(date, timeZone);
  return (
    parts.year === wall.year &&
    parts.month === wall.month &&
    parts.day === wall.day &&
    parts.hour === wall.hour &&
    parts.minute === wall.minute &&
    parts.second === wall.second
  );
}

const OFFSET_PROBE_HOURS = [-36, -12, 0, 12, 36] as const;

/**
 * 墙上时间 → 绝对时刻，**返回全部候选**（升序）。
 *
 * - 正常时间只有 1 个候选；
 * - 夏令时回拨（如 America/New_York 11 月 01:30）有 2 个候选，调用方取第一个可行的；
 * - 夏令时跳过（3 月 02:30 不存在）返回空数组，调用方继续搜索下一个匹配。
 */
export function zonedLocalDateTimeCandidates(wall: WallClock, timeZone: string): Date[] {
  // 先校验时区：非法时区在这里就抛 TIMER_TIMEZONE_INVALID
  zonedFormatter(timeZone);
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  const offsets = new Set<number>();
  for (const probeHour of OFFSET_PROBE_HOURS) {
    offsets.add(getTimeZoneOffsetMs(new Date(guess + probeHour * 3_600_000), timeZone));
  }

  const seen = new Set<number>();
  const candidates: Date[] = [];
  for (const offset of offsets) {
    const candidate = new Date(guess - offset);
    if (seen.has(candidate.getTime())) continue;
    seen.add(candidate.getTime());
    if (matchesWallClock(candidate, wall, timeZone)) candidates.push(candidate);
  }
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates;
}

// ---------------------------------------------------------------- 下一次执行

function incrementWallDate(wall: { year: number; month: number; day: number }): void {
  const next = new Date(Date.UTC(wall.year, wall.month - 1, wall.day));
  next.setUTCDate(next.getUTCDate() + 1);
  wall.year = next.getUTCFullYear();
  wall.month = next.getUTCMonth() + 1;
  wall.day = next.getUTCDate();
}

function sortedValues(field: CronField): number[] {
  return [...field.values].sort((a, b) => a - b);
}

/** 计算 `now` 之后（严格大于）的下一次 cron 执行时刻（毫秒时间戳）。 */
export function computeNextCronRunAt(cron: CronExpression, timeZone: string, now: Date): number {
  const reference = getZonedDateParts(now, timeZone);
  const local = { year: reference.year, month: reference.month, day: reference.day };
  const hours = sortedValues(cron.hours);
  const minutes = sortedValues(cron.minutes);
  const nowMs = now.getTime();

  for (let dayOffset = 0; dayOffset <= MAX_DAYS_TO_SCAN; dayOffset += 1) {
    const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
    if (cron.month.values.has(local.month) && matchesCronDay(cron, local.day, weekday)) {
      for (const hour of hours) {
        for (const minute of minutes) {
          const candidates = zonedLocalDateTimeCandidates(
            {
              year: local.year,
              month: local.month,
              day: local.day,
              hour,
              minute,
              second: 0,
            },
            timeZone,
          );
          for (const candidate of candidates) {
            if (candidate.getTime() > nowMs) return candidate.getTime();
          }
        }
      }
    }
    incrementWallDate(local);
  }

  throw timerError(
    TIMER_ERRORS.CRON_NO_MATCH,
    `Unable to find next cron execution for: ${cron.raw} (searched ${MAX_DAYS_TO_SCAN} days).`,
  );
}

/** `now` 之后的下一次执行时刻，表达式非法时抛 TimerError。 */
export function computeNextCronRun(expression: string, timeZone: string, now = new Date()): number {
  return computeNextCronRunAt(parseCronExpression(expression), timeZone, now);
}
