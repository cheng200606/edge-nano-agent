import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import type { TurnRequest, TurnResult } from "../agent/turn";
import { DORM_PRODUCT } from "../devices/dorm-power";
import { evaluatePowerEvent } from "../devices/power-edge";
import { PowerIntelligence } from "../devices/power-intelligence";
import { POWER_KNOWLEDGE } from "../devices/power-knowledge";
import { readPowerStrategy } from "../devices/power-strategy";
import { createPowerIntelligenceHandler } from "./power-intelligence-api";

const node = "dorm-301";
const base = [
  { key: "1", modelId: "light", watts: 80, on: true },
  { key: "2", modelId: "router", watts: 40, on: true },
  { key: "3", modelId: "desk", watts: 160, on: true },
  { key: "4", modelId: "fan", watts: 120, on: true },
];
const loads = [...base, { key: "5", modelId: "heater", watts: 850, on: true }];

function fixture(runTurn: (request: TurnRequest) => Promise<TurnResult>) {
  const db = openDatabase({ path: ":memory:" });
  ensureSchema(db, join(import.meta.dir, "../../../../drizzle"));
  const devices = new DeviceService(db);
  devices.upsertProduct({ id: DORM_PRODUCT, name: "Power" });
  devices.registerDevice(node, DORM_PRODUCT);
  const values = { totalPowerW: 400, inventory: { units: base } };
  devices.updateStatus(DORM_PRODUCT, node, "online", values);
  const at = Date.now() - 6000;
  devices.logEvent({
    productId: DORM_PRODUCT,
    deviceId: node,
    type: "telemetry",
    summary: "Power",
    occurredAt: at - 4000,
    detail: { values },
  });
  const episodeId = randomUUID();
  const decision = evaluatePowerEvent(DORM_PRODUCT, node, {
    eventName: "appliance_overload",
    eventType: "alert",
    payload: { episodeId, sampledAt: Date.now(), loads },
  });
  const eventId = devices.logEvent({
    productId: DORM_PRODUCT,
    deviceId: node,
    type: "device_event",
    summary: decision.eventName,
    detail: { payload: decision.payload },
    occurredAt: at,
  });
  const cmd = devices.createCommand({
    productId: DORM_PRODUCT,
    deviceId: node,
    command: "apply_appliance_plan",
    input: { episodeId },
    sentAt: at + 500,
    deadlineAt: at + 5000,
  });
  devices.completeCommand(cmd.id, true);
  const verificationId = devices.logEvent({
    productId: DORM_PRODUCT,
    deviceId: node,
    type: "device_event",
    summary: "power_plan_verified",
    occurredAt: at + 2000,
    detail: { payload: { episodeId, commandId: cmd.id, status: "verified", observed: 400 } },
  });
  const analysis = new PowerIntelligence(db, devices, () => POWER_KNOWLEDGE);
  const handler = createPowerIntelligenceHandler(analysis, { runTurn });
  const post = (body: unknown, deviceId = node) =>
    handler(
      new Request(`http://localhost/api/dorm-power/intelligence?deviceId=${deviceId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { db, post, episodeId, eventId, commandId: cmd.id, verificationId };
}

test("correlates measured changes, command receipt and verification, then reviews a scoped policy", async () => {
  const { db, post, episodeId, eventId, commandId, verificationId } = fixture(() =>
    Promise.reject(new Error("must not invoke a model")),
  );
  try {
    const diagnose = await (await post({ action: "diagnose", episodeId })).json();
    expect(diagnose).toMatchObject({
      downgradePreview: { compared: 1, avoided: 1, examples: [eventId] },
      incident: {
        eventId,
        previousWatts: 400,
        detectedWatts: 1250,
        command: { id: commandId },
        verification: { eventId: verificationId, watts: 400 },
      },
    });
    const report = await (await post({ action: "report" })).json();
    expect(report).toMatchObject({ counts: { verified: 1 } });
    const suggest = await (await post({ action: "suggest" })).json();
    expect(suggest.groups[0]).toMatchObject({
      example: eventId,
      count: 1,
      simultaneous: 1250,
      staggered: 1130,
    });

    const strategy = {
      name: "保留加热器",
      protectedModelIds: ["heater"],
      preferShedModelIds: [],
      window: null,
    };
    const replay = await (await post({ action: "replay", strategy })).json();
    expect(replay.rows[0]).toMatchObject({
      eventId,
      baseline: { outcome: "shed", projectedWatts: 400 },
      proposed: { outcome: "manual" },
    });
    const activation = {
      action: "activate",
      strategy,
      reviewToken: replay.reviewToken,
      confirmed: true,
    };
    expect((await post(activation, "classroom-201")).status).toBe(409);
    expect(
      (await post({ ...activation, strategy: { ...strategy, name: "未回放修改" } })).status,
    ).toBe(409);
    const active = await (await post(activation)).json();
    expect(active.active.version).toBeGreaterThan(0);
    expect(readPowerStrategy(db, node)?.protectedModelIds).toEqual(["heater"]);
    expect((await post({ action: "deactivate", confirmed: true })).status).toBe(200);
    expect((await post(activation)).status).toBe(409);
  } finally {
    db.close();
  }
});

test("executes a structured model-selected simulation, then summarizes the measured result", async () => {
  let turns = 0;
  const { db, post } = fixture(async (request) => {
    expect(request.ephemeral).toBe(true);
    expect(request.executionPolicy?.toolNames).toEqual([]);
    turns++;
    if (turns === 2) expect(request.message).toContain('"peakWatts":1000');
    const text =
      turns === 1
        ? JSON.stringify({
            action: "simulate",
            loads: [{ modelId: "fan", count: 5, durationMinutes: 15 }],
            protectedModelIds: ["desk"],
          })
        : "逐台错峰的峰值为 520 W。";
    return {
      sessionId: request.sessionId,
      status: "completed",
      text,
      events: [],
      persistedMessages: 0,
    };
  });
  try {
    const data = await (
      await post({ action: "ask", question: "五台循环扇一起开会怎样？要保留学习桌。" })
    ).json();
    expect(data).toMatchObject({
      analysis: { action: "simulate" },
      summary: "逐台错峰的峰值为 520 W。",
      evidence: {
        extraProtected: ["宿舍学习桌"],
        simultaneous: { peakWatts: 1000, overLimitMinutes: 15 },
        staggered: { peakWatts: 520, overLimitMinutes: 0 },
      },
    });
    expect(turns).toBe(2);
  } finally {
    db.close();
  }
});

test("validates model-drafted strategies and leaves the runtime on its reviewed settings", async () => {
  let prefer = "projector";
  const { db, post } = fixture(async (request) => ({
    status: "completed",
    text: JSON.stringify({
      name: "教学时段",
      protectedModelIds: ["projector"],
      preferShedModelIds: [prefer],
      window: { start: "08:00", end: "18:00" },
    }),
    events: [],
    persistedMessages: 0,
    sessionId: request.sessionId,
  }));
  try {
    expect((await post({ action: "draft", question: "保护投影" })).status).toBe(422);
    prefer = "fan";
    const accepted = await post({ action: "draft", question: "保护投影，优先调整风扇" });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      draft: {
        protectedModelIds: ["projector"],
        preferShedModelIds: ["fan"],
      },
    });
    expect(readPowerStrategy(db, node)).toBeUndefined();
  } finally {
    db.close();
  }
});

test("switch preview scopes model suggestions to this node without issuing commands", async () => {
  const { db, post } = fixture(async (request) => {
    expect(request.executionPolicy?.toolNames).toEqual([]);
    return {
      status: "completed",
      text: JSON.stringify({ key: "4", power: "off" }),
      events: [],
      persistedMessages: 0,
      sessionId: request.sessionId,
    };
  });
  try {
    const before = db.sqlite.query("SELECT COUNT(*) AS n FROM device_commands").get();
    const response = await post({ action: "switch-preview", question: "让循环扇休息一会儿" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ key: "4", modelId: "fan", power: "off" });
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM device_commands").get()).toEqual(before);
  } finally {
    db.close();
  }
});
