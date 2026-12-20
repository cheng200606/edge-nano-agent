import { expect, test } from "bun:test";
import { ApplianceBank } from "./appliance-bank";
import { resolvePowerLoads } from "./power-edge";
import { POWER_KNOWLEDGE } from "./power-knowledge";
import { proposeSwitch } from "./power-switch";

test("switching preserves the socket and usage, rejects replays and checks capacity", () => {
  let now = 1000;
  const bank = new ApplianceBank(["desk", "router", "light", "fan"], () => now);
  const fan = bank.snapshot().units[3];
  now += 3000;
  const off = { key: fan.key, instanceId: fan.instanceId, power: "off" };
  expect(bank.switchPower(off, "a")).toBeNull();
  now += 7000;
  const idle = bank.snapshot().units[3];
  expect(idle).toMatchObject({ on: false, watts: 0, usedSeconds: 3, lastSwitchCommandId: "a" });
  expect(bank.switchPower(off, "stale")).toBe("POWER_TARGET_INVALID");
  const on = { key: fan.key, instanceId: idle.instanceId, power: "on" };
  bank.change({ action: "add", model: "heater" });
  expect(bank.switchPower(on, "blocked")).toBe("POWER_CAPACITY_LOW");
  bank.change({ action: "remove", key: "5" });
  expect(bank.switchPower(on, "b")).toBeNull();
  now += 1000;
  expect(bank.snapshot().units[3]).toMatchObject({
    on: true,
    watts: 120,
    usedSeconds: 4,
    lastSwitchCommandId: "b",
  });
});

test("dialogue proposes only one unambiguous device without switching it", async () => {
  const bank = new ApplianceBank(["desk", "fan", "fan"]);
  const rows = resolvePowerLoads(bank.snapshot().units, POWER_KNOWLEDGE) ?? [];
  const ask = (text: string) =>
    proposeSwitch(text, rows, async () => {
      throw new Error("UNEXPECTED_MODEL_CALL");
    });
  expect(await ask("帮我关闭风扇")).toMatchObject({ reason: "AMBIGUOUS" });
  expect(await ask("请关闭 #2")).toMatchObject({ power: "off", key: "2" });
  expect(await ask("接电3号")).toMatchObject({ power: "on", key: "3" });
  expect(await ask("不要关闭 #2")).toHaveProperty("reason");
  expect(await ask("关掉学习桌 #2")).toHaveProperty("reason");
  expect(await ask("关闭 #2 和 #3")).toHaveProperty("reason");
  expect(
    await proposeSwitch("让风扇休息一下", rows, async () => ({ key: "9", power: "off" })),
  ).toHaveProperty("reason");
  expect(
    await proposeSwitch("让学习桌休息一下", rows, async () => ({ key: "1", power: "off" })),
  ).toMatchObject({ key: "1", power: "off" });
  expect(bank.snapshot().units.every((unit) => unit.on)).toBe(true);
});
