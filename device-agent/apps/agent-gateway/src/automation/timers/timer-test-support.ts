/**
 * 定时任务测试夹具（**仅测试使用**，不进生产依赖图）。
 *
 * 起一套真实 SQLite（跑真实迁移）+ 真实 TimerService/TimerManager/TimerExecutor/TimerRunner，
 * 只把「模型回合」换成 `FakeTurnRunner`：
 *   - 执行链路（占位 → 会话 ID → 快照 → 退避重试 → run 记录 → 状态迁移）全是真的
 *   - 时间用可变时钟，`advance()` 就能模拟"到点/停机"，测试不等真实秒数
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { TimerService } from "@device-agent/persistence/timer-service";

import { configureLogging, createLogger } from "../../utils/logger";
import type { TimerEventHub } from "./timer-events";
import type { TimerTurnRequest, TimerTurnResult, TimerTurnRunner } from "./timer-execution";
import { TimerExecutor } from "./timer-execution";
import { TimerManager } from "./timer-manager";
import { TimerRunner } from "./timer-runner";
import type { TimerExecutionPolicy } from "./types";

export const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "..", "..", "..", "..", "drizzle");

/** 固定起点：Asia/Shanghai 2026-12-05 08:54:41（周六），可预测的 cron 边界 */
export const FIXTURE_START = "2026-12-05T00:54:41.000Z";

export interface MutableClock {
  now(): Date;
  nowMs(): number;
  advance(ms: number): void;
  set(iso: string): void;
}

export interface FakeTurnScript {
  status?: string;
  text?: string;
  errorCode?: string;
}

/** 假执行器：记录收到的请求（会话 ID / 提示词 / 快照），按脚本返回结果。 */
export class FakeTurnRunner implements TimerTurnRunner {
  readonly calls: TimerTurnRequest[] = [];
  private readonly script: FakeTurnScript[];

  constructor(script: FakeTurnScript[] = []) {
    this.script = [...script];
  }

  enqueue(...entries: FakeTurnScript[]): void {
    this.script.push(...entries);
  }

  async runTurn(
    request: TimerTurnRequest,
    options?: { signal?: AbortSignal },
  ): Promise<TimerTurnResult> {
    this.calls.push(request);
    if (options?.signal?.aborted) return { status: "cancelled", text: "" };
    const next = this.script.length > 0 ? this.script.shift() : undefined;
    const result: TimerTurnResult = {
      status: next?.status ?? "completed",
      text: next?.text ?? "scheduled run finished",
    };
    if (next?.errorCode !== undefined) result.errorCode = next.errorCode;
    return result;
  }
}

export interface TimerFixtureOptions {
  defaultTimeZone?: string;
  defaultExecutionPolicy?: () => TimerExecutionPolicy;
  maxActiveTimers?: number;
  maxTimersPerWake?: number;
  maxConcurrentExecutions?: number;
  /** 假模型的脚本；不传时每次执行都成功 */
  script?: FakeTurnScript[];
  maxAttempts?: number;
}

export interface TimerFixture {
  dir: string;
  handle: DatabaseHandle;
  timers: TimerService;
  manager: TimerManager;
  events: TimerEventHub;
  clock: MutableClock;
  turns: FakeTurnRunner;
  executor: TimerExecutor;
  runner: TimerRunner;
  dispose(): void;
}

export function createMutableClock(startIso = FIXTURE_START): MutableClock {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current),
    nowMs: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(iso: string) {
      current = Date.parse(iso);
    },
  };
}

export function createTimerFixture(options: TimerFixtureOptions = {}): TimerFixture {
  configureLogging({ level: "error", console: false, file: false });
  const dir = mkdtempSync(join(tmpdir(), "da-timers-"));
  const handle = openDatabase({ path: join(dir, "test.sqlite") });
  ensureSchema(handle, MIGRATIONS_FOLDER);

  const logger = createLogger("TestTimers");
  const clock = createMutableClock();
  const timers = new TimerService(handle);
  const manager = new TimerManager({
    timers,
    logger,
    clock: () => clock.now(),
    defaultTimeZone: options.defaultTimeZone ?? "Asia/Shanghai",
    defaultExecutionPolicy: options.defaultExecutionPolicy,
    maxActiveTimers: options.maxActiveTimers,
  });
  const turns = new FakeTurnRunner(options.script);
  const executor = new TimerExecutor({
    timers,
    turns,
    logger,
    clock: () => clock.now(),
    events: manager.events,
    maxAttempts: options.maxAttempts,
    // 退避等待不能真等 250/500ms
    sleep: async () => undefined,
  });
  const runner = new TimerRunner({
    timers,
    executor,
    logger,
    events: manager.events,
    clock: () => clock.now(),
    maxTimersPerWake: options.maxTimersPerWake,
    maxConcurrentExecutions: options.maxConcurrentExecutions,
  });

  let disposed = false;
  return {
    dir,
    handle,
    timers,
    manager,
    events: manager.events,
    clock,
    turns,
    executor,
    runner,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        handle.close();
      } catch {
        // 已关闭
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows 上偶发占用
      }
    },
  };
}
