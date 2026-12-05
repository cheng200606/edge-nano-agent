/**
 * 路由表：一个 `byMethod` 就够（指南 7.6）。
 *
 * 不用 Express/Fastify：Bun.serve + 手写路由表能精确控制 404 / 405，
 * 也不会有中间件顺序、body 解析器这类看不见的隐式行为。
 *
 * 三条契约：
 *   1. **路径匹配但方法不对 → 405 + `Allow` 头**，`Allow` 列出该路径已注册的方法（升序）。
 *   2. **没有路径匹配 → 404**，JSON 错误体带英文 code。
 *   3. **`:id` 风格参数解析后必须校验**（`/`、`\`、`%`、`..` 直接 400，指南 7.6 常见坑第 5 条）。
 *
 * 路由顺序不依赖注册顺序：按 `routeSpecificity` 从具体到模糊排序，
 * 因此 `/products/:productId/devices/batch-tags` 永远优先于
 * `/products/:productId/devices/:deviceId`（指南常见坑第 4 条：路由顺序错误会吞掉后者）。
 */
import { API_CODES } from "./errors";
import { errorResponse } from "./responses";
import { isSafePathParam } from "./validation";

export const HTTP_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export type RouteParams = Record<string, string>;
export type RouteHandler = (req: Request, params: RouteParams) => Promise<Response>;

export interface Route {
  /** 形如 `/products/:productId/devices`（模块内相对 `/api`，装配时统一前缀） */
  readonly pattern: string;
  readonly methods: Readonly<Partial<Record<HttpMethod, RouteHandler>>>;
  /** 该路径已注册的方法，升序 */
  allowedMethods(): HttpMethod[];
  /** 方法分派：命中则执行，未命中返回 405 + Allow */
  handle(req: Request, params: RouteParams): Promise<Response>;
}

/**
 * 生成一条「同一路径、多方法」的路由。
 *
 * @example
 *   byMethod("/products/:productId", { GET: getProduct, PATCH: patchProduct, DELETE: deleteProduct })
 */
export function byMethod(
  pattern: string,
  handlers: Partial<Record<HttpMethod, RouteHandler>>,
): Route {
  const allowed = (Object.keys(handlers) as HttpMethod[]).sort();
  return {
    pattern,
    methods: handlers,
    allowedMethods: () => [...allowed],
    async handle(req, params) {
      const method = req.method.toUpperCase();
      const handler = (handlers as Record<string, RouteHandler | undefined>)[method];
      if (!handler) {
        const allowHeader = allowed.join(", ");
        return errorResponse(
          405,
          API_CODES.METHOD_NOT_ALLOWED,
          `method ${method} is not allowed on ${pattern}`,
          { allow: allowed },
          { allow: allowHeader },
        );
      }
      return handler(req, params);
    },
  };
}

// ---------------------------------------------------------------- 路径匹配

function splitPath(pathname: string): string[] {
  const withoutTrailing = pathname.replace(/\/+$/, "");
  if (withoutTrailing === "") return [];
  const withoutLeading = withoutTrailing.startsWith("/")
    ? withoutTrailing.slice(1)
    : withoutTrailing;
  return withoutLeading.split("/");
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // 坏的百分号编码保留原样：后续 isSafePathParam 会因为含 `%` 而拒绝（400，而不是 404）
    return raw;
  }
}

/**
 * 模式匹配。
 * @returns 匹配成功返回参数表（值已 decodeURIComponent）；失败返回 null
 */
export function matchRoute(pattern: string, pathname: string): RouteParams | null {
  const patternSegments = splitPath(pattern);
  const pathSegments = splitPath(pathname);
  if (patternSegments.length !== pathSegments.length) return null;
  const params: RouteParams = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const segment = patternSegments[i];
    const actual = pathSegments[i];
    if (segment.startsWith(":")) {
      if (actual === undefined || actual === "") return null;
      params[segment.slice(1)] = decodeSegment(actual);
      continue;
    }
    if (segment !== actual) return null;
  }
  return params;
}

/**
 * 具体度：字面段权重 2、参数段权重 1，按 3 进制累积。
 * 同一路径下字面段越多越具体，所以 `batch-tags` 排在 `:deviceId` 前面。
 */
export function routeSpecificity(pattern: string): number {
  return splitPath(pattern).reduce(
    (acc, segment) => acc * 3 + (segment.startsWith(":") ? 1 : 2),
    0,
  );
}

export interface RouteDescription {
  pattern: string;
  methods: HttpMethod[];
}

export interface Router {
  readonly routes: Route[];
  handle(req: Request): Promise<Response>;
  describe(): RouteDescription[];
}

/**
 * 组装路由表。
 * 构造期就检查重复 pattern / 空方法表——路由表是启动期常量，配错了必须立刻炸，
 * 而不是等到请求进来才表现成「某个接口莫名 405」。
 */
export function createRouter(routes: Route[]): Router {
  if (routes.length === 0) throw new Error("router needs at least one route");
  const seen = new Set<string>();
  for (const route of routes) {
    if (!route.pattern.startsWith("/")) {
      throw new Error(`route pattern must start with "/": ${route.pattern}`);
    }
    if (route.allowedMethods().length === 0) {
      throw new Error(`route has no method handlers: ${route.pattern}`);
    }
    if (seen.has(route.pattern)) {
      throw new Error(`duplicate route pattern: ${route.pattern}`);
    }
    seen.add(route.pattern);
  }

  const ordered = [...routes].sort(
    (a, b) => routeSpecificity(b.pattern) - routeSpecificity(a.pattern),
  );

  return {
    routes,
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      for (const route of ordered) {
        const params = matchRoute(route.pattern, url.pathname);
        if (params === null) continue;
        for (const [name, value] of Object.entries(params)) {
          if (!isSafePathParam(value)) {
            return errorResponse(
              400,
              API_CODES.INVALID_PATH_PARAM,
              `invalid path parameter "${name}"`,
              { param: name, value },
            );
          }
        }
        return route.handle(req, params);
      }
      // 与 M0 起的 404 文案保持一字不差（回归约束）
      return errorResponse(404, API_CODES.NOT_FOUND, `no route for ${req.method} ${url.pathname}`);
    },
    describe(): RouteDescription[] {
      return [...ordered].map((route) => ({
        pattern: route.pattern,
        methods: route.allowedMethods(),
      }));
    },
  };
}

/**
 * 给一组路由加前缀（指南 7.6 的 `prefixHttpRoutes`）。
 * 模块只声明 `/products`，装配时统一变 `/api/products`。
 */
export function prefixHttpRoutes(base: string, routes: Route[]): Route[] {
  const prefix = base.replace(/\/+$/, "");
  return routes.map((route) => byMethod(`${prefix}${route.pattern}`, { ...route.methods }));
}

/** 路由表拍平成 `[METHOD, pattern]` 清单，用于文档与测试断言（防止重复/遗漏）。 */
export function flattenRoutes(routes: Route[]): Array<[HttpMethod, string]> {
  const out: Array<[HttpMethod, string]> = [];
  for (const route of routes) {
    for (const method of route.allowedMethods()) out.push([method, route.pattern]);
  }
  return out;
}
