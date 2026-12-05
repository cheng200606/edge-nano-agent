/**
 * 定时任务组工具（指南 9.5）：`schedule_task` / `list_scheduled_tasks` /
 * `update_scheduled_task` / `cancel_scheduled_task`。
 *
 * 与 REST 共用同一个 `TimerManager`：**不存在两套校验**。
 * 创建时的执行策略快照从 `toolNames()` / `skillNames()` 取，
 * 也就是"本回合真实装配了什么"，而不是配置里写着什么（指南 9.4.1）。
 *
 * 工具返回的 JSON 是给模型看的：时间用 ISO 字符串（模型算不了毫秒时间戳），
 * 但 `nextRunAtMs` 一并给出，便于排查与前端展示。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import { describeTimerError } from "../automation/timers/errors";
import { SCHEDULE_KINDS } from "../automation/timers/schedule";
import type { TimerManager } from "../automation/timers/timer-manager";
import type { TimerView } from "../automation/timers/types";
import type { Logger } from "../utils/logger";
import { assertNotAborted, defineTool, jsonResult, readBoundedInt } from "./tool-provider";

export const SCHEDULE_TASK_TOOL = "schedule_task";
export const LIST_SCHEDULED_TASKS_TOOL = "list_scheduled_tasks";
export const UPDATE_SCHEDULED_TASK_TOOL = "update_scheduled_task";
export const CANCEL_SCHEDULED_TASK_TOOL = "cancel_scheduled_task";

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

export interface TimerToolsOptions {
  manager: TimerManager;
  /** 创建它的会话，执行结果按这个 id 回传事件 */
  sessionId: string;
  productId?: string;
  deviceId?: string;
  /** 当前回合真实装配的工具名（创建任务时冻结成快照） */
  toolNames: () => readonly string[];
  /** 当前允许的技能名单（创建任务时冻结成快照） */
  skillNames?: () => readonly string[] | undefined;
  principalId?: string;
  logger?: Logger;
}

function iso(ms: number): string | null {
  return ms > 0 ? new Date(ms).toISOString() : null;
}

/** 给模型看的紧凑视图：不把执行策略快照整个塞进上下文。 */
function toModelView(timer: TimerView): Record<string, unknown> {
  return {
    timerId: timer.timerId,
    status: timer.status,
    instruction: timer.instruction,
    scheduleKind: timer.scheduleKind,
    scheduleExpr: timer.scheduleExpr,
    timezone: timer.timezone,
    nextRunAt: iso(timer.nextRunAt),
    nextRunAtMs: timer.nextRunAt,
    lastRunAt: iso(timer.lastRunAt ?? 0),
    lastError: timer.lastError,
    toolsInSnapshot: timer.executionPolicy.toolNames.length,
  };
}

async function withTimerError<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(describeTimerError(error));
  }
}

function createScheduleTaskTool(options: TimerToolsOptions, deps: TimerManagerSnapshot): AgentTool {
  return defineTool({
    name: SCHEDULE_TASK_TOOL,
    label: "Schedule task",
    description:
      "Create a scheduled task that runs a natural-language instruction in an isolated agent session. Supports three schedule kinds: cron (5 fields: minute hour day month weekday), interval (60s/15m/2h/1d, minimum 60 seconds) and once (ISO time or 'YYYY-MM-DD HH:mm' in the given timezone). Returns the timer id and the next run time. Tools available to the scheduled run are frozen to the current session's tool set.",
    parameters: Type.Object(
      {
        instruction: Type.String({
          minLength: 1,
          maxLength: 8_000,
          description:
            "Natural-language instruction executed at each trigger, e.g. 'Report online devices of the current product'.",
        }),
        scheduleKind: Type.Union(
          SCHEDULE_KINDS.map((kind) => Type.Literal(kind)),
          { description: "cron | interval | once" },
        ),
        scheduleExpr: Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "Expression for the chosen kind: '0 8 * * *', '15m', or '2026-11-08 20:00' / ISO with offset.",
        }),
        timezone: Type.Optional(
          Type.String({
            maxLength: 64,
            description: "IANA time zone, e.g. Asia/Shanghai. Defaults to the gateway time zone.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const view = await withTimerError(() =>
        options.manager.create({
          instruction: params.instruction,
          scheduleKind: params.scheduleKind,
          scheduleExpr: params.scheduleExpr,
          timezone: params.timezone,
          originSessionId: options.sessionId,
          productId: options.productId,
          deviceId: options.deviceId,
          executionPolicy: deps.snapshot(),
        }),
      );
      return jsonResult(toModelView(view));
    },
  });
}

function createListScheduledTasksTool(options: TimerToolsOptions): AgentTool {
  return defineTool({
    name: LIST_SCHEDULED_TASKS_TOOL,
    label: "List scheduled tasks",
    description:
      "List scheduled tasks, newest schedule first, optionally filtered by status (active, paused, running, completed, deleted). Read-only. Returns at most 100 tasks.",
    parameters: Type.Object(
      {
        status: Type.Optional(
          Type.Union(
            [
              Type.Literal("active"),
              Type.Literal("paused"),
              Type.Literal("running"),
              Type.Literal("completed"),
              Type.Literal("deleted"),
            ],
            { description: "Filter by status; omit to list all but deleted." },
          ),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: MAX_LIST_LIMIT, description: "Default: 20." }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const limit = readBoundedInt(params.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT, "limit");
      return withTimerError(() => {
        const result = options.manager.list({ status: params.status, limit });
        return jsonResult({
          count: result.items.length,
          total: result.total,
          items: result.items.map(toModelView),
        });
      });
    },
  });
}

function createUpdateScheduledTaskTool(options: TimerToolsOptions): AgentTool {
  return defineTool({
    name: UPDATE_SCHEDULED_TASK_TOOL,
    label: "Update scheduled task",
    description:
      "Update one scheduled task: change its instruction and/or schedule expression, or pause/resume it with status. Omit every field except timerId is invalid. Returns the updated task.",
    parameters: Type.Object(
      {
        timerId: Type.String({ minLength: 1, maxLength: 128, description: "Timer id to update." }),
        instruction: Type.Optional(
          Type.String({ minLength: 1, maxLength: 8_000, description: "New instruction." }),
        ),
        scheduleExpr: Type.Optional(
          Type.String({ minLength: 1, maxLength: 200, description: "New schedule expression." }),
        ),
        scheduleKind: Type.Optional(
          Type.Union(
            SCHEDULE_KINDS.map((kind) => Type.Literal(kind)),
            {
              description: "New schedule kind; omit to keep the current kind.",
            },
          ),
        ),
        timezone: Type.Optional(Type.String({ maxLength: 64, description: "New IANA time zone." })),
        status: Type.Optional(
          Type.Union([Type.Literal("active"), Type.Literal("paused")], {
            description: "paused = pause, active = resume.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const view = await withTimerError(() =>
        options.manager.update(params.timerId, {
          instruction: params.instruction,
          scheduleExpr: params.scheduleExpr,
          scheduleKind: params.scheduleKind,
          timezone: params.timezone,
          status: params.status,
        }),
      );
      return jsonResult(toModelView(view));
    },
  });
}

function createCancelScheduledTaskTool(options: TimerToolsOptions): AgentTool {
  return defineTool({
    name: CANCEL_SCHEDULED_TASK_TOOL,
    label: "Cancel scheduled task",
    description:
      "Soft-delete one scheduled task by id. The task stops triggering immediately and execution history is kept. Returns deleted=true; repeating the call is safe.",
    parameters: Type.Object(
      {
        timerId: Type.String({ minLength: 1, maxLength: 128, description: "Timer id to cancel." }),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      return withTimerError(() => {
        const view = options.manager.cancel(params.timerId);
        return jsonResult({ timerId: view.timerId, deleted: true, status: view.status });
      });
    },
  });
}

/** 快照工厂：工具名/技能名单只在**创建时刻**取一次（执行时环境会变，快照不能变）。 */
interface TimerManagerSnapshot {
  snapshot(): {
    toolNames: string[];
    skillNames?: string[];
    principalId?: string;
  };
}

export function createTimerTools(options: TimerToolsOptions): AgentTool[] {
  const deps: TimerManagerSnapshot = {
    snapshot() {
      const toolNames = [...options.toolNames()];
      const skillNames = options.skillNames?.();
      const policy: { toolNames: string[]; skillNames?: string[]; principalId?: string } = {
        toolNames,
      };
      if (skillNames !== undefined) policy.skillNames = [...skillNames];
      if (options.principalId !== undefined) policy.principalId = options.principalId;
      return policy;
    },
  };

  options.logger?.debug("timer tools assembled", {
    sessionId: options.sessionId,
    tools: [
      SCHEDULE_TASK_TOOL,
      LIST_SCHEDULED_TASKS_TOOL,
      UPDATE_SCHEDULED_TASK_TOOL,
      CANCEL_SCHEDULED_TASK_TOOL,
    ],
  });

  return [
    createScheduleTaskTool(options, deps),
    createListScheduledTasksTool(options),
    createUpdateScheduledTaskTool(options),
    createCancelScheduledTaskTool(options),
  ];
}

/** 定时任务工具不参与自身快照（避免"定时任务再创建定时任务"的递归放大）。 */
export const TIMER_TOOL_NAMES: ReadonlySet<string> = new Set([
  SCHEDULE_TASK_TOOL,
  LIST_SCHEDULED_TASKS_TOOL,
  UPDATE_SCHEDULED_TASK_TOOL,
  CANCEL_SCHEDULED_TASK_TOOL,
]);
