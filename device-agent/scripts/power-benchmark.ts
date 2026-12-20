import assert from "node:assert/strict";
import {
  findAppliance,
  inferPower,
  POWER_KNOWLEDGE,
  type PowerLoad,
} from "../apps/agent-gateway/src/devices/power-knowledge";

function load(id: string, index: number, watts?: number): PowerLoad {
  const model = findAppliance(id);
  assert(model, "BENCH_MODEL_UNKNOWN");
  return { model, key: String(index), watts: watts ?? model.rated, on: true };
}
const cases: PowerLoad[][] = [];
for (const base of [
  ["desk", "light", "router"],
  ["projector", "podium", "light"],
  ["charger", "router", "light"],
]) {
  for (let count = 1; count <= 5; count++) {
    for (let step = 0; step < 16; step++) {
      cases.push([
        ...base.map((id, i) => load(id, i)),
        load("fan", 3, 45 + step * 5),
        ...Array.from({ length: count }, (_, i) => load("heater", i + 4, 325 + step * 35)),
      ]);
    }
  }
}
function measure(allowDowngrade: boolean) {
  const strategy = {
    name: "bench",
    window: null,
    protectedModelIds: [],
    preferShedModelIds: [],
    allowDowngrade,
  };
  let overloads = 0,
    manual = 0,
    off = 0,
    reduced = 0,
    mixed = 0,
    excess = 0;
  const times: number[] = [];
  for (const loads of cases) {
    const start = performance.now();
    const plan = inferPower(loads, true, POWER_KNOWLEDGE, strategy);
    times.push(performance.now() - start);
    if (!plan.required) {
      assert(!plan.targets.length && !plan.downgrades.length, "BENCH_UNNECESSARY");
      continue;
    }
    overloads++;
    if (plan.outcome === "manual") {
      manual++;
      assert(plan.explanation.candidateWatts < plan.required, "BENCH_FEASIBLE");
      continue;
    }
    const changes = new Map(plan.downgrades.map((d) => [d.key, d.toWatts]));
    for (const key of plan.targets) {
      assert(!changes.has(key), "BENCH_CONFLICT");
      changes.set(key, 0);
    }
    let actual = 0;
    for (const item of loads) {
      const watts = changes.get(item.key) ?? item.watts;
      if (watts !== item.watts)
        assert(
          item.model.protection === "interruptible" &&
            (watts === 0 ||
              (allowDowngrade && watts === item.model.minWatts && watts < item.watts)),
          "BENCH_INVALID_ACTION",
        );
      actual += watts;
    }
    assert(actual === plan.projected && actual <= plan.budget, "BENCH_OVER_BUDGET");
    off += plan.targets.length;
    reduced += plan.downgrades.length;
    if (plan.targets.length && plan.downgrades.length) mixed++;
    excess += plan.budget - actual;
  }
  times.sort((a, b) => a - b);
  return {
    allowDowngrade,
    overloads,
    manual,
    off,
    reduced,
    mixed,
    excessWattsSum: excess,
    p95Ms: Number(times[Math.ceil(times.length * 0.95) - 1].toFixed(4)),
  };
}
measure(false);
measure(true);
const baseline = measure(false),
  adaptive = measure(true);
assert(adaptive.off < baseline.off && adaptive.mixed > 0, "BENCH_NO_MIXED_BENEFIT");
process.stdout.write(JSON.stringify({ samples: cases.length, baseline, adaptive }, null, 2) + "\n");
