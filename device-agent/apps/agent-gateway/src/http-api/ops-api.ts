/**
 * 运维类 REST：健康检查与配置读取。
 *
 *   GET /api/health   等价 /readyz：依赖未就绪返回 503，body 里既有 `ready` 也有 `status`
 *   GET /api/config   完整配置，**必须脱敏**（apiKey / password / token 打码成 ***）
 *   PUT /api/config   501：写回配置需要热加载，M6 不做半吊子实现
 *
 * 为什么 GET /api/config 要返回 `redactedPaths`：
 * 前端表单要区分「真的没配」和「配了但被打码」。只有 `***` 无法区分，
 * 用户会以为某个 key 已配置而跳过填写。
 */
import type { ApiDeps } from "./api-context";
import { API_CODES, withErrorHandling } from "./errors";
import { maskSecrets } from "./mask";
import { errorResponse, jsonResponse } from "./responses";
import { byMethod, type Route } from "./route-table";

export function createOpsRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("ops");

  return [
    byMethod("/health", {
      GET: withErrorHandling(async () => {
        const readiness = deps.health.readiness();
        return jsonResponse(
          {
            status: readiness.ready ? "ok" : "degraded",
            ready: readiness.ready,
            checks: readiness.checks,
            uptimeMs: Date.now() - deps.startedAt,
            version: deps.version,
          },
          { status: readiness.ready ? 200 : 503 },
        );
      }, log),
    }),

    byMethod("/config", {
      GET: withErrorHandling(async () => {
        const masked = maskSecrets(deps.config);
        return jsonResponse({
          config: masked.value,
          redactedPaths: masked.redactedPaths,
          version: deps.version,
          home: deps.home,
        });
      }, log),

      PUT: async () =>
        errorResponse(
          501,
          API_CODES.CONFIG_UPDATE_UNSUPPORTED,
          "writing config through the API requires hot reload and is not implemented yet",
        ),
    }),
  ];
}
