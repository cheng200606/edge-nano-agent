/**
 * 产品 REST 单测：列表 / 创建 / DeviceSpec 校验 / 详情 / 更新 / 删除 / 发布 / 版本历史。
 *
 * 每个正常路径都配一个错误分支（400 / 404 / 409 / 405），
 * 因为路由层最容易漏的正是「不存在的资源」与「非法入参」。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { ApplianceBank } from "../devices/appliance-bank";
import { readPublishedPowerCatalog } from "../devices/device-onboarding";
import { localDraft } from "./power-creation";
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

describe("POST /api/products/validate", () => {
  test("合法 DeviceSpec → 200 { ok: true, issues: [], deviceSpec }", async () => {
    const { status, json } = await callApi<{
      ok: boolean;
      issues: unknown[];
      deviceSpec: { name: string; description: string; properties: Record<string, unknown> };
    }>(fx.router, "POST", "/api/products/validate", {
      deviceSpec: { name: "thermostat" },
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.issues).toEqual([]);
    expect(json.deviceSpec.name).toBe("thermostat");
    expect(json.deviceSpec.description).toBe("");
    expect(json.deviceSpec.properties).toEqual({});
  });

  test("非法 DeviceSpec → 200 { ok: false, issues }（不是 400）", async () => {
    const { status, json } = await callApi<{
      ok: boolean;
      issues: Array<{ path: string; message: string }>;
    }>(fx.router, "POST", "/api/products/validate", {
      deviceSpec: { name: "thermostat", properties: { power: { type: "bool", enum: ["on"] } } },
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(false);
    expect(json.issues.length).toBeGreaterThan(0);
    expect(json.issues[0]?.path).toBe("properties.power.enum");
    expect(typeof json.issues[0]?.message).toBe("string");
  });

  test("telemetry 旧字段按 properties 兼容校验", async () => {
    const { status, json } = await callApi<{
      ok: boolean;
      deviceSpec: { properties: Record<string, { type: string }> };
    }>(fx.router, "POST", "/api/products/validate", {
      deviceSpec: { name: "legacy", telemetry: { temperature: { type: "float" } } },
    });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.deviceSpec.properties.temperature?.type).toBe("float");
  });

  test("缺 deviceSpec → 400 VALIDATION_FAILED", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/validate",
      {},
    );
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details?.field).toBe("deviceSpec");
  });

  test("未知字段 → 400 并列出 allowedFields", async () => {
    const { status, json } = await callApi<ErrorBody>(fx.router, "POST", "/api/products/validate", {
      deviceSpec: { name: "x" },
      extra: true,
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details?.unsupportedFields).toEqual(["extra"]);
  });

  test("坏 JSON / 非对象 body → 400（请求本身非法）", async () => {
    const badJson = await callApi<ErrorBody>(fx.router, "POST", "/api/products/validate", "{");
    expect(badJson.status).toBe(400);
    expect(badJson.json.code).toBe("INVALID_JSON");

    const arrayBody = await callApi<ErrorBody>(fx.router, "POST", "/api/products/validate", []);
    expect(arrayBody.status).toBe(400);
    expect(arrayBody.json.code).toBe("VALIDATION_FAILED");
  });

  test("GET /api/products/validate 是 405（字面量优先，不当成产品 ID）", async () => {
    const { status, headers, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/validate",
    );
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("POST");
    expect(json.code).toBe("METHOD_NOT_ALLOWED");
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

  test("GET versions 读取版本历史（version DESC，含 note/deviceSpec/createdAt）", async () => {
    const { status, json } = await callApi<{
      productId: string;
      count: number;
      versions: Array<{
        version: number;
        note: string;
        deviceSpec: unknown;
        createdAt: number;
      }>;
    }>(fx.router, "GET", "/api/products/p-office/versions");
    expect(status).toBe(200);
    expect(json.productId).toBe("p-office");
    expect(json.count).toBe(2);
    expect(json.versions.map((item) => item.version)).toEqual([3, 2]);
    expect(json.versions[0]?.note).toBe("");
    expect(json.versions[1]?.note).toBe("first release");
    expect(json.versions[0]?.deviceSpec).toBeDefined();
    expect(typeof json.versions[0]?.createdAt).toBe("number");
  });

  test("GET versions 支持 limit，且上限 200", async () => {
    const limited = await callApi<{ count: number; versions: Array<{ version: number }> }>(
      fx.router,
      "GET",
      "/api/products/p-office/versions?limit=1",
    );
    expect(limited.status).toBe(200);
    expect(limited.json.count).toBe(1);
    expect(limited.json.versions[0]?.version).toBe(3);

    const tooLarge = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p-office/versions?limit=201",
    );
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.json.code).toBe("INVALID_QUERY_PARAM");
  });

  test("GET versions 产品不存在 → 404 PRODUCT_NOT_FOUND", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/ghost/versions",
    );
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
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

test("simulation requires a valid rating and explicit permission before automatic shedding", async () => {
  const create = (id: string, rated: number, priority: number, allowShedding: boolean) =>
    callApi(fx.router, "POST", "/api/products", {
      id,
      name: id,
      metadata: { powerSimulation: { rated, priority, allowShedding } },
    });
  expect((await create("fan", 500, 2, true)).status).toBe(409);
  expect((await create("sim-ac", 0, 2, true)).status).toBe(400);
  expect((await create("sim-ac", 1500, 2, false)).status).toBe(400);
  expect((await create("sim-ac", 1500, 0, true)).status).toBe(400);
  const catalog = () => readPublishedPowerCatalog(fx.handle);
  const bank = new ApplianceBank(["light", "router", "desk", "fan"], () => 1000, catalog);
  expect(bank.recognizes("sim-ac")).toBe(false);
  expect(localDraft("model", "创建空调模型，额定功率1.5千瓦")).toMatchObject({
    simulation: { rated: 1500, priority: 2 },
  });
  expect((await create("sim-ac", 1500, 2, true)).status).toBe(201);
  expect(bank.change({ action: "add", model: "sim-ac" })).toBe(true);
  expect(bank.snapshot().totalPowerW).toBe(1900);
  bank.sample(1000);
  bank.sample(2000);
  const event = bank.sample(3000).event;
  expect(bank.apply(event?.payload.episodeId, "5", "test-ac", 3100)).toBe(true);
  const result = bank.sample(4000);
  expect(result.audit?.status).toBe("verified");
  expect(result.inventory.totalPowerW).toBe(400);
  expect(result.inventory.units[4]).toMatchObject({ on: false, watts: 0, rated: 1500 });
  expect((await create("sim-protected", 1500, 1, false)).status).toBe(201);
  const protectedBank = new ApplianceBank(["desk", "sim-protected"], () => 1000, catalog);
  expect(protectedBank.snapshot().targets).toEqual([]);
});
