import { telemetryTopic } from "@device-agent/iot-platform/providers/default";
import mqtt from "mqtt";
import { z } from "zod";
import { DORM_PRODUCT, POWER_SCENES } from "../apps/agent-gateway/src/devices/dorm-power";
import { localPowerBroker } from "../apps/agent-gateway/src/devices/dorm-power-simulator";
import { APPLIANCES } from "../apps/agent-gateway/src/devices/power-knowledge";
import { socketInput } from "./socket";

const key = crypto.randomUUID();
const broker = localPowerBroker();
const client = mqtt.connect(broker.href, {
  resubscribe: false,
  connectTimeout: 4000,
  reconnectPeriod: 1000,
});
const snapshot = z.object({
  ts: z.number(),

  values: z.object({
    inventory: z.object({
      recommendations: z
        .array(
          z.object({
            id: z.string().max(64),
            label: z.string(),
            rated: z.number().positive(),
          }),
        )
        .optional(),
      sceneLabel: z.string().max(48).optional(),
      totalPowerW: z.number(),
      limit: z.number(),
      decision: z.string(),
      units: z
        .array(
          z.object({
            key: z.string(),
            label: z.string(),
            on: z.boolean(),
            watts: z.number(),
            rated: z.number(),
          }),
        )
        .max(12),
    }),
  }),
});
const pattern = telemetryTopic(DORM_PRODUCT, "+");
const sceneNames = new Map(POWER_SCENES.map((s) => [s.deviceId, s.label]));
const latest = new Map<string, z.infer<typeof snapshot>>();
client.on("message", (topic, data) => {
  const node = topic.split("/")[pattern.split("/").indexOf("+")];
  if (!node || !/^[A-Za-z0-9_-]{1,48}$/.test(node)) return;
  try {
    const row = snapshot.safeParse(JSON.parse(data.toString()));
    if (
      row.success &&
      row.data.ts <= Date.now() + 1000 &&
      row.data.ts > (latest.get(node)?.ts ?? 0)
    ) {
      if (!sceneNames.has(node) && row.data.values.inventory.sceneLabel && sceneNames.size < 35)
        sceneNames.set(node, row.data.values.inventory.sceneLabel);
      if (sceneNames.has(node)) latest.set(node, row.data);
    }
  } catch {
    return;
  }
});
let waiting = false;
client.on("error", () => {
  if (!waiting)
    process.stderr.write(
      `PANEL_MQTT_WAITING: ${broker.host} unavailable. Run bun run mqtt:start and bun run demo:power. Retrying...\n`,
    );
  waiting = true;
});
client.on("close", () => latest.clear());
client.on("connect", () => {
  waiting = false;
  client.subscribe(pattern, (error) => {
    if (error) process.stderr.write("PANEL_SUBSCRIBE_FAILED\n");
    else process.stdout.write("MQTT connected. Waiting for device telemetry.\n");
  });
});
const input = z
  .object({
    node: z.string(),
    action: z.enum(["add", "usage", "remove", "resume"]),
    value: z.string().max(64),
    watts: z.number().int().nonnegative().optional(),
  })
  .strict();
const page = await Bun.file(new URL("./power-panel.html", import.meta.url)).text();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  maxRequestBodySize: 2048,
  async fetch(req, server) {
    const origin = server.url.origin;
    if (req.headers.get("host") !== server.url.host) return new Response(null, { status: 403 });
    const path = new URL(req.url).pathname;
    const headers = {
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    };
    if (path === "/" && req.method === "GET")
      return new Response(page, {
        headers: { ...headers, "content-type": "text/html; charset=utf-8" },
      });
    if (req.headers.get("authorization") !== "Bearer " + key)
      return new Response(null, { status: 401 });
    const json = (value: unknown, status = 200) => Response.json(value, { headers, status });
    if (path === "/state" && req.method === "GET")
      return json({
        scenes: Array.from(sceneNames, ([deviceId, label]) => ({ deviceId, label })),
        models:
          Array.from(latest.values())[0]?.values.inventory.recommendations ??
          APPLIANCES.map(({ id, label, rated }) => ({ id, label, rated })),
        samples: Object.fromEntries(latest),
      });
    if (path !== "/socket" || req.method !== "POST" || req.headers.get("origin") !== origin)
      return json({ code: "PANEL_REQUEST_INVALID" }, 403);
    const parsed = input.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return json({ code: "PANEL_INPUT_INVALID" }, 400);
    const { node, action, value, watts } = parsed.data;
    const row = latest.get(node);
    if (!row || Date.now() - row.ts > 3000) return json({ code: "PANEL_STALE" }, 409);
    const unit = row.values.inventory.units.find((u) => u.key === value);
    if (
      action === "add"
        ? !(row.values.inventory.recommendations ?? APPLIANCES).some((m) => m.id === value)
        : !unit || (action === "usage" && (watts === undefined || watts > unit.rated))
    )
      return json({ code: "PANEL_INVALID_LOAD" }, 400);
    try {
      return json({ status: await socketInput(node, action, value, watts, broker.href) });
    } catch {
      return json({ code: "PANEL_SOCKET_REJECTED" }, 409);
    }
  },
});
process.stdout.write("Power panel: " + server.url.href + "#" + key + "\n");
process.once("SIGINT", () => {
  server.stop(true);
  client.end(true);
});
