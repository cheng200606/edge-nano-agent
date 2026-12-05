/**
 * 设备 / 事件 / 标签 / 命令 REST 单测。
 *
 * 重点覆盖四类「写对了才算实现」的语义：
 *   1. 注册幂等（201 → 200，不重复建行）
 *   2. 游标分页（设备按 id 升序 cursor；事件按 id 降序 beforeId）
 *   3. 越权 403 与不存在 404 的区分（跨产品 deviceId）
 *   4. 命令下发返回 pending（MQTT 断着也是 pending），台账可回查
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { CommandView, DeviceEventView, DeviceView, ProductView } from "./resource-lookup";
import type { ErrorBody } from "./test-support";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";

let fx: ApiFixture;

interface ListBody<T> {
  items: T[];
  count: number;
  total: number | null;
  nextCursor: string | number | null;
}

beforeAll(() => {
  fx = createApiFixture();
  fx.service.upsertProduct({ id: "p1", name: "smart plug" });
  fx.service.upsertProduct({ id: "p2", name: "other product" });
  fx.service.upsertProduct({ id: "p-archived", name: "old", lifecycleStatus: "archived" });
});

afterAll(() => {
  fx.dispose();
});

describe("POST/GET /api/products/:productId/devices", () => {
  test("注册设备 → 201；重复注册 → 200（幂等，不新增行）", async () => {
    const first = await callApi<DeviceView>(fx.router, "POST", "/api/products/p1/devices", {
      deviceId: "d1",
    });
    expect(first.status).toBe(201);
    expect(first.json.id).toBe("d1");
    expect(first.json.status).toBe("offline");
    const second = await callApi<DeviceView>(fx.router, "POST", "/api/products/p1/devices", {
      deviceId: "d1",
    });
    expect(second.status).toBe(200);
    expect(fx.service.listDevices("p1").filter((row) => row.id === "d1").length).toBe(1);
  });

  test("注册到不存在的产品 → 404", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/ghost/devices",
      {
        deviceId: "d9",
      },
    );
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });

  test("非法 deviceId（含空格）→ 400 VALIDATION_FAILED", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/p1/devices",
      {
        deviceId: "bad id",
      },
    );
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
  });

  test("设备列表按 id 升序 + limit 截断 + nextCursor 续页", async () => {
    for (const id of ["d2", "d3", "d4"]) {
      fx.service.registerDevice(id, "p1");
    }
    const page1 = await callApi<ListBody<DeviceView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices?limit=2",
    );
    expect(page1.status).toBe(200);
    expect(page1.json.items.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(page1.json.total).toBe(4);
    expect(page1.json.nextCursor).toBe("d2");

    const page2 = await callApi<ListBody<DeviceView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices?limit=2&cursor=d2",
    );
    expect(page2.json.items.map((d) => d.id)).toEqual(["d3", "d4"]);
    expect(page2.json.nextCursor).toBeNull();
  });

  test("status 过滤 + 非法 status → 400", async () => {
    fx.service.updateStatus("p1", "d1", "online");
    const online = await callApi<ListBody<DeviceView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices?status=online",
    );
    expect(online.json.items.map((d) => d.id)).toEqual(["d1"]);
    const bad = await callApi<ErrorBody>(fx.router, "GET", "/api/products/p1/devices?status=down");
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe("INVALID_QUERY_PARAM");
  });

  test("未知产品的设备列表 → 404（不是空列表）", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/ghost/devices",
    );
    expect(status).toBe(404);
    expect(json.code).toBe("PRODUCT_NOT_FOUND");
  });
});

describe("GET/PATCH /api/products/:productId/devices/:deviceId", () => {
  test("详情带 tagIds（没有标签时是空数组）", async () => {
    const { status, json } = await callApi<DeviceView>(
      fx.router,
      "GET",
      "/api/products/p1/devices/d1",
    );
    expect(status).toBe(200);
    expect(json.tagIds).toEqual([]);
  });

  test("不存在的设备 → 404 DEVICE_NOT_FOUND", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p1/devices/ghost",
    );
    expect(status).toBe(404);
    expect(json.code).toBe("DEVICE_NOT_FOUND");
  });

  test("设备绑在别的产品下 → 403 DEVICE_FORBIDDEN（不是 404）", async () => {
    fx.service.registerDevice("d-foreign", "p2");
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p1/devices/d-foreign",
    );
    expect(status).toBe(403);
    expect(json.code).toBe("DEVICE_FORBIDDEN");
    expect(json.details?.boundProductId).toBe("p2");
  });

  test("PATCH status / desiredState 生效并回读", async () => {
    const { status, json } = await callApi<DeviceView>(
      fx.router,
      "PATCH",
      "/api/products/p1/devices/d1",
      { status: "online", desiredState: { power: "on" } },
    );
    expect(status).toBe(200);
    expect(json.status).toBe("online");
    expect(json.desiredState).toEqual({ power: "on" });
  });

  test("PATCH 不支持的字段（name）→ 400 并列出 allowedFields", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "PATCH",
      "/api/products/p1/devices/d1",
      { name: "renamed" },
    );
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details?.unsupportedFields).toEqual(["name"]);
  });

  test("PATCH 空 body → 400 NO_FIELDS_TO_UPDATE", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "PATCH",
      "/api/products/p1/devices/d1",
      {},
    );
    expect(status).toBe(400);
    expect(json.code).toBe("NO_FIELDS_TO_UPDATE");
  });
});

describe("GET /api/products/:productId/devices/:deviceId/events（beforeId 游标）", () => {
  test("按 id 降序返回，nextCursor 是最后一条 id", async () => {
    for (let i = 0; i < 5; i += 1) {
      fx.service.logEvent({
        productId: "p1",
        deviceId: "d1",
        type: "telemetry",
        summary: `t${i}`,
      });
    }
    const page1 = await callApi<ListBody<DeviceEventView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices/d1/events?limit=2",
    );
    expect(page1.status).toBe(200);
    expect(page1.json.items.length).toBe(2);
    const ids = page1.json.items.map((e) => e.id);
    expect(ids[0]).toBeGreaterThan(ids[1] as number);
    expect(page1.json.nextCursor).toBe(ids[1] as number);
    // total 需要 COUNT 门面，未知就给 null，不编数字
    expect(page1.json.total).toBeNull();

    const page2 = await callApi<ListBody<DeviceEventView>>(
      fx.router,
      "GET",
      `/api/products/p1/devices/d1/events?limit=2&beforeId=${ids[1]}`,
    );
    expect(page2.json.items.length).toBe(2);
    expect(page2.json.items[0]?.id).toBeLessThan(ids[1] as number);
  });

  test("非法 beforeId / limit → 400 INVALID_QUERY_PARAM", async () => {
    for (const query of ["beforeId=0", "beforeId=abc", "limit=1000"]) {
      const { status, json } = await callApi<ErrorBody>(
        fx.router,
        "GET",
        `/api/products/p1/devices/d1/events?${query}`,
      );
      expect(status).toBe(400);
      expect(json.code).toBe("INVALID_QUERY_PARAM");
    }
  });

  test("设备不存在 → 404", async () => {
    const { status } = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p1/devices/ghost/events",
    );
    expect(status).toBe(404);
  });
});

describe("标签：单设备 + 多设备批量", () => {
  test("POST tags → 201；GET 能读回；重复打标 added=0", async () => {
    const created = await callApi<{ added: number; tagIds: string[] }>(
      fx.router,
      "POST",
      "/api/products/p1/devices/d1/tags",
      { tags: ["vip", "floor-1"] },
    );
    expect(created.status).toBe(201);
    expect(created.json.added).toBe(2);
    // 持久化层的标签标识是 tag_id（新建时为 tag-<name>），HTTP 层原样透出
    expect([...created.json.tagIds].sort()).toEqual(["tag-floor-1", "tag-vip"]);

    const again = await callApi<{ added: number }>(
      fx.router,
      "POST",
      "/api/products/p1/devices/d1/tags",
      { tag: "vip" },
    );
    expect(again.json.added).toBe(0);

    const list = await callApi<{ tagIds: string[]; count: number }>(
      fx.router,
      "GET",
      "/api/products/p1/devices/d1/tags",
    );
    expect(list.json.count).toBe(2);
  });

  test("按 tagId 过滤设备列表", async () => {
    const { json } = await callApi<ListBody<DeviceView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices?tagId=tag-vip",
    );
    expect(json.items.map((d) => d.id)).toEqual(["d1"]);
  });

  test("POST 空标签 → 400", async () => {
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/p1/devices/d1/tags",
      {},
    );
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
  });

  test("batch-tags 命中字面段路由（不会被 :deviceId 抢走）", async () => {
    const { status, json } = await callApi<{ added: number }>(
      fx.router,
      "POST",
      "/api/products/p1/devices/batch-tags",
      { deviceIds: ["d2", "d3"], tags: ["batch"] },
    );
    expect(status).toBe(200);
    expect(json.added).toBe(2);
  });

  test("batch-tags 里有不存在的设备 → 404 且一个都没写", async () => {
    const before = (
      await callApi<{ tagIds: string[] }>(fx.router, "GET", "/api/products/p1/devices/d2/tags")
    ).json.tagIds.length;
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/p1/devices/batch-tags",
      { deviceIds: ["d2", "ghost"], tags: ["never-written"] },
    );
    expect(status).toBe(404);
    expect(json.code).toBe("DEVICE_NOT_FOUND");
    const after = (
      await callApi<{ tagIds: string[] }>(fx.router, "GET", "/api/products/p1/devices/d2/tags")
    ).json.tagIds.length;
    expect(after).toBe(before);
  });
});

describe("命令：下发与台账回查", () => {
  test("POST commands → 201 + status pending（MQTT 断着也是 pending），published=false", async () => {
    const { status, json } = await callApi<{
      commandId: string;
      status: string;
      published: boolean;
      deadlineAt: number;
    }>(fx.router, "POST", "/api/products/p1/devices/d1/commands", {
      command: "set_brightness",
      input: { brightness: 80 },
      timeoutMs: 1000,
      requestedBy: "curl",
    });
    expect(status).toBe(201);
    expect(json.status).toBe("pending");
    expect(json.published).toBe(false);
    expect(json.deadlineAt).toBeGreaterThan(Date.now());
  });

  test("GET command 能回查台账（pending → 仍是 pending，未完成）", async () => {
    const created = await callApi<{ commandId: string }>(
      fx.router,
      "POST",
      "/api/products/p1/devices/d1/commands",
      { command: "switch_on" },
    );
    const { status, json } = await callApi<CommandView>(
      fx.router,
      "GET",
      `/api/products/p1/devices/d1/commands/${created.json.commandId}`,
    );
    expect(status).toBe(200);
    expect(json.status).toBe("pending");
    expect(json.command).toBe("switch_on");
    expect(json.input).toEqual({});
  });

  test("未知命令 / 跨设备查命令 → 404 COMMAND_NOT_FOUND", async () => {
    const missing = await callApi<ErrorBody>(
      fx.router,
      "GET",
      "/api/products/p1/devices/d1/commands/cmd-nope",
    );
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("COMMAND_NOT_FOUND");

    const created = await callApi<{ commandId: string }>(
      fx.router,
      "POST",
      "/api/products/p1/devices/d1/commands",
      { command: "switch_off" },
    );
    const wrongDevice = await callApi<ErrorBody>(
      fx.router,
      "GET",
      `/api/products/p1/devices/d2/commands/${created.json.commandId}`,
    );
    expect(wrongDevice.status).toBe(404);
  });

  test("归档产品下发命令 → 403 PRODUCT_ARCHIVED", async () => {
    fx.service.registerDevice("d-old", "p-archived");
    const { status, json } = await callApi<ErrorBody>(
      fx.router,
      "POST",
      "/api/products/p-archived/devices/d-old/commands",
      { command: "switch_on" },
    );
    expect(status).toBe(403);
    expect(json.code).toBe("PRODUCT_ARCHIVED");
  });

  test("非法命令名 / 非法 timeoutMs → 400", async () => {
    for (const body of [
      { command: "bad command" },
      { command: "switch_on", timeoutMs: 10 },
      { command: "switch_on", input: "not-an-object" },
    ]) {
      const { status, json } = await callApi<ErrorBody>(
        fx.router,
        "POST",
        "/api/products/p1/devices/d1/commands",
        body,
      );
      expect(status).toBe(400);
      expect(json.code).toBe("VALIDATION_FAILED");
    }
  });

  test("产品详情 deviceCount 与设备列表一致（跨模块一致性）", async () => {
    const product = await callApi<ProductView>(fx.router, "GET", "/api/products/p1");
    const devices = await callApi<ListBody<DeviceView>>(
      fx.router,
      "GET",
      "/api/products/p1/devices",
    );
    expect(product.json.deviceCount).toBe(devices.json.items.length);
  });
});
