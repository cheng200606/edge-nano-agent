/**
 * TimerManager：定时任务的**业务门面**（REST 与工具的唯一入口）。
 *
 * 对应真实源码：`apps/agent-gateway/src/timers/timer-service.ts`（指南第 9 章）。
 *
 * 这里做四件事，别的一概不做：
 *   1. 校验入参（表达式非法在**创建时**就报，指南验收清单）
 *   2. 计算 next_run_at（调度语义全在 `schedule.ts`，便于穷举单测）
 *   3. 冻结执行策略快照（指南 9.4.1：执行时按快照裁剪，没有快照就是权限提升）
 *   4. 发事件（SSE 与前端控制台的数据源）
 *
 * 状态机（指南 9.5）：
 *   active ──pause──> paused ──resume──> active
 *     │                                   │
 *     ├──run──> running ──ok──> active ───┘
 *     │            └──fail──> active（带 last_error）
 *     └──once 执行完成──> completed
 *   任意状态 ──delete──> deleted（软删，保留 runs）
 */
import type { TimerRow, TimerService } from "@device-agent/persistence/timer-service";
import { TimerServiceError } from "@device-agent/persistence/timer-service";

import type { Logger } from "../../utils/logger";
import { TIMER_ERRORS, TimerError, timerError } from "./errors";
import {
  assertMisfirePolicy,
  DEFAULT_MISFIRE_POLICY,
  type MisfirePolicy,
  nextRunOnResume,
  resolveDefaultTimeZone,
  resolveTimerSchedule,
  scheduleFromRow,
  type TimerSchedule,
} from "./schedule";
import { TimerEventHub } from "./timer-events";
import type {
  CreateTimerRequest,
  TimerExecutionPolicy,
  TimerRunView,
  TimerView,
  UpdateTimerRequest,
} from "./types";
import { readExecutionPolicy, readScope, toTimerRunView, toTimerView } from "./view";

export const DEFAULT_MAX_ACTIVE_TIMERS = 200;
const MAX_INSTRUCTION_LENGTH = 8_000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;

/** 快照里不包含「管理定时任务」自身的工具：避免定时任务无限创建新任务。 */
export const SNAPSHOT_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "schedule_task",
  "list_scheduled_tasks",
  "update_scheduled_task",
  "cancel_scheduled_task",
]);

export interface TimerManagerOptions {
  timers: TimerService;
  logger: Logger;
  clock?: () => Date;
  /** 默认时区：不传则 env → Asia/Shanghai（非法时区在构造期抛错） */
  defaultTimeZone?: string;
  /** 事件总线；不传时自建（REST 的 SSE 从 `manager.events` 订阅） */
  events?: TimerEventHub;
  /**
   * 默认执行策略快照工厂：REST 创建任务时若 body 没带 executionPolicy 就用它。
   * **不传 = 空工具集（fail-closed）**，绝不当成"全量权限"。
   */
  defaultExecutionPolicy?: () => TimerExecutionPolicy;
  maxActiveTimers?: number;
}

export interface ListTimersResult {
  items: TimerView[];
  total: number;
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function requireInstruction(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) {
    throw timerError(
      TIMER_ERRORS.TIMER_INSTRUCTION_REQUIRED,
      "instruction must be a non-empty string",
    );
  }
  if (text.length > MAX_INSTRUCTION_LENGTH) {
    throw timerError(
      TIMER_ERRORS.TIMER_INSTRUCTION_TOO_LONG,
      `instruction exceeds ${MAX_INSTRUCTION_LENGTH} characters`,
    );
  }
  return text;
}

export class TimerManager {
  readonly events: TimerEventHub;
  readonly defaultTimeZone: string;
  private readonly timers: TimerService;
  private readonly logger: Logger;
  private readonly clock: () => Date;
  private readonly defaultExecutionPolicy?: () => TimerExecutionPolicy;
  private readonly maxActiveTimers: number;

  constructor(options: TimerManagerOptions) {
    this.timers = options.timers;
    this.logger = options.logger.child("manager");
    this.clock = options.clock ?? (() => new Date());
    // 非法默认时区必须在启动时炸掉，不能等创建任务时才发现
    this.defaultTimeZone = resolveDefaultTimeZone(options.defaultTimeZone);
    this.events = options.events ?? new TimerEventHub();
    this.defaultExecutionPolicy = options.defaultExecutionPolicy;
    this.maxActiveTimers = options.maxActiveTimers ?? DEFAULT_MAX_ACTIVE_TIMERS;
  }

  // ---------------------------------------------------------------- 创建

  create(request: CreateTimerRequest): TimerView {
    const now = this.clock();
    const instruction = requireInstruction(request.instruction);
    const resolved = resolveTimerSchedule(
      { kind: request.scheduleKind, expr: request.scheduleExpr, timeZone: request.timezone },
      this.defaultTimeZone,
      now,
    );

    if (this.timers.countActiveTimers() >= this.maxActiveTimers) {
      throw timerError(
        TIMER_ERRORS.TIMER_LIMIT_REACHED,
        `Refusing to create more than ${this.maxActiveTimers} active timers. Cancel or pause some timers first.`,
      );
    }

    const executionPolicy = this.snapshotPolicy(request);
    const scope = readScope({
      productId: request.productId,
      deviceId: request.deviceId,
      namespace: request.namespace,
    });

    const row = this.timers.createTimer({
      originSessionId: request.originSessionId ?? "",
      scope,
      instruction,
      scheduleKind: resolved.kind,
      scheduleExpr: resolved.expr,
      timezone: resolved.timeZone,
      nextRunAt: resolved.nextRunAt,
      executionPolicy: executionPolicy as unknown as Record<string, unknown>,
      nowMs: now.getTime(),
    });

    this.events.emit({
      type: "timer.created",
      timerId: row.id,
      at: now.getTime(),
      status: row.status,
      originSessionId: row.originSessionId,
      instruction: row.instruction,
      nextRunAt: row.nextRunAt,
    });
    this.logger.info("timer created", {
      timerId: row.id,
      kind: resolved.kind,
      expr: resolved.expr,
      timezone: resolved.timeZone,
      nextRunAt: new Date(resolved.nextRunAt).toISOString(),
      tools: executionPolicy.toolNames.length,
    });
    return toTimerView(row);
  }

  // ---------------------------------------------------------------- 读

  get(timerId: string): TimerView {
    return toTimerView(this.requireLiveRow(timerId));
  }

  /** 行级读取（执行器/调度器需要原始行，视图会丢 next_run_at 的语义细节）。 */
  requireRow(timerId: string): TimerRow {
    try {
      return this.timers.requireTimer(timerId);
    } catch (error) {
      throw this.normalizeError(error);
    }
  }

  list(
    options: { status?: string | "all"; originSessionId?: string; limit?: number } = {},
  ): ListTimersResult {
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw timerError(
        TIMER_ERRORS.TIMER_QUERY_INVALID,
        `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`,
      );
    }
    const rows = this.timers.listTimers({
      status: this.readStatusFilter(options.status),
      originSessionId: options.originSessionId,
      limit,
    });
    return {
      items: rows.map(toTimerView),
      total: this.timers.countTimers({
        status: this.readStatusFilter(options.status),
        originSessionId: options.originSessionId,
      }),
    };
  }

  listRuns(timerId: string, limit?: number): { items: TimerRunView[]; total: number } {
    // 软删除的任务也要能看历史（指南：删任务保留 runs 供审计）
    this.requireRow(timerId);
    const rows = this.timers.listRuns(timerId, limit ?? DEFAULT_LIST_LIMIT);
    return { items: rows.map(toTimerRunView), total: this.timers.countRuns(timerId) };
  }

  // ---------------------------------------------------------------- 修改

  update(timerId: string, request: UpdateTimerRequest): TimerView {
    const row = this.requireLiveRow(timerId);
    const now = this.clock();
    const requestedStatus = this.readRequestedStatus(request.status);
    const hasInstruction = typeof request.instruction === "string";
    const hasSchedule =
      request.scheduleKind !== undefined ||
      request.scheduleExpr !== undefined ||
      request.timezone !== undefined;

    if (!hasInstruction && !hasSchedule && requestedStatus === undefined) {
      throw timerError(
        TIMER_ERRORS.TIMER_NO_FIELDS_TO_UPDATE,
        "request must change at least one of: instruction, scheduleKind, scheduleExpr, timezone, status",
      );
    }
    if (row.status === "running" && requestedStatus !== undefined) {
      throw timerError(
        TIMER_ERRORS.TIMER_STATUS_TRANSITION_INVALID,
        "timer is running right now; retry after the current execution finishes",
      );
    }

    const values: Parameters<TimerService["updateTimer"]>[1] = { nowMs: now.getTime() };

    if (hasInstruction) values.instruction = requireInstruction(request.instruction);

    let resolvedSchedule: ReturnType<typeof resolveTimerSchedule> | undefined;
    if (hasSchedule) {
      resolvedSchedule = resolveTimerSchedule(
        {
          kind: request.scheduleKind ?? row.scheduleKind,
          expr: request.scheduleExpr ?? row.scheduleExpr,
          timeZone: request.timezone ?? row.timezone,
        },
        this.defaultTimeZone,
        now,
      );
      values.scheduleKind = resolvedSchedule.kind;
      values.scheduleExpr = resolvedSchedule.expr;
      values.timezone = resolvedSchedule.timeZone;
      values.nextRunAt = resolvedSchedule.nextRunAt;
    }

    if (requestedStatus === "paused") {
      values.status = "paused";
    } else if (requestedStatus === "active") {
      const schedule: TimerSchedule = resolvedSchedule
        ? {
            kind: resolvedSchedule.kind,
            expr: resolvedSchedule.expr,
            timeZone: resolvedSchedule.timeZone,
          }
        : scheduleFromRow(row);
      values.status = "active";
      values.nextRunAt = nextRunOnResume(schedule, now);
      values.lastError = null;
    }

    const updated = this.timers.updateTimer(timerId, values);
    this.events.emit({
      type:
        requestedStatus === "paused"
          ? "timer.paused"
          : requestedStatus === "active"
            ? "timer.resumed"
            : "timer.updated",
      timerId: updated.id,
      at: now.getTime(),
      status: updated.status,
      originSessionId: updated.originSessionId,
      instruction: updated.instruction,
      nextRunAt: updated.nextRunAt,
    });
    this.logger.info("timer updated", {
      timerId: updated.id,
      status: updated.status,
      scheduleChanged: hasSchedule,
      nextRunAt: updated.nextRunAt,
    });
    return toTimerView(updated);
  }

  /** 软删除：保留 runs 供审计（指南 9.5 状态机）。 */
  cancel(timerId: string): TimerView {
    const row = this.requireRow(timerId);
    if (row.status === "deleted") return toTimerView(row);
    const deleted = this.timers.softDeleteTimer(timerId, this.clock().getTime());
    this.events.emit({
      type: "timer.deleted",
      timerId: deleted.id,
      at: this.clock().getTime(),
      status: deleted.status,
      originSessionId: deleted.originSessionId,
    });
    this.logger.info("timer deleted", { timerId: deleted.id });
    return toTimerView(deleted);
  }

  /** 读 misfire 策略：任务快照优先，其次默认值。 */
  resolveMisfirePolicy(row: TimerRow): MisfirePolicy {
    const policy = readExecutionPolicy(row.executionPolicy);
    return policy.misfirePolicy ?? DEFAULT_MISFIRE_POLICY;
  }

  // ---------------------------------------------------------------- 内部

  private snapshotPolicy(request: CreateTimerRequest): TimerExecutionPolicy {
    const base: Partial<TimerExecutionPolicy> = request.executionPolicy ??
      this.defaultExecutionPolicy?.() ?? { toolNames: [] };
    const toolNames = uniqueStrings(base.toolNames).filter(
      (name) => !SNAPSHOT_EXCLUDED_TOOL_NAMES.has(name),
    );
    const now = this.clock().getTime();
    const policy: TimerExecutionPolicy = { toolNames, capturedAt: now };
    if (base.skillNames !== undefined) policy.skillNames = uniqueStrings(base.skillNames);
    if (base.principalId !== undefined) policy.principalId = base.principalId;
    if (base.a2a) {
      policy.a2a = {
        agentIds: uniqueStrings(base.a2a.agentIds),
        devices: uniqueStrings(base.a2a.devices),
        sceneIds: uniqueStrings(base.a2a.sceneIds),
      };
    }
    policy.misfirePolicy =
      request.misfirePolicy !== undefined
        ? assertMisfirePolicy(request.misfirePolicy)
        : (base.misfirePolicy ?? DEFAULT_MISFIRE_POLICY);
    return policy;
  }

  private readStatusFilter(
    status: string | "all" | undefined,
  ): "active" | "paused" | "running" | "completed" | "deleted" | "all" | undefined {
    if (status === undefined) return undefined;
    if (status === "all") return "all";
    const allowed = ["active", "paused", "running", "completed", "deleted"] as const;
    if (!(allowed as readonly string[]).includes(status)) {
      throw timerError(
        TIMER_ERRORS.TIMER_QUERY_INVALID,
        `status filter must be one of: ${allowed.join(", ")}, all`,
      );
    }
    return status as (typeof allowed)[number];
  }

  private readRequestedStatus(status: unknown): "active" | "paused" | undefined {
    if (status === undefined) return undefined;
    if (status === "active" || status === "paused") return status;
    throw timerError(
      TIMER_ERRORS.TIMER_STATUS_TRANSITION_INVALID,
      'status must be "active" (resume) or "paused" (pause); use DELETE to cancel a timer',
    );
  }

  private requireLiveRow(timerId: string): TimerRow {
    const row = this.requireRow(timerId);
    if (row.status === "deleted") {
      throw timerError(TIMER_ERRORS.TIMER_ALREADY_DELETED, `timer is deleted: ${timerId}`);
    }
    return row;
  }

  private normalizeError(error: unknown): unknown {
    if (error instanceof TimerServiceError && error.code === "TIMER_NOT_FOUND") {
      return timerError(TIMER_ERRORS.TIMER_NOT_FOUND, error.message);
    }
    return error;
  }
}

/** 供工具层/REST 层判断错误类型用的守卫。 */
export function isTimerError(error: unknown): error is TimerError {
  return error instanceof TimerError;
}
