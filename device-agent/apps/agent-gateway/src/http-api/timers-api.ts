/**
 * 定时 REST（指南 9.5）：
 *
 *   GET    /api/timers?status=active&limit=50&originSessionId=...
 *   POST   /api/timers                              创建（表达式非法 → 400）
 *   GET    /api/timers/:timerId
 *   PATCH  /api/timers/:timerId                     改说明/调度/暂停恢复
 *   DELETE /api/timers/:timerId                     软删除（保留 runs）
 *   GET    /api/timers/:timerId/runs                执行记录（含耗时与摘要）
 *   GET    /api/timers/events                       SSE：创建/开始/成功/失败/跳过
 *
 * 三条纪律：
 *   1. **没有 TimerManager 就 501**（`TIMERS_NOT_IMPLEMENTED`），绝不返回 `{items: []}`
 *      这种"看起来能用"的假数据——前端会去建任务，然后发现保存不了。
 *   2. **错误统一带 code**：领域错误（TimerError/TimerServiceError）在这里映射状态码，
 *      `INTERNAL_ERROR` 只留给真正未预期的异常。
 *   3. **SSE 必须能断**：客户端断开 / 网关关闭都要退订并关闭 stream，
 *      否则每次刷新页面都泄漏一个监听器，调度器热路径越来越慢。
 */
import { TimerServiceError } from "@device-agent/persistence/timer-service";

import { TimerError } from "../automation/timers/errors";
import { assertMisfirePolicy, type MisfirePolicy } from "../automation/timers/schedule";
import type { TimerManager } from "../automation/timers/timer-manager";
import type {
  CreateTimerRequest,
  TimerExecutionPolicy,
  UpdateTimerRequest,
} from "../automation/timers/types";
import { createLogger, type Logger } from "../utils/logger";
import { API_CODES, ApiError, badRequest, notFound, withErrorHandling } from "./errors";
import { errorResponse, jsonResponse, pageResponse } from "./responses";
import { byMethod, type Route, type RouteHandler } from "./route-table";
import {
  assertHasUpdates,
  assertKnownFields,
  isPlainObject,
  optionalEnumField,
  optionalStringArrayField,
  optionalStringField,
  readEnumQuery,
  readJsonBody,
  readLimitQuery,
  readPathParam,
  readStringQuery,
  requireStringField,
} from "./validation";

export const TIMER_STATUS_FILTERS = [
  "active",
  "paused",
  "running",
  "completed",
  "deleted",
  "all",
] as const;

const CREATE_FIELDS = [
  "instruction",
  "scheduleKind",
  "scheduleExpr",
  "timezone",
  "originSessionId",
  "productId",
  "deviceId",
  "namespace",
  "misfirePolicy",
  "executionPolicy",
] as const;

const UPDATE_FIELDS = [
  "instruction",
  "scheduleKind",
  "scheduleExpr",
  "timezone",
  "status",
] as const;

const POLICY_FIELDS = ["toolNames", "skillNames", "principalId"] as const;

const HEARTBEAT_MS = 15_000;

export interface TimersApiOptions {
  /**
   * 定时任务门面。不传 → 全部路由 501（"能力未接线"而不是"没有任务"）。
   * 网关接线：`createTimerRoutes({ manager, logger })`。
   */
  manager?: TimerManager;
  logger?: Logger;
}

/** 领域错误 → HTTP 状态码。没列出的按 400 处理（绝不当 500 吞掉）。 */
function toApiError(error: unknown): unknown {
  if (error instanceof ApiError) return error;
  if (error instanceof TimerError) {
    if (error.code === "TIMER_NOT_FOUND" || error.code === "TIMER_ALREADY_DELETED") {
      return notFound(error.code, error.message);
    }
    if (error.code === "TIMER_LIMIT_REACHED" || error.code === "TIMER_STATUS_TRANSITION_INVALID") {
      return new ApiError(409, error.code, error.message);
    }
    return badRequest(error.code, error.message);
  }
  if (error instanceof TimerServiceError) {
    if (error.code === "TIMER_NOT_FOUND" || error.code === "RUN_NOT_FOUND") {
      return notFound(error.code, error.message);
    }
    return badRequest(error.code, error.message);
  }
  return error;
}

function readExecutionPolicyField(
  body: Record<string, unknown>,
): Partial<TimerExecutionPolicy> | undefined {
  const raw = body.executionPolicy;
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw badRequest(API_CODES.VALIDATION_FAILED, 'field "executionPolicy" must be a JSON object', {
      field: "executionPolicy",
    });
  }
  assertKnownFields(raw, POLICY_FIELDS);
  const policy: Partial<TimerExecutionPolicy> = {
    // 空数组 = 严格"零工具"（fail-closed），不是"不限制"
    toolNames:
      optionalStringArrayField(raw, "toolNames", { maxItems: 200, maxItemLength: 128 }) ?? [],
  };
  const skillNames = optionalStringArrayField(raw, "skillNames", {
    maxItems: 100,
    maxItemLength: 64,
  });
  if (skillNames !== undefined) policy.skillNames = skillNames;
  const principalId = optionalStringField(raw, "principalId", { maxLength: 128 });
  if (principalId !== undefined) policy.principalId = principalId;
  return policy;
}

function readMisfirePolicyField(body: Record<string, unknown>): MisfirePolicy | undefined {
  const raw = body.misfirePolicy;
  if (raw === undefined) return undefined;
  // 让领域错误原样冒泡：toApiError 会映射成 400 + MISFIRE_POLICY_INVALID
  return assertMisfirePolicy(raw);
}

function toCreateRequest(body: Record<string, unknown>): CreateTimerRequest {
  assertKnownFields(body, CREATE_FIELDS);
  const request: CreateTimerRequest = {
    instruction: requireStringField(body, "instruction", { maxLength: 8_000, trim: false }),
    scheduleKind: body.scheduleKind,
    scheduleExpr: body.scheduleExpr,
  };
  const timezone = optionalStringField(body, "timezone", { maxLength: 64 });
  if (timezone !== undefined) request.timezone = timezone;
  const originSessionId = optionalStringField(body, "originSessionId", { maxLength: 128 });
  if (originSessionId !== undefined) request.originSessionId = originSessionId;
  const productId = optionalStringField(body, "productId", { maxLength: 128 });
  if (productId !== undefined) request.productId = productId;
  const deviceId = optionalStringField(body, "deviceId", { maxLength: 128 });
  if (deviceId !== undefined) request.deviceId = deviceId;
  const namespace = optionalStringField(body, "namespace", { maxLength: 128 });
  if (namespace !== undefined) request.namespace = namespace;
  const mishirePolicy = readMisfirePolicyField(body);
  if (mishirePolicy !== undefined) request.misfirePolicy = mishirePolicy;
  const executionPolicy = readExecutionPolicyField(body);
  if (executionPolicy !== undefined) request.executionPolicy = executionPolicy;
  return request;
}

function toUpdateRequest(body: Record<string, unknown>): UpdateTimerRequest {
  assertKnownFields(body, UPDATE_FIELDS);
  assertHasUpdates(body, UPDATE_FIELDS);
  const request: UpdateTimerRequest = {};
  const instruction = optionalStringField(body, "instruction", { maxLength: 8_000, trim: false });
  if (instruction !== undefined) request.instruction = instruction;
  const scheduleKind = optionalEnumField(body, "scheduleKind", [
    "cron",
    "interval",
    "once",
  ] as const);
  if (scheduleKind !== undefined) request.scheduleKind = scheduleKind;
  const scheduleExpr = optionalStringField(body, "scheduleExpr", { maxLength: 200 });
  if (scheduleExpr !== undefined) request.scheduleExpr = scheduleExpr;
  const timezone = optionalStringField(body, "timezone", { maxLength: 64 });
  if (timezone !== undefined) request.timezone = timezone;
  const status = optionalEnumField(body, "status", ["active", "paused"] as const);
  if (status !== undefined) request.status = status;
  return request;
}

export function createTimerRoutes(options: TimersApiOptions = {}): Route[] {
  const log = options.logger ?? createLogger("Timers");
  const manager = options.manager;

  const unavailable = () =>
    errorResponse(
      501,
      API_CODES.TIMERS_NOT_IMPLEMENTED,
      "timer REST API is unavailable: the gateway did not wire a TimerManager into createTimerRoutes()",
    );

  const wrap = (handler: RouteHandler): RouteHandler =>
    withErrorHandling(async (req, params) => {
      try {
        return await handler(req, params);
      } catch (error) {
        throw toApiError(error);
      }
    }, log);

  const requireManager = (): TimerManager => {
    if (!manager) {
      throw new ApiError(
        501,
        API_CODES.TIMERS_NOT_IMPLEMENTED,
        "timer REST API is unavailable: the gateway did not wire a TimerManager into createTimerRoutes()",
      );
    }
    return manager;
  };

  if (!manager) {
    const handler = async () => unavailable();
    return [
      byMethod("/timers", { GET: handler, POST: handler }),
      byMethod("/timers/:timerId", { GET: handler, PATCH: handler, DELETE: handler }),
      byMethod("/timers/:timerId/runs", { GET: handler }),
      byMethod("/timers/events", { GET: handler }),
    ];
  }

  return [
    // ------------------------------------------------------------ 列表 / 创建
    byMethod("/timers", {
      GET: wrap(async (req) => {
        const timers = requireManager();
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 500 });
        const status = readEnumQuery(url, "status", TIMER_STATUS_FILTERS);
        const originSessionId = readStringQuery(url, "originSessionId", 128);
        const result = timers.list({ status, limit, originSessionId });
        return pageResponse(result.items, result.total);
      }),

      POST: wrap(async (req) => {
        const timers = requireManager();
        const request = toCreateRequest(await readJsonBody(req));
        const view = timers.create(request);
        return jsonResponse(view, {
          status: 201,
          headers: { location: `/api/timers/${view.timerId}` },
        });
      }),
    }),

    // ------------------------------------------------------------ 详情 / 修改 / 删除
    byMethod("/timers/:timerId", {
      GET: wrap(async (_req, params) => {
        const timers = requireManager();
        const timerId = readPathParam(params, "timerId");
        return jsonResponse(timers.get(timerId));
      }),

      PATCH: wrap(async (req, params) => {
        const timers = requireManager();
        const timerId = readPathParam(params, "timerId");
        const request = toUpdateRequest(await readJsonBody(req));
        return jsonResponse(timers.update(timerId, request));
      }),

      DELETE: wrap(async (_req, params) => {
        const timers = requireManager();
        const timerId = readPathParam(params, "timerId");
        const view = timers.cancel(timerId);
        return jsonResponse({ timerId: view.timerId, deleted: true, status: view.status });
      }),
    }),

    // ------------------------------------------------------------ 执行记录
    byMethod("/timers/:timerId/runs", {
      GET: wrap(async (req, params) => {
        const timers = requireManager();
        const timerId = readPathParam(params, "timerId");
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 500 });
        const result = timers.listRuns(timerId, limit);
        return pageResponse(result.items, result.total);
      }),
    }),

    // ------------------------------------------------------------ SSE
    byMethod("/timers/events", {
      GET: wrap(async (req) => {
        const timers = requireManager();
        const url = new URL(req.url);
        const timerId = readStringQuery(url, "timerId", 128);
        return createTimerEventStream(timers, { timerId, signal: req.signal, log });
      }),
    }),
  ];
}

interface TimerEventStreamOptions {
  timerId?: string;
  signal?: AbortSignal;
  log: Logger;
}

function createTimerEventStream(manager: TimerManager, options: TimerEventStreamOptions): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = undefined;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        try {
          controller.close();
        } catch {
          // 已经关闭（客户端断开）：忽略
        }
      };

      const send = (chunk: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      send(`retry: 3000\n\n: connected to /api/timers/events\n\n`);

      unsubscribe = manager.events.subscribe((event) => {
        if (options.timerId !== undefined && event.timerId !== options.timerId) return;
        send(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });

      heartbeat = setInterval(() => send(`: ping\n\n`), HEARTBEAT_MS);
      // 心跳不能让进程无法退出（Bun 的 Timeout 支持 unref）
      (heartbeat as unknown as { unref?: () => void }).unref?.();

      if (options.signal) {
        if (options.signal.aborted) {
          cleanup();
          return;
        }
        options.signal.addEventListener("abort", cleanup, { once: true });
      }
      options.log.info("timer event stream opened", {
        timerId: options.timerId ?? "all",
        subscribers: manager.events.subscriberCount(),
      });
    },
    cancel() {
      closed = true;
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
      options.log.info("timer event stream closed", {
        subscribers: manager.events.subscriberCount(),
      });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
