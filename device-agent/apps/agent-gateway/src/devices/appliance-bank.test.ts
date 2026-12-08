import { expect, test } from "bun:test";
import { ApplianceBank } from "./appliance-bank";
import { evaluatePowerEvent } from "./power-edge";

test("admission reserves rated load, caps by free sockets and handles mixed evidence", () => {
  const bank = new ApplianceBank(["light", "router", "desk", "fan"]);
  expect(bank.snapshot().available).toBe(300);
  bank.change({ action: "usage", key: "3", watts: 0 });
  expect(bank.snapshot().totalPowerW).toBe(240);
  expect(bank.snapshot().available).toBe(300);
  bank.change({ action: "add", model: "projector" });
  expect(bank.snapshot().ambiguous).toBe(true);
  for (let i = 0; i < 7; i++) bank.change({ action: "add", model: "router" });
  expect(bank.change({ action: "add", model: "light" })).toBe(false);
  expect(bank.snapshot().maxSingleW).toBe(0);
});
test("stale trips cannot execute and critical-only overload requires intervention", () => {
  const bank = new ApplianceBank(["light", "desk", "heater"]);
  bank.sample(1000);
  bank.sample(2000);
  const event = bank.sample(3000).event;
  expect(bank.apply(event?.payload.episodeId, "3", "stale", 6000)).toBe(false);
  bank.change({ action: "remove", key: "3" });
  expect(bank.apply(event?.payload.episodeId, "3", "removed", 6100)).toBe(false);
  const critical = new ApplianceBank(Array(6).fill("desk"));
  critical.sample(1000);
  critical.sample(2000);
  expect(critical.sample(3000).event?.event).toBe("protected_overload");
  expect(critical.snapshot().targets).toEqual([]);
});

test("usage time excludes idle periods and time spent disconnected", () => {
  let now = 1000;
  const bank = new ApplianceBank(["desk", "heater"], () => now);
  now = 3500;
  bank.change({ action: "usage", key: "2", watts: 0 });
  now = 8500;
  expect(bank.snapshot().units[1]?.usedSeconds).toBe(2);
  bank.change({ action: "usage", key: "2", watts: 850 });
  bank.sample(now);
  bank.sample(++now);
  const event = bank.sample(++now).event;
  expect(bank.apply(event?.payload.episodeId, "2", "usage-test", now)).toBe(true);
  now += 6000;
  const result = bank.sample(now).inventory;
  expect(result.units[1]?.usedSeconds).toBe(2);
  expect(result.units[0]?.usedSeconds).toBe(13);
  expect(result.decision).toContain("1010 → 160 W");
});

test("persistent overload retries an unanswered plan and rejects the older command", () => {
  const bank = new ApplianceBank(["desk", "heater"]);
  bank.sample(1000);
  bank.sample(2000);
  const first = bank.sample(3000).event;
  for (let now = 4000; now < 9000; now += 1000) expect(bank.sample(now).event).toBeUndefined();
  const retry = bank.sample(9000).event;
  expect(retry?.event).toBe("appliance_overload");
  expect(bank.apply(first?.payload.episodeId, "2", "expired", 9100)).toBe(false);
  expect(bank.apply(retry?.payload.episodeId, "1", "wrong-target", 9100)).toBe(false);
  expect(bank.apply(retry?.payload.episodeId, "2", "matched", 9100)).toBe(true);
  const { inventory, audit } = bank.sample(10000);
  expect(inventory.totalPowerW).toBe(160);
  expect(audit).toMatchObject({
    status: "verified",
    commandId: "matched",
    executedAt: 9100,
    sampledAt: 10000,
  });
});

test("an intervening load change cannot count as telemetry verification", () => {
  let now = 0;
  const bank = new ApplianceBank(["desk", "heater"], () => now);
  bank.sample(1000);
  bank.sample(2000);
  const event = bank.sample(3000).event;
  expect(bank.apply(event?.payload.episodeId, "2", "interrupted", 3500)).toBe(true);
  now = 3800;
  bank.change({ action: "usage", key: "1", watts: 140 });
  expect(bank.sample(4000).audit).toMatchObject({ status: "interrupted", observed: 140 });
});

test("the gateway derives its own safe plan and rejects a stale risk sample", () => {
  const bank = new ApplianceBank(["light", "router", "desk", "fan", "heater"]);
  const now = Date.now();
  bank.sample(now - 2);
  bank.sample(now - 1);
  const event = bank.sample(now).event;
  expect(event?.event).toBe("appliance_overload");
  const input = {
    eventName: event?.event ?? "",
    eventType: "alert" as const,
    payload: { ...event?.payload, planKey: "1" },
  };
  const decision = evaluatePowerEvent("dorm-power", "dorm-301", input);
  expect(decision.payload).toMatchObject({
    planKey: "5",
    executionSite: "edge-gateway",
    reasoning: { projected: 400, explanation: { released: 850 } },
  });

  const stale = evaluatePowerEvent("dorm-power", "dorm-301", {
    ...input,
    payload: { ...input.payload, sampledAt: now - 3000 },
  });
  expect(stale.eventName).toBe("power_decision_rejected");
  expect(stale.payload.code).toBe("POWER_RISK_SAMPLE_STALE");
});
