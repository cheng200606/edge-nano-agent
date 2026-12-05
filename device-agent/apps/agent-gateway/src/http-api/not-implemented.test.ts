/**
 * 「表已存在但没有 service」的功能必须 501 + 明确 code。
 *
 * 这条测试是防回归的：最糟的实现是返回 `{ items: [] }`，
 * 前端会以为「没有工作流/定时任务」，用户会去建，然后发现保存不了。
 *
 * 同时这里做一次**契约清单校验**：指南 7.5 的路由必须都在表里注册过
 * （实现不了也要注册成 501，而不是让路径 404）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { ErrorBody } from "./test-support";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";

let fx: ApiFixture;

beforeAll(() => {
  fx = createApiFixture();
});

afterAll(() => {
  fx.dispose();
});

describe("工作流路由（LU-09 起为真实实现）", () => {
  test("指南 7.5 的工作流路径全部注册（接线前降级 501，接线后 200）", () => {
    const table = new Set(fx.router.table().map(([method, pattern]) => `${method} ${pattern}`));
    for (const entry of [
      "GET /api/workflows",
      "POST /api/workflows",
      "GET /api/workflows/:workflowId",
      "PUT /api/workflows/:workflowId",
      "DELETE /api/workflows/:workflowId",
      "POST /api/workflows/:workflowId/enable",
      "PATCH /api/workflows/:workflowId/enable",
      "GET /api/workflows/:workflowId/runs",
      "POST /api/workflows/:workflowId/runs",
      "GET /api/workflow-runs",
      "GET /api/workflow-runs/:runId",
      "GET /api/workflow-capabilities",
      "GET /api/tool-catalog",
    ]) {
      expect(table.has(entry)).toBe(true);
    }
  });

  test("DELETE /api/workflows → 405 + Allow: GET, POST（路径存在、方法不存在）", async () => {
    const { status, headers } = await callApi<ErrorBody>(fx.router, "DELETE", "/api/workflows");
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET, POST");
  });
});

describe("定时路由已接线（M8）", () => {
  test("指南 7.5 的定时路径全部注册", () => {
    const table = new Set(fx.router.table().map(([method, pattern]) => `${method} ${pattern}`));
    for (const entry of [
      "GET /api/timers",
      "POST /api/timers",
      "GET /api/timers/:timerId",
      "PATCH /api/timers/:timerId",
      "DELETE /api/timers/:timerId",
      "GET /api/timers/:timerId/runs",
      "GET /api/timers/events",
    ]) {
      expect(table.has(entry)).toBe(true);
    }
  });

  test("/timers/events 不被 /timers/:timerId 吞掉（405 而不是 404）", async () => {
    const { status, headers } = await callApi<ErrorBody>(fx.router, "DELETE", "/api/timers/events");
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET");
  });
});

describe("指南 7.5 契约清单", () => {
  test("核心路由都已注册（实现不了也必须存在）", () => {
    const table = new Set(fx.router.table().map(([method, pattern]) => `${method} ${pattern}`));
    const required = [
      "GET /api/products",
      "POST /api/products",
      "GET /api/products/:productId",
      "PATCH /api/products/:productId",
      "DELETE /api/products/:productId",
      "POST /api/products/:productId/publish",
      "GET /api/products/:productId/versions",
      "GET /api/products/:productId/devices",
      "POST /api/products/:productId/devices",
      "GET /api/products/:productId/devices/:deviceId",
      "PATCH /api/products/:productId/devices/:deviceId",
      "GET /api/products/:productId/devices/:deviceId/events",
      "GET /api/products/:productId/devices/:deviceId/tags",
      "POST /api/products/:productId/devices/:deviceId/tags",
      "POST /api/products/:productId/devices/batch-tags",
      "POST /api/products/:productId/devices/:deviceId/commands",
      "GET /api/products/:productId/devices/:deviceId/commands/:commandId",
      "GET /api/health",
      "GET /api/config",
      "PUT /api/config",
      "GET /api/workflows",
      "POST /api/workflows",
      "GET /api/timers",
      "GET /api/timers/events",
    ];
    for (const entry of required) {
      expect(table.has(entry)).toBe(true);
    }
  });

  test("路由表没有重复 pattern（重复会在构造期抛错，这里再确认一次）", () => {
    const patterns = fx.router.routes.map((route) => route.pattern);
    expect(new Set(patterns).size).toBe(patterns.length);
  });
});
