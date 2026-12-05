/**
 * 装配全部 `/api` 路由。
 *
 * 每个资源模块只声明相对路径（`/products`），这里统一加 `/api` 前缀
 * （指南 7.6 的 `prefixHttpRoutes`）。装配期 `createRouter` 会检查重复 pattern，
 * 所以「同一个路径被两个模块抢注」会在启动时炸掉，而不是变成线上偶发 405。
 *
 * 依赖顺序：产品 → 设备 → 运维 → 工作流 → 定时。
 * 顺序不影响匹配结果（具体度优先），只是为了便于阅读路由表。
 *
 * 工作流与定时需要**运行期对象**（runner / manager），由网关构造后注入；
 * 不注入时保持 501 降级，绝不返回"看起来能用"的空列表。
 */
import type { TimerManager } from "../automation/timers/timer-manager";
import type { ApiDeps } from "./api-context";
import { createDeviceRoutes } from "./devices-api";
import { createOpsRoutes } from "./ops-api";
import { createProductRoutes } from "./products-api";
import {
  createRouter,
  flattenRoutes,
  type HttpMethod,
  prefixHttpRoutes,
  type Route,
  type RouteDescription,
  type Router,
} from "./routing";
import { createTimerRoutes } from "./timers-api";
import { createWorkflowRoutes, type WorkflowApiRuntime } from "./workflows-api";

export const API_PREFIX = "/api";

export interface ApiRouterOptions {
  /** 定时管理器。不传 = 定时功能未接线，路由降级 501（不是空列表） */
  timers?: TimerManager;
  /** 工作流运行时。不传则 `createWorkflowRoutes` 自行构造一个（REST 可用，但没有事件桥） */
  workflowRuntime?: WorkflowApiRuntime;
}

export interface ApiRouter {
  /** 已带 `/api` 前缀的完整路由表 */
  routes: Route[];
  handle(req: Request): Promise<Response>;
  describe(): RouteDescription[];
  /** `[METHOD, pattern]` 扁平清单，便于验收脚本逐条 curl */
  table(): Array<[HttpMethod, string]>;
}

export function createApiRouter(deps: ApiDeps, options: ApiRouterOptions = {}): ApiRouter {
  const routes = prefixHttpRoutes(API_PREFIX, [
    ...createProductRoutes(deps),
    ...createDeviceRoutes(deps),
    ...createOpsRoutes(deps),
    ...createWorkflowRoutes(deps, options.workflowRuntime),
    ...createTimerRoutes({ manager: options.timers, logger: deps.logger }),
  ]);
  const router: Router = createRouter(routes);
  return {
    routes,
    handle: (req) => router.handle(req),
    describe: () => router.describe(),
    table: () => flattenRoutes(routes),
  };
}
