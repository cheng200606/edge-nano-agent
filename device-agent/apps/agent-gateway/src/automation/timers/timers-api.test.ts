/**
 * 定时 REST 验收（指南 9.5 路由表）。
 *
 * 直接构造只含定时路由的 Router（不依赖 `routes.ts` 的接线状态），
 * 这样"路由签名 + 领域错误映射 + SSE"能独立验证。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRouter, prefixHttpRoutes, type Router } from "../../http-api/route-table";
import { createTimerRoutes } from "../../http-api/timers-api";
import { createLogger } from "../../utils/logger";
import type { TimerFixture } from "./timer-test-support";
import { createTimerFixture } from "./timer-test-support";

let fx: TimerFixture;
let router: Router;

const logger = createLogger("TestTimersApi");

interface CallResult<T> {
  status: number;
  headers: Headers;
  json: T;
  text: string;
}

async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<CallResult<T>> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await router.handle(new Request(`http://127.0.0.1:3000${path}`, init));
  const text = await response.text();
  let json: T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    json = undefined as T;
  }
  return { status: response.status, headers: response.headers, json, text };
}

beforeEach(() => {
  fx = createTimerFixture();
  router = createRouter(
    prefixHttpRoutes("/api", createTimerRoutes({ manager: fx.manager, logger })),
  );
});

afterEach(() => {
  fx.dispose();
});

describe("未接线时：501 而不是假数据", () => {
  test("没有 TimerManager 的路由全部 501 + TIMERS_NOT_IMPLEMENTED", async () => {
    const bare = createRouter(prefixHttpRoutes("/api", createTimerRoutes()));
    for (const [method, path] of [
      ["GET", "/api/timers"],
      ["POST", "/api/timers"],
      ["GET", "/api/timers/t1"],
      ["PATCH", "/api/timers/t1"],
      ["DELETE", "/api/timers/t1"],
      ["GET", "/api/timers/t1/runs"],
      ["GET", "/api/timers/events"],
    ] as const) {
      const response = await bare.handle(new Request(`http://127.0.0.1:3000${path}`, { method }));
      expect(response.status).toBe(501);
      const body = (await response.json()) as { code?: string };
      expect(body.code).toBe("TIMERS_NOT_IMPLEMENTED");
    }
  });
});

describe("POST /api/timers", () => {
  test("创建成功：201 + Location + 计算好的 nextRunAt", async () => {
    const result = await call<Record<string, unknown>>("POST", "/api/timers", {
      instruction: "每天早上汇总设备",
      scheduleKind: "cron",
      scheduleExpr: "0 8 * * *",
      originSessionId: "s1",
      productId: "p1",
    });
    expect(result.status).toBe(201);
    const timerId = String(result.json.timerId);
    expect(timerId.startsWith("tmr-")).toBe(true);
    expect(result.headers.get("location")).toBe(`/api/timers/${timerId}`);
    expect(result.json.status).toBe("active");
    expect(result.json.timezone).toBe("Asia/Shanghai");
    expect(result.json.nextRunAt).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
  });

  test("非法表达式 → 400 + 具体 code（创建时就失败）", async () => {
    const result = await call<{ code?: string }>("POST", "/api/timers", {
      instruction: "bad",
      scheduleKind: "cron",
      scheduleExpr: "0 25 * * *",
    });
    expect(result.status).toBe(400);
    expect(result.json.code).toBe("CRON_VALUE_OUT_OF_RANGE");
  });

  test("缺 instruction / 未知字段 / 坏 JSON → 400 VALIDATION_FAILED 或 INVALID_JSON", async () => {
    const missing = await call<{ code?: string }>("POST", "/api/timers", {
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe("VALIDATION_FAILED");

    const unknown = await call<{ code?: string }>("POST", "/api/timers", {
      instruction: "x",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      nope: 1,
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json.code).toBe("VALIDATION_FAILED");

    const broken = await call<{ code?: string }>("POST", "/api/timers", "{not json");
    expect(broken.status).toBe(400);
    expect(broken.json.code).toBe("INVALID_JSON");
  });

  test("非法 misfirePolicy → 400 MISFIRE_POLICY_INVALID", async () => {
    const result = await call<{ code?: string }>("POST", "/api/timers", {
      instruction: "x",
      scheduleKind: "interval",
      scheduleExpr: "60s",
      misfirePolicy: "sometimes",
    });
    expect(result.status).toBe(400);
    expect(result.json.code).toBe("MISFIRE_POLICY_INVALID");
  });
});

describe("列表 / 详情 / 修改 / 删除 / runs", () => {
  test("完整生命周期：创建 → 列表 → 详情 → 暂停 → 恢复 → 删除 → runs 仍可查", async () => {
    const created = await call<{ timerId: string }>("POST", "/api/timers", {
      instruction: "lifecycle",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const timerId = created.json.timerId;

    const list = await call<{ count: number; total: number; items: Array<{ timerId: string }> }>(
      "GET",
      "/api/timers?status=active&limit=10",
    );
    expect(list.status).toBe(200);
    expect(list.json.total).toBe(1);
    expect(list.json.items[0].timerId).toBe(timerId);

    const detail = await call<{ timerId: string }>("GET", `/api/timers/${timerId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.timerId).toBe(timerId);

    const paused = await call<{ status: string }>("PATCH", `/api/timers/${timerId}`, {
      status: "paused",
    });
    expect(paused.status).toBe(200);
    expect(paused.json.status).toBe("paused");

    const resumed = await call<{ status: string }>("PATCH", `/api/timers/${timerId}`, {
      status: "active",
    });
    expect(resumed.json.status).toBe("active");

    const runs = await call<{ count: number; total: number; items: unknown[] }>(
      "GET",
      `/api/timers/${timerId}/runs?limit=5`,
    );
    expect(runs.status).toBe(200);
    expect(runs.json.count).toBe(0);
    expect(runs.json.total).toBe(0);

    const deleted = await call<{ deleted: boolean; status: string }>(
      "DELETE",
      `/api/timers/${timerId}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.json.deleted).toBe(true);
    expect(deleted.json.status).toBe("deleted");

    const afterDelete = await call<{ code?: string }>("GET", `/api/timers/${timerId}`);
    expect(afterDelete.status).toBe(404);
    expect(afterDelete.json.code).toBe("TIMER_ALREADY_DELETED");

    // runs 在删除后仍可查（审计要求）
    const runsAfterDelete = await call<{ total: number }>("GET", `/api/timers/${timerId}/runs`);
    expect(runsAfterDelete.status).toBe(200);
    expect(runsAfterDelete.json.total).toBe(0);
  });

  test("未知任务 → 404 TIMER_NOT_FOUND；坏路径参数 → 400", async () => {
    const missing = await call<{ code?: string }>("GET", "/api/timers/tmr-nope");
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("TIMER_NOT_FOUND");

    const badParam = await call<{ code?: string }>("GET", "/api/timers/%2E%2E%2Fetc");
    expect(badParam.status).toBe(400);
    expect(badParam.json.code).toBe("INVALID_PATH_PARAM");
  });

  test("PATCH 空 body → 400 NO_FIELDS_TO_UPDATE；改回 completed → 400", async () => {
    const created = await call<{ timerId: string }>("POST", "/api/timers", {
      instruction: "patch guard",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const empty = await call<{ code?: string }>("PATCH", `/api/timers/${created.json.timerId}`, {});
    expect(empty.status).toBe(400);
    expect(empty.json.code).toBe("NO_FIELDS_TO_UPDATE");

    const illegal = await call<{ code?: string }>("PATCH", `/api/timers/${created.json.timerId}`, {
      status: "completed",
    });
    expect(illegal.status).toBe(400);
    expect(illegal.json.code).toBe("VALIDATION_FAILED");
  });

  test("DELETE /api/timers → 405 + Allow: GET, POST", async () => {
    const response = await call("DELETE", "/api/timers");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST");
  });
});

describe("GET /api/timers/events（SSE）", () => {
  test("先收首帧，再收到创建事件；断连后取消订阅", async () => {
    const controller = new AbortController();
    const response = await router.handle(
      new Request("http://127.0.0.1:3000/api/timers/events", { signal: controller.signal }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(fx.events.subscriberCount()).toBe(1);

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(": connected to /api/timers/events");

    fx.manager.create({
      instruction: "sse task",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });

    const second = await reader.read();
    const frame = decoder.decode(second.value);
    expect(frame).toContain("event: timer.created");
    expect(frame).toContain("sse task");

    controller.abort();
    await reader.cancel();
    expect(fx.events.subscriberCount()).toBe(0);
  });

  test("?timerId= 过滤：只推该任务的事件", async () => {
    const target = fx.manager.create({
      instruction: "target",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const controller = new AbortController();
    const response = await router.handle(
      new Request(`http://127.0.0.1:3000/api/timers/events?timerId=${target.timerId}`, {
        signal: controller.signal,
      }),
    );
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    await reader.read(); // 首帧

    fx.manager.create({ instruction: "other task", scheduleKind: "interval", scheduleExpr: "60s" });
    fx.manager.update(target.timerId, { instruction: "target updated" });

    const frame = decoder.decode((await reader.read()).value);
    expect(frame).toContain(`"timerId":"${target.timerId}"`);
    expect(frame).toContain("target updated");

    controller.abort();
    await reader.cancel();
  });
});
