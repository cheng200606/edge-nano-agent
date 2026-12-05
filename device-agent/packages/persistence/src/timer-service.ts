/**
 * TimerService：`agent_timers` / `agent_timer_runs` 的唯一数据入口。
 *
 * 对应真实源码：`packages/persistence/src/timers/store.ts`（指南第 9 章交付物）。
 *
 * 职责边界（与 DeviceService 一致）：**只做读写与占用，不做业务规则**。
 *   - 调度表达式的解析、下一次执行时间的计算、misfire 策略、重试与策略快照裁剪，
 *     全部属于网关层（`apps/agent-gateway/src/automation/timers/`），持久化层只负责
 *     「把算好的 next_run_at 存下来」和「按 next_run_at 抢占」。
 *   - 这样 SQLite 换成 Postgres 时，调度语义不需要重写一遍。
 *
 * 四个容易写错的点（指南 9.3 / 9.4）：
 *   1. **先占位再执行**：`claimDueTimers` 是条件更新（status='active' AND next_run_at<=now），
 *      多副本部署时只有一个能抢到；抢到后状态变 `running`，同一任务不会并发执行。
 *   2. **一次性任务必须终态化**：`once` 执行成功要 `completeTimer` 转 `completed`，
 *      否则下一轮又被抢到（指南「常见坑」第 7 条）。
 *   3. **软删除保留 runs**：`deleted` 只是状态位，不物理删行，执行历史仍可审计。
 *   4. **崩溃恢复**：进程在 `running` 状态被杀，重启后 `releaseStaleRunning` 把它放回
 *      `active` 并按 at-least-once 语义重跑（宁可重跑一次，不可永久卡死）。
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, lte, ne, sql } from "drizzle-orm";

import type { DatabaseHandle } from "./db/client";
import {
  agentTimerRuns,
  agentTimers,
  TIMER_RUN_STATUSES,
  TIMER_SCHEDULE_KINDS,
  TIMER_STATUSES,
} from "./db/schema-timers";

export { TIMER_RUN_STATUSES, TIMER_SCHEDULE_KINDS, TIMER_STATUSES };

export type TimerStatus = (typeof TIMER_STATUSES)[number];
export type TimerScheduleKind = (typeof TIMER_SCHEDULE_KINDS)[number];
export type TimerRunStatus = (typeof TIMER_RUN_STATUSES)[number];

export type TimerRow = typeof agentTimers.$inferSelect;
export type TimerRunRow = typeof agentTimerRuns.$inferSelect;

export const TIMER_SERVICE_ERRORS = {
  TIMER_NOT_FOUND: "TIMER_NOT_FOUND",
  TIMER_NOT_CLAIMABLE: "TIMER_NOT_CLAIMABLE",
  RUN_NOT_FOUND: "RUN_NOT_FOUND",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
} as const;

export type TimerServiceErrorCode =
  (typeof TIMER_SERVICE_ERRORS)[keyof typeof TIMER_SERVICE_ERRORS];

export class TimerServiceError extends Error {
  readonly code: TimerServiceErrorCode;

  constructor(code: TimerServiceErrorCode, message: string) {
    super(message);
    this.name = "TimerServiceError";
    this.code = code;
  }
}

/** 定时任务的作用域快照：执行时用它还原产品/设备作用域。 */
export interface TimerScope {
  productId?: string;
  deviceId?: string;
  namespace?: string;
}

export interface CreateTimerInput {
  /** 不传时自动生成 `tmr-<uuid>` */
  id?: string;
  /** 创建它的会话，执行结果按这个 id 回传事件 */
  originSessionId?: string;
  scope?: TimerScope;
  instruction: string;
  scheduleKind: TimerScheduleKind;
  scheduleExpr: string;
  timezone: string;
  /** 由网关层算好的下一次执行时刻（毫秒时间戳） */
  nextRunAt: number;
  /** 执行策略快照（指南 9.4.1）：创建时冻结权限，执行时按它裁剪 */
  executionPolicy?: Record<string, unknown>;
  status?: TimerStatus;
  nowMs?: number;
}

export interface UpdateTimerInput {
  instruction?: string;
  scheduleKind?: TimerScheduleKind;
  scheduleExpr?: string;
  timezone?: string;
  nextRunAt?: number;
  status?: TimerStatus;
  lastRunAt?: number | null;
  lastError?: string | null;
  executionPolicy?: Record<string, unknown>;
  scope?: TimerScope;
  nowMs?: number;
}

export interface ListTimersOptions {
  /** `all` = 含 deleted；不传 = 不含 deleted */
  status?: TimerStatus | "all";
  originSessionId?: string;
  limit?: number;
}

export interface StartTimerRunInput {
  timerId: string;
  sessionId: string;
  startedAt: number;
  id?: string;
}

export interface FinishTimerRunInput {
  status: Exclude<TimerRunStatus, "running">;
  resultText?: string;
  error?: string | null;
  finishedAt: number;
}

const MAX_TIMER_ID_LENGTH = 128;
const MAX_INSTRUCTION_LENGTH = 16_000;

interface RunOutcome {
  changes?: number;
}

/**
 * drizzle 的同步 `.run()` 在类型声明上是 void，但 bun:sqlite 运行时返回
 * `{ changes }`。这里收口成一个显式断言，避免逐个 `as any`
 * （与 device-service.ts 的 outcome() 同一处理方式）。
 */
function outcome(result: unknown): RunOutcome {
  return result as RunOutcome;
}

function assertNonEmpty(value: string | undefined, field: string): string {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) {
    throw new TimerServiceError(
      TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
      `${field} must be a non-empty string`,
    );
  }
  return trimmed;
}

function assertScheduleKind(value: string): TimerScheduleKind {
  if (!(TIMER_SCHEDULE_KINDS as readonly string[]).includes(value)) {
    throw new TimerServiceError(
      TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
      `scheduleKind must be one of: ${TIMER_SCHEDULE_KINDS.join(", ")}`,
    );
  }
  return value as TimerScheduleKind;
}

function assertStatus(value: string): TimerStatus {
  if (!(TIMER_STATUSES as readonly string[]).includes(value)) {
    throw new TimerServiceError(
      TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
      `status must be one of: ${TIMER_STATUSES.join(", ")}`,
    );
  }
  return value as TimerStatus;
}

function assertTimestamp(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TimerServiceError(
      TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
      `${field} must be a non-negative integer timestamp in milliseconds`,
    );
  }
  return value;
}

export class TimerService {
  private readonly handle: DatabaseHandle;

  constructor(handle: DatabaseHandle) {
    this.handle = handle;
  }

  private get db() {
    return this.handle.db;
  }

  // ---------------------------------------------------------------- 任务

  createTimer(input: CreateTimerInput): TimerRow {
    const instruction = assertNonEmpty(input.instruction, "instruction");
    if (instruction.length > MAX_INSTRUCTION_LENGTH) {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        `instruction exceeds ${MAX_INSTRUCTION_LENGTH} characters`,
      );
    }
    const scheduleKind = assertScheduleKind(input.scheduleKind);
    const scheduleExpr = assertNonEmpty(input.scheduleExpr, "scheduleExpr");
    const timezone = assertNonEmpty(input.timezone, "timezone");
    const nextRunAt = assertTimestamp(input.nextRunAt, "nextRunAt");
    const status = assertStatus(input.status ?? "active");
    const now = input.nowMs ?? Date.now();
    const id = (input.id ?? `tmr-${randomUUID()}`).trim();
    if (id.length === 0 || id.length > MAX_TIMER_ID_LENGTH) {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        `timerId must be 1..${MAX_TIMER_ID_LENGTH} characters`,
      );
    }

    this.db
      .insert(agentTimers)
      .values({
        id,
        originSessionId: input.originSessionId ?? "",
        scope: input.scope ?? {},
        status,
        instruction,
        scheduleKind,
        scheduleExpr,
        timezone,
        nextRunAt,
        executionPolicy: input.executionPolicy ?? {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return this.requireTimer(id);
  }

  getTimer(id: string): TimerRow | undefined {
    return this.db.select().from(agentTimers).where(eq(agentTimers.id, id)).get();
  }

  requireTimer(id: string): TimerRow {
    const row = this.getTimer(id);
    if (!row) {
      throw new TimerServiceError(TIMER_SERVICE_ERRORS.TIMER_NOT_FOUND, `timer not found: ${id}`);
    }
    return row;
  }

  listTimers(options: ListTimersOptions = {}): TimerRow[] {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        "limit must be an integer between 1 and 500",
      );
    }
    const conditions = [];
    if (options.originSessionId !== undefined) {
      conditions.push(eq(agentTimers.originSessionId, options.originSessionId));
    }
    if (options.status === undefined) {
      conditions.push(ne(agentTimers.status, "deleted"));
    } else if (options.status !== "all") {
      conditions.push(eq(agentTimers.status, assertStatus(options.status)));
    }

    const base = this.db.select().from(agentTimers);
    const filtered = conditions.length > 0 ? base.where(and(...conditions)) : base;
    return filtered.orderBy(asc(agentTimers.nextRunAt), asc(agentTimers.id)).limit(limit).all();
  }

  /**
   * 条件更新：只有 active 且到点的任务才能被抢到。
   * 返回的是**抢到之后**的行（status 已是 running）。
   */
  claimDueTimers(nowMs: number, limit: number): TimerRow[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        "limit must be a positive integer",
      );
    }
    const candidates = this.db
      .select()
      .from(agentTimers)
      .where(and(eq(agentTimers.status, "active"), lte(agentTimers.nextRunAt, nowMs)))
      .orderBy(asc(agentTimers.nextRunAt), asc(agentTimers.id))
      .limit(limit)
      .all();

    const claimed: TimerRow[] = [];
    for (const candidate of candidates) {
      const result = outcome(
        this.db
          .update(agentTimers)
          .set({ status: "running", updatedAt: nowMs })
          .where(
            and(
              eq(agentTimers.id, candidate.id),
              eq(agentTimers.status, "active"),
              lte(agentTimers.nextRunAt, nowMs),
            ),
          )
          .run(),
      );
      // changes = 0 说明另一个执行体（或另一副本）先抢到了，跳过
      if (Number(result.changes ?? 0) > 0) {
        claimed.push({ ...candidate, status: "running", updatedAt: nowMs });
      }
    }
    return claimed;
  }

  updateTimer(id: string, patch: UpdateTimerInput): TimerRow {
    this.requireTimer(id);
    const values: Partial<typeof agentTimers.$inferInsert> = {
      updatedAt: patch.nowMs ?? Date.now(),
    };
    if (patch.instruction !== undefined) {
      values.instruction = assertNonEmpty(patch.instruction, "instruction");
    }
    if (patch.scheduleKind !== undefined) {
      values.scheduleKind = assertScheduleKind(patch.scheduleKind);
    }
    if (patch.scheduleExpr !== undefined) {
      values.scheduleExpr = assertNonEmpty(patch.scheduleExpr, "scheduleExpr");
    }
    if (patch.timezone !== undefined) values.timezone = assertNonEmpty(patch.timezone, "timezone");
    if (patch.nextRunAt !== undefined) {
      values.nextRunAt = assertTimestamp(patch.nextRunAt, "nextRunAt");
    }
    if (patch.status !== undefined) values.status = assertStatus(patch.status);
    if (patch.lastRunAt !== undefined) values.lastRunAt = patch.lastRunAt;
    if (patch.lastError !== undefined) values.lastError = patch.lastError;
    if (patch.executionPolicy !== undefined) values.executionPolicy = patch.executionPolicy;
    if (patch.scope !== undefined) values.scope = patch.scope;

    this.db.update(agentTimers).set(values).where(eq(agentTimers.id, id)).run();
    return this.requireTimer(id);
  }

  /** 软删除：保留行与全部 runs，状态置 deleted。 */
  softDeleteTimer(id: string, nowMs = Date.now()): TimerRow {
    const existing = this.requireTimer(id);
    if (existing.status === "deleted") return existing;
    this.db
      .update(agentTimers)
      .set({ status: "deleted", updatedAt: nowMs })
      .where(eq(agentTimers.id, id))
      .run();
    return this.requireTimer(id);
  }

  /** 暂停：active/running/completed 都允许暂停（running 的那次执行照常收尾）。 */
  pauseTimer(id: string, options: { error?: string | null; nowMs?: number } = {}): TimerRow {
    this.requireTimer(id);
    const values: Partial<typeof agentTimers.$inferInsert> = {
      status: "paused",
      updatedAt: options.nowMs ?? Date.now(),
    };
    if (options.error !== undefined) values.lastError = options.error;
    this.db.update(agentTimers).set(values).where(eq(agentTimers.id, id)).run();
    return this.requireTimer(id);
  }

  /** 恢复：从 paused/completed 回到 active，并写入新的 next_run_at。 */
  resumeTimer(id: string, nextRunAt: number, nowMs = Date.now()): TimerRow {
    this.requireTimer(id);
    this.db
      .update(agentTimers)
      .set({
        status: "active",
        nextRunAt: assertTimestamp(nextRunAt, "nextRunAt"),
        lastError: null,
        updatedAt: nowMs,
      })
      .where(eq(agentTimers.id, id))
      .run();
    return this.requireTimer(id);
  }

  /**
   * 周期任务执行成功：回到 active 并写下一轮时间。
   * 只在 `running` 状态生效——用户在执行过程中删除/暂停时，这里绝不能把状态改回去。
   */
  rescheduleTimer(
    id: string,
    input: { nextRunAt: number; lastRunAt: number; nowMs?: number },
  ): TimerRow {
    this.db
      .update(agentTimers)
      .set({
        status: "active",
        nextRunAt: assertTimestamp(input.nextRunAt, "nextRunAt"),
        lastRunAt: input.lastRunAt,
        lastError: null,
        updatedAt: input.nowMs ?? input.lastRunAt,
      })
      .where(and(eq(agentTimers.id, id), eq(agentTimers.status, "running")))
      .run();
    return this.requireTimer(id);
  }

  /** 一次性任务执行成功：转 completed，next_run_at 归零避免再被抢占。 */
  completeTimer(id: string, input: { lastRunAt: number; nowMs?: number }): TimerRow {
    this.db
      .update(agentTimers)
      .set({
        status: "completed",
        nextRunAt: 0,
        lastRunAt: input.lastRunAt,
        lastError: null,
        updatedAt: input.nowMs ?? input.lastRunAt,
      })
      .where(and(eq(agentTimers.id, id), eq(agentTimers.status, "running")))
      .run();
    return this.requireTimer(id);
  }

  /** 周期任务执行失败：保留 active（下一轮再试），记录 last_error 与下一轮时间。 */
  failTimer(
    id: string,
    input: { error: string; nextRunAt: number; lastRunAt: number; nowMs?: number },
  ): TimerRow {
    this.db
      .update(agentTimers)
      .set({
        status: "active",
        nextRunAt: assertTimestamp(input.nextRunAt, "nextRunAt"),
        lastRunAt: input.lastRunAt,
        lastError: input.error.slice(0, 2_000),
        updatedAt: input.nowMs ?? input.lastRunAt,
      })
      .where(and(eq(agentTimers.id, id), eq(agentTimers.status, "running")))
      .run();
    return this.requireTimer(id);
  }

  /** misfire=skip：不执行本次，直接把 next_run_at 推到未来。 */
  skipClaimedTimer(id: string, nextRunAt: number, nowMs = Date.now()): TimerRow {
    this.db
      .update(agentTimers)
      .set({
        status: "active",
        nextRunAt: assertTimestamp(nextRunAt, "nextRunAt"),
        updatedAt: nowMs,
      })
      .where(and(eq(agentTimers.id, id), eq(agentTimers.status, "running")))
      .run();
    return this.requireTimer(id);
  }

  /**
   * 启动时的崩溃恢复：把上次进程遗留的 running 放回 active。
   * 语义是 at-least-once（可能重跑一次），换取"永不永久卡死"。
   */
  releaseStaleRunning(nowMs = Date.now()): TimerRow[] {
    const stale = this.db.select().from(agentTimers).where(eq(agentTimers.status, "running")).all();
    if (stale.length === 0) return [];
    this.db
      .update(agentTimers)
      .set({ status: "active", updatedAt: nowMs })
      .where(eq(agentTimers.status, "running"))
      .run();
    return stale.map((row) => ({ ...row, status: "active", updatedAt: nowMs }));
  }

  /** 活跃任务数（active + running），用于创建前的总量保护。 */
  countActiveTimers(): number {
    const row = this.db
      .select({ value: sql<number>`count(*)` })
      .from(agentTimers)
      .where(sql`${agentTimers.status} IN ('active','running')`)
      .get();
    return Number(row?.value ?? 0);
  }

  /** 已到点但还没被抢的数量（调度器用它算"有多少任务在排队"）。 */
  countDueTimers(nowMs: number): number {
    const row = this.db
      .select({ value: sql<number>`count(*)` })
      .from(agentTimers)
      .where(and(eq(agentTimers.status, "active"), lte(agentTimers.nextRunAt, nowMs)))
      .get();
    return Number(row?.value ?? 0);
  }

  /** 按与 listTimers 相同的过滤条件计数（HTTP 的 `total` 字段用）。 */
  countTimers(options: Omit<ListTimersOptions, "limit"> = {}): number {
    const conditions = [];
    if (options.originSessionId !== undefined) {
      conditions.push(eq(agentTimers.originSessionId, options.originSessionId));
    }
    if (options.status === undefined) {
      conditions.push(ne(agentTimers.status, "deleted"));
    } else if (options.status !== "all") {
      conditions.push(eq(agentTimers.status, assertStatus(options.status)));
    }
    const base = this.db.select({ value: sql<number>`count(*)` }).from(agentTimers);
    const filtered = conditions.length > 0 ? base.where(and(...conditions)) : base;
    return Number(filtered.get()?.value ?? 0);
  }

  // ---------------------------------------------------------------- 执行记录

  startRun(input: StartTimerRunInput): TimerRunRow {
    const timerId = assertNonEmpty(input.timerId, "timerId");
    this.requireTimer(timerId);
    const id = input.id ?? `run-${randomUUID()}`;
    this.db
      .insert(agentTimerRuns)
      .values({
        id,
        timerId,
        status: "running",
        startedAt: assertTimestamp(input.startedAt, "startedAt"),
        sessionId: input.sessionId,
        resultText: "",
      })
      .run();
    return this.requireRun(id);
  }

  getRun(id: string): TimerRunRow | undefined {
    return this.db.select().from(agentTimerRuns).where(eq(agentTimerRuns.id, id)).get();
  }

  requireRun(id: string): TimerRunRow {
    const row = this.getRun(id);
    if (!row) {
      throw new TimerServiceError(TIMER_SERVICE_ERRORS.RUN_NOT_FOUND, `timer run not found: ${id}`);
    }
    return row;
  }

  finishRun(id: string, input: FinishTimerRunInput): TimerRunRow {
    if (input.status !== "completed" && input.status !== "failed") {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        'run status must be "completed" or "failed"',
      );
    }
    this.requireRun(id);
    this.db
      .update(agentTimerRuns)
      .set({
        status: input.status,
        finishedAt: assertTimestamp(input.finishedAt, "finishedAt"),
        resultText: (input.resultText ?? "").slice(0, 4_000),
        error: input.error ? input.error.slice(0, 2_000) : null,
      })
      .where(eq(agentTimerRuns.id, id))
      .run();
    return this.requireRun(id);
  }

  listRuns(timerId: string, limit = 50): TimerRunRow[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new TimerServiceError(
        TIMER_SERVICE_ERRORS.INVALID_ARGUMENT,
        "limit must be an integer between 1 and 500",
      );
    }
    return this.db
      .select()
      .from(agentTimerRuns)
      .where(eq(agentTimerRuns.timerId, timerId))
      .orderBy(desc(agentTimerRuns.startedAt), desc(agentTimerRuns.id))
      .limit(limit)
      .all();
  }

  countRuns(timerId: string): number {
    const row = this.db
      .select({ value: sql<number>`count(*)` })
      .from(agentTimerRuns)
      .where(eq(agentTimerRuns.timerId, timerId))
      .get();
    return Number(row?.value ?? 0);
  }
}
