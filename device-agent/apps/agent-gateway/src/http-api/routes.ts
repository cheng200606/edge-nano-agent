/**
 * 装配全部 `/api` 路由，并接到既有的 `http/routing.ts` 上。
 *
 * 分工（这是两条实现线合并后的约定）：
 *   - 路径匹配 / 前缀 / 参数解析 → `../http/routing.ts`（既有实现，**本文件不重写它**）
 *   - 每个资源模块内部仍是「一条路径 + 多方法」的 `Route`，405 与 `Allow`
 *     由既有的 `byMethod` 统一产出
 *
 * 为什么要按具体度排序：既有 `prefixHttpRoutes` 按插入顺序逐个比较、且要求段数相等。
 * 段数相等时 `/devices/batch-tags` 与 `/devices/:deviceId` 会同时命中，
 * 因此字面量段多的路径必须先注册，否则会被参数路由吞掉。
 */

import type { TimerManager } from "../automation/timers/timer-manager";
import { byMethod as routeByMethod, prefixHttpRoutes as routeTable } from "../http/routing";
import { createA2ARoutes } from "./a2a-api";
import type { ApiDeps } from "./api-context";
import { createDeviceEventRoutes } from "./device-events-stream";
import { createDeviceRoutes } from "./devices-api";
import { createOpsRoutes } from "./ops-api";
import { createPlatformRoutes } from "./platform-api";
import { createProductRoutes } from "./products-api";
import { errorResponse } from "./responses";
import type { HttpMethod, Route, RouteDescription } from "./route-table";
import { createTimerRoutes } from "./timers-api";
import { createUsageRoutes } from "./usage-api";
import { createWorkflowRoutes, type WorkflowApiRuntime } from "./workflows-api";

export const API_PREFIX = "/api";

export interface ApiRouterOptions {
  /** 定时管理器。不传 = 定时功能未接线，路由降级 501（不是空列表） */
  timers?: TimerManager;
  /** 工作流运行时。不传则 `createWorkflowRoutes` 自行构造一个（REST 可用，但没有事件桥） */
  workflowRuntime?: WorkflowApiRuntime;
}

export interface ApiRouter {
  /** 已带 `/api` 前缀的完整路由表（按具体度排好序） */
  routes: Route[];
  /** 命中返回 Response，未命中返回 `undefined`（交给上层给 404） */
  handle(req: Request): Promise<Response | undefined>;
  describe(): RouteDescription[];
  /** `[METHOD, pattern]` 扁平清单，便于验收脚本逐条 curl */
  table(): Array<[HttpMethod, string]>;
}

/** 字面量段权重 2、参数段权重 1，3 进制累积：字面量越靠前越大。 */
function specificity(pattern: string): number {
  let score = 0;
  for (const segment of pattern.split("/")) {
    if (segment.length === 0) continue;
    score = score * 3 + (segment.startsWith(":") ? 1 : 2);
  }
  return score;
}

/**
 * 把 `Route[]` 适配成既有 router 需要的 `Record<path, Handler>`。
 *
 * 每条路径用**既有的** `byMethod` 包装，因此 405 与 `Allow` 头的语义
 * 与仓库其它路由完全一致（同一个实现，不是两套）。
 */
type RouteTableHandler = (
  req: Request,
  params: Record<string, string>,
) => Response | Promise<Response>;

function toRouteTable(routes: Route[]): Record<string, RouteTableHandler> {
  const sorted = [...routes].sort((a, b) => specificity(b.pattern) - specificity(a.pattern));
  const table: Record<string, RouteTableHandler> = {};
  for (const route of sorted) {
    const methods: Record<string, RouteTableHandler> = {};
    for (const method of route.allowedMethods()) {
      const handler = route.methods[method];
      if (handler) methods[method] = (req, params) => handler(req, params);
    }
    const dispatch = routeByMethod(methods);
    table[route.pattern] = (req, params) => dispatch(req, params);
  }
  return table;
}

export function createApiRouter(deps: ApiDeps, options: ApiRouterOptions = {}): ApiRouter {
  const routes: Route[] = [
    ...createProductRoutes(deps),
    ...createDeviceRoutes(deps),
    ...createDeviceEventRoutes(deps),
    ...createOpsRoutes(deps),
    ...createPlatformRoutes(deps),
    ...createA2ARoutes(deps),
    ...createWorkflowRoutes(deps, options.workflowRuntime),
    ...createTimerRoutes({ manager: options.timers, logger: deps.logger }),
    ...createUsageRoutes(deps),
  ].map((route) => ({ ...route, pattern: API_PREFIX + route.pattern }));

  // 既有的 prefixHttpRoutes 需要前缀；pattern 里已带 /api，所以前缀传空串
  const dispatch = routeTable("", toRouteTable(routes));

  return {
    routes,
    async handle(req) {
      const response = await dispatch(req);
      // 未命中交给上层：它负责 404 与其它非 /api 路由的分派
      return response;
    },
    describe: () =>
      routes.map((route) => ({
        pattern: route.pattern,
        methods: route.allowedMethods(),
      })),
    table: () =>
      routes.flatMap((route) =>
        route.allowedMethods().map((m) => [m, route.pattern] as [HttpMethod, string]),
      ),
  };
}

/** 404 兜底（`/api` 下没有匹配到任何路由时由网关调用）。 */
export function apiNotFound(req: Request): Response {
  const path = new URL(req.url).pathname;
  return errorResponse(404, "NOT_FOUND", `no route for ${req.method} ${path}`);
}
