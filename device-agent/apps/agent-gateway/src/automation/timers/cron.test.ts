/**
 * cron 解析与「下一次执行」的验收测试（指南 9.2 / 9.2.1 / 9.2.2）。
 *
 * 参考时刻统一取 2026-12-05T00:54:41Z，即 **Asia/Shanghai 2026-12-05 08:54:41（周六）**，
 * 这样"今天 8 点是否已过"这类边界可以写死断言，不依赖跑测试的时间。
 */
import { describe, expect, test } from "bun:test";

import {
  computeNextCronRun,
  getZonedDateParts,
  matchesCronDay,
  parseCronExpression,
  zonedLocalDateTimeCandidates,
} from "./cron";
import { TimerError, type TimerErrorCode } from "./errors";

const NOW = new Date("2026-12-05T00:54:41Z");
const SHANGHAI = "Asia/Shanghai";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function expectCode(fn: () => unknown, code: TimerErrorCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TimerError);
    expect((error as TimerError).code).toBe(code);
    return;
  }
  throw new Error(`expected TimerError ${code}, nothing was thrown`);
}

describe("cron 字段解析", () => {
  test("* / n / a-b / */n / a-b/n / 逗号列表 都能解析", () => {
    const cron = parseCronExpression("5,10-12,*/20 0-6/2 1,15 1-12 0-6");
    expect([...cron.minutes.values].sort((a, b) => a - b)).toEqual([0, 5, 10, 11, 12, 20, 40]);
    expect([...cron.hours.values]).toEqual([0, 2, 4, 6]);
    expect([...cron.dayOfMonth.values]).toEqual([1, 15]);
    expect(cron.month.values.size).toBe(12);
    expect(cron.dayOfWeek.values.size).toBe(7);
  });

  test("字段数与取值范围：6 字段、越界、反向区间、非法字符都被拒", () => {
    expectCode(() => parseCronExpression("0 0 8 * * *"), "CRON_FIELD_COUNT");
    expectCode(() => parseCronExpression("60 0 * * *"), "CRON_VALUE_OUT_OF_RANGE");
    expectCode(() => parseCronExpression("0 24 * * *"), "CRON_VALUE_OUT_OF_RANGE");
    expectCode(() => parseCronExpression("0 0 0 * *"), "CRON_VALUE_OUT_OF_RANGE");
    expectCode(() => parseCronExpression("0 0 * 13 *"), "CRON_VALUE_OUT_OF_RANGE");
    expectCode(() => parseCronExpression("0 0 * * 8"), "CRON_VALUE_OUT_OF_RANGE");
    expectCode(() => parseCronExpression("0 0 10-5 * *"), "CRON_RANGE_INVALID");
    expectCode(() => parseCronExpression("*/0 * * * *"), "CRON_STEP_INVALID");
    expectCode(() => parseCronExpression("1/2/3 * * * *"), "CRON_STEP_INVALID");
    expectCode(() => parseCronExpression("MON 0 * * *"), "CRON_FIELD_INVALID");
    expectCode(() => parseCronExpression("1,,2 * * * *"), "CRON_FIELD_INVALID");
    expectCode(() => parseCronExpression(""), "SCHEDULE_EXPR_REQUIRED");
  });

  test("星期 7 归一成 0（周日）", () => {
    const cron = parseCronExpression("0 12 * * 7");
    expect([...cron.dayOfWeek.values]).toEqual([0]);
  });
});

describe("日与周的 OR 语义", () => {
  test("两个受限字段是 OR：每月 1 号或每周一", () => {
    const cron = parseCronExpression("0 0 10 * 1");
    // 周三（2026-12-09）既不满足 10 号也不满足周一 → false
    expect(matchesCronDay(cron, 9, 3)).toBe(false);
    // 12 月 10 日是周四 → day-of-month 命中
    expect(matchesCronDay(cron, 10, 4)).toBe(true);
    // 12 月 7 日是周一 → day-of-week 命中
    expect(matchesCronDay(cron, 7, 1)).toBe(true);
  });

  test("至少一个是通配 → 退化成 AND（每天都匹配 / 只看受限字段）", () => {
    const everyDay = parseCronExpression("0 0 * * *");
    expect(everyDay.dayOfMonth.wildcard).toBe(true);
    expect(matchesCronDay(everyDay, 15, 3)).toBe(true);

    const monday = parseCronExpression("0 0 * * 1");
    expect(matchesCronDay(monday, 7, 1)).toBe(true);
    expect(matchesCronDay(monday, 8, 2)).toBe(false);
  });

  test("`*/2` 按 cronie 口径算通配（DOM_STAR），走 AND", () => {
    const cron = parseCronExpression("0 0 */2 * 1");
    expect(cron.dayOfMonth.wildcard).toBe(true);
    // 周一但不是奇数日（12 月 8 日是周二；12 月 12 日是周六）
    expect(matchesCronDay(cron, 12, 6)).toBe(false);
  });
});

describe("下一次执行时间（Asia/Shanghai）", () => {
  const cases: Array<[string, string, string]> = [
    // [表达式, 期望的 nextRunAt(ISO UTC), 说明]
    ["0 8 * * *", "2026-12-06T00:00:00.000Z", "今天 08:00 已过（现在 08:54）→ 明天"],
    ["*/15 * * * *", "2026-12-05T01:00:00.000Z", "09:00 北京时间"],
    ["5,10,15 9 * * *", "2026-12-05T01:05:00.000Z", "09:05 北京时间"],
    ["0 9 * * 1", "2026-12-07T01:00:00.000Z", "下周一 09:00"],
    ["0 12 * * 7", "2026-12-06T04:00:00.000Z", "周日 12:00（7 == 0）"],
    ["30 8 6 * *", "2026-12-06T00:30:00.000Z", "12 月 6 日 08:30"],
    ["0 0-6/2 * * *", "2026-12-05T16:00:00.000Z", "次日 00:00（今天 0/2/4/6 点都过了）"],
    ["0 0 10 * 1", "2026-12-06T16:00:00.000Z", "OR：12 月 7 日周一 00:00 先到"],
  ];

  for (const [expr, expected, note] of cases) {
    test(`${expr} → ${note}`, () => {
      expect(iso(computeNextCronRun(expr, SHANGHAI, NOW))).toBe(expected);
    });
  }

  test("同一表达式换时区结果不同（8 点指本地 8 点）", () => {
    const shanghai = computeNextCronRun("0 8 * * *", SHANGHAI, NOW);
    const utc = computeNextCronRun("0 8 * * *", "UTC", NOW);
    expect(iso(shanghai)).toBe("2026-12-06T00:00:00.000Z");
    expect(iso(utc)).toBe("2026-12-05T08:00:00.000Z");
  });

  test("永不匹配的表达式有界搜索后抛 CRON_NO_MATCH（不死循环）", () => {
    const started = Date.now();
    expectCode(() => computeNextCronRun("0 0 31 2 *", SHANGHAI, NOW), "CRON_NO_MATCH");
    // 400 年日扫描必须是"快失败"，不能把调度线程卡住
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("非法时区抛 TIMEZONE_INVALID", () => {
    expectCode(() => computeNextCronRun("0 8 * * *", "Mars/Olympus", NOW), "TIMEZONE_INVALID");
  });

  test("周一 00:00 的 next 落在本地 00:00（不是 UTC 00:00）", () => {
    const next = new Date(computeNextCronRun("0 0 * * 1", SHANGHAI, NOW));
    const parts = getZonedDateParts(next, SHANGHAI);
    expect(parts.weekday).toBe(1);
    expect(parts.hour).toBe(0);
    expect(parts.minute).toBe(0);
  });
});

describe("时区与夏令时", () => {
  test("回拨那一小时里的本地时间有两个绝对时刻（America/New_York 2026-11-01 01:30）", () => {
    const candidates = zonedLocalDateTimeCandidates(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      "America/New_York",
    );
    expect(candidates.length).toBe(2);
    expect(iso(candidates[0].getTime())).toBe("2026-11-01T05:30:00.000Z"); // EDT (UTC-4)
    expect(iso(candidates[1].getTime())).toBe("2026-11-01T06:30:00.000Z"); // EST (UTC-5)
  });

  test("被跳过的那一小时没有候选；cron 顺延到下一个匹配时间", () => {
    const gap = zonedLocalDateTimeCandidates(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
      "America/New_York",
    );
    expect(gap.length).toBe(0);

    const next = computeNextCronRun(
      "30 2 * * *",
      "America/New_York",
      new Date("2026-03-08T05:00:00Z"), // 纽约 2026-03-08 00:00 EST
    );
    expect(iso(next)).toBe("2026-03-09T06:30:00.000Z"); // 次日 02:30 EDT
  });

  test("Asia/Shanghai 没有夏令时：每天 8 点严格相差 24 小时", () => {
    const first = computeNextCronRun("0 8 * * *", SHANGHAI, NOW);
    const second = computeNextCronRun("0 8 * * *", SHANGHAI, new Date(first));
    expect(second - first).toBe(24 * 3_600_000);
  });
});
