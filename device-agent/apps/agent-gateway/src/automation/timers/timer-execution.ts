/**
 * 单次定时执行（指南 9.4）：独立会话 + 策略快照 + 有上限的重试 + 执行记录。
 *
 * 执行会话 ID 固定格式 `cron:<timerId>:<runId>`，三个理由（9.4）：
 *   - 不污染用户对话历史（用户打开原会话看不到"每天早上 8 点的自动报告"）
 *   - 失败可以单独重试，不影响用户会话
 *   - 结果按 `originSessionId` 以事件回传（`timer.run.completed` / `failed`）
 *
 * 重试纪律（9.4.2）：**指数退避 + 次数上限**，只重试「大概率是瞬态」的失败：
 *   可重试：模型 5xx/429、Agent 循环级异常（AGENT_RUN_FAILED / AGENT_MODEL_ERROR）
 *   不可重试：参数错误、会话 ID 非法、被中止（再试也是同样结果）
 *
 * 快照纪律（9.4.1）：执行时把 `execution_policy` 原样传给 turn，
 *   `capabilities.ts` 会按它求交集；**缺快照 = 空工具集**，绝不放成全量权限。
 */
import { randomUUID } from "node:crypto";

import type { TimerRow, TimerService } from "@device-agent/persistence/timer-service";
import { TimerServiceError } from "@device-agent/persistence/timer-service";

import type { Logger } from "../../utils/logger";
import { TIMER_ERRORS, TimerExecutionError, timerError } from "./errors";
import { nextRunAfterExecution, scheduleFromRow, type TimerSchedule } from "./schedule";
import type { TimerEventHub } from "./timer-events";
import type { TimerRunView } from "./types";
import { readExecutionPolicy, readScope, summarizeTimerResult, toTimerRunView } from "./view";

/** turn 层只需要这几个能力；用接口收窄后单测可以注入假执行器（不起模型、不起 MQTT）。 */
export interface TimerTurnRequest {
  sessionId: string;
  message: string;
  productId?: string;
  deviceId?: string;
  executionPolicy?: { toolNames: string[]; skillNames?: string[] };
}

export interface TimerTurnResult {
  status: string;
  text: string;
  errorCode?: string;
}

export interface TimerTurnRunner {
  runTurn(request: TimerTurnRequest, options?: { signal?: AbortSignal }): Promise<TimerTurnResult>;
}

export const DEFAULT_MAX_ATTEMPTS = 3;
export const RETRY_INITIAL_MS = 250;
export const RETRY_MAX_MS = 30_000;

/** 判定失败是否值得再试一次；只有显式的瞬态 code 才算。 */
export function isRetryableTurnFailure(errorCode: string | undefined): boolean {
  if (errorCode === undefined) return false;
  return errorCode === "AGENT_MODEL_ERROR" || errorCode === "AGENT_RUN_FAILED";
}

export function timerExecutionSessionId(timerId: string, runId: string): string {
  return `cron:${timerId}:${runId}`;
}

/** 模型看到的触发说明（指南 9.4 的固定格式）。 */
export function buildScheduledPrompt(
  timer: Pick<TimerRow, "instruction" | "timezone">,
  now: Date,
  occurrence?: { index: number; total: number },
): string {
  const lines = [
    `[Scheduled task] ${timer.instruction}`,
    "",
    `Triggered at: ${now.toISOString()}`,
    `Time zone: ${timer.timezone}`,
  ];
  if (occurrence && occurrence.total > 1) {
    lines.push(`Catch-up run: ${occurrence.index} of ${occurrence.total}.`);
  }
  return lines.join("\n");
}

function abortError(): TimerExecutionError {
  return new TimerExecutionError(
    TIMER_ERRORS.TIMER_EXECUTION_ABORTED,
    "Timed execution was aborted before it finished.",
    false,
  );
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TimerExecutorOptions {
  timers: TimerService;
  turns: TimerTurnRunner;
  logger: Logger;
  clock?: () => Date;
  events?: TimerEventHub;
  maxAttempts?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** 测试注入：重试退避不能真等 250ms/500ms */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ExecuteTimerOptions {
  signal?: AbortSignal;
  /** catch_up 的第几次（1-based）与总次数，只用于提示词 */
  occurrence?: { index: number; total: number };
}

export class TimerExecutor {
  private readonly timers: TimerService;
  private readonly turns: TimerTurnRunner;
  private readonly logger: Logger;
  private readonly clock: () => Date;
  private readonly events?: TimerEventHub;
  private readonly maxAttempts: number;
  private readonly retryInitialMs: number;
  private readonly retryMaxMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: TimerExecutorOptions) {
    this.timers = options.timers;
    this.turns = options.turns;
    this.logger = options.logger.child("executor");
    this.clock = options.clock ?? (() => new Date());
    this.events = options.events;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryInitialMs = options.retryInitialMs ?? RETRY_INITIAL_MS;
    this.retryMaxMs = options.retryMaxMs ?? RETRY_MAX_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * 执行一次（一个 timer_run 行）。返回执行记录视图。
   * 失败**不抛出**（除了中止）：调度器的职责是记账，不是把异常抛回调度循环。
   */
  async execute(timer: TimerRow, options: ExecuteTimerOptions = {}): Promise<TimerRunView> {
    if (timer.status === "deleted") {
      throw timerError(TIMER_ERRORS.TIMER_ALREADY_DELETED, `timer is deleted: ${timer.id}`);
    }
    // 关闭过程中的中止：还没开始跑就不该留一条 failed run，把任务放回队列即可
    if (options.signal?.aborted) {
      this.timers.skipClaimedTimer(timer.id, timer.nextRunAt, this.clock().getTime());
      throw abortError();
    }

    const now = this.clock();
    const runId = `run-${randomUUID()}`;
    const sessionId = timerExecutionSessionId(timer.id, runId);
    const scope = readScope(timer.scope);
    const policy = readExecutionPolicy(timer.executionPolicy);
    const schedule = scheduleFromRow(timer);

    const run = this.timers.startRun({
      id: runId,
      timerId: timer.id,
      sessionId,
      startedAt: now.getTime(),
    });
    this.events?.emit({
      type: "timer.started",
      timerId: timer.id,
      at: now.getTime(),
      runId,
      sessionId,
      originSessionId: timer.originSessionId,
      status: "running",
      instruction: timer.instruction,
    });

    const prompt = buildScheduledPrompt(timer, now, options.occurrence);
    let result: TimerTurnResult | undefined;
    let failure: TimerExecutionError | undefined;

    try {
      result = await this.runWithRetry(timer, prompt, sessionId, scope, policy, options.signal);
    } catch (error) {
      failure = this.toExecutionError(error);
    }

    const finishedAt = this.clock().getTime();
    if (result && result.status === "completed") {
      const summary = summarizeTimerResult(result.text);
      const finished = this.timers.finishRun(run.id, {
        status: "completed",
        resultText: result.text,
        error: null,
        finishedAt,
      });
      this.finalizeSuccess(timer, schedule, new Date(finishedAt));
      this.events?.emit({
        type: "timer.run.completed",
        timerId: timer.id,
        at: finishedAt,
        runId,
        sessionId,
        originSessionId: timer.originSessionId,
        summary,
        status: "completed",
      });
      this.logger.info("timer run completed", {
        timerId: timer.id,
        runId,
        sessionId,
        durationMs: finishedAt - run.startedAt,
        summary,
      });
      return toTimerRunView(finished);
    }

    const errorCode = failure?.code ?? TIMER_ERRORS.TIMER_EXECUTION_FAILED;
    const errorMessage = failure?.message ?? "timed execution failed";
    const finished = this.timers.finishRun(run.id, {
      status: "failed",
      resultText: result?.text ?? "",
      error: `[${errorCode}] ${errorMessage}`,
      finishedAt,
    });
    this.finalizeFailure(timer, schedule, new Date(finishedAt), errorMessage);
    this.events?.emit({
      type: "timer.run.failed",
      timerId: timer.id,
      at: finishedAt,
      runId,
      sessionId,
      originSessionId: timer.originSessionId,
      error: errorMessage,
      status: "failed",
    });
    this.logger.warn("timer run failed", {
      timerId: timer.id,
      runId,
      sessionId,
      durationMs: finishedAt - run.startedAt,
      code: errorCode,
      error: errorMessage,
    });
    return toTimerRunView(finished);
  }

  /** 重试循环：指数退避，最多 maxAttempts 次，只重试瞬态失败。 */
  private async runWithRetry(
    timer: TimerRow,
    prompt: string,
    sessionId: string,
    scope: { productId?: string; deviceId?: string },
    policy: { toolNames: string[]; skillNames?: string[] },
    signal?: AbortSignal,
  ): Promise<TimerTurnResult> {
    let delay = this.retryInitialMs;
    let lastFailure: TimerExecutionError | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      assertNotAborted(signal);
      let result: TimerTurnResult;
      try {
        result = await this.turns.runTurn(
          {
            sessionId,
            message: prompt,
            productId: scope.productId,
            deviceId: scope.deviceId,
            // 只传快照字段：turn 层的 capability-policy 只认 toolNames/skillNames
            executionPolicy: {
              toolNames: policy.toolNames,
              ...(policy.skillNames === undefined ? {} : { skillNames: policy.skillNames }),
            },
          },
          { signal },
        );
      } catch (error) {
        // runTurn 抛出的都是请求级错误（会话 ID 非法、服务已关闭），重试没有意义
        throw this.toExecutionError(error);
      }

      if (result.status === "completed") return result;

      const cancelled = result.status === "cancelled";
      lastFailure = new TimerExecutionError(
        cancelled ? TIMER_ERRORS.TIMER_EXECUTION_ABORTED : TIMER_ERRORS.TIMER_EXECUTION_FAILED,
        cancelled
          ? "Timed execution was cancelled."
          : `Agent turn ended with status "${result.status}"${result.errorCode ? ` (${result.errorCode})` : ""}.`,
        !cancelled && isRetryableTurnFailure(result.errorCode),
      );
      if (!lastFailure.retryable) throw lastFailure;
      if (attempt === this.maxAttempts) break;

      this.logger.warn("timer run attempt failed, retrying", {
        timerId: timer.id,
        sessionId,
        attempt,
        maxAttempts: this.maxAttempts,
        retryInMs: delay,
        code: lastFailure.code,
      });
      await this.sleep(delay, signal);
      delay = Math.min(delay * 2, this.retryMaxMs);
    }

    throw (
      lastFailure ??
      new TimerExecutionError(
        TIMER_ERRORS.TIMER_EXECUTION_FAILED,
        "timed execution failed without a recorded error",
        false,
      )
    );
  }

  /** 成功后的状态迁移：once → completed；周期任务 → active + 新的 next_run_at。 */
  private finalizeSuccess(timer: TimerRow, schedule: TimerSchedule, now: Date): void {
    try {
      if (schedule.kind === "once") {
        this.timers.completeTimer(timer.id, { lastRunAt: now.getTime() });
        return;
      }
      this.timers.rescheduleTimer(timer.id, {
        nextRunAt: nextRunAfterExecution(schedule, timer.nextRunAt, now),
        lastRunAt: now.getTime(),
      });
    } catch (error) {
      // 任务在执行期间被删除/暂停：状态迁移是 no-op，不是执行失败
      if (!(error instanceof TimerServiceError)) throw error;
      this.logger.warn("timer state transition skipped", {
        timerId: timer.id,
        code: error.code,
        error: error.message,
      });
    }
  }

  /**
   * 失败后的状态迁移：
   *   - 周期任务：保持 active（下一轮再试），写 last_error
   *   - 一次性任务：转 paused，**绝不自动无限重试**（否则额度会烧完）
   */
  private finalizeFailure(
    timer: TimerRow,
    schedule: TimerSchedule,
    now: Date,
    errorMessage: string,
  ): void {
    try {
      if (schedule.kind === "once") {
        this.timers.pauseTimer(timer.id, {
          error: `[${TIMER_ERRORS.TIMER_EXECUTION_FAILED}] ${errorMessage}`,
          nowMs: now.getTime(),
        });
        return;
      }
      this.timers.failTimer(timer.id, {
        error: errorMessage,
        nextRunAt: nextRunAfterExecution(schedule, timer.nextRunAt, now),
        lastRunAt: now.getTime(),
      });
    } catch (error) {
      if (!(error instanceof TimerServiceError)) throw error;
      this.logger.warn("timer failure transition skipped", {
        timerId: timer.id,
        code: error.code,
      });
    }
  }

  private toExecutionError(error: unknown): TimerExecutionError {
    if (error instanceof TimerExecutionError) return error;
    if (error instanceof Error) {
      return new TimerExecutionError(TIMER_ERRORS.TIMER_EXECUTION_FAILED, error.message, false);
    }
    return new TimerExecutionError(TIMER_ERRORS.TIMER_EXECUTION_FAILED, String(error), false);
  }
}
