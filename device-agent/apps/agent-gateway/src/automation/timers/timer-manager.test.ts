/**
 * TimerManager 测试：校验、状态机、快照（指南 9.4.1 / 9.5 状态机）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { TimerError, type TimerErrorCode } from "./errors";
import type { TimerFixture } from "./timer-test-support";
import { createTimerFixture } from "./timer-test-support";

let fx: TimerFixture;

beforeEach(() => {
  fx = createTimerFixture();
});

afterEach(() => {
  fx.dispose();
});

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

describe("创建：三种类型 + 创建时校验", () => {
  test("cron / interval / once 都能创建，表达式被规范化", () => {
    const cron = fx.manager.create({
      instruction: "Daily report",
      scheduleKind: "cron",
      scheduleExpr: "0 8 * * *",
      originSessionId: "s1",
      productId: "p1",
      deviceId: "d1",
    });
    expect(cron.scheduleKind).toBe("cron");
    expect(cron.scheduleExpr).toBe("0 8 * * *");
    expect(cron.timezone).toBe("Asia/Shanghai");
    expect(cron.nextRunAt).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
    expect(cron.productId).toBe("p1");
    expect(cron.deviceId).toBe("d1");
    expect(cron.status).toBe("active");

    const interval = fx.manager.create({
      instruction: "Poll",
      scheduleKind: "interval",
      scheduleExpr: "10s",
    });
    // 夹紧并回写：存的是 60s，跑的就是 60s
    expect(interval.scheduleExpr).toBe("60s");
    expect(interval.nextRunAt).toBe(fx.clock.nowMs() + 60_000);

    const once = fx.manager.create({
      instruction: "One shot",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05 09:30",
    });
    expect(once.scheduleExpr).toBe("2026-12-05T01:30:00.000Z");
    expect(once.nextRunAt).toBe(Date.parse("2026-12-05T01:30:00.000Z"));
  });

  test("非法表达式在创建时就被拒（不是等执行）", () => {
    expectCode(
      () =>
        fx.manager.create({
          instruction: "Bad cron",
          scheduleKind: "cron",
          scheduleExpr: "0 25 * * *",
        }),
      "CRON_VALUE_OUT_OF_RANGE",
    );
    expectCode(
      () =>
        fx.manager.create({
          instruction: "Bad tz",
          scheduleKind: "cron",
          scheduleExpr: "0 8 * * *",
          timezone: "Mars/Olympus",
        }),
      "TIMEZONE_INVALID",
    );
    expectCode(
      () =>
        fx.manager.create({
          instruction: "Past once",
          scheduleKind: "once",
          scheduleExpr: "2026-01-01 00:00",
        }),
      "ONCE_IN_PAST",
    );
    expectCode(
      () =>
        fx.manager.create({ instruction: "   ", scheduleKind: "cron", scheduleExpr: "0 8 * * *" }),
      "TIMER_INSTRUCTION_REQUIRED",
    );
    expectCode(
      () =>
        fx.manager.create({ instruction: "x", scheduleKind: "weekly", scheduleExpr: "0 8 * * *" }),
      "SCHEDULE_KIND_INVALID",
    );
    // 一个都没建成功
    expect(fx.manager.list().total).toBe(0);
  });

  test("执行策略快照：过滤管理类工具、去重、记录捕获时刻与 misfire 策略", () => {
    const view = fx.manager.create({
      instruction: "Snapshot task",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      executionPolicy: {
        toolNames: ["inspect_device", "inspect_device", "schedule_task", "read_file"],
        skillNames: ["device-control", "device-control"],
        principalId: "user-1",
      },
      misfirePolicy: "catch_up",
    });
    expect(view.executionPolicy.toolNames).toEqual(["inspect_device", "read_file"]);
    expect(view.executionPolicy.skillNames).toEqual(["device-control"]);
    expect(view.executionPolicy.principalId).toBe("user-1");
    expect(view.executionPolicy.misfirePolicy).toBe("catch_up");
    expect(view.executionPolicy.capturedAt).toBe(fx.clock.nowMs());
  });

  test("默认执行策略：没传 body policy 时用 defaultExecutionPolicy，仍为空则零工具", () => {
    const local = createTimerFixture({
      defaultExecutionPolicy: () => ({ toolNames: ["inspect_device"] }),
    });
    try {
      const view = local.manager.create({
        instruction: "Default policy",
        scheduleKind: "interval",
        scheduleExpr: "60s",
      });
      expect(view.executionPolicy.toolNames).toEqual(["inspect_device"]);
    } finally {
      local.dispose();
    }
  });

  test("活跃任务数有上限（maxActiveTimers）", () => {
    const local = createTimerFixture({ maxActiveTimers: 2 });
    try {
      local.manager.create({ instruction: "a", scheduleKind: "interval", scheduleExpr: "60s" });
      local.manager.create({ instruction: "b", scheduleKind: "interval", scheduleExpr: "60s" });
      expectCode(
        () =>
          local.manager.create({ instruction: "c", scheduleKind: "interval", scheduleExpr: "60s" }),
        "TIMER_LIMIT_REACHED",
      );
    } finally {
      local.dispose();
    }
  });
});

describe("列表与查询", () => {
  test("默认不含 deleted，可以按状态过滤", () => {
    const a = fx.manager.create({
      instruction: "a",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const b = fx.manager.create({
      instruction: "b",
      scheduleKind: "interval",
      scheduleExpr: "120s",
    });
    fx.manager.cancel(b.timerId);

    expect(fx.manager.list().items.map((item) => item.timerId)).toEqual([a.timerId]);
    expect(fx.manager.list({ status: "deleted" }).items.map((item) => item.timerId)).toEqual([
      b.timerId,
    ]);
    expect(fx.manager.list({ status: "all" }).total).toBe(2);
    expectCode(() => fx.manager.list({ status: "nonsense" }), "TIMER_QUERY_INVALID");
    expectCode(() => fx.manager.list({ limit: 0 }), "TIMER_QUERY_INVALID");
  });

  test("按 originSessionId 过滤（执行结果要回传到原会话）", () => {
    fx.manager.create({
      instruction: "mine",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      originSessionId: "s1",
    });
    fx.manager.create({
      instruction: "other",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      originSessionId: "s2",
    });
    const mine = fx.manager.list({ originSessionId: "s1" });
    expect(mine.total).toBe(1);
    expect(mine.items[0].instruction).toBe("mine");
  });

  test("未知 timerId：TIMER_NOT_FOUND", () => {
    expectCode(() => fx.manager.get("tmr-missing"), "TIMER_NOT_FOUND");
  });
});

describe("修改与状态机", () => {
  test("改说明不影响调度；改表达式会重算 next_run_at", () => {
    const view = fx.manager.create({
      instruction: "old",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const renamed = fx.manager.update(view.timerId, { instruction: "new" });
    expect(renamed.instruction).toBe("new");
    expect(renamed.nextRunAt).toBe(view.nextRunAt);

    const rescheduled = fx.manager.update(view.timerId, { scheduleExpr: "2h" });
    expect(rescheduled.scheduleExpr).toBe("2h");
    expect(rescheduled.nextRunAt).toBe(fx.clock.nowMs() + 2 * 3_600_000);
  });

  test("pause → paused；resume → active 且 next_run_at 从 now 重算", () => {
    const view = fx.manager.create({
      instruction: "pausable",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const paused = fx.manager.update(view.timerId, { status: "paused" });
    expect(paused.status).toBe("paused");

    fx.clock.advance(10 * 60_000);
    const resumed = fx.manager.update(view.timerId, { status: "active" });
    expect(resumed.status).toBe("active");
    expect(resumed.nextRunAt).toBe(fx.clock.nowMs() + 60_000);
  });

  test("pause + 同时改表达式：一次 PATCH 完成，next 用新表达式算", () => {
    const view = fx.manager.create({
      instruction: "pausable",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const updated = fx.manager.update(view.timerId, { scheduleExpr: "30m", status: "paused" });
    expect(updated.status).toBe("paused");
    expect(updated.scheduleExpr).toBe("30m");
    expect(updated.nextRunAt).toBe(fx.clock.nowMs() + 30 * 60_000);
  });

  test("resume 已过期的一次性任务 → ONCE_IN_PAST（要求先改表达式）", () => {
    const view = fx.manager.create({
      instruction: "once future",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05T02:00:00.000Z",
    });
    fx.manager.update(view.timerId, { status: "paused" });
    fx.clock.set("2026-12-05T03:00:00.000Z");
    expectCode(() => fx.manager.update(view.timerId, { status: "active" }), "ONCE_IN_PAST");
  });

  test("空 PATCH、非法状态、running 中改状态都被拒", () => {
    const view = fx.manager.create({
      instruction: "guard",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    expectCode(() => fx.manager.update(view.timerId, {}), "TIMER_NO_FIELDS_TO_UPDATE");
    expectCode(
      () => fx.manager.update(view.timerId, { status: "completed" }),
      "TIMER_STATUS_TRANSITION_INVALID",
    );
    // 模拟执行中
    fx.timers.claimDueTimers(fx.clock.nowMs() + 120_000, 10);
    expect(fx.timers.getTimer(view.timerId)?.status).toBe("running");
    expectCode(
      () => fx.manager.update(view.timerId, { status: "paused" }),
      "TIMER_STATUS_TRANSITION_INVALID",
    );
  });
});

describe("删除（软删）", () => {
  test("cancel 后状态 deleted，runs 仍可查，get 报 TIMER_ALREADY_DELETED", () => {
    const view = fx.manager.create({
      instruction: "to delete",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05T05:00:00.000Z",
    });
    const deleted = fx.manager.cancel(view.timerId);
    expect(deleted.status).toBe("deleted");

    expectCode(() => fx.manager.get(view.timerId), "TIMER_ALREADY_DELETED");
    expect(fx.manager.listRuns(view.timerId).total).toBe(0);
    expect(fx.timers.getTimer(view.timerId)?.status).toBe("deleted");

    // 幂等：重复删除不抛
    expect(fx.manager.cancel(view.timerId).status).toBe("deleted");
    expect(fx.manager.list({ status: "deleted" }).total).toBe(1);
  });

  test("删除后不能再修改", () => {
    const view = fx.manager.create({
      instruction: "to delete",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    fx.manager.cancel(view.timerId);
    expectCode(
      () => fx.manager.update(view.timerId, { instruction: "nope" }),
      "TIMER_ALREADY_DELETED",
    );
  });
});
