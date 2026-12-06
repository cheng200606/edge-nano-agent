/**
 * 设备事件 SSE（指南第 10 章「设备事件实时推送」的后端）。
 *
 *   GET /api/device-events/stream?productId=...&deviceId=...&since=...&limit=...
 *
 * 语义：
 *   - `since` 省略时，起点是**连接瞬间**该过滤范围内的最大事件 id（只推新事件）；
 *   - 显式 `since=0` 从最早的事件开始补发（控制台刷新后补历史用）；
 *   - 每 500ms 轮询一次 `device_events`，每 15s 发一次注释心跳；
 *   - `req.signal` abort 或读端 cancel 时立刻 clearInterval，停止读库。
 *
 * 为什么轮询而不是事件总线：`device_events` 是 MQTT ingress 落库后的唯一事实来源，
 * 轮询天然覆盖「事件在进程外产生」的情况，也不侵入 MQTT 入口。
 */
import type { DeviceEventRow, DeviceService } from "@device-agent/persistence/device-service";

import type { Logger } from "../utils/logger";
import type { ApiDeps } from "./api-context";
import { DEVICE_ID_PATTERN } from "./devices-api";
import { API_CODES, badRequest, notFound, withErrorHandling } from "./errors";
import { PRODUCT_ID_PATTERN } from "./products-api";
import { requireProduct, toEventView } from "./resource-lookup";
import { byMethod, type Route } from "./route-table";
import { readLimitQuery, readNonNegativeIntQuery, readStringQuery } from "./validation";

/** 轮询间隔：500ms 足够控制台“实时”，也不会把 SQLite 打满。 */
const POLL_INTERVAL_MS = 500;
/** 注释心跳：代理/浏览器在 15s 内收不到字节会断开空闲连接。 */
const HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

export function createDeviceEventRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("device-events");
  const { service } = deps;

  return [
    byMethod("/device-events/stream", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const productId = readProductIdQuery(url);
        const deviceId = readDeviceIdQuery(url);
        const since = readNonNegativeIntQuery(url, "since");
        const limit = readLimitQuery(url, { fallback: DEFAULT_LIMIT, max: MAX_LIMIT });

        requireProduct(service, productId);
        // 契约：设备不在该产品下是 404（不是 requireDevice 的 403 跨产品语义）。
        if (deviceId !== undefined && !service.getDeviceInProduct(productId, deviceId)) {
          throw notFound(API_CODES.DEVICE_NOT_FOUND, `device not found: ${deviceId}`, {
            productId,
            deviceId,
          });
        }

        const cursor = since ?? service.getMaxDeviceEventId(productId, deviceId);
        return createDeviceEventStream(service, {
          productId,
          ...(deviceId !== undefined ? { deviceId } : {}),
          cursor,
          limit,
          signal: req.signal,
          log,
        });
      }, log),
    }),
  ];
}

function readProductIdQuery(url: URL): string {
  const productId = readStringQuery(url, "productId", 64);
  if (productId === undefined) {
    throw badRequest(API_CODES.INVALID_QUERY_PARAM, 'query parameter "productId" is required', {
      field: "productId",
    });
  }
  if (!PRODUCT_ID_PATTERN.test(productId)) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      'query parameter "productId" has an invalid format',
      { field: "productId", pattern: "^[A-Za-z0-9_-]{1,64}$" },
    );
  }
  return productId;
}

function readDeviceIdQuery(url: URL): string | undefined {
  const deviceId = readStringQuery(url, "deviceId", 128);
  if (deviceId !== undefined && !DEVICE_ID_PATTERN.test(deviceId)) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      'query parameter "deviceId" has an invalid format',
      { field: "deviceId", pattern: "^[A-Za-z0-9_.:-]{1,128}$" },
    );
  }
  return deviceId;
}

interface DeviceEventStreamOptions {
  productId: string;
  deviceId?: string;
  /** 只推送 id > cursor 的事件；初始值来自 `since` 或连接时的最大事件 id */
  cursor: number;
  limit: number;
  signal: AbortSignal;
  log: Logger;
}

function createDeviceEventStream(
  service: DeviceService,
  options: DeviceEventStreamOptions,
): Response {
  const encoder = new TextEncoder();
  let cursor = options.cursor;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  function stop(closeStream: boolean): void {
    if (closed) return;
    closed = true;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    options.signal.removeEventListener("abort", onAbort);
    if (closeStream) {
      try {
        controller?.close();
      } catch {
        // 读端已经取消：忽略
      }
    }
  }

  function onAbort(): void {
    stop(true);
    options.log.info("device event stream aborted", {
      productId: options.productId,
      deviceId: options.deviceId ?? "all",
    });
  }

  function send(chunk: string): void {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(chunk));
    } catch {
      // 读端已断开：enqueue 会抛，收尾后不再读库
      stop(true);
    }
  }

  function poll(): void {
    if (closed) return;
    let rows: DeviceEventRow[];
    try {
      rows = service.listDeviceEventsAfter(
        options.productId,
        options.deviceId,
        cursor,
        options.limit,
      );
    } catch (error) {
      options.log.error("device event stream poll failed", {
        productId: options.productId,
        error: error instanceof Error ? error.message : String(error),
      });
      // 数据库不可用时结束流，而不是静默空转：前端重连后从 ready 的 cursor 续传。
      stop(true);
      return;
    }
    for (const row of rows) {
      cursor = row.id;
      send(`event: device_event\ndata: ${JSON.stringify(toEventView(row))}\n\n`);
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      if (options.signal.aborted) {
        stop(true);
        return;
      }
      // 首帧必须让客户端拿到起始游标，否则重连时无法判断从哪里续传。
      send(`event: ready\ndata: ${JSON.stringify({ cursor })}\n\n`);
      pollTimer = setInterval(poll, POLL_INTERVAL_MS);
      unrefTimer(pollTimer);
      heartbeatTimer = setInterval(() => send(`: ping\n\n`), HEARTBEAT_INTERVAL_MS);
      unrefTimer(heartbeatTimer);
      options.signal.addEventListener("abort", onAbort, { once: true });
      options.log.info("device event stream opened", {
        productId: options.productId,
        deviceId: options.deviceId ?? "all",
        cursor,
        limit: options.limit,
      });
    },
    cancel() {
      const wasOpen = !closed;
      stop(false);
      if (wasOpen) {
        options.log.info("device event stream closed", {
          productId: options.productId,
          deviceId: options.deviceId ?? "all",
        });
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

/** 定时器不该阻止进程退出（Bun / Node 的 Timeout 都有 unref）。 */
function unrefTimer(timer: ReturnType<typeof setInterval>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}
