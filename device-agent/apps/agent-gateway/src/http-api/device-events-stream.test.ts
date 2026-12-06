/**
 * 设备事件 SSE 测试：真 SQLite + 真路由表，直接拿 Response 的 reader 读帧。
 *
 * 覆盖契约：ready 首帧游标、since 补发、deviceId 过滤、abort/cancel 停机、
 * 400 / 404 / 405 分支。所有读帧都带超时，测试不会因为少一帧而挂住。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { ErrorBody } from "./test-support";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";

const STREAM_PATH = "/api/device-events/stream";

let fx: ApiFixture;

beforeAll(() => {
  fx = createApiFixture();
  const seeds = [
    ["p-stream", ["dev-a", "dev-b"]],
    ["p-other", ["dev-other"]],
    ["p-replay", ["dev-replay"]],
    ["p-filter", ["dev-filter-a", "dev-filter-b"]],
    ["p-abort", ["dev-abort"]],
    ["p-cancel", ["dev-cancel"]],
  ] as const;
  for (const [productId, deviceIds] of seeds) {
    fx.service.upsertProduct({ id: productId, name: productId });
    for (const deviceId of deviceIds) fx.service.registerDevice(deviceId, productId);
  }
});

afterAll(() => {
  fx.dispose();
});

function logEvent(
  productId: string,
  deviceId: string,
  summary: string,
  type = "telemetry",
): number {
  return fx.service.logEvent({
    productId,
    deviceId,
    type,
    summary,
    detail: { summary },
    source: "test",
    occurredAt: Date.now(),
  });
}

async function openStream(query: string, signal?: AbortSignal): Promise<Response> {
  const request = new Request(
    `http://127.0.0.1:3000${STREAM_PATH}${query}`,
    signal ? { signal } : {},
  );
  const response = await fx.router.handle(request);
  if (!response) throw new Error("device event stream route is not registered");
  return response;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

interface SseFrameReader {
  next(timeoutMs?: number): Promise<string>;
  close(): Promise<void>;
}

/** 把字节流切成 SSE 帧（`\n\n` 分隔），每帧带超时。 */
function createFrameReader(response: Response): SseFrameReader {
  const body = response.body;
  if (!body) throw new Error("SSE response has no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;

  return {
    async next(timeoutMs = 4000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          return frame;
        }
        if (ended) throw new Error("SSE stream ended before the next frame");
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timed out waiting for an SSE frame");
        const result = await withTimeout(reader.read(), remaining, "SSE read");
        if (result.done) {
          ended = true;
          continue;
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    async close() {
      try {
        await reader.cancel();
      } catch {
        // 流已关闭：忽略
      }
    },
  };
}

function parseFrame(frame: string): { event?: string; data?: string } {
  const parsed: { event?: string; data?: string } = {};
  for (const line of frame.split("\n")) {
    if (line.startsWith("event: ")) parsed.event = line.slice("event: ".length).trim();
    else if (line.startsWith("data: ")) parsed.data = line.slice("data: ".length);
  }
  return parsed;
}

function parseData(frame: { data?: string }): Record<string, unknown> {
  return JSON.parse(frame.data ?? "{}") as Record<string, unknown>;
}

describe("GET /api/device-events/stream", () => {
  test("默认只推新事件：ready 游标 = 连接时该产品最大事件 id", async () => {
    const oldA = logEvent("p-stream", "dev-a", "old-a");
    logEvent("p-other", "dev-other", "other-product");
    const oldB = logEvent("p-stream", "dev-b", "old-b");
    expect(oldB).toBeGreaterThan(oldA);

    const reader = createFrameReader(await openStream("?productId=p-stream"));
    const ready = parseFrame(await reader.next());
    expect(ready.event).toBe("ready");
    // 游标必须是本产品范围内最大 id，不能被 p-other 的事件推进
    expect(JSON.parse(ready.data ?? "{}")).toEqual({ cursor: oldB });

    const fresh = logEvent("p-stream", "dev-a", "fresh");
    const eventFrame = parseFrame(await reader.next());
    expect(eventFrame.event).toBe("device_event");
    const payload = parseData(eventFrame);
    expect(payload.id).toBe(fresh);
    expect(payload.productId).toBe("p-stream");
    expect(payload.deviceId).toBe("dev-a");
    expect(payload.summary).toBe("fresh");
    // 与 /api/products/:id/devices/:deviceId/events 的行形状保持一致
    for (const field of ["namespace", "type", "detail", "source", "occurredAt", "createdAt"]) {
      expect(payload).toHaveProperty(field);
    }
    await reader.close();
  });

  test("since=0 从最早事件开始按 id 升序补发", async () => {
    const first = logEvent("p-replay", "dev-replay", "first");
    const second = logEvent("p-replay", "dev-replay", "second");

    const reader = createFrameReader(await openStream("?productId=p-replay&since=0"));
    expect(JSON.parse(parseFrame(await reader.next()).data ?? "{}")).toEqual({ cursor: 0 });

    const frame1 = parseFrame(await reader.next());
    const frame2 = parseFrame(await reader.next());
    expect(frame1.event).toBe("device_event");
    expect(frame2.event).toBe("device_event");
    expect(parseData(frame1).id).toBe(first);
    expect(parseData(frame2).id).toBe(second);
    await reader.close();
  });

  test("deviceId 过滤：只推该设备的事件", async () => {
    const reader = createFrameReader(
      await openStream("?productId=p-filter&deviceId=dev-filter-a&since=0"),
    );
    expect(JSON.parse(parseFrame(await reader.next()).data ?? "{}")).toEqual({ cursor: 0 });

    // 先产生「不该推送」的行：如果过滤失效，它会在第一帧先到达
    const other = logEvent("p-filter", "dev-filter-b", "other-device");
    const target = logEvent("p-filter", "dev-filter-a", "target-device");
    const frame = parseFrame(await reader.next());
    expect(frame.event).toBe("device_event");
    expect(parseData(frame).id).toBe(target);
    expect(parseData(frame).id).not.toBe(other);
    await reader.close();
  });

  test("abort 后立即停流，不再推送新事件", async () => {
    const controller = new AbortController();
    const reader = createFrameReader(
      await openStream("?productId=p-abort&since=0", controller.signal),
    );
    expect(parseFrame(await reader.next()).event).toBe("ready");

    controller.abort();
    const late = logEvent("p-abort", "dev-abort", "after-abort");
    const frames: string[] = [];
    try {
      // 轮询间隔 500ms；800ms 内出现任何帧都说明 abort 没停掉轮询
      for (let i = 0; i < 3; i += 1) frames.push(await reader.next(800));
    } catch {
      // 期望：abort 已关闭流，读不到下一帧
    }
    expect(frames.join("\n")).not.toContain(`"id":${late}`);
    await reader.close();
  });

  test("reader.cancel 后不再读库（轮询定时器已清理）", async () => {
    const original = fx.service.listDeviceEventsAfter.bind(fx.service);
    let calls = 0;
    fx.service.listDeviceEventsAfter = (productId, deviceId, afterId, limit) => {
      calls += 1;
      return original(productId, deviceId, afterId, limit);
    };
    try {
      const reader = createFrameReader(await openStream("?productId=p-cancel&since=0"));
      expect(parseFrame(await reader.next()).event).toBe("ready");
      await reader.close();

      const afterCancel = calls;
      logEvent("p-cancel", "dev-cancel", "after-cancel");
      await Bun.sleep(700);
      expect(calls).toBe(afterCancel);
    } finally {
      fx.service.listDeviceEventsAfter = original;
    }
  });
});

describe("参数校验与错误分支", () => {
  test("缺 / 非法 productId、非法 deviceId → 400 INVALID_QUERY_PARAM", async () => {
    const missing = await callApi<ErrorBody>(fx.router, "GET", STREAM_PATH);
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe("INVALID_QUERY_PARAM");
    expect(missing.json.details?.field).toBe("productId");

    const invalidProduct = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=bad/id`,
    );
    expect(invalidProduct.status).toBe(400);
    expect(invalidProduct.json.code).toBe("INVALID_QUERY_PARAM");
    expect(invalidProduct.json.details?.field).toBe("productId");

    const invalidDevice = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&deviceId=bad/id`,
    );
    expect(invalidDevice.status).toBe(400);
    expect(invalidDevice.json.code).toBe("INVALID_QUERY_PARAM");
    expect(invalidDevice.json.details?.field).toBe("deviceId");
  });

  test("产品不存在 → 404 PRODUCT_NOT_FOUND", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=ghost`,
    );
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });

  test("设备不在该产品（含存在于别的产品）→ 404 DEVICE_NOT_FOUND", async () => {
    const unknownDevice = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&deviceId=dev-ghost`,
    );
    expect(unknownDevice.status).toBe(404);
    expect(unknownDevice.json.code).toBe("DEVICE_NOT_FOUND");

    // 契约要求跨产品设备也按 404（requireDevice 的 403 语义不适用于 SSE 订阅）
    const foreignDevice = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&deviceId=dev-other`,
    );
    expect(foreignDevice.status).toBe(404);
    expect(foreignDevice.json.code).toBe("DEVICE_NOT_FOUND");
  });

  test("since / limit 非法 → 400 INVALID_QUERY_PARAM", async () => {
    const negativeSince = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&since=-1`,
    );
    expect(negativeSince.status).toBe(400);
    expect(negativeSince.json.code).toBe("INVALID_QUERY_PARAM");

    const textSince = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&since=abc`,
    );
    expect(textSince.status).toBe(400);
    expect(textSince.json.code).toBe("INVALID_QUERY_PARAM");

    const tooLarge = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `${STREAM_PATH}?productId=p-stream&limit=501`,
    );
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.json.code).toBe("INVALID_QUERY_PARAM");
    expect(tooLarge.json.details?.field).toBe("limit");
  });

  test("只允许 GET：POST → 405 + Allow: GET", async () => {
    const { status, headers, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      `${STREAM_PATH}?productId=p-stream`,
    );
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET");
    expect(json.code).toBe("METHOD_NOT_ALLOWED");
  });

  test("SSE 响应头符合契约", async () => {
    const response = await openStream("?productId=p-stream");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("connection")).toBe("keep-alive");
    const reader = createFrameReader(response);
    await reader.close();
  });
});
