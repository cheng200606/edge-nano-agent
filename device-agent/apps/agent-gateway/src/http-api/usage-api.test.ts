/**
 * `GET /api/usage/summary` 与 LU-13 记账链路的协议层验收。
 *
 * 覆盖：
 *   1. 查询接口的时间窗过滤、按模型/按天聚合形状
 *   2. `from > to` / 非法时间 → 400 且带英文 code
 *   3. 计量未接线 → 501（不是全 0 假数据）
 *   4. 一次真实 `/api/chat` 回合后，账本里确实多了 1 条且 token > 0
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createMockStreamFn } from "../agent/model-mock";
import { TurnService } from "../agent/turn";
import { configureLogging, createLogger } from "../utils/logger";
import { createChatHandler } from "./chat";
import { createApiRouter } from "./routes";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";
import { USAGE_ERRORS } from "./usage-api";

const T0 = 1_700_000_000_000;

let fixture: ApiFixture;

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  fixture = createApiFixture();
  const usage = fixture.deps.usage;
  if (!usage) throw new Error("fixture should wire usage metering");
  usage.record({
    sessionId: "s1",
    provider: "mock",
    model: "mock-stream",
    status: "completed",
    promptTokens: 120,
    completionTokens: 80,
    totalTokens: 200,
    at: T0,
  });
  usage.record({
    sessionId: "s2",
    provider: "openai",
    model: "gpt-4o-mini",
    status: "failed",
    promptTokens: 30,
    completionTokens: 10,
    totalTokens: 40,
    at: T0 + 86_400_000,
  });
});

afterAll(() => {
  fixture.dispose();
});

describe("usage api", () => {
  test("全量聚合：totals / byModel / byDay / credits 形状完整", async () => {
    const res = await callApi<{
      totals: { turns: number; totalTokens: number };
      byModel: Array<{ provider: string; model: string; totalTokens: number }>;
      byDay: Array<{ day: string }>;
      credits: { enabled: boolean };
      currency: string;
    }>(fixture.router, "GET", "/api/usage/summary");

    expect(res.status).toBe(200);
    expect(res.json.totals.turns).toBe(2);
    expect(res.json.totals.totalTokens).toBe(240);
    expect(res.json.byModel).toHaveLength(2);
    expect(res.json.byModel[0]?.model).toBe("mock-stream");
    expect(res.json.byDay.length).toBeGreaterThanOrEqual(1);
    expect(res.json.currency).toBe("CNY");
    expect(typeof res.json.credits.enabled).toBe("boolean");
  });

  test("from/to 支持 ISO 8601 与 epoch 毫秒，且是闭区间", async () => {
    const iso = await callApi<{ totals: { totalTokens: number } }>(
      fixture.router,
      "GET",
      `/api/usage/summary?from=2023-11-14T22:13:20.000Z&to=2023-11-14T22:13:20.000Z`,
    );
    expect(iso.status).toBe(200);
    expect(iso.json.totals.totalTokens).toBe(200);

    const epoch = await callApi<{ totals: { totalTokens: number } }>(
      fixture.router,
      "GET",
      `/api/usage/summary?from=${T0}&to=${T0 + 86_400_000}`,
    );
    expect(epoch.status).toBe(200);
    expect(epoch.json.totals.totalTokens).toBe(240);
  });

  test("from > to 是 400 USAGE_RANGE_INVALID，不是空结果", async () => {
    const res = await callApi<{ code: string }>(
      fixture.router,
      "GET",
      `/api/usage/summary?from=${T0 + 1000}&to=${T0}`,
    );
    expect(res.status).toBe(400);
    expect(res.json.code).toBe(USAGE_ERRORS.RANGE_INVALID);
  });

  test("非法时间参数是 400 USAGE_INVALID_QUERY", async () => {
    const res = await callApi<{ code: string }>(
      fixture.router,
      "GET",
      "/api/usage/summary?from=not-a-date",
    );
    expect(res.status).toBe(400);
    expect(res.json.code).toBe(USAGE_ERRORS.INVALID_QUERY);
  });

  test("空串 from/to 按不传处理", async () => {
    const res = await callApi<{ totals: { turns: number } }>(
      fixture.router,
      "GET",
      "/api/usage/summary?from=&to=",
    );
    expect(res.status).toBe(200);
    expect(res.json.totals.turns).toBe(2);
  });

  test("指南 00 章验收命令用的别名 /api/monitoring/ai-usage 与主接口同源", async () => {
    const primary = await callApi<{ totals: { totalTokens: number } }>(
      fixture.router,
      "GET",
      "/api/usage/summary",
    );
    const alias = await callApi<{ totals: { totalTokens: number } }>(
      fixture.router,
      "GET",
      "/api/monitoring/ai-usage",
    );
    expect(alias.status).toBe(200);
    expect(alias.json.totals.totalTokens).toBe(primary.json.totals.totalTokens);
  });

  test("方法不对给 405 + Allow", async () => {
    const res = await callApi(fixture.router, "POST", "/api/usage/summary");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  test("计量未接线：501 USAGE_METERING_UNAVAILABLE，不返回全 0", async () => {
    const router = createApiRouter({ ...fixture.deps, usage: undefined });
    const res = await callApi<{ code: string }>(router, "GET", "/api/usage/summary");
    expect(res.status).toBe(501);
    expect(res.json.code).toBe(USAGE_ERRORS.METERING_UNAVAILABLE);
  });
});

describe("turn metering", () => {
  test("一次 /api/chat 回合后账本 +1，token 与模型维度真实可查", async () => {
    const usage = fixture.deps.usage;
    if (!usage) throw new Error("fixture should wire usage metering");
    const before = usage.summary().totals.turns;

    const turn = new TurnService({
      config: fixture.deps.config,
      home: fixture.dir,
      service: fixture.service,
      logger: createLogger("TestUsageTurn"),
      streamFn: createMockStreamFn({ chunkDelayMs: 0 }),
      usage,
    });
    try {
      const handler = createChatHandler({
        turn,
        logger: createLogger("TestUsageChat"),
      });
      const response = await handler(
        new Request("http://127.0.0.1:3000/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "usage-session-1", message: "hello" }),
        }),
      );
      expect(response.status).toBe(200);
      await response.text();

      const summary = usage.summary();
      expect(summary.totals.turns).toBe(before + 1);
      expect(summary.totals.totalTokens).toBeGreaterThan(0);
      const bucket = summary.byModel.find((entry) => entry.turns > 0);
      expect(bucket?.model.length).toBeGreaterThan(0);
      expect(bucket?.provider).toBe("mock");
    } finally {
      turn.dispose();
    }
  });
});
