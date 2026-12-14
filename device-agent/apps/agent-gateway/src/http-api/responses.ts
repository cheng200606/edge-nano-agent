/**
 * HTTP 响应构造：统一 JSON 形状与分页信封。
 *
 * 契约（指南 7.7「错误与状态码约定」）：
 *   - 错误体一律 `{ "code": "PRODUCT_NOT_FOUND", "message": "...", "details"?: {...} }`
 *   - `code` 是英文大写下划线串，前端靠它分支，不靠 message 文案
 *   - 列表一律 `{ "items": [...], "count": n, "total": m, "nextCursor": ... }`
 *
 * 为什么用扁平 `{code, message}` 而不是 `{error:{code,message}}`：
 * 指南 7.7 的示例本身就是扁平结构（`{"error":"Device not found","code":"DEVICE_NOT_FOUND"}`），
 * 且 M0~M4 已有的 5 条路由（/livez /readyz /health /api/version /api/chat）用的就是扁平 `{code, message}`。
 * 统一成扁平才能做到「老路由零回归 + 新路由同一套错误处理」，避免前端要按路径分支解析。
 */
export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export interface JsonInit {
  status?: number;
  headers?: Record<string, string>;
}

/**
 * 成功响应。
 *
 * 一律带 `cache-control: no-store`：这些接口返回的是遥测、台账、任务等实时视图，
 * 一旦被浏览器或中间代理缓存，前端轮询（遥测趋势图每 5 s 一次）拿到的还是旧快照，
 * 表现为「图表不刷新」而数据其实一直在变。调用方显式传入的 headers 优先。
 */
export function jsonResponse(body: unknown, init: JsonInit = {}): Response {
  return Response.json(body, {
    status: init.status ?? 200,
    headers: { "cache-control": "no-store", ...(init.headers ?? {}) },
  });
}

/**
 * 错误响应。
 * 用 `Response.json` 而不是手写 `new Response(JSON.stringify(...))`，是为了让老路由
 * （http-server 的 404/500）在改造后字节级不变（content-type 完全一致）。
 */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: unknown,
  headers?: Record<string, string>,
): Response {
  const body: Record<string, unknown> = { code, message };
  if (details !== undefined) body.details = details;
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

export interface PageBody<T> {
  items: T[];
  count: number;
  /** 过滤后的总条数；游标型接口拿不到真实总数时给 null，绝不填成分页大小 */
  total: number | null;
  /** 游标分页的下一页游标；非游标分页或没有下一页时为 null */
  nextCursor: string | number | null;
}

/**
 * 列表信封。
 * `count` 是本页条数，`total` 是过滤后的总条数（截断前），两者不同才不会让前端误判「只有这么多」。
 */
export function pageBody<T>(
  items: T[],
  total: number | null,
  nextCursor?: string | number | null,
): PageBody<T> {
  return {
    items,
    count: items.length,
    total,
    nextCursor: nextCursor ?? null,
  };
}

export function pageResponse<T>(
  items: T[],
  total: number | null,
  nextCursor?: string | number | null,
): Response {
  return jsonResponse(pageBody(items, total, nextCursor));
}
