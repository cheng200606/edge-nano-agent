/**
 * 路由层单测：`byMethod` 分派、405 + Allow、404、参数解析、具体度优先。
 *
 * 这些是「路由表写错就很难查」的地方：
 *   - 405 没有 Allow 头 → 前端不知道能用什么方法
 *   - 具体度不排序 → batch-tags 被 :deviceId 吞掉（指南常见坑第 4 条）
 *   - 参数不校验 → %2F 解出 / 造成路径穿越（指南常见坑第 5 条）
 */
import { describe, expect, test } from "bun:test";

import { API_CODES } from "./errors";
import { jsonResponse } from "./responses";
import {
  byMethod,
  createRouter,
  flattenRoutes,
  matchRoute,
  prefixHttpRoutes,
  routeSpecificity,
} from "./routing";
import type { ErrorBody } from "./test-support";

describe("matchRoute 路径参数", () => {
  test("命中并解析 :id，多余/不足段数都不匹配", () => {
    expect(matchRoute("/products/:productId/devices", "/products/p1/devices")).toEqual({
      productId: "p1",
    });
    expect(matchRoute("/products/:productId", "/products/p1/devices")).toBeNull();
    expect(matchRoute("/products/:productId", "/products")).toBeNull();
    expect(matchRoute("/products", "/products")).toEqual({});
  });

  test("参数值经过 decodeURIComponent", () => {
    expect(matchRoute("/products/:productId", "/products/p%201")).toEqual({ productId: "p 1" });
  });

  test("坏编码不抛异常（留给参数校验回 400，而不是 500）", () => {
    const params = matchRoute("/products/:productId", "/products/%zz");
    expect(params).toEqual({ productId: "%zz" });
  });

  test("字面段必须完全相等", () => {
    expect(matchRoute("/products", "/devices")).toBeNull();
  });
});

describe("routeSpecificity 具体度", () => {
  test("字面段比参数段具体：batch-tags 必须排在 :deviceId 前面", () => {
    const literal = routeSpecificity("/products/:productId/devices/batch-tags");
    const param = routeSpecificity("/products/:productId/devices/:deviceId");
    expect(literal).toBeGreaterThan(param);
  });
});

describe("createRouter 分派", () => {
  const routes = [
    byMethod("/products/:productId/devices/:deviceId", {
      GET: async (_req, params) => jsonResponse({ hit: "device", params }),
    }),
    byMethod("/products/:productId/devices/batch-tags", {
      POST: async (_req, params) => jsonResponse({ hit: "batch-tags", params }),
    }),
    byMethod("/products/:productId", {
      GET: async () => jsonResponse({ ok: true }),
      PATCH: async () => jsonResponse({ ok: true }),
    }),
  ];
  const router = createRouter(routes);

  test("同一路径不同方法命中各自 handler", async () => {
    const res = await router.handle(
      new Request("http://127.0.0.1:3000/products/p1/devices/batch-tags", { method: "POST" }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hit: string }).hit).toBe("batch-tags");
  });

  test("字面段路由不会被 :deviceId 抢走", async () => {
    const res = await router.handle(
      new Request("http://127.0.0.1:3000/products/p1/devices/d9", { method: "GET" }),
    );
    expect(((await res.json()) as { hit: string }).hit).toBe("device");
  });

  test("路径存在但方法不对 → 405 + Allow（升序）+ code", async () => {
    const res = await router.handle(
      new Request("http://127.0.0.1:3000/products/p1", { method: "DELETE" }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, PATCH");
    const body = (await res.json()) as ErrorBody;
    expect(body.code).toBe(API_CODES.METHOD_NOT_ALLOWED);
    expect(body.details?.allow).toEqual(["GET", "PATCH"]);
  });

  test("路径不存在 → 404 + code NOT_FOUND", async () => {
    const res = await router.handle(
      new Request("http://127.0.0.1:3000/products/p1/nope", { method: "GET" }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as ErrorBody;
    expect(body.code).toBe(API_CODES.NOT_FOUND);
    expect(body.message).toContain("no route for GET /products/p1/nope");
  });

  test("非法路径参数（.. / 编码斜杠）→ 400 INVALID_PATH_PARAM", async () => {
    for (const path of ["/products/..%2Fetc/devices/d1", "/products/a%2Fb", "/products/x%5Cy"]) {
      const res = await router.handle(
        new Request(`http://127.0.0.1:3000${path}`, { method: "GET" }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.code).toBe(API_CODES.INVALID_PATH_PARAM);
    }
  });

  test("重复 pattern 在构造期就炸（不会变成线上偶发 405）", () => {
    expect(() =>
      createRouter([
        byMethod("/a", { GET: async () => jsonResponse({}) }),
        byMethod("/a", { POST: async () => jsonResponse({}) }),
      ]),
    ).toThrow(/duplicate route pattern/);
  });

  test("空方法表 / 相对 pattern 在构造期就炸", () => {
    expect(() => createRouter([byMethod("/a", {})])).toThrow(/no method handlers/);
    expect(() => createRouter([byMethod("a", { GET: async () => jsonResponse({}) })])).toThrow(
      /must start with/,
    );
  });

  test("describe / flattenRoutes 给出可验收的路由清单", () => {
    expect(router.describe().map((route) => route.pattern)).toContain("/products/:productId");
    const flat = flattenRoutes(routes);
    expect(flat).toContainEqual(["PATCH", "/products/:productId"]);
    // 每个 pattern 只出现一次，方法不重复
    const seen = new Set(flat.map(([method, pattern]) => `${method} ${pattern}`));
    expect(seen.size).toBe(flat.length);
  });
});

describe("prefixHttpRoutes", () => {
  test("统一加前缀，且不修改原路由表", () => {
    const original = [byMethod("/products", { GET: async () => jsonResponse({}) })];
    const prefixed = prefixHttpRoutes("/api", original);
    expect(prefixed[0].pattern).toBe("/api/products");
    expect(original[0].pattern).toBe("/products");
    expect(prefixed[0].allowedMethods()).toEqual(["GET"]);
  });
});
