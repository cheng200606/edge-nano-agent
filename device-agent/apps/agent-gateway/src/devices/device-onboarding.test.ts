import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import type { TurnRequest, TurnResult } from "../agent/turn";
import { createDeviceOnboardingHandler } from "../http-api/device-onboarding-api";
import { DeviceOnboarding } from "./device-onboarding";
import { evaluatePowerEvent } from "./power-edge";

const draft = {
  name: "Workshop fan",
  deviceSpec: { name: "Workshop fan", properties: { powerW: { type: "int" } }, commands: {} },
  evidence: {
    identity: "Model label",
    protocol: "Simulator telemetry contract",
    rated: "Nameplate: 620 W",
  },
  power: { rated: 620, priority: 3, protection: "interruptible", marker: "", kind: "Fan" },
};

function setup() {
  const db = openDatabase({ path: ":memory:" });
  ensureSchema(db, join(import.meta.dir, "../../../../drizzle"));
  const devices = new DeviceService(db);
  return { db, devices, store: new DeviceOnboarding(db, devices) };
}

test("deduplicates model discovery and only publishes an explicitly approved load", () => {
  const { db, store } = setup();
  try {
    const sample = { inventory: { units: [{ modelId: "fan-620", watts: 620 }] } };
    store.observe("dorm-power", "dorm-301", sample);
    store.observe("dorm-power", "dorm-301", sample);
    const [item] = store.list();
    expect(store.list()).toHaveLength(1);
    store.save(item.id, draft);
    expect(store.catalog().appliances.some(({ id }) => id === "fan-620")).toBe(false);
    expect(() => store.review(item.id, draft, true, false)).toThrow(
      "ONBOARDING_SHEDDING_APPROVAL_REQUIRED",
    );
    expect(store.review(item.id, draft, true, true).knowledgeVersion).toBe("1.1.0+local.1");
    const event = evaluatePowerEvent(
      "dorm-power",
      "dorm-301",
      {
        eventName: "appliance_overload",
        eventType: "alert",
        payload: {
          episodeId: randomUUID(),
          sampledAt: Date.now(),
          loads: [
            { key: "1", modelId: "desk", watts: 160, on: true },
            { key: "2", modelId: "fan-620", watts: 620, on: true },
            { key: "3", modelId: "light", watts: 80, on: true },
            { key: "4", modelId: "fan", watts: 120, on: true },
          ],
        },
      },
      new DeviceOnboarding(db, new DeviceService(db)).catalog(),
    );
    expect(event).toMatchObject({
      eventName: "appliance_overload",
      payload: { planKey: "2", reasoning: { knowledgeVersion: "1.1.0+local.1" } },
    });
    expect(() => store.review(item.id, draft, true, true)).toThrow("ONBOARDING_ALREADY_REVIEWED");
  } finally {
    db.close();
  }
});

test("uses a tool-free model turn to draft and registers an unknown product only on approval", async () => {
  const { db, devices, store } = setup();
  try {
    store.observe("weather-node", "test-sensor", { humidity: 42 });
    expect(devices.getProduct("weather-node")).toBeUndefined();
    const [item] = store.list();
    const generated = { ...draft, power: null };
    const turn = {
      async runTurn(request: TurnRequest): Promise<TurnResult> {
        expect(request.executionPolicy?.toolNames).toEqual([]);
        expect(request.ephemeral).toBe(true);
        expect(request.images?.[0].mimeType).toBe("image/png");
        return {
          status: "completed",
          text: JSON.stringify(generated),
          sessionId: request.sessionId,
          events: [],
          persistedMessages: 0,
        };
      },
    };
    const handler = createDeviceOnboardingHandler(store, turn);
    const result = await handler(
      new Request("http://localhost/api/device-onboarding", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "generate",
          id: item.id,
          notes: "Source: weather device protocol",
          image: { mediaType: "image/png", data: "iVBORw0KGgo=" },
        }),
      }),
    );
    expect(result.status).toBe(200);
    const body = (await result.json()) as { draft: unknown };
    expect(store.list()[0].draft).toBeNull();
    store.review(item.id, body.draft, true, false);
    expect(devices.getDeviceInProduct("weather-node", "test-sensor")?.id).toBe("test-sensor");
  } finally {
    db.close();
  }
});
