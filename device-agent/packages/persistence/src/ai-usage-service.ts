/**
 * AI 用量计量：记账 + 按时间窗聚合 + 成本换算（LU-13 / FR-13）。
 *
 * 对应真实源码：packages/persistence/src/ai-usage-service.ts（本仓库按指南重建）
 *
 * 三条契约：
 *   1. **每回合一行**：`record()` 由 TurnService 在回合结束后调用一次（成功/失败/取消都记），
 *      失败不丢账——失败回合同样烧了 prompt token。
 *   2. **成本是账本，不是视图**：写入时就按当时的 `aiCredits.rates` × `modelMultipliers`
 *      换算好并存进 `cost`，改费率不会让历史账目漂移。
 *   3. **聚合只读**：`summary()` 永远返回真实统计；没有数据就是 0，绝不编造。
 *
 * 成本口径（给答辩讲清楚，避免"费率单位到底是什么"扯皮）：
 *   cost = totalTokens / 1000 × rate × multiplier
 *   - `rate` 以 **每 1000 token** 计价，键优先级：`<provider>/<model>` → `<model>` → `default` → 0
 *   - `multiplier` 键同上，缺省 1
 */
import { randomUUID } from "node:crypto";
import { and, gte, lte, sql } from "drizzle-orm";

import type { DatabaseHandle } from "./db/client";
import { AI_USAGE_STATUSES, aiUsageRecords } from "./db/schema-usage";

export const AI_USAGE_ERRORS = {
  INVALID_INPUT: "AI_USAGE_INVALID_INPUT",
  INVALID_RANGE: "AI_USAGE_INVALID_RANGE",
} as const;

export type AiUsageStatus = (typeof AI_USAGE_STATUSES)[number];

export class AiUsageServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "AiUsageServiceError";
    this.code = code;
  }
}

/** `config.aiCredits` 的结构子集：只声明计量真正会读的 5 个字段。 */
export interface AiCreditsConfig {
  enabled: boolean;
  currency: string;
  /** token 额度，0 = 不限额（本实现只报告额度，不在回合前拦截） */
  defaultLimit: number;
  /** 每 1000 token 的成本；键优先级见文件头 */
  rates: Record<string, number>;
  modelMultipliers: Record<string, number>;
}

export interface AiUsageRecordInput {
  sessionId: string;
  provider: string;
  model: string;
  status: AiUsageStatus;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 记账时刻（毫秒）；默认 now，测试可注入 */
  at?: number;
}

export interface AiUsageBucket {
  turns: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
}

export interface AiUsageModelBucket extends AiUsageBucket {
  provider: string;
  model: string;
}

export interface AiUsageDayBucket extends AiUsageBucket {
  /** UTC 日期：YYYY-MM-DD（SQLite strftime 的 UTC 语义） */
  day: string;
}

export interface AiUsageCreditsState {
  enabled: boolean;
  currency: string;
  /** 额度（token）；null = 未设置或不限额 */
  limit: number | null;
  used: number;
  remaining: number | null;
  overLimit: boolean;
}

export interface AiUsageSummary {
  from: number | null;
  to: number | null;
  currency: string;
  totals: AiUsageBucket;
  byModel: AiUsageModelBucket[];
  byDay: AiUsageDayBucket[];
  credits: AiUsageCreditsState;
}

export interface AiUsageRange {
  /** 起始时刻（毫秒，闭区间）；不传 = 不限 */
  from?: number;
  /** 结束时刻（毫秒，闭区间）；不传 = 不限 */
  to?: number;
}

const DEFAULT_CREDITS: AiCreditsConfig = {
  enabled: false,
  currency: "CNY",
  defaultLimit: 0,
  rates: {},
  modelMultipliers: {},
};

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 保留 6 位小数：金额不因浮点尾差在聚合里出现 0.30000000000000004。 */
function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function emptyBucket(): AiUsageBucket {
  return { turns: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0 };
}

function toBucket(row: {
  turns?: number | string | null;
  promptTokens?: number | string | null;
  completionTokens?: number | string | null;
  totalTokens?: number | string | null;
  cost?: number | string | null;
}): AiUsageBucket {
  return {
    turns: Number(row.turns ?? 0),
    promptTokens: Number(row.promptTokens ?? 0),
    completionTokens: Number(row.completionTokens ?? 0),
    totalTokens: Number(row.totalTokens ?? 0),
    cost: roundCost(Number(row.cost ?? 0)),
  };
}

export class AiUsageService {
  readonly handle: DatabaseHandle;
  readonly credits: AiCreditsConfig;

  constructor(handle: DatabaseHandle, credits: AiCreditsConfig = DEFAULT_CREDITS) {
    this.handle = handle;
    this.credits = credits;
  }

  /** 键优先级：`<provider>/<model>` → `<model>` → 缺省 */
  private lookup(
    table: Record<string, number>,
    provider: string,
    model: string,
  ): number | undefined {
    const compound = table[`${provider}/${model}`];
    if (typeof compound === "number") return compound;
    const direct = table[model];
    if (typeof direct === "number") return direct;
    return table.default;
  }

  rateFor(provider: string, model: string): number {
    const rate = this.lookup(this.credits.rates, provider, model);
    return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 ? rate : 0;
  }

  multiplierFor(provider: string, model: string): number {
    const multiplier = this.lookup(this.credits.modelMultipliers, provider, model);
    if (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier < 0) return 1;
    return multiplier;
  }

  estimateCost(provider: string, model: string, totalTokens: number): number {
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) return 0;
    return roundCost(
      (totalTokens / 1000) * this.rateFor(provider, model) * this.multiplierFor(provider, model),
    );
  }

  /**
   * 记一笔。参数非法抛 `AI_USAGE_INVALID_INPUT`（调用方 catch 后写 error 日志，
   * 计量失败绝不能反过来打断用户对话）。
   */
  record(input: AiUsageRecordInput): string {
    if (typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) {
      throw new AiUsageServiceError(AI_USAGE_ERRORS.INVALID_INPUT, "sessionId must be non-empty");
    }
    if (typeof input.provider !== "string" || input.provider.trim().length === 0) {
      throw new AiUsageServiceError(AI_USAGE_ERRORS.INVALID_INPUT, "provider must be non-empty");
    }
    if (typeof input.model !== "string" || input.model.trim().length === 0) {
      throw new AiUsageServiceError(AI_USAGE_ERRORS.INVALID_INPUT, "model must be non-empty");
    }
    if (!AI_USAGE_STATUSES.includes(input.status)) {
      throw new AiUsageServiceError(
        AI_USAGE_ERRORS.INVALID_INPUT,
        `status must be one of ${AI_USAGE_STATUSES.join(", ")}`,
      );
    }
    if (
      !isNonNegativeInteger(input.promptTokens) ||
      !isNonNegativeInteger(input.completionTokens) ||
      !isNonNegativeInteger(input.totalTokens)
    ) {
      throw new AiUsageServiceError(
        AI_USAGE_ERRORS.INVALID_INPUT,
        "token counts must be non-negative integers",
      );
    }
    // 有的 provider 不给 total：用 prompt+completion 兜底；给了更大的值则尊重 provider。
    const totalTokens = Math.max(input.totalTokens, input.promptTokens + input.completionTokens);
    const at = input.at ?? Date.now();
    if (!Number.isFinite(at) || at < 0) {
      throw new AiUsageServiceError(AI_USAGE_ERRORS.INVALID_INPUT, "at must be a timestamp");
    }

    const id = randomUUID();
    this.handle.db
      .insert(aiUsageRecords)
      .values({
        id,
        sessionId: input.sessionId,
        provider: input.provider,
        model: input.model,
        status: input.status,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        totalTokens,
        cost: this.estimateCost(input.provider, input.model, totalTokens),
        currency: this.credits.currency,
        createdAt: Math.trunc(at),
      })
      .run();
    return id;
  }

  /** 时间窗聚合。`from`/`to` 都是闭区间；不传即全量。 */
  summary(range: AiUsageRange = {}): AiUsageSummary {
    const from = range.from;
    const to = range.to;
    if (from !== undefined && (!Number.isFinite(from) || from < 0)) {
      throw new AiUsageServiceError(
        AI_USAGE_ERRORS.INVALID_RANGE,
        "from must be a non-negative timestamp",
      );
    }
    if (to !== undefined && (!Number.isFinite(to) || to < 0)) {
      throw new AiUsageServiceError(
        AI_USAGE_ERRORS.INVALID_RANGE,
        "to must be a non-negative timestamp",
      );
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new AiUsageServiceError(AI_USAGE_ERRORS.INVALID_RANGE, "from must be <= to");
    }

    const conditions = [];
    if (from !== undefined) conditions.push(gte(aiUsageRecords.createdAt, Math.trunc(from)));
    if (to !== undefined) conditions.push(lte(aiUsageRecords.createdAt, Math.trunc(to)));
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const aggregate = {
      turns: sql<number>`count(*)`,
      promptTokens: sql<number>`coalesce(sum(${aiUsageRecords.promptTokens}), 0)`,
      completionTokens: sql<number>`coalesce(sum(${aiUsageRecords.completionTokens}), 0)`,
      totalTokens: sql<number>`coalesce(sum(${aiUsageRecords.totalTokens}), 0)`,
      cost: sql<number>`coalesce(sum(${aiUsageRecords.cost}), 0)`,
    };

    const totalsRow = this.handle.db.select(aggregate).from(aiUsageRecords).where(where).get();
    const totals = toBucket(totalsRow ?? {});

    const modelRows = this.handle.db
      .select({
        provider: aiUsageRecords.provider,
        model: aiUsageRecords.model,
        ...aggregate,
      })
      .from(aiUsageRecords)
      .where(where)
      .groupBy(aiUsageRecords.provider, aiUsageRecords.model)
      .all();
    const byModel: AiUsageModelBucket[] = modelRows
      .map((row) => ({ provider: row.provider, model: row.model, ...toBucket(row) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

    const dayExpr = sql<string>`strftime('%Y-%m-%d', ${aiUsageRecords.createdAt} / 1000, 'unixepoch')`;
    const dayRows = this.handle.db
      .select({ day: dayExpr, ...aggregate })
      .from(aiUsageRecords)
      .where(where)
      .groupBy(dayExpr)
      .all();
    const byDay: AiUsageDayBucket[] = dayRows
      .map((row) => ({ day: String(row.day ?? ""), ...toBucket(row) }))
      .sort((a, b) => a.day.localeCompare(b.day));

    const limit = this.credits.defaultLimit;
    const hasLimit = this.credits.enabled && Number.isFinite(limit) && limit > 0;

    return {
      from: from ?? null,
      to: to ?? null,
      currency: this.credits.currency,
      totals,
      byModel,
      byDay,
      credits: {
        enabled: Boolean(this.credits.enabled),
        currency: this.credits.currency,
        limit: hasLimit ? limit : null,
        used: totals.totalTokens,
        remaining: hasLimit ? Math.max(0, limit - totals.totalTokens) : null,
        overLimit: hasLimit ? totals.totalTokens >= limit : false,
      },
    };
  }

  /** 最近 N 条明细（排障用；控制台用量页可据此展示"钱花在哪一句"）。 */
  recent(limit = 20): Array<{
    id: string;
    sessionId: string;
    provider: string;
    model: string;
    status: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cost: number;
    currency: string;
    createdAt: number;
  }> {
    const take = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 20;
    return this.handle.db
      .select()
      .from(aiUsageRecords)
      .orderBy(sql`${aiUsageRecords.createdAt} DESC`)
      .limit(take)
      .all()
      .map((row) => ({
        id: row.id,
        sessionId: row.sessionId,
        provider: row.provider,
        model: row.model,
        status: row.status,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        totalTokens: row.totalTokens,
        cost: row.cost,
        currency: row.currency,
        createdAt: row.createdAt,
      }));
  }
}

/** 空桶导出给测试与调用方复用（避免各自造形状）。 */
export function emptyUsageBucket(): AiUsageBucket {
  return emptyBucket();
}
