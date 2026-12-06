/**
 * 用量计量 REST：`GET /api/usage/summary?from=&to=`。
 *
 * 契约（LU-13 验收）：
 *   curl -s 'localhost:3000/api/usage/summary?from=2026-12-01&to=2026-12-31' | jq .
 *   → { totals, byModel, byDay, credits, currency, from, to }
 *
 * 同时保留指南 00 章验收命令用的别名 `GET /api/monitoring/ai-usage`
 * （同一个 handler，不能再写第二套聚合逻辑，否则两个数字迟早对不上）。
 *
 * 三个刻意的行为：
 *   1. `from`/`to` 接受 ISO 8601 字符串或 epoch 毫秒；空串按"不传"处理。
 *   2. `from > to` 是 400 `USAGE_RANGE_INVALID`，不是空结果——
 *      空结果会让前端以为"这段时间真的没有用量"。
 *   3. 没接线时 501 `USAGE_METERING_UNAVAILABLE`，绝不返回全 0 假数据。
 */
import {
  AI_USAGE_ERRORS,
  type AiUsageRange,
  AiUsageServiceError,
} from "@device-agent/persistence/ai-usage-service";

import type { ApiDeps } from "./api-context";
import { withErrorHandling } from "./errors";
import { errorResponse, jsonResponse } from "./responses";
import { byMethod, type Route } from "./route-table";

export const USAGE_ERRORS = {
  INVALID_QUERY: "USAGE_INVALID_QUERY",
  RANGE_INVALID: "USAGE_RANGE_INVALID",
  METERING_UNAVAILABLE: "USAGE_METERING_UNAVAILABLE",
} as const;

/**
 * 解析时间点：纯数字按 epoch 毫秒，其余按 ISO 8601（`Date.parse`）。
 * 非法值直接抛，消息里带上参数名，前端能指到具体是 from 还是 to。
 */
export function parseUsageInstant(raw: string | null, name: "from" | "to"): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isSafeInteger(value) && value >= 0) return value;
    throw new AiUsageServiceError(
      USAGE_ERRORS.INVALID_QUERY,
      `${name} must be a non-negative epoch millisecond value`,
    );
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new AiUsageServiceError(
      USAGE_ERRORS.INVALID_QUERY,
      `${name} must be an ISO 8601 timestamp or epoch milliseconds`,
    );
  }
  return parsed;
}

export function createUsageRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("usage");

  const summary = withErrorHandling(async (req) => {
    const usage = deps.usage;
    if (!usage) {
      return errorResponse(
        501,
        USAGE_ERRORS.METERING_UNAVAILABLE,
        "AI usage metering is not wired into this gateway instance",
      );
    }

    const url = new URL(req.url);
    let from: number | undefined;
    let to: number | undefined;
    try {
      from = parseUsageInstant(url.searchParams.get("from"), "from");
      to = parseUsageInstant(url.searchParams.get("to"), "to");
    } catch (error) {
      if (error instanceof AiUsageServiceError) {
        return errorResponse(400, error.code, error.message);
      }
      throw error;
    }

    const range: AiUsageRange = {};
    if (from !== undefined) range.from = from;
    if (to !== undefined) range.to = to;

    try {
      return jsonResponse(usage.summary(range));
    } catch (error) {
      if (error instanceof AiUsageServiceError && error.code === AI_USAGE_ERRORS.INVALID_RANGE) {
        return errorResponse(
          400,
          USAGE_ERRORS.RANGE_INVALID,
          "invalid usage time range: from must be <= to",
          { from: from ?? null, to: to ?? null },
        );
      }
      throw error;
    }
  }, log);

  return [
    byMethod("/usage/summary", { GET: summary }),
    // 指南 00 章 LU-13 的验收命令用这个路径，语义与上面完全一致
    byMethod("/monitoring/ai-usage", { GET: summary }),
  ];
}
