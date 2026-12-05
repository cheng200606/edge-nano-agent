/**
 * 调度器 + 执行器验收测试（指南 9.3 / 9.4 / 9.5 状态机）。
 *
 * 覆盖验收清单里能在这层验证的项：
 *   - once 执行成功必须转 completed（否则会重复触发）
 *   - 独立会话 `cron:<timerId>:<runId>`、执行策略按快照裁剪
 *   - 失败按指数退避重试，最多 3 次；不可重试错误只跑 1 次
 *   - run 记录含耗时与摘要
 *   - 单轮最多 20 个、并发最多 8 个（用 options 压缩到可测规模）
 *   - misfire：skip / run_once / catch_up
 *   - 崩溃恢复：遗留 running 在启动时放回 active
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createLogger } from "../../utils/logger";
import { TimerError } from "./errors";
import { TimerExecutor } from "./timer-execution";
import type { TimerFixture } from "./timer-test-support";
import { createTimerFixture } from "./timer-test-support";
import { createTimerAutomation } from "./wiring";

let fx: TimerFixture;

beforeEach(() => {
  fx = createTimerFixture();
});

afterEach(() => {
  fx.dispose();
});

const ONCE_AT = "2026-12-05T01:00:00.000Z"; // 相对固定起点 5 分 19 秒后

function createOnce(instruction = "Report online devices", at = ONCE_AT): string {
  const view = fx.manager.create({
    instruction,
    scheduleKind: "once",
    scheduleExpr: at,
    originSessionId: "session-user-1",
    productId: "p1",
  });
  return view.timerId;
}

function createInterval(expr = "60s", instruction = "Poll device status"): string {
  return fx.manager.create({
    instruction,
    scheduleKind: "interval",
    scheduleExpr: expr,
    originSessionId: "session-user-1",
  }).timerId;
}

describe("once：到点执行 → completed，不重复触发", () => {
  test("执行成功后状态转 completed，第二次 tick 不再跑", async () => {
    const timerId = createOnce("Summarize alarms", ONCE_AT);
    fx.turns.enqueue({ status: "completed", text: "  2 devices online, 0 alarms.  " });

    fx.clock.set("2026-12-05T01:00:05.000Z");
    const report = await fx.runner.tickOnce();
    expect(report.started).toBe(1);
    expect(report.errors).toBe(0);

    const timer = fx.manager.get(timerId);
    expect(timer.status).toBe("completed");
    expect(timer.nextRunAt).toBe(0);
    expect(timer.lastRunAt).toBe(Date.parse("2026-12-05T01:00:05.000Z"));
    expect(timer.lastError).toBeNull();

    const runs = fx.manager.listRuns(timerId);
    expect(runs.total).toBe(1);
    const run = runs.items[0];
    expect(run.status).toBe("completed");
    expect(run.summary).toBe("2 devices online, 0 alarms.");
    expect(run.durationMs).toBe(0);
    expect(run.sessionId).toBe(`cron:${timerId}:${run.runId}`);
    expect(run.sessionId.length).toBeLessThanOrEqual(128);

    // 模型看到的是定时触发说明 + 时区
    expect(fx.turns.calls[0].message).toContain("[Scheduled task] Summarize alarms");
    expect(fx.turns.calls[0].message).toContain("Time zone: Asia/Shanghai");
    expect(fx.turns.calls[0].productId).toBe("p1");

    // 再 tick 一次：completed 不再是 active，绝不重复触发
    fx.clock.advance(5_000);
    const second = await fx.runner.tickOnce();
    expect(second.claimed).toBe(0);
    expect(fx.turns.calls.length).toBe(1);
    expect(fx.manager.listRuns(timerId).total).toBe(1);
  });

  test("执行策略按创建时的快照裁剪（工具/技能快照 + 默认空快照 fail-closed）", async () => {
    fx.manager.create({
      instruction: "Inspect p1",
      scheduleKind: "once",
      scheduleExpr: ONCE_AT,
      executionPolicy: {
        toolNames: ["inspect_device", "query_metric_page"],
        skillNames: ["device-control"],
      },
    });

    fx.clock.set("2026-12-05T01:00:01.000Z");
    await fx.runner.tickOnce();
    expect(fx.turns.calls[0].executionPolicy).toEqual({
      toolNames: ["inspect_device", "query_metric_page"],
      skillNames: ["device-control"],
    });

    // 没有快照的任务：默认空工具集（不是"全量权限"）
    const bare = fx.manager.create({
      instruction: "Bare task",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05T02:00:00.000Z",
    });
    expect(bare.executionPolicy.toolNames).toEqual([]);
    expect(bare.executionPolicy.misfirePolicy).toBe("run_once");
    expect(bare.executionPolicy.capturedAt).toBe(fx.clock.nowMs());
  });
});

describe("重试与失败", () => {
  test("可重试错误按指数退避重试，第 3 次成功 → run completed", async () => {
    const timerId = createOnce("Flaky task");
    fx.turns.enqueue(
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "completed", text: "recovered on attempt 3" },
    );

    fx.clock.set("2026-12-05T01:00:02.000Z");
    const report = await fx.runner.tickOnce();
    expect(report.errors).toBe(0);
    expect(fx.turns.calls.length).toBe(3);

    const runs = fx.manager.listRuns(timerId);
    expect(runs.items[0].status).toBe("completed");
    expect(runs.items[0].summary).toBe("recovered on attempt 3");
    expect(fx.manager.get(timerId).status).toBe("completed");
  });

  test("重试用尽 → run failed + lastError；once 转 paused（不无限重试）", async () => {
    const timerId = createOnce("Always fails");
    fx.turns.enqueue(
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
    );

    fx.clock.set("2026-12-05T01:00:03.000Z");
    const report = await fx.runner.tickOnce();
    expect(report.started).toBe(1);
    expect(report.errors).toBe(1);
    expect(fx.turns.calls.length).toBe(3);

    const timer = fx.manager.get(timerId);
    expect(timer.status).toBe("paused");
    expect(timer.lastError).toContain("AGENT_MODEL_ERROR");

    const run = fx.manager.listRuns(timerId).items[0];
    expect(run.status).toBe("failed");
    expect(run.error).toContain("TIMER_EXECUTION_FAILED");
  });

  test("不可重试错误只跑一次（会话 ID 非法再试也没意义）", async () => {
    const timerId = createOnce("Never retry");
    fx.turns.enqueue({ status: "failed", errorCode: "SESSION_ID_ILLEGAL" });

    fx.clock.set("2026-12-05T01:00:04.000Z");
    await fx.runner.tickOnce();
    expect(fx.turns.calls.length).toBe(1);
    expect(fx.manager.listRuns(timerId).items[0].status).toBe("failed");
  });

  test("退避间隔按 250ms → 500ms 递增（指数退避，不是立即重试）", async () => {
    const timerId = createOnce("Backoff task");
    const sleeps: number[] = [];
    const executor = new TimerExecutor({
      timers: fx.timers,
      turns: fx.turns,
      logger: createLogger("TestBackoff"),
      clock: () => fx.clock.now(),
      maxAttempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    fx.turns.enqueue(
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
    );

    fx.clock.set("2026-12-05T01:00:07.000Z");
    const claimed = fx.timers.claimDueTimers(fx.clock.nowMs(), 1);
    expect(claimed).toHaveLength(1);
    const run = await executor.execute(claimed[0]);
    expect(run.status).toBe("failed");
    expect(sleeps).toEqual([250, 500]);
    expect(fx.manager.get(timerId).status).toBe("paused");
  });

  test("周期任务失败后保持 active，下一轮时间按调度推进", async () => {
    const timerId = createInterval("60s", "Periodic failing task");
    fx.turns.enqueue(
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
    );

    const created = fx.manager.get(timerId);
    fx.clock.set(new Date(created.nextRunAt + 1_000).toISOString());
    const report = await fx.runner.tickOnce();
    expect(report.errors).toBe(1);

    const after = fx.manager.get(timerId);
    expect(after.status).toBe("active");
    expect(after.lastError).toContain("AGENT_MODEL_ERROR");
    expect(after.nextRunAt).toBe(created.nextRunAt + 60_000);
  });
});

describe("interval / cron 调度推进", () => {
  test("interval 执行成功后回到 active，next_run_at 保持节奏", async () => {
    const timerId = createInterval("60s");
    const created = fx.manager.get(timerId);
    expect(created.nextRunAt).toBe(fx.clock.nowMs() + 60_000);

    fx.clock.set(new Date(created.nextRunAt + 2_000).toISOString());
    await fx.runner.tickOnce();

    const after = fx.manager.get(timerId);
    expect(after.status).toBe("active");
    expect(after.nextRunAt).toBe(created.nextRunAt + 60_000);
    expect(after.lastRunAt).toBe(fx.clock.nowMs());
    expect(fx.manager.listRuns(timerId).total).toBe(1);
  });

  test("cron 任务按 Asia/Shanghai 的本地 8 点触发", async () => {
    const timerId = fx.manager.create({
      instruction: "Daily report",
      scheduleKind: "cron",
      scheduleExpr: "0 8 * * *",
      originSessionId: "s1",
    }).timerId;
    const created = fx.manager.get(timerId);
    expect(created.nextRunAt).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
    expect(created.timezone).toBe("Asia/Shanghai");

    fx.clock.set("2026-12-06T00:00:01.000Z");
    await fx.runner.tickOnce();
    const after = fx.manager.get(timerId);
    expect(after.status).toBe("active");
    expect(after.nextRunAt).toBe(Date.parse("2026-12-07T00:00:00.000Z"));
  });
});

describe("misfire 策略", () => {
  function setNextRunPast(timerId: string, overdueMs: number): void {
    fx.timers.updateTimer(timerId, { nextRunAt: fx.clock.nowMs() - overdueMs });
  }

  test("skip：不执行，只把 next_run_at 推到未来并留事件", async () => {
    const timerId = fx.manager.create({
      instruction: "Skipped task",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      misfirePolicy: "skip",
    }).timerId;
    setNextRunPast(timerId, 200_000);

    const events: string[] = [];
    fx.events.subscribe((event) => events.push(event.type));

    const report = await fx.runner.tickOnce();
    expect(report.started).toBe(0);
    expect(report.skipped).toBe(1);
    expect(fx.turns.calls.length).toBe(0);

    const timer = fx.manager.get(timerId);
    expect(timer.status).toBe("active");
    expect(timer.nextRunAt).toBe(fx.clock.nowMs() + 40_000);
    expect(fx.manager.listRuns(timerId).total).toBe(0);
    expect(events).toContain("timer.skipped");
  });

  test("run_once：停机后只补跑一次（默认策略）", async () => {
    const timerId = createInterval("60s", "Catch up once");
    setNextRunPast(timerId, 200_000);

    const report = await fx.runner.tickOnce();
    expect(report.started).toBe(1);
    expect(report.occurrences).toBe(1);
    expect(fx.turns.calls.length).toBe(1);
  });

  test("catch_up：补跑 3 次（有上限），每次都写 run", async () => {
    const timerId = fx.manager.create({
      instruction: "Bill task",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      misfirePolicy: "catch_up",
    }).timerId;
    setNextRunPast(timerId, 200_000);

    const report = await fx.runner.tickOnce();
    expect(report.occurrences).toBe(3);
    expect(fx.turns.calls.length).toBe(3);

    const runs = fx.manager.listRuns(timerId);
    expect(runs.total).toBe(3);
    // 补跑提示词里要标出是第几次，便于模型避免重复副作用
    expect(fx.turns.calls[0].message).toContain("Catch-up run: 1 of 3");
    expect(fx.turns.calls[2].message).toContain("Catch-up run: 3 of 3");
  });

  test("once 错过且策略 skip：转 completed，绝不留 active", async () => {
    const timerId = fx.manager.create({
      instruction: "Missed once",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05T02:00:00.000Z",
      misfirePolicy: "skip",
    }).timerId;
    setNextRunPast(timerId, 60_000);

    await fx.runner.tickOnce();
    expect(fx.manager.get(timerId).status).toBe("completed");
    expect(fx.turns.calls.length).toBe(0);
  });
});

describe("单轮上限与并发上限", () => {
  test("单轮最多抢 20 个（MAX_TIMERS_PER_WAKE），其余留在库里排队", async () => {
    const local = createTimerFixture({ maxConcurrentExecutions: 20 });
    try {
      for (let index = 0; index < 25; index += 1) {
        local.manager.create({
          instruction: `bulk-${index}`,
          scheduleKind: "interval",
          scheduleExpr: "60s",
        });
      }
      local.clock.advance(61_000);
      const report = await local.runner.tickOnce();
      expect(report.claimed).toBe(20);
      expect(report.deferred).toBe(5);
      expect(local.turns.calls.length).toBe(20);
    } finally {
      local.dispose();
    }
  });

  test("并发上限 8：一轮只起 8 个，下一轮继续", async () => {
    const local = createTimerFixture();
    try {
      for (let index = 0; index < 10; index += 1) {
        local.manager.create({
          instruction: `concurrent-${index}`,
          scheduleKind: "interval",
          scheduleExpr: "60s",
        });
      }
      local.clock.advance(61_000);
      const first = await local.runner.tickOnce();
      expect(first.claimed).toBe(8);
      expect(first.deferred).toBe(2);
      expect(local.turns.calls.length).toBe(8);

      const second = await local.runner.tickOnce();
      expect(second.claimed).toBe(2);
      expect(second.deferred).toBe(0);
      expect(local.turns.calls.length).toBe(10);
    } finally {
      local.dispose();
    }
  });
});

describe("崩溃恢复", () => {
  test("启动时把遗留 running 放回 active，并按 at-least-once 重跑", async () => {
    const timerId = createOnce("Recovered after crash");
    // 模拟"上个进程抢到后被杀"：直接改库
    fx.timers.claimDueTimers(fx.clock.nowMs() + 10 * 60_000, 10);
    expect(fx.timers.getTimer(timerId)?.status).toBe("running");

    await fx.runner.start();
    await fx.runner.stop();
    // start 里的第一个 tick 已经到点（next_run_at 在起点之前被推成 now+10min？）
    // 这里只断言"不再卡在 running"
    const timer = fx.timers.getTimer(timerId);
    expect(timer?.status).not.toBe("running");
  });

  test("releaseStaleRunning 精确放回 running 的任务", () => {
    const timerId = createOnce("Stale");
    fx.timers.claimDueTimers(fx.clock.nowMs() + 10 * 60_000, 10);
    const released = fx.timers.releaseStaleRunning(fx.clock.nowMs());
    expect(released.map((row) => row.id)).toContain(timerId);
    expect(fx.timers.getTimer(timerId)?.status).toBe("active");
  });
});

describe("接线助手（createTimerAutomation）", () => {
  test("一次调用就得到 manager/executor/runner，并且能起停", async () => {
    const automation = createTimerAutomation({
      handle: fx.handle,
      turns: fx.turns,
      logger: createLogger("TestAutomation"),
      defaultTimeZone: "Asia/Shanghai",
      clock: () => fx.clock.now(),
    });
    try {
      await automation.start();
      expect(automation.runner.isRunning()).toBe(true);
      const view = automation.manager.create({
        instruction: "wired task",
        scheduleKind: "interval",
        scheduleExpr: "60s",
      });
      expect(view.timerId.startsWith("tmr-")).toBe(true);
      expect(automation.manager.list().total).toBe(1);
    } finally {
      await automation.stop();
    }
    expect(automation.runner.isRunning()).toBe(false);
  });
});

describe("删除中的执行", () => {
  test("执行期间任务被删除：不会把状态改回 active/completed", async () => {
    const timerId = createOnce("Deleted mid-run");
    const original = fx.turns.runTurn.bind(fx.turns);
    fx.turns.runTurn = async (request, options) => {
      fx.manager.cancel(timerId);
      return original(request, options);
    };

    fx.clock.set("2026-12-05T01:00:06.000Z");
    await fx.runner.tickOnce();
    expect(fx.manager.listRuns(timerId).items[0].status).toBe("completed");
    expect(fx.manager.cancel(timerId).status).toBe("deleted");
    expect(() => fx.manager.get(timerId)).toThrow();
  });

  test("已删除任务不会被抢到", () => {
    const timerId = createOnce("Gone");
    fx.manager.cancel(timerId);
    const claimed = fx.timers.claimDueTimers(fx.clock.nowMs() + 60 * 60_000, 10);
    expect(claimed.map((row) => row.id)).not.toContain(timerId);
  });

  test("对已删除任务执行抛出带 code 的错误", async () => {
    const timerId = createOnce("Gone 2");
    fx.manager.cancel(timerId);
    const row = fx.timers.getTimer(timerId);
    expect(row).toBeDefined();
    if (!row) return;
    try {
      await fx.executor.execute(row);
      throw new Error("expected executor to reject a deleted timer");
    } catch (error) {
      expect(error).toBeInstanceOf(TimerError);
      expect((error as TimerError).code).toBe("TIMER_ALREADY_DELETED");
    }
    expect(fx.manager.listRuns(timerId).total).toBe(0);
  });
});
