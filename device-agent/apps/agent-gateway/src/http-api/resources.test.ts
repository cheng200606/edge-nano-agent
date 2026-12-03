import { afterEach, beforeEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import { createLogger } from "../utils/logger";
import { createResourceHandler } from "./resources";

let service: DeviceService;
let handle: ReturnType<typeof createResourceHandler>;
let commandId: string;

beforeEach(() => {
  const database = openDatabase({ path: ":memory:" });
  ensureSchema(database, resolve(import.meta.dir, "../../../../drizzle"));
  service = new DeviceService(database);
  for (const id of ["alpha", "beta"]) {
    service.upsertProduct({ id, name: id });
    service.registerDevice(`${id}-sensor`, id);
  }
  for (const [at, value] of [
    [100, 1],
    [101, 3],
    [102, 60],
  ]) {
    service.logEvent({
      productId: "alpha",
      deviceId: "alpha-sensor",
      type: "telemetry",
      detail: { values: { temperature: value } },
      occurredAt: at,
    });
  }
  service.logEvent({
    productId: "beta",
    deviceId: "beta-sensor",
    type: "telemetry",
    detail: { values: { temperature: 10_000 } },
    occurredAt: 101,
  });
  service.logEvent({ productId: "alpha", deviceId: "alpha-sensor", type: "manual_action" });
  commandId = service.createCommand({
    productId: "alpha",
    deviceId: "alpha-sensor",
    command: "test",
    deadlineAt: Date.now() + 5000,
  }).id;
  handle = createResourceHandler({ service, logger: createLogger("ResourcesTest") });
});

afterEach(() => service.dispose());

const scope = "?productId=alpha&deviceId=alpha-sensor";
const base = "/api/products/alpha/devices/alpha-sensor";
async function request(path: string, args?: Record<string, unknown>) {
  const response = await handle(
    new Request(
      new URL(path, "http://127.0.0.1"),
      args && {
        method: "POST",
        body: JSON.stringify(args),
        headers: { "content-type": "application/json" },
      },
    ),
  );
  if (!response) throw new Error("RESOURCE_TEST: Route is not registered");
  return { status: response.status, value: await response.json() };
}

test("scoped telemetry pagination is exclusive, ordered and filtered", async () => {
  const first = await request(base + "/metrics?limit=2");
  expect(first.status).toBe(200);
  expect(first.value.map((row: { occurredAt: number }) => row.occurredAt)).toEqual([102, 101]);
  const second = await request(`${base}/metrics?limit=2&beforeId=${first.value[1].id}`);
  expect(second.value.map((row: { occurredAt: number }) => row.occurredAt)).toEqual([100]);
  expect((await request(base + "/metrics?limit=101")).status).toBe(400);
});

test("aggregation uses the selected product and a half-open bounded time range", async () => {
  const url = "/api/tools/aggregate_device_history" + scope;
  const args = { deviceId: "alpha-sensor", metric: "temperature", startMs: 100, endMs: 102 };
  expect(await request(url, args)).toEqual({
    status: 200,
    value: { count: 2, average: 2, maximum: 3 },
  });
  expect((await request(url, { ...args, endMs: 100 })).status).toBe(400);
  const denied = await request(url, { ...args, productId: "beta", deviceId: "beta-sensor" });
  expect(denied.status).toBe(403);
  expect(denied.value.code).toBe("SCOPE_FORBIDDEN");
});

test("inspection and ledger lookup do not leak commands across device scopes", async () => {
  const result = await request(base + "/inspect");
  expect(result.status).toBe(200);
  expect(result.value.commands.map((row: { id: string }) => row.id)).toEqual([commandId]);
  expect(result.value.telemetry).toHaveLength(3);
  const ledger = await request(`${base}/commands/${commandId}`);
  expect(ledger.value.status).toBe("pending");
  const denied = await request(`/api/products/beta/devices/beta-sensor/commands/${commandId}`);
  expect(denied.status).toBe(404);
  expect(denied.value.code).toBe("COMMAND_NOT_FOUND");
});

test("device scope hides product listing; descriptors match runtime tools and allowlist", async () => {
  const res = await request("/api/tools" + scope);
  const names = res.value.tools.map((t: { name: string }) => t.name);
  expect(names).toContain("query_metric_page");
  expect(names).not.toContain("list_product_devices");
  expect(res.value.tools.find((t: { name: string }) => t.name === "log_event")).toMatchObject({
    execution: "effect",
    approval: "none",
  });
  expect((await request("/api/tools?productId=alpha&deviceId=beta-sensor")).status).toBe(404);
  handle = createResourceHandler({
    service,
    logger: createLogger("ResourcesTest"),
    allowedTools: ["query_event_page"],
  });
  const denied = await request(base + "/metrics");
  expect(denied.status).toBe(403);
  expect(denied.value.code).toBe("TOOL_FORBIDDEN");
});
