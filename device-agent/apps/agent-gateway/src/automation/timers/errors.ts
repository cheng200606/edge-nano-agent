/**
 * 定时任务的错误模型：**每个错误都带英文 code**（AGENTS.md 硬性规则）。
 *
 * 分层：
 *   - `TimerError`：网关层的校验/状态错误（表达式非法、时区非法、任务不存在……）
 *   - `TimerServiceError`（persistence）：持久化层的事实错误
 *   - `TimerExecutionError`：单次执行的失败（带重试分类）
 *
 * HTTP 层用 `mapTimerErrorToApiError` 统一映射状态码，工具层用 `describeTimerError`
 * 转成给模型看的一句话。**共享同一套 code**，三层口径不会漂。
 */

export const TIMER_ERRORS = {
  // ---- 调度表达式（创建时就报，不留到运行时）
  SCHEDULE_KIND_INVALID: "SCHEDULE_KIND_INVALID",
  SCHEDULE_EXPR_REQUIRED: "SCHEDULE_EXPR_REQUIRED",
  CRON_FIELD_COUNT: "CRON_FIELD_COUNT",
  CRON_FIELD_INVALID: "CRON_FIELD_INVALID",
  CRON_VALUE_OUT_OF_RANGE: "CRON_VALUE_OUT_OF_RANGE",
  CRON_RANGE_INVALID: "CRON_RANGE_INVALID",
  CRON_STEP_INVALID: "CRON_STEP_INVALID",
  CRON_NO_MATCH: "CRON_NO_MATCH",
  INTERVAL_INVALID: "INTERVAL_INVALID",
  INTERVAL_OUT_OF_RANGE: "INTERVAL_OUT_OF_RANGE",
  MISFIRE_POLICY_INVALID: "MISFIRE_POLICY_INVALID",
  ONCE_INVALID: "ONCE_INVALID",
  ONCE_IN_PAST: "ONCE_IN_PAST",
  TIMEZONE_INVALID: "TIMEZONE_INVALID",
  // ---- 任务状态
  TIMER_NOT_FOUND: "TIMER_NOT_FOUND",
  TIMER_ALREADY_DELETED: "TIMER_ALREADY_DELETED",
  TIMER_STATUS_TRANSITION_INVALID: "TIMER_STATUS_TRANSITION_INVALID",
  TIMER_INSTRUCTION_REQUIRED: "TIMER_INSTRUCTION_REQUIRED",
  TIMER_INSTRUCTION_TOO_LONG: "TIMER_INSTRUCTION_TOO_LONG",
  TIMER_LIMIT_REACHED: "TIMER_LIMIT_REACHED",
  TIMER_NO_FIELDS_TO_UPDATE: "TIMER_NO_FIELDS_TO_UPDATE",
  TIMER_QUERY_INVALID: "TIMER_QUERY_INVALID",
  // ---- 执行
  TIMER_EXECUTION_FAILED: "TIMER_EXECUTION_FAILED",
  TIMER_EXECUTION_ABORTED: "TIMER_EXECUTION_ABORTED",
  TIMER_RUN_NOT_FOUND: "TIMER_RUN_NOT_FOUND",
} as const;

export type TimerErrorCode = (typeof TIMER_ERRORS)[keyof typeof TIMER_ERRORS];

export class TimerError extends Error {
  readonly code: TimerErrorCode;

  constructor(code: TimerErrorCode, message: string) {
    super(message);
    this.name = "TimerError";
    this.code = code;
  }
}

/** 单次执行失败：带 "能否重试" 的分类，重试循环只认这一个判断。 */
export class TimerExecutionError extends Error {
  readonly code: TimerErrorCode;
  readonly retryable: boolean;

  constructor(code: TimerErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = "TimerExecutionError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function timerError(code: TimerErrorCode, message: string): TimerError {
  return new TimerError(code, message);
}

/** 工具层/日志层用：`[CODE] message`，既有 code 又不丢可读性。 */
export function describeTimerError(error: unknown): string {
  if (error instanceof TimerError) return `[${error.code}] ${error.message}`;
  if (error instanceof TimerExecutionError) return `[${error.code}] ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
