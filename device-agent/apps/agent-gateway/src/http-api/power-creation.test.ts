import { expect, test } from "bun:test";
import { join } from "node:path";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import type { TurnRequest, TurnResult } from "../agent/turn";
import { DORM_PRODUCT, POWER_SCENES } from "../devices/dorm-power";
import { createSceneRegistry, localDraft, previewCreation } from "./power-creation";

test("scene registration is isolated, survives reload and refuses duplicate or malformed input", () => {
  const db = openDatabase({ path: ":memory:" });
  try {
    ensureSchema(db, join(import.meta.dir, "../../../../drizzle"));
    const svc = new DeviceService(db);
    svc.upsertProduct({ id: DORM_PRODUCT, name: "Monitor" });
    const started: string[] = [];
    const registry = createSceneRegistry(svc, (scene) => started.push(scene.deviceId));
    const draft = { deviceId: "lab-302", label: "302 实验室", template: "classroom-201" };
    expect(registry.create({ ...draft, deviceId: "bad/#" }).status).toBe(400);
    expect(registry.create({ ...draft, template: "other" }).status).toBe(400);
    expect(registry.create(draft).status).toBe(201);
    expect(registry.create(draft).status).toBe(409);
    expect(registry.create({ ...draft, deviceId: "lab-303" }).status).toBe(409);
    expect(started).toEqual(["lab-302"]);
    expect(POWER_SCENES.some((s) => s.deviceId === draft.deviceId)).toBe(false);
    expect(createSceneRegistry(svc).scenes.at(-1)).toMatchObject({
      deviceId: draft.deviceId,
      label: draft.label,
      limit: 1500,
    });
    expect(svc.findDeviceById(draft.deviceId)?.status).toBe("offline");
  } finally {
    db.close();
  }
});
test("drafting uses no tools and accepts a valid model answer for either creation kind", async () => {
  for (const [kind, question] of [
    ["model", "创建一个温湿度传感器模型"],
    ["scene", "添加203教室场景节点"],
  ] as const) {
    const draft = localDraft(kind, question);
    if ("deviceSpec" in draft) expect(validateDeviceSpec(draft.deviceSpec).data).toBeDefined();
    const result = await previewCreation(
      { kind, question },
      {
        runTurn: async (request: TurnRequest): Promise<TurnResult> => {
          expect(request.executionPolicy?.toolNames).toEqual([]);
          expect(request.ephemeral).toBe(true);
          return {
            status: "completed",
            text: JSON.stringify(draft),
            events: [],
            persistedMessages: 0,
            sessionId: request.sessionId,
          };
        },
      },
      new AbortController().signal,
    );
    expect(await result.json()).toMatchObject({ source: "model", draft });
  }
});
test("unavailable model falls back to an editable draft without inventing a completed operation", async () => {
  const result = await previewCreation(
    { kind: "scene", question: "新建 203 教室节点，编号 room203" },
    {
      runTurn: async () => {
        throw new Error("MODEL_UNAVAILABLE");
      },
    },
    new AbortController().signal,
  );
  expect(await result.json()).toMatchObject({
    source: "template",
    draft: { deviceId: "room203", template: "classroom-201", label: "203 教室" },
  });
});
