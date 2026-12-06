/**
 * 计量组：ai_usage_records。
 *
 * 对应指南 LU-13 / FR-13「AI 用量计量与成本换算」：每个模型回合记一行，
 * 按 `provider + model` 两个维度聚合，成本表可配置（rates / modelMultipliers）。
 *
 * 为什么独立成表而不是塞进 device_events：
 *   事件表是设备侧的遥测/事件流，混进"模型 token"会让它同时承担两类语义，
 *   而计量的查询模式（按时间窗 + 按模型聚合）与事件回放完全不同。
 *
 * 为什么把 cost 一起落库：计量是账本。费率改了以后回头重算历史账，
 * 会让同一段时间的成本随配置飘——落库的是"当时按当时费率算出的值"。
 */
import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 一次模型回合的终态（与 turn.ts 的 TurnStatus 对齐）。 */
export const AI_USAGE_STATUSES = ["completed", "failed", "cancelled"] as const;

export const aiUsageRecords = sqliteTable(
  "ai_usage_records",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    /** 模型供应方：mock / openai / volcengine */
    provider: text("provider").notNull(),
    /** 模型 ID（config.models.agent.model，mock 时为 mock-stream 之类） */
    model: text("model").notNull(),
    status: text("status").notNull().default("completed"),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    /** 记账时按 aiCredits 配置换算出的成本（费率未配置时为 0） */
    cost: real("cost").notNull().default(0),
    /** 成本币种（来自 config.aiCredits.currency） */
    currency: text("currency").notNull().default(""),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => [
    check(
      "ai_usage_records_tokens_check",
      sql`${t.promptTokens} >= 0 AND ${t.completionTokens} >= 0 AND ${t.totalTokens} >= 0`,
    ),
    check("ai_usage_records_cost_check", sql`${t.cost} >= 0`),
    check("ai_usage_records_status_check", sql`${t.status} IN ('completed','failed','cancelled')`),
    index("idx_ai_usage_records_created_at").on(t.createdAt),
    index("idx_ai_usage_records_model").on(t.provider, t.model),
    index("idx_ai_usage_records_session").on(t.sessionId),
  ],
);
