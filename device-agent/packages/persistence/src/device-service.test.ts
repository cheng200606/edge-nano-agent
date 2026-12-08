/**
 * DeviceService 单测：不用 mock，起一个真临时库跑迁移。
 *
 * 覆盖指南 3.4.3 的四个易错点：
 *   a) 设备注册幂等      b) 事件游标分页
 *   c) 状态更新带 last_seen  d) 删除产品事务级联
 * 另外覆盖命令台账三态与 timeout 轮询。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "./db/client";
import { countUserTables, ensureSchema } from "./db/schema-lifecycle";
import { DeviceService, DeviceServiceError } from "./device-service";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "drizzle");

let dir = "";
let handle: DatabaseHandle;
let svc: DeviceService;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "da-svc-"));
  handle = openDatabase({ path: join(dir, "test.sqlite") });
  ensureSchema(handle, migrationsFolder);
  svc = new DeviceService(handle);
});

afterAll(() => {
  try {
    svc.dispose();
  } catch {
    // ignore
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 上 WAL 句柄可能短暂占用
  }
});

describe("建表", () => {
  test("29 张业务表就绪", () => {
    expect(countUserTables(handle)).toBe(29);
  });

  test("checkHealth 只做 SELECT 1", () => {
    const h = svc.checkHealth();
    expect(h.ready).toBe(true);
    expect(typeof h.latencyMs).toBe("number");
  });
});

describe("产品 CRUD", () => {
  test("upsertProduct 新建后 getProduct 能取到", () => {
    const p = svc.upsertProduct({ id: "p1", name: "智能插座" });
    expect(p.id).toBe("p1");
    expect(p.version).toBe(1);
    expect(p.lifecycleStatus).toBe("developing");
    expect(svc.getProduct("p1")?.name).toBe("智能插座");
  });

  test("upsertProduct 幂等更新，不递增 version", () => {
    svc.upsertProduct({ id: "p1", name: "智能插座 v2" });
    const p = svc.getProduct("p1");
    expect(p?.name).toBe("智能插座 v2");
    expect(p?.version).toBe(1);
  });

  test("publishProduct 递增 version 并留版本快照", () => {
    const r = svc.publishProduct("p1", "首次发布");
    expect(r.version).toBe(2);
    expect(svc.getProduct("p1")?.lifecycleStatus).toBe("published");
  });

  test("listProducts 按 id 升序", () => {
    svc.upsertProduct({ id: "p0", name: "A" });
    const ids = svc.listProducts().map((p) => p.id);
    expect(ids).toEqual([...ids].sort());
  });

  test("非法产品 ID 被 schema check 拒绝", () => {
    expect(() => svc.upsertProduct({ id: "bad/id", name: "x" })).toThrow();
  });
});

describe("产品版本历史", () => {
  test("listProductVersions 按 version 降序，产品不存在返回 undefined", () => {
    svc.upsertProduct({ id: "p-versions", name: "版本测试" });
    expect(svc.listProductVersions("p-versions")).toEqual([]);

    svc.publishProduct("p-versions", "v2");
    svc.publishProduct("p-versions", "v3");
    const versions = svc.listProductVersions("p-versions");
    expect(versions?.map((row) => row.version)).toEqual([3, 2]);
    expect(versions?.[0]?.note).toBe("v3");
    expect(versions?.[1]?.note).toBe("v2");
    expect(svc.listProductVersions("p-versions", 1)).toHaveLength(1);
    expect(svc.listProductVersions("no-such-product")).toBeUndefined();
  });
});

describe("设备注册幂等", () => {
  test("首次注册 created=true", () => {
    const r = svc.registerDevice("dev-1", "p1", { fw: "1.0" });
    expect(r.created).toBe(true);
    expect(r.device.status).toBe("offline");
  });

  test("重复注册 created=false 且不新增行", () => {
    const before = svc.listDevices("p1").length;
    const r = svc.registerDevice("dev-1", "p1");
    expect(r.created).toBe(false);
    expect(svc.listDevices("p1").length).toBe(before);
  });

  test("同一 deviceId 绑定到别的产品被拒绝", () => {
    svc.upsertProduct({ id: "p2", name: "B" });
    expect(() => svc.registerDevice("dev-1", "p2")).toThrow(DeviceServiceError);
    try {
      svc.registerDevice("dev-1", "p2");
    } catch (err) {
      expect((err as DeviceServiceError).code).toBe("DEVICE_ALREADY_BOUND");
    }
  });

  test("产品不存在时报 PRODUCT_NOT_FOUND", () => {
    try {
      svc.registerDevice("dev-x", "nope");
    } catch (err) {
      expect((err as DeviceServiceError).code).toBe("PRODUCT_NOT_FOUND");
    }
  });
});

describe("状态影子更新", () => {
  test("updateStatus 同时写 status 与 last_seen_at", () => {
    const before = svc.getDeviceInProduct("p1", "dev-1")?.lastSeenAt ?? 0;
    svc.updateStatus("p1", "dev-1", "online", { temp: 42 });
    const d = svc.getDeviceInProduct("p1", "dev-1");
    expect(d?.status).toBe("online");
    expect(d?.lastSeenAt).toBeGreaterThanOrEqual(before);
    expect((d?.reportedState as { temp?: number } | undefined)?.temp).toBe(42);
  });

  test("updateDesiredState 只改期望值", () => {
    svc.updateDesiredState("p1", "dev-1", { mode: "eco" });
    const d = svc.getDeviceInProduct("p1", "dev-1");
    expect((d?.desiredState as { mode?: string } | undefined)?.mode).toBe("eco");
    expect((d?.reportedState as { temp?: number } | undefined)?.temp).toBe(42);
  });
});

describe("事件与游标分页", () => {
  test("logEvent 落库并返回自增 id", () => {
    const id = svc.logEvent({
      productId: "p1",
      deviceId: "dev-1",
      type: "telemetry",
      summary: "t=42",
      detail: { temp: 42 },
    });
    expect(id).toBeGreaterThan(0);
  });

  test("游标分页不重不漏", () => {
    for (let i = 0; i < 9; i += 1) {
      svc.logEvent({ productId: "p1", deviceId: "dev-1", type: "telemetry", summary: `n${i}` });
    }
    const page1 = svc.listDeviceEventsInProduct("p1", "dev-1", 5);
    expect(page1).toHaveLength(5);
    const page2 = svc.listDeviceEventsInProduct("p1", "dev-1", 5, page1[4].id);
    expect(page2).toHaveLength(5);
    const overlap = page1.filter((a) => page2.some((b) => b.id === a.id));
    expect(overlap).toHaveLength(0);
  });

  test("listDeviceEventsAfter 只返回 id > afterId 的升序行，且按产品/设备过滤", () => {
    svc.upsertProduct({ id: "p-events-after", name: "after" });
    svc.upsertProduct({ id: "p-events-empty", name: "empty" });
    svc.registerDevice("dev-after-a", "p-events-after");
    svc.registerDevice("dev-after-b", "p-events-after");

    const base = svc.logEvent({
      productId: "p-events-after",
      deviceId: "dev-after-a",
      type: "telemetry",
    });
    const a = svc.logEvent({
      productId: "p-events-after",
      deviceId: "dev-after-a",
      type: "telemetry",
    });
    // 别的产品的事件不能混进来（id 恰好夹在 a 和 b 之间）
    svc.logEvent({ productId: "p1", deviceId: "dev-1", type: "telemetry" });
    const b = svc.logEvent({
      productId: "p-events-after",
      deviceId: "dev-after-b",
      type: "telemetry",
    });

    const all = svc.listDeviceEventsAfter("p-events-after", undefined, base, 100);
    expect(all.map((row) => row.id)).toEqual([a, b]);
    expect(all.every((row) => row.id > base)).toBe(true);

    const onlyA = svc.listDeviceEventsAfter("p-events-after", "dev-after-a", base, 100);
    expect(onlyA.map((row) => row.id)).toEqual([a]);

    expect(svc.getMaxDeviceEventId("p-events-after")).toBe(b);
    expect(svc.getMaxDeviceEventId("p-events-after", "dev-after-a")).toBe(a);
    expect(svc.getMaxDeviceEventId("p-events-empty")).toBe(0);
  });

  test("cleanupDeviceEvents 只删过期数据", () => {
    const removed = svc.cleanupDeviceEvents(30, 100);
    expect(removed).toBe(0);
  });
});

describe("命令台账三态", () => {
  test("创建为 pending", () => {
    const cmd = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "set_mode",
      input: { mode: "eco" },
      deadlineAt: Date.now() + 60_000,
    });
    expect(cmd.status).toBe("pending");
  });

  test("回执到达 pending → completed", () => {
    const cmd = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "turn_on",
      deadlineAt: Date.now() + 60_000,
    });
    const done = svc.completeCommand(cmd.id, true, { ok: true });
    expect(done.status).toBe("completed");
    expect(done.completedAt).not.toBeNull();
  });

  test("失败回执 pending → failed 并记录错误码", () => {
    const cmd = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "turn_off",
      deadlineAt: Date.now() + 60_000,
    });
    const done = svc.completeCommand(cmd.id, false, undefined, {
      code: "DEVICE_REJECTED",
      message: "device rejected",
    });
    expect(done.status).toBe("failed");
    expect(done.errorCode).toBe("DEVICE_REJECTED");
  });

  test("台账轮询在命令截止时刻将 pending 置为 timeout", () => {
    const deadlineAt = Date.now() + 1_000;
    const command = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "stale",
      deadlineAt,
    });
    svc.expireCommands(deadlineAt - 1);
    expect(svc.getCommand(command.id)?.status).toBe("pending");
    svc.expireCommands(deadlineAt);
    expect(svc.getCommand(command.id)?.status).toBe("timeout");
  });

  test("未知命令 id 报 COMMAND_NOT_FOUND", () => {
    try {
      svc.completeCommand("nope", true);
    } catch (err) {
      expect((err as DeviceServiceError).code).toBe("COMMAND_NOT_FOUND");
    }
  });
});

describe("标签", () => {
  test("批量打标签幂等", () => {
    const first = svc.batchAddDeviceTagInProduct("p1", ["dev-1"], "关键设备");
    expect(first).toBe(1);
    const again = svc.batchAddDeviceTagInProduct("p1", ["dev-1"], "关键设备");
    expect(again).toBe(0);
    expect(svc.getDeviceTagsInProduct("p1", "dev-1")).toHaveLength(1);
  });
});

describe("删除产品事务级联", () => {
  test("删产品后设备与事件都不残留", () => {
    svc.upsertProduct({ id: "p-del", name: "待删" });
    svc.registerDevice("dev-del", "p-del");
    svc.logEvent({ productId: "p-del", deviceId: "dev-del", type: "telemetry" });

    const r = svc.deleteProduct("p-del");
    expect(r.deleted).toBe(true);
    expect(svc.getProduct("p-del")).toBeUndefined();
    expect(svc.listDevices("p-del")).toHaveLength(0);
    expect(svc.listDeviceEventsInProduct("p-del", "dev-del")).toHaveLength(0);
  });

  test("删不存在的产品返回 deleted=false", () => {
    expect(svc.deleteProduct("nope").deleted).toBe(false);
  });
});

describe("命令幂等键（回归：曾被 sentAt 毫秒唯一键静默吞掉）", () => {
  test("同一毫秒内两次同名命令都会建台账", () => {
    const a = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "turn_on",
      deadlineAt: Date.now() + 60_000,
    });
    const b = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "turn_on",
      deadlineAt: Date.now() + 60_000,
    });
    expect(a.id).not.toBe(b.id);
    expect(svc.getCommand(a.id)?.status).toBe("pending");
    expect(svc.getCommand(b.id)?.status).toBe("pending");
  });

  test("相同幂等键返回同一条台账，不重复下发", () => {
    const key = `idem-${Date.now()}`;
    const a = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "set_mode",
      idempotencyKey: key,
      deadlineAt: Date.now() + 60_000,
    });
    const b = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "set_mode",
      idempotencyKey: key,
      deadlineAt: Date.now() + 60_000,
    });
    expect(b.id).toBe(a.id);
  });

  test("不传幂等键时互不影响（NULL 不参与唯一性）", () => {
    const a = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "no_key",
      deadlineAt: Date.now() + 60_000,
    });
    const b = svc.createCommand({
      productId: "p1",
      deviceId: "dev-1",
      command: "no_key",
      deadlineAt: Date.now() + 60_000,
    });
    expect(a.id).not.toBe(b.id);
  });
});

test("Telemetry paging and numeric aggregation isolate product, time and event type", () => {
  const add = (productId: string, type: string, occurredAt: number, temp: number | string) =>
    svc.logEvent({ productId, deviceId: "probe", type, occurredAt, detail: { values: { temp } } });
  const first = add("history-a", "telemetry", 100, 10);
  const second = add("history-a", "telemetry", 101, 20);
  add("history-a", "status", 101, 1000);
  add("history-b", "telemetry", 101, 1000);
  add("history-a", "telemetry", 102, "bad");
  const end = add("history-a", "telemetry", 103, 1000);
  expect(svc.aggregateTelemetry("history-a", "probe", "temp", 100, 103)).toEqual({
    count: 2,
    average: 15,
    maximum: 20,
  });
  expect(svc.aggregateTelemetry("history-a", "probe", "missing", 100, 103)).toEqual({
    count: 0,
    average: null,
    maximum: null,
  });
  expect(svc.listDeviceEventsInProduct("history-a", "probe", 2, end, "telemetry").at(-1)?.id).toBe(
    second,
  );
  expect(svc.listDeviceEventsInProduct("history-a", "probe", 1, second, "telemetry")[0]?.id).toBe(
    first,
  );
  expect(() => svc.aggregateTelemetry("history-a", "probe", "temp", 100, 99)).toThrow(
    "time window",
  );
});
