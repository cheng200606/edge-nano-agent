import { describe, expect, test } from "bun:test";

import { DormPower, RESTORE_LOAD, SHED_LOAD } from "./dorm-power";

function sampleThree(power: DormPower, firstAt: number) {
  power.sample(firstAt);
  power.sample(firstAt + 1000);
  return power.sample(firstAt + 2000);
}

function startAtNormalLoad(): DormPower {
  const power = new DormPower();
  sampleThree(power, 1000);
  const restore = { commandId: "initial-restore", command: RESTORE_LOAD, deadlineAt: 8000 };
  expect(power.apply(restore, 3100).ok).toBe(true);
  return power;
}

describe("dorm load simulation", () => {
  test("starts with only the base circuit and requires three recovery samples", () => {
    const power = new DormPower();
    const restore = { commandId: "restore", command: RESTORE_LOAD, deadlineAt: 8000 };
    expect(power.sample(1000)?.telemetry.values.totalPowerW).toBe(400);
    power.sample(2000);
    expect(power.apply(restore, 2500).errorCode).toBe("DORM_RESTORE_BLOCKED");
    power.sample(3000);
    expect(power.apply(restore, 3100).ok).toBe(true);
    expect(power.sample(4000)?.telemetry.values.totalPowerW).toBe(500);
  });

  test("warns once, skips a single spike and re-arms after stable normal power", () => {
    const power = startAtNormalLoad();
    power.setLoads(400);
    expect(sampleThree(power, 4000)?.event?.event).toBe("power_warning");
    expect(power.sample(7000)?.event).toBeUndefined();
    power.setLoads(600);
    expect(power.sample(8000)?.event).toBeUndefined();
    power.setLoads(100);
    expect(sampleThree(power, 9000)?.telemetry.values.totalPowerW).toBe(500);
    power.setLoads(400);
    expect(sampleThree(power, 12000)?.event?.event).toBe("power_warning");
    expect(power.appliedSheds).toBe(0);
  });

  test("sheds one circuit once and rejects the old episode after recovery", () => {
    const power = startAtNormalLoad();
    power.setLoads(600);
    const overload = sampleThree(power, 4000);
    expect(overload?.event?.event).toBe("power_over_limit");
    expect(overload?.telemetry.values.totalPowerW).toBe(1000);
    const shed = {
      commandId: "shed",
      command: SHED_LOAD,
      deadlineAt: 30000,
      input: { episodeId: overload?.event?.payload.episodeId },
    };
    expect(power.apply(shed, 6800).ok).toBe(true);
    expect(power.apply({ ...shed, commandId: "replayed-shed" }, 6900).ok).toBe(true);
    expect(power.appliedSheds).toBe(1);
    expect(power.sample(7000)?.telemetry.values).toMatchObject({
      totalPowerW: 400,
      basePowerW: 400,
      flexPowerW: 0,
      flexEnabled: false,
    });
    const restore = { commandId: "restore", command: RESTORE_LOAD, deadlineAt: 30000 };
    expect(power.apply(restore, 7100).errorCode).toBe("DORM_RESTORE_BLOCKED");
    power.setLoads(100);
    sampleThree(power, 8000);
    expect(power.apply(restore, 10100).ok).toBe(true);
    expect(power.apply(shed, 10200).errorCode).toBe("DORM_EPISODE_STALE");
    expect(power.sample(11000)?.telemetry.values.totalPowerW).toBe(500);
  });

  test("breaks consecutive counting after a gap and ignores duplicate and older timestamps", () => {
    const power = startAtNormalLoad();
    power.setLoads(600);
    expect(power.sample(4000)?.event).toBeUndefined();
    expect(power.sample(5000)?.event).toBeUndefined();
    expect(power.sample(5000)).toBeUndefined();
    expect(power.sample(4900)).toBeUndefined();
    expect(power.sample(8000)?.event).toBeUndefined();
    expect(power.sample(9000)?.event).toBeUndefined();
    expect(power.sample(10000)?.event?.event).toBe("power_over_limit");
  });

  test("rejects a delayed shed when the demand has already fallen", () => {
    const power = startAtNormalLoad();
    power.setLoads(600);
    const overload = sampleThree(power, 4000)?.event;
    power.setLoads(100);
    const shed = {
      commandId: "delayed-shed",
      command: SHED_LOAD,
      deadlineAt: 12000,
      input: { episodeId: overload?.payload.episodeId },
    };
    expect(power.apply(shed, 6400).errorCode).toBe("DORM_OVERLOAD_CLEARED");
    expect(power.sample(7000)?.telemetry.values.totalPowerW).toBe(500);
    expect(power.appliedSheds).toBe(0);
  });

  test("rejects stale or expired commands and reports an already-off residual overload", () => {
    const power = new DormPower();
    const restore = { commandId: "restore", command: RESTORE_LOAD, deadlineAt: 10000 };
    sampleThree(power, 1000);
    expect(power.apply(restore, 5001).errorCode).toBe("DORM_TELEMETRY_STALE");
    expect(power.apply(restore, 10000).errorCode).toBe("DORM_COMMAND_EXPIRED");
    power.setLoads(100, 1000);
    expect(sampleThree(power, 11000)?.event?.event).toBe("power_residual_over_limit");
    expect(power.sample(14000)?.event).toBeUndefined();
    expect(power.appliedSheds).toBe(0);
  });
});
