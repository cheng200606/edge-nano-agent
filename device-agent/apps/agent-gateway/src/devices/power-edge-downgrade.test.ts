/**
 * 网关侧：降档方案必须能触发限电工作流。
 *
 * 关键回归点——`evaluatePowerEvent` 原先用 `outcome === "shed"` 判定事件名，
 * 降档（outcome="downgrade"）会被误判为「无需决策」而丢掉命令下发。
 */
import { describe, expect, test } from "bun:test";

import type { DeviceEventData } from "@device-agent/iot-platform/providers/default";

import { evaluatePowerEvent } from "./power-edge";
import { POWER_KNOWLEDGE } from "./power-knowledge";
import type { SavedStrategy } from "./power-strategy";

const loads = [
  { key: "1", modelId: "light", watts: 80, on: true },
  { key: "2", modelId: "router", watts: 40, on: true },
  { key: "3", modelId: "desk", watts: 160, on: true },
  { key: "4", modelId: "fan", watts: 120, on: true },
  { key: "5", modelId: "heater", watts: 850, on: true },
];

const overload = (): DeviceEventData =>
  ({
    eventName: "appliance_overload",
    eventType: "alert",
    payload: { episodeId: crypto.randomUUID(), sampledAt: Date.now(), loads },
  }) as unknown as DeviceEventData;

const strategy = (allowDowngrade: boolean): SavedStrategy => ({
  name: "夜间限电",
  protectedModelIds: [],
  preferShedModelIds: [],
  window: null,
  allowDowngrade,
  version: 1,
});

describe("evaluatePowerEvent 与降档", () => {
  test("开启降档时仍发 appliance_overload，并带上调功指纹", () => {
    const out = evaluatePowerEvent(
      "dorm-power",
      "dorm-301",
      overload(),
      POWER_KNOWLEDGE,
      strategy(true),
    );
    expect(out.eventName).toBe("appliance_overload");
    const payload = out.payload as unknown as {
      planKey: string;
      reasoning: { outcome: string; downgrades: unknown[] };
    };
    expect(payload.reasoning.outcome).toBe("downgrade");
    expect(payload.reasoning.downgrades).toHaveLength(1);
    expect(payload.planKey).toBe("|5:250");
  });

  test("未开启降档时沿用切断方案，指纹保持旧格式", () => {
    const out = evaluatePowerEvent(
      "dorm-power",
      "dorm-301",
      overload(),
      POWER_KNOWLEDGE,
      strategy(false),
    );
    const payload = out.payload as unknown as {
      planKey: string;
      reasoning: { outcome: string; downgrades: unknown[] };
    };
    expect(payload.reasoning.outcome).toBe("shed");
    expect(payload.reasoning.downgrades).toHaveLength(0);
    expect(payload.planKey).toBe("5");
  });
});
