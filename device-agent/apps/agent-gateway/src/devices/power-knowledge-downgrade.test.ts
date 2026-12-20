/**
 * 降档运行（allowDowngrade）的求解与契约测试。
 *
 * 验收要点：
 *   1. 默认策略（未开启降档）行为与历史完全一致——必须切除，不能悄悄改成绩效更好的降档；
 *   2. 开启后优先降档，设备保持在线，总功率回到恢复预算内；
 *   3. 方案指纹在无降档时等同于旧的 `targets.join(",")`，保证历史命令与断言不失效。
 */
import { describe, expect, test } from "bun:test";

import { ApplianceBank } from "./appliance-bank";
import {
  findAppliance,
  inferPower,
  POWER_KNOWLEDGE,
  type PowerLoad,
  planSignature,
} from "./power-knowledge";
import type { Strategy } from "./power-strategy";

function load(key: string, modelId: string, watts?: number): PowerLoad {
  const model = findAppliance(modelId);
  if (!model) throw new Error(`unknown model ${modelId}`);
  return { key, model, watts: watts ?? model.rated, on: true };
}

/** 宿舍 400 W 基荷 + 850 W 加热器 = 1250 W，超过 900 W 限值、需释放 550 W 才回到 700 W 预算。 */
function overloadedDorm(): PowerLoad[] {
  return [
    load("1", "light", 80),
    load("2", "router", 40),
    load("3", "desk", 160),
    load("4", "fan", 120),
    load("5", "heater", 850),
  ];
}

const strategy = (allowDowngrade: boolean): Strategy => ({
  name: "夜间限电",
  protectedModelIds: [],
  preferShedModelIds: [],
  window: null,
  allowDowngrade,
});

describe("inferPower downgrade", () => {
  test("默认策略仍然只做切断，不引入降档", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE, strategy(false));
    expect(plan.outcome).toBe("shed");
    expect(plan.downgrades).toHaveLength(0);
    expect(plan.targets).toEqual(["5"]);
    expect(plan.projected).toBe(400);
  });

  test("未传策略时与旧行为一致", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE);
    expect(plan.outcome).toBe("shed");
    expect(plan.downgrades).toHaveLength(0);
    expect(plan.projected).toBe(400);
  });

  test("开启降档后保持设备在线并回到预算内", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE, strategy(true));
    expect(plan.outcome).toBe("downgrade");
    expect(plan.targets).toHaveLength(0);
    expect(plan.downgrades).toEqual([{ key: "5", toWatts: 250 }]);
    // 1250 - (850 - 250) = 650 W，落在 700 W 恢复预算内
    expect(plan.projected).toBe(650);
    expect(plan.projected).toBeLessThanOrEqual(plan.budget);
    // 可调设备仍在线，只是功率下降
    expect(plan.required).toBe(550);
  });

  test("降档不足时保留一台低档加热器", () => {
    const loads = overloadedDorm();
    // 四台加热器仅降档仍超预算，混合方案保留一台在线
    loads.push(load("6", "heater", 850));
    loads.push(load("7", "heater", 850));
    loads.push(load("8", "heater", 850));
    const plan = inferPower(loads, true, POWER_KNOWLEDGE, strategy(true));
    expect(plan.outcome).toBe("shed");
    expect(plan.downgrades).toHaveLength(1);
    expect(plan.targets).toHaveLength(3);
    expect(plan.projected).toBeLessThanOrEqual(plan.budget);
  });

  test("被额外保障的设备不会被降档", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE, {
      ...strategy(true),
      protectedModelIds: ["heater"],
    });
    expect(plan.downgrades).toHaveLength(0);
    expect(plan.outcome).not.toBe("downgrade");
  });
});

describe("planSignature", () => {
  test("无降档时与历史 targets.join(',') 逐字节一致", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE, strategy(false));
    expect(planSignature(plan)).toBe(plan.targets.join(","));
    expect(planSignature(plan)).toBe("5");
  });

  test("有降档时把调功明细并入指纹", () => {
    const plan = inferPower(overloadedDorm(), true, POWER_KNOWLEDGE, strategy(true));
    expect(planSignature(plan)).toBe("|5:250");
  });

  test("相同切断集合但不同调功不会被当成同一方案", () => {
    const a = planSignature({ targets: ["3"], downgrades: [{ key: "5", toWatts: 250 }] });
    const b = planSignature({ targets: ["3"], downgrades: [{ key: "5", toWatts: 300 }] });
    expect(a).not.toBe(b);
  });
});

describe("ApplianceBank 执行降档方案", () => {
  test("收到超限事件后按 planKey 降档，设备保持在线且功率下降", () => {
    let now = 1_000;
    const bank = new ApplianceBank(
      ["light", "router", "desk", "fan", "heater"],
      () => now,
      () => POWER_KNOWLEDGE,
      () => ({ ...strategy(true), version: 1 }),
    );

    // 连续三个有效样本达限 → 产生一个带 episodeId 的超限事件
    let event: { event: string; payload: { episodeId: string } } | undefined;
    for (let i = 0; i < 3; i++) {
      const sampled = bank.sample(now);
      if (sampled.event) event = sampled.event as unknown as typeof event;
      now += 1_000;
    }
    now -= 1_000;

    expect(event?.event).toBe("appliance_overload");
    const episode = event?.payload.episodeId;
    const signature = planSignature(bank.snapshot(now).reasoning);
    expect(signature).toBe("|5:250");

    expect(bank.apply(episode, signature, "cmd-1", now)).toBe(true);

    const after = bank.snapshot(now);
    expect(after.totalPowerW).toBe(650);
    const heater = after.units.find((unit) => unit.modelId === "heater");
    expect(heater?.on).toBe(true);
    expect(heater?.watts).toBe(250);
    // 照明等保障设备完全不受影响
    expect(after.units.filter((unit) => unit.priority < 2).every((unit) => unit.on)).toBe(true);
  });

  test("方案指纹不符时拒绝执行", () => {
    let now = 1_000;
    const bank = new ApplianceBank(
      ["light", "router", "desk", "fan", "heater"],
      () => now,
      () => POWER_KNOWLEDGE,
      () => ({ ...strategy(true), version: 1 }),
    );
    for (let i = 0; i < 3; i++) {
      const sampled = bank.sample(now);
      if (sampled.event) {
        expect(
          bank.apply(
            (sampled.event.payload as { episodeId: string }).episodeId,
            "|5:999",
            "cmd-1",
            now,
          ),
        ).toBe(false);
      }
      now += 1_000;
    }
  });
});

test("mixed plan executes once and verifies the two independent load states", () => {
  const bank = new ApplianceBank(
    ["light", "router", "desk", "fan", "heater", "heater"],
    () => 1000,
    () => POWER_KNOWLEDGE,
    () => ({ ...strategy(true), version: 1 }),
  );
  bank.sample(1000);
  bank.sample(2000);
  const { inventory, event } = bank.sample(3000);
  const plan = inventory.reasoning;
  expect(plan.targets).toHaveLength(1);
  expect(plan.downgrades).toHaveLength(1);
  const episode = event?.payload.episodeId;
  expect(bank.apply(episode, plan.targets.join(","), "bad", 3000)).toBe(false);
  expect(bank.apply(episode, planSignature(plan), "mixed", 3000)).toBe(true);
  expect(bank.apply(episode, planSignature(plan), "duplicate", 3000)).toBe(false);
  const result = bank.sample(4000);
  expect(result.audit?.status).toBe("verified");
  expect(result.inventory.totalPowerW).toBe(650);
  expect(
    result.inventory.units.filter((u) => u.modelId === "heater" && u.on).map((u) => u.watts),
  ).toEqual([250]);
});
test("an unanswered downgrade gets a fresh episode after the retry interval", () => {
  const bank = new ApplianceBank(
    ["light", "router", "desk", "fan", "heater"],
    () => 1000,
    () => POWER_KNOWLEDGE,
    () => ({ ...strategy(true), version: 1 }),
  );
  bank.sample(1000);
  bank.sample(2000);
  const first = bank.sample(3000).event;
  for (let t = 4000; t < 9000; t += 1000) expect(bank.sample(t).event).toBeUndefined();
  const next = bank.sample(9000);
  expect(next.event?.event).toBe("appliance_overload");
  expect(next.event?.payload.episodeId).not.toBe(first?.payload.episodeId);
  expect(
    bank.apply(first?.payload.episodeId, planSignature(next.inventory.reasoning), "late", 9000),
  ).toBe(false);
});
