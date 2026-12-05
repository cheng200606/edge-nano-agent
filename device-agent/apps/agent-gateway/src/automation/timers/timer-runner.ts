/**
 * 调度循环（指南 9.3）：**重查数据库，不用内存定时器**。
 *
 * 四个设计点，一条都不能省：
 *   1. **先占位再执行**：`claimDueTimers` 是条件更新（status='active' AND next_run_at<=now），
 *      多副本部署时只有一个能抢到；抢到后立刻变 running，同一任务不会并发执行。
 *   2. **单轮上限 20**：积压 1000 个任务时不能一次全拉起，否则内存与模型配额同时爆。
 *   3. **并发上限 8**：一次 tick 最多并行 8 个执行；抢也只抢空闲槽位那么多的任务，
 *      剩下的留在库里（next_run_at 仍在过去）等下一轮，形成天然的有界排队。
 *   4. **重查而非内存定时**：进程重启、改系统时间、手动改库都能正确工作。
 *
 * misfire（9.3.1）在 `planTimerWake` 里决策：正常执行 / skip / 补跑最多 3 次。
 * 崩溃恢复：启动时把上次遗留的 `running` 放回 `active`（at-least-once）。
 */
import type { TimerRow, TimerService } from "@device-agent/persistence/timer-service";

import type { Logger } from "../../utils/logger";
import { DEFAULT_MISFIRE_POLICY, planTimerWake, scheduleFromRow } from "./schedule";
import type { TimerEventHub } from "./timer-events";
import type { TimerExecutor } from "./timer-execution";
import { readExecutionPolicy } from "./view";

/** 一轮最多唤醒多少个任务（指南 9.3 常量，不写成魔法数字）。 */
export const MAX_TIMERS_PER_WAKE = 20;
/** 同时最多跑多少个执行。 */
export const MAX_CONCURRENT_EXECUTIONS = 8;
/** 重查间隔：5 秒足够（定时粒度是分钟），又不至于让"马上触发"等太久。 */
export const DEFAULT_RECHECK_MS = 5_000;

export interface TimerWakeReport {
  /** 本轮抢到的任务数 */
  claimed: number;
  /** 真正开始执行的任务数 */
  started: number;
  /** misfire=skip 跳过的任务数 */
  skipped: number;
  /** 因为没有空闲并发槽位而留在库里的任务数（下一轮再抢） */
  deferred: number;
  /** 本轮发起的执行次数（catch_up 会大于 started） */
  occurrences: number;
  errors: number;
}

const EMPTY_REPORT: TimerWakeReport = {
  claimed: 0,
  started: 0,
  skipped: 0,
  deferred: 0,
  occurrences: 0,
  errors: 0,
};

export interface TimerRunnerOptions {
  timers: TimerService;
  executor: TimerExecutor;
  logger: Logger;
  events?: TimerEventHub;
  clock?: () => Date;
  recheckMs?: number;
  maxTimersPerWake?: number;
  maxConcurrentExecutions?: number;
  /** 测试注入：循环里的等待不能真等 5 秒 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class TimerRunner {
  private readonly timers: TimerService;
  private readonly executor: TimerExecutor;
  private readonly logger: Logger;
  private readonly events?: TimerEventHub;
  private readonly clock: () => Date;
  private readonly recheckMs: number;
  private readonly maxTimersPerWake: number;
  private readonly maxConcurrentExecutions: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly active = new Map<string, AbortController>();
  private readonly loopAbort = new AbortController();
  private running = false;
  private ticking = false;
  private loopPromise?: Promise<void>;

  constructor(options: TimerRunnerOptions) {
    this.timers = options.timers;
    this.executor = options.executor;
    this.logger = options.logger.child("runner");
    this.events = options.events;
    this.clock = options.clock ?? (() => new Date());
    this.recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
    this.maxTimersPerWake = options.maxTimersPerWake ?? MAX_TIMERS_PER_WAKE;
    this.maxConcurrentExecutions = options.maxConcurrentExecutions ?? MAX_CONCURRENT_EXECUTIONS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  isRunning(): boolean {
    return this.running;
  }

  activeExecutionCount(): number {
    return this.active.size;
  }

  /** 启动：先做崩溃恢复，再对齐一次，然后进入 5 秒重查循环。 */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const released = this.timers.releaseStaleRunning(this.clock().getTime());
    if (released.length > 0) {
      this.logger.warn("released stale running timers on startup", { count: released.length });
    }

    const first = await this.tickOnce();
    this.logger.info("timer runner started", {
      recheckMs: this.recheckMs,
      maxTimersPerWake: this.maxTimersPerWake,
      maxConcurrentExecutions: this.maxConcurrentExecutions,
      firstWake: first,
    });
    this.loopPromise = this.loop();
  }

  /** 停止：中止在飞执行并等它们收尾（调度器不能"假装停了"）。 */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.loopAbort.abort();
    for (const controller of this.active.values()) controller.abort();
    try {
      await this.loopPromise;
    } catch {
      // 循环退出时的中止异常不需要冒泡
    }
    this.loopPromise = undefined;
    this.active.clear();
    this.logger.info("timer runner stopped");
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        await this.sleep(this.recheckMs, this.loopAbort.signal);
      } catch {
        break; // stop() 中止了等待
      }
      if (!this.running) break;
      try {
        await this.tickOnce();
      } catch (error) {
        // 单轮失败不能让调度循环退出（否则所有定时任务永久停摆）
        this.logger.error("timer wake failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * 一轮唤醒：抢任务 → 决策 misfire → 并行执行 → 等本轮执行收尾。
   * 返回统计信息，测试直接断言它（不依赖 sleep 的时序）。
   */
  async tickOnce(): Promise<TimerWakeReport> {
    if (this.ticking) return { ...EMPTY_REPORT };
    this.ticking = true;
    const report: TimerWakeReport = { ...EMPTY_REPORT };

    try {
      const freeSlots = this.maxConcurrentExecutions - this.active.size;
      if (freeSlots <= 0) return report;

      const limit = Math.min(this.maxTimersPerWake, freeSlots);
      const now = this.clock();
      const dueBefore = this.timers.countDueTimers(now.getTime());
      const claimed = this.timers.claimDueTimers(now.getTime(), limit);
      report.claimed = claimed.length;
      report.deferred = Math.max(0, dueBefore - claimed.length);

      const running: Promise<void>[] = [];
      for (const timer of claimed) {
        const schedule = scheduleFromRow(timer);
        const policy = readExecutionPolicy(timer.executionPolicy).misfirePolicy;
        const plan = planTimerWake({
          schedule,
          nextRunAt: timer.nextRunAt,
          now,
          policy: policy ?? DEFAULT_MISFIRE_POLICY,
        });

        if (plan.action === "skip") {
          this.handleSkip(timer, plan.missedOccurrences, plan.nextRunAt, now);
          report.skipped += 1;
          continue;
        }

        report.started += 1;
        report.occurrences += plan.occurrences;
        running.push(this.launch(timer, plan.occurrences, report));
      }

      if (running.length > 0) await Promise.all(running);
      return report;
    } finally {
      this.ticking = false;
    }
  }

  private launch(timer: TimerRow, occurrences: number, report: TimerWakeReport): Promise<void> {
    const controller = new AbortController();
    this.active.set(timer.id, controller);

    const task = (async () => {
      try {
        for (let index = 1; index <= occurrences; index += 1) {
          if (controller.signal.aborted) break;
          const run = await this.executor.execute(timer, {
            signal: controller.signal,
            occurrence: occurrences > 1 ? { index, total: occurrences } : undefined,
          });
          if (run.status === "failed") report.errors += 1;
        }
      } catch (error) {
        report.errors += 1;
        // 执行器已经记过账；这里只兜底"任务卡在 running"的最坏情况
        this.restoreClaimedTimer(timer);
        this.logger.error("timer execution threw", {
          timerId: timer.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.active.delete(timer.id);
      }
    })();

    return task;
  }

  private restoreClaimedTimer(timer: TimerRow): void {
    try {
      const current = this.timers.getTimer(timer.id);
      if (current && current.status === "running") {
        this.timers.skipClaimedTimer(timer.id, current.nextRunAt, this.clock().getTime());
      }
    } catch {
      // 任务已被删除：不需要恢复
    }
  }

  private handleSkip(
    timer: TimerRow,
    missedOccurrences: number,
    nextRunAt: number,
    now: Date,
  ): void {
    try {
      if (timer.scheduleKind === "once") {
        // 一次性任务错过了就是错过了：转 completed，绝不留在 active 反复触发
        this.timers.completeTimer(timer.id, { lastRunAt: now.getTime() });
      } else {
        this.timers.skipClaimedTimer(timer.id, nextRunAt, now.getTime());
      }
    } catch (error) {
      this.logger.error("timer skip transition failed", {
        timerId: timer.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.events?.emit({
      type: "timer.skipped",
      timerId: timer.id,
      at: now.getTime(),
      originSessionId: timer.originSessionId,
      status: timer.status,
      occurrences: missedOccurrences,
      nextRunAt,
    });
    this.logger.warn("timer wake skipped by misfire policy", {
      timerId: timer.id,
      missedOccurrences,
      nextRunAt: new Date(nextRunAt).toISOString(),
    });
  }
}
