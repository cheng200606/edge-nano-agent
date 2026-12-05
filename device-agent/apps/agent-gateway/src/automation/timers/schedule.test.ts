/**
 * 三种调度类型 + misfire 策略的测试（指南 9.1 / 9.3.1）。
 */
import { describe, expect, test } from "bun:test";

import { TimerError, type TimerErrorCode } from "./errors";
import {
  computeNextRunAt,
  countMissedOccurrences,
  estimatePeriodMs,
  nextRunAfterExecution,
  nextRunOnResume,
  parseIntervalExpression,
  parseOnceExpression,
  planTimerWake,
  resolveDefaultTimeZone,
  resolveTimerSchedule,
  type TimerSchedule,
} from "./schedule";

const SHANGHAI = "Asia/Shanghai";
const NOW = new Date("2026-12-05T00:54:41Z"); // 北京时间 2026-12-05 08:54:41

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

describe("interval：最小 60 秒且回写表达式", () => {
  test("5s 被夹紧成 60s（存 5s 跑 60s 会让人以为是 bug）", () => {
    const parsed = parseIntervalExpression("5s");
    expect(parsed.intervalMs).toBe(60_000);
    expect(parsed.expr).toBe("60s");
    expect(parsed.clamped).toBe(true);
  });

  test("15m / 2h / 1d / 裸数字（按秒）", () => {
    expect(parseIntervalExpression("15m").intervalMs).toBe(15 * 60_000);
    expect(parseIntervalExpression("2h").expr).toBe("2h");
    expect(parseIntervalExpression("1d").intervalMs).toBe(86_400_000);
    expect(parseIntervalExpression("90").intervalMs).toBe(90_000);
    expect(parseIntervalExpression("120s").intervalMs).toBe(120_000);
  });

  test("非法/零/超上限被拒", () => {
    expectCode(() => parseIntervalExpression("abc"), "INTERVAL_INVALID");
    expectCode(() => parseIntervalExpression("0s"), "INTERVAL_INVALID");
    expectCode(() => parseIntervalExpression("-5m"), "INTERVAL_INVALID");
    expectCode(() => parseIntervalExpression("1y"), "INTERVAL_INVALID");
    expectCode(() => parseIntervalExpression("400d"), "INTERVAL_OUT_OF_RANGE");
  });
});

describe("once：本地时间按任务时区解释", () => {
  test("`2026-11-08 20:00` + Asia/Shanghai → 12:00Z", () => {
    const parsed = parseOnceExpression("2026-11-08 20:00", SHANGHAI);
    expect(parsed.instant.toISOString()).toBe("2026-11-08T12:00:00.000Z");
    expect(parsed.expr).toBe("2026-11-08T12:00:00.000Z");
  });

  test("带偏移的 ISO 直接取绝对时刻", () => {
    const parsed = parseOnceExpression("2026-11-08T20:00:00+08:00", SHANGHAI);
    expect(parsed.instant.toISOString()).toBe("2026-11-08T12:00:00.000Z");
    const zulu = parseOnceExpression("2026-11-08T12:00:00Z", SHANGHAI);
    expect(zulu.instant.toISOString()).toBe("2026-11-08T12:00:00.000Z");
  });

  test("同一个墙上时间在不同时区是不同时刻", () => {
    expect(parseOnceExpression("2026-11-08 20:00", "UTC").instant.toISOString()).toBe(
      "2026-11-08T20:00:00.000Z",
    );
  });

  test("日期不存在 / 格式错 / 非法时区被拒", () => {
    expectCode(() => parseOnceExpression("2026-02-30 10:00", SHANGHAI), "ONCE_INVALID");
    expectCode(() => parseOnceExpression("2026-13-01 10:00", SHANGHAI), "ONCE_INVALID");
    expectCode(() => parseOnceExpression("tomorrow 8am", SHANGHAI), "ONCE_INVALID");
    expectCode(() => parseOnceExpression("2026-11-08 20:00", "Nowhere/City"), "TIMEZONE_INVALID");
  });
});

describe("resolveTimerSchedule：创建前一次性校验", () => {
  test("cron 返回规范化表达式与首次执行时间", () => {
    const resolved = resolveTimerSchedule({ kind: "cron", expr: "0 8 * * *" }, SHANGHAI, NOW);
    expect(resolved.kind).toBe("cron");
    expect(resolved.expr).toBe("0 8 * * *");
    expect(resolved.timeZone).toBe(SHANGHAI);
    expect(new Date(resolved.nextRunAt).toISOString()).toBe("2026-12-06T00:00:00.000Z");
  });

  test("interval 首次执行 = now + 周期，并回写夹紧后的表达式", () => {
    const resolved = resolveTimerSchedule({ kind: "interval", expr: "30s" }, SHANGHAI, NOW);
    expect(resolved.expr).toBe("60s");
    expect(resolved.nextRunAt).toBe(NOW.getTime() + 60_000);
  });

  test("once 过去的时刻直接被拒（不是等执行时才失败）", () => {
    expectCode(
      () => resolveTimerSchedule({ kind: "once", expr: "2026-01-01 00:00" }, SHANGHAI, NOW),
      "ONCE_IN_PAST",
    );
    const resolved = resolveTimerSchedule(
      { kind: "once", expr: "2026-12-06 08:00", timeZone: "UTC" },
      SHANGHAI,
      NOW,
    );
    expect(new Date(resolved.nextRunAt).toISOString()).toBe("2026-12-06T08:00:00.000Z");
    expect(resolved.timeZone).toBe("UTC");
  });

  test("未知 scheduleKind / 空表达式 / 非法时区", () => {
    expectCode(
      () => resolveTimerSchedule({ kind: "weekly", expr: "x" }, SHANGHAI, NOW),
      "SCHEDULE_KIND_INVALID",
    );
    expectCode(
      () => resolveTimerSchedule({ kind: "cron", expr: "  " }, SHANGHAI, NOW),
      "SCHEDULE_EXPR_REQUIRED",
    );
    expectCode(
      () =>
        resolveTimerSchedule(
          { kind: "cron", expr: "0 8 * * *", timeZone: "Mars/Base" },
          SHANGHAI,
          NOW,
        ),
      "TIMEZONE_INVALID",
    );
  });

  test("默认时区：配置 → 环境变量 → Asia/Shanghai", () => {
    expect(resolveDefaultTimeZone("UTC")).toBe("UTC");
    expect(resolveDefaultTimeZone(undefined)).toBe("Asia/Shanghai");
    expect(resolveDefaultTimeZone("Not/AZone")).toBe("Asia/Shanghai");
  });
});

describe("next / missed 计算", () => {
  const interval: TimerSchedule = { kind: "interval", expr: "60s", timeZone: SHANGHAI };
  const cron: TimerSchedule = { kind: "cron", expr: "0 8 * * *", timeZone: SHANGHAI };
  const once: TimerSchedule = {
    kind: "once",
    expr: "2026-12-06T00:00:00.000Z",
    timeZone: SHANGHAI,
  };

  test("computeNextRunAt：interval 加周期、cron 找下一个点、once 就是它自己", () => {
    expect(computeNextRunAt(interval, NOW)).toBe(NOW.getTime() + 60_000);
    expect(new Date(computeNextRunAt(cron, NOW)).toISOString()).toBe("2026-12-06T00:00:00.000Z");
    expect(computeNextRunAt(once, NOW)).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
  });

  test("执行后：once 无下一次；interval 保持节奏；cron 从 now 重算", () => {
    expect(nextRunAfterExecution(once, NOW.getTime(), NOW)).toBe(0);

    const prev = NOW.getTime();
    expect(nextRunAfterExecution(interval, prev, new Date(prev + 61_000))).toBe(prev + 120_000);
    // 停机 200 秒后回来：跨过 3 个周期，不错位到"now + 60s"
    expect(nextRunAfterExecution(interval, prev, new Date(prev + 200_000))).toBe(prev + 240_000);
    expect(
      new Date(nextRunAfterExecution(cron, prev, new Date("2026-12-06T01:00:00Z"))).toISOString(),
    ).toBe("2026-12-07T00:00:00.000Z");
  });

  test("恢复 paused 任务：once 已过期要报错，周期任务从 now 重算", () => {
    expectCode(() => nextRunOnResume(once, new Date("2026-12-07T00:00:00Z")), "ONCE_IN_PAST");
    expect(nextRunOnResume(interval, NOW)).toBe(NOW.getTime() + 60_000);
  });

  test("estimatePeriodMs / countMissedOccurrences", () => {
    expect(estimatePeriodMs(interval, NOW.getTime())).toBe(60_000);
    expect(estimatePeriodMs(once, NOW.getTime())).toBe(0);
    expect(estimatePeriodMs(cron, NOW.getTime())).toBe(
      Date.parse("2026-12-06T00:00:00Z") - NOW.getTime(),
    );

    expect(countMissedOccurrences(interval, NOW.getTime(), new Date(NOW.getTime() + 200_000))).toBe(
      4,
    );
    expect(countMissedOccurrences(once, NOW.getTime(), new Date(NOW.getTime() + 1))).toBe(1);
    // cron 从「下一个计划点」开始数，而不是从 now 开始数
    const firstCronRun = computeNextRunAt(cron, NOW);
    expect(countMissedOccurrences(cron, firstCronRun, new Date("2026-12-08T00:00:00Z"))).toBe(3);
  });
});

describe("misfire 决策（planTimerWake）", () => {
  const interval: TimerSchedule = { kind: "interval", expr: "60s", timeZone: SHANGHAI };

  test("刚过期不算 misfire：正常执行一次", () => {
    const plan = planTimerWake({
      schedule: interval,
      nextRunAt: NOW.getTime(),
      now: new Date(NOW.getTime() + 10_000),
    });
    expect(plan.action).toBe("run");
    expect(plan.occurrences).toBe(1);
    expect(plan.misfired).toBe(false);
    // 保持节奏：上一个计划点 + 一个周期（不是 now + 周期）
    expect(plan.nextRunAt).toBe(NOW.getTime() + 60_000);
  });

  test("过期 > 2 个周期：默认 run_once 补一次（不补 4 次）", () => {
    const plan = planTimerWake({
      schedule: interval,
      nextRunAt: NOW.getTime(),
      now: new Date(NOW.getTime() + 200_000),
    });
    expect(plan.misfired).toBe(true);
    expect(plan.missedOccurrences).toBe(4);
    expect(plan.policy).toBe("run_once");
    expect(plan.occurrences).toBe(1);
  });

  test("skip：不执行，把 next_run_at 推到未来", () => {
    const now = new Date(NOW.getTime() + 200_000);
    const plan = planTimerWake({
      schedule: interval,
      nextRunAt: NOW.getTime(),
      now,
      policy: "skip",
    });
    expect(plan.action).toBe("skip");
    expect(plan.occurrences).toBe(0);
    expect(plan.nextRunAt).toBeGreaterThan(now.getTime());
  });

  test("catch_up：逐次补跑但有上限（最多 3 次）", () => {
    const plan = planTimerWake({
      schedule: interval,
      nextRunAt: NOW.getTime(),
      now: new Date(NOW.getTime() + 200_000),
      policy: "catch_up",
    });
    expect(plan.action).toBe("run");
    expect(plan.occurrences).toBe(3);

    const smaller = planTimerWake({
      schedule: interval,
      nextRunAt: NOW.getTime(),
      now: new Date(NOW.getTime() + 130_000),
      policy: "catch_up",
    });
    expect(smaller.missedOccurrences).toBe(3);
    expect(smaller.occurrences).toBe(3);
  });

  test("once 过期且策略 skip → 跳过（nextRunAt=0 表示终态）", () => {
    const once: TimerSchedule = {
      kind: "once",
      expr: "2026-12-05T00:00:00.000Z",
      timeZone: SHANGHAI,
    };
    const plan = planTimerWake({
      schedule: once,
      nextRunAt: Date.parse("2026-12-05T00:00:00.000Z"),
      now: NOW,
      policy: "skip",
    });
    expect(plan.action).toBe("skip");
    expect(plan.nextRunAt).toBe(0);
    expect(plan.misfired).toBe(true);
  });

  test("once 过期且默认策略 → 仍然只跑一次", () => {
    const once: TimerSchedule = {
      kind: "once",
      expr: "2026-12-05T00:00:00.000Z",
      timeZone: SHANGHAI,
    };
    const plan = planTimerWake({
      schedule: once,
      nextRunAt: Date.parse("2026-12-05T00:00:00.000Z"),
      now: NOW,
    });
    expect(plan.action).toBe("run");
    expect(plan.occurrences).toBe(1);
  });
});
