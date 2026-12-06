/**
 * AI 用量计量（LU-13 / FR-13）的持久化层验收：
 *   - 每次 record 落一行，token 三件套 + provider/model + 状态可查
 *   - summary 按时间窗/按模型/按天聚合，空库返回 0 而不是 NaN
 *   - 成本换算走 aiCredits.rates × modelMultipliers，且落库后不随费率漂移
 *   - 非法入参/非法区间抛带英文 code 的错误
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AI_USAGE_ERRORS, AiUsageService, AiUsageServiceError } from "./ai-usage-service";
import { type DatabaseHandle, openDatabase } from "./db/client";
import { ensureSchema } from "./db/schema-lifecycle";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "drizzle");
/** 2023-11-14T22:13:20Z，UTC 日期固定，避免时区让按天聚合的断言漂移 */
const T0 = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

let dir = "";
let handle: DatabaseHandle;

function credits(overrides: Partial<ConstructorParameters<typeof AiUsageService>[1]> = {}) {
  return {
    enabled: false,
    currency: "CNY",
    defaultLimit: 0,
    rates: {},
    modelMultipliers: {},
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "da-usage-"));
  handle = openDatabase({ path: join(dir, "usage.sqlite") });
  ensureSchema(handle, migrationsFolder);
});

afterEach(() => {
  // Windows 上 sqlite 关闭后 WAL 句柄可能短暂占用目录，清理失败不应影响用例结果
  try {
    handle.close();
  } catch {
    // 已关闭：忽略
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 临时目录残留由 OS 回收
  }
});

describe("ai usage service", () => {
  test("记一笔后 summary 的 totals/byModel/byDay 都可对上", () => {
    const usage = new AiUsageService(handle, credits());
    usage.record({
      sessionId: "s1",
      provider: "mock",
      model: "mock-stream",
      status: "completed",
      promptTokens: 100,
      completionTokens: 40,
      totalTokens: 140,
      at: T0,
    });
    usage.record({
      sessionId: "s2",
      provider: "openai",
      model: "gpt-4o-mini",
      status: "failed",
      promptTokens: 60,
      completionTokens: 0,
      totalTokens: 60,
      at: T0 + 1000,
    });

    const summary = usage.summary();
    expect(summary.totals.turns).toBe(2);
    expect(summary.totals.promptTokens).toBe(160);
    expect(summary.totals.completionTokens).toBe(40);
    expect(summary.totals.totalTokens).toBe(200);
    expect(summary.byModel).toHaveLength(2);
    expect(summary.byModel[0]?.model).toBe("mock-stream");
    expect(summary.byModel[0]?.totalTokens).toBe(140);
    expect(summary.byDay).toHaveLength(1);
    expect(summary.byDay[0]?.day).toBe("2023-11-14");
    expect(summary.byDay[0]?.totalTokens).toBe(200);
  });

  test("时间窗闭区间过滤；空库返回 0 而不是 NaN", () => {
    const usage = new AiUsageService(handle, credits());
    usage.record({
      sessionId: "s1",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20,
      at: T0,
    });
    usage.record({
      sessionId: "s2",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 30,
      completionTokens: 10,
      totalTokens: 40,
      at: T0 + DAY,
    });

    const firstDay = usage.summary({ from: T0, to: T0 });
    expect(firstDay.totals.totalTokens).toBe(20);
    expect(firstDay.byDay).toHaveLength(1);

    const empty = usage.summary({ from: T0 + 5 * DAY, to: T0 + 6 * DAY });
    expect(empty.totals).toEqual({
      turns: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cost: 0,
    });
    expect(empty.byModel).toEqual([]);
    expect(empty.byDay).toEqual([]);
  });

  test("total 缺失时用 prompt+completion 兜底，记账不会算成 0", () => {
    const usage = new AiUsageService(handle, credits());
    usage.record({
      sessionId: "s1",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 7,
      completionTokens: 3,
      totalTokens: 0,
      at: T0,
    });
    expect(usage.summary().totals.totalTokens).toBe(10);
  });

  test("成本换算：每 1000 token × 费率 × 模型倍率，键优先级 provider/model → model → default", () => {
    const usage = new AiUsageService(
      handle,
      credits({
        enabled: true,
        currency: "USD",
        rates: { "openai/gpt-4o-mini": 2, "mock-stream": 5, default: 1 },
        modelMultipliers: { "openai/gpt-4o-mini": 1.5 },
      }),
    );
    expect(usage.rateFor("openai", "gpt-4o-mini")).toBe(2);
    expect(usage.rateFor("mock", "mock-stream")).toBe(5);
    expect(usage.rateFor("volcengine", "unknown")).toBe(1);
    expect(usage.multiplierFor("openai", "gpt-4o-mini")).toBe(1.5);
    expect(usage.multiplierFor("mock", "mock-stream")).toBe(1);

    usage.record({
      sessionId: "s1",
      provider: "openai",
      model: "gpt-4o-mini",
      status: "completed",
      promptTokens: 600,
      completionTokens: 400,
      totalTokens: 1000,
      at: T0,
    });
    const summary = usage.summary();
    // 1000 / 1000 * 2 * 1.5 = 3
    expect(summary.totals.cost).toBe(3);
    expect(summary.currency).toBe("USD");
    expect(summary.byModel[0]?.cost).toBe(3);
    expect(summary.credits.enabled).toBe(true);
  });

  test("费率改了不影响历史账（成本是账本不是视图）", () => {
    const usage = new AiUsageService(handle, credits({ enabled: true, rates: { m: 10 } }));
    usage.record({
      sessionId: "s1",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 500,
      completionTokens: 500,
      totalTokens: 1000,
      at: T0,
    });
    expect(usage.summary().totals.cost).toBe(10);

    const repriced = new AiUsageService(handle, credits({ enabled: true, rates: { m: 100 } }));
    expect(repriced.summary().totals.cost).toBe(10);
  });

  test("额度只报告不拦截：limit / remaining / overLimit 来自 aiCredits.defaultLimit", () => {
    const usage = new AiUsageService(handle, credits({ enabled: true, defaultLimit: 100 }));
    usage.record({
      sessionId: "s1",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 30,
      completionTokens: 10,
      totalTokens: 40,
      at: T0,
    });
    const summary = usage.summary();
    expect(summary.credits.limit).toBe(100);
    expect(summary.credits.used).toBe(40);
    expect(summary.credits.remaining).toBe(60);
    expect(summary.credits.overLimit).toBe(false);

    usage.record({
      sessionId: "s2",
      provider: "mock",
      model: "m",
      status: "completed",
      promptTokens: 60,
      completionTokens: 20,
      totalTokens: 80,
      at: T0 + 1,
    });
    const over = usage.summary();
    expect(over.credits.remaining).toBe(0);
    expect(over.credits.overLimit).toBe(true);

    // enabled=false 或 limit=0 时额度字段为 null（不伪装成"额度 0"）
    const off = new AiUsageService(handle, credits({ enabled: false, defaultLimit: 100 }));
    expect(off.summary().credits.limit).toBeNull();
    expect(off.summary().credits.remaining).toBeNull();
  });

  test("非法入参与非法区间抛带 code 的错误", () => {
    const usage = new AiUsageService(handle, credits());
    const badToken = () =>
      usage.record({
        sessionId: "s1",
        provider: "mock",
        model: "m",
        status: "completed",
        promptTokens: -1,
        completionTokens: 0,
        totalTokens: 0,
      });
    expect(badToken).toThrow(AiUsageServiceError);
    try {
      badToken();
    } catch (error) {
      expect((error as AiUsageServiceError).code).toBe(AI_USAGE_ERRORS.INVALID_INPUT);
    }

    expect(() => usage.summary({ from: 10, to: 5 })).toThrow(AI_USAGE_ERRORS.INVALID_RANGE);
    expect(() => usage.summary({ from: -1 })).toThrow(AI_USAGE_ERRORS.INVALID_RANGE);
  });

  test("recent 返回最近 N 条明细（新的在前）", () => {
    const usage = new AiUsageService(handle, credits());
    for (let i = 0; i < 3; i += 1) {
      usage.record({
        sessionId: `s${i}`,
        provider: "mock",
        model: "m",
        status: "completed",
        promptTokens: i + 1,
        completionTokens: 0,
        totalTokens: i + 1,
        at: T0 + i,
      });
    }
    const recent = usage.recent(2);
    expect(recent).toHaveLength(2);
    expect(recent[0]?.sessionId).toBe("s2");
    expect(recent[1]?.sessionId).toBe("s1");
  });
});
