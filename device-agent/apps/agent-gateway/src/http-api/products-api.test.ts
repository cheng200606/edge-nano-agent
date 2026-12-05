/**
 * 产品 REST 单测：列表 / 创建 / 详情 / 更新 / 删除 / 发布 / 501 版本历史。
 *
 * 每个正常路径都配一个错误分支（400 / 404 / 409 / 501），
 * 因为路由层最容易漏的正是「不存在的资源」与「非法入参」。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { ProductView } from "./resource-lookup";
import type { ErrorBody } from "./test-support";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";

let fx: ApiFixture;

beforeAll(() => {
  fx = createApiFixture();
});

afterAll(() => {
  fx.dispose();
});

interface ListBody {
  items: ProductView[];
  count: number;
  total: number | null;
  nextCursor: string | number | null;
}

describe("GET /api/products", () => {
  test("空库返回空列表（count/total 都是 0，不是 null）", async () => {
    const { status, json } = await callApi<ListBody>(fx.router, "GET", "/api/products");
    expect(status).toBe(200);
    expect(json.items).toEqual([]);
    expect(json.count).toBe(0);
    expect(json.total).toBe(0);
  });

  test("非法 limit → 400 INVALID_QUERY_PARAM", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "GET", "/api/products?limit=0");
    expect(status).toBe(400);
    expect(json.code).toBe("INVALID_QUERY_PARAM");
    expect(json.details?.field).toBe("limit");
  });
});

describe("POST /api/products", () => {
  test("创建成功 → 201 + Location + 返回完整产品", async () => {
    const { status, headers, json } = await callApi<ProductView>(
      fx.router,
      "POST",
      "/api/products",
      {
        id: "p-office",
        name: "office ac",
        description: "air conditioner",
      },
    );
    expect(status).toBe(201);
    expect(headers.get("location")).toBe("/api/products/p-office");
    expect(json.id).toBe("p-office");
    expect(json.version).toBe(1);
    expect(json.lifecycleStatus).toBe("developing");
    expect(json.deviceCount).toBe(0);
  });

  test("重复创建 → 409 PRODUCT_ALREADY_EXISTS", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "POST", "/api/products", {
      id: "p-office",
      name: "duplicate",
    });
    expect(status).toBe(409);
    expect(json.code).toBe("PRODUCT_ALREADY_EXISTS");
    expect(json.details?.productId).toBe("p-office");
  });

  test("非法产品 ID（含 /）→ 400 VALIDATION_FAILED，且 details 指明字段", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "POST", "/api/products", {
      id: "bad/id",
      name: "x",
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details?.field).toBe("id");
  });

  test("未知字段 → 400 并列出 allowedFields", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "POST", "/api/products", {
      id: "p-x",
      name: "x",
      nmae: "typo",
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details?.unsupportedFields).toEqual(["nmae"]);
  });

  test("非法 deviceSpec → 400 且带 zod 字段路径", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "POST", "/api/products", {
      id: "p-bad-spec",
      name: "x",
      deviceSpec: { commands: { power: { description: "x", parameters: {} } } },
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    const details = json.details as { issues?: Array<{ path: string }> };
    expect(Array.isArray(details.issues)).toBe(true);
    expect(details.issues?.length).toBeGreaterThan(0);
  });
});

describe("GET / PATCH / DELETE /api/products/:productId", () => {
  test("详情带 deviceCount", async () => {
    fx.service.registerDevice("dev-1", "p-office");
    const { status, json } = await callApi<ProductView>(fx.router, "GET", "/api/products/p-office");
    expect(status).toBe(200);
    expect(json.deviceCount).toBe(1);
    expect(json.name).toBe("office ac");
  });

  test("不存在的产品 → 404 PRODUCT_NOT_FOUND", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "GET", "/api/products/ghost");
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });

  test("PATCH 改名 → 200 且 version 不变", async () => {
    const { status, json } = await callApi<ProductView>(
      fx.router,
      "PATCH",
      "/api/products/p-office",
      { name: "office ac v2" },
    );
    expect(status).toBe(200);
    expect(json.name).toBe("office ac v2");
    expect(json.version).toBe(1);
  });

  test("PATCH 空 body → 400 NO_FIELDS_TO_UPDATE", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "PATCH",
      "/api/products/p-office",
      {},
    );
    expect(status).toBe(400);
    expect(json.code).toBe("NO_FIELDS_TO_UPDATE");
  });

  test("PATCH 不存在 → 404", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "PATCH", "/api/products/ghost", {
      name: "x",
    });
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });
});

describe("POST /api/products/:productId/publish", () => {
  test("发布把 version +1（第二次发布 = 3）", async () => {
    const first = await callApi<{ version: number }>(
      fx.router,
      "POST",
      "/api/products/p-office/publish",
      { note: "first release" },
    );
    expect(first.status).toBe(200);
    expect(first.json.version).toBe(2);
    const second = await callApi<{ version: number }>(
      fx.router,
      "POST",
      "/api/products/p-office/publish",
    );
    expect(second.json.version).toBe(3);
    expect(fx.service.getProduct("p-office")?.lifecycleStatus).toBe("published");
  });

  test("发布不存在的产品 → 404", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/ghost/publish",
    );
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });

  test("版本历史读取未实现 → 501 PRODUCT_VERSIONS_NOT_IMPLEMENTED（不返回假数据）", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p-office/versions",
    );
    expect(status).toBe(501);
    expect(json.code).toBe("PRODUCT_VERSIONS_NOT_IMPLEMENTED");
    expect(json.code).not.toBe("NOT_IMPLEMENTED");
  });
});

describe("DELETE /api/products/:productId", () => {
  test("删除成功 → 200，再查 404", async () => {
    await callApi(fx.router, "POST", "/api/products", { id: "p-temp", name: "temp" });
    const del = await callApi<{ deleted: boolean }>(fx.router, "DELETE", "/api/products/p-temp");
    expect(del.status).toBe(200);
    expect(del.json.deleted).toBe(true);
    const again = await callApi<ErrorBody>(fx.router, "GET", "/api/products/p-temp");
    expect(again.status).toBe(404);
  });

  test("重复删除 → 404", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "DELETE", "/api/products/p-temp");
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });

  test("方法不对 → 405 + Allow: GET, PATCH, DELETE", async () => {
    const { status, headers } = await callApi<ErrorBody>(
      fx.router,
      "PUT",
      "/api/products/p-office",
    );
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("DELETE, GET, PATCH");
  });
});
