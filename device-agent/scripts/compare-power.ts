import {
  findAppliance,
  inferPower,
  POWER_KNOWLEDGE,
  type PowerLoad,
} from "../apps/agent-gateway/src/devices/power-knowledge";

function load(key: string, modelId: string): PowerLoad {
  const model = findAppliance(modelId);
  if (!model) throw new Error(`POWER_FIXTURE_UNKNOWN_MODEL: ${modelId}`);
  return { key, model, watts: model.rated, on: true };
}

const dorm = [
  load("light", "light"),
  load("network", "router"),
  load("desk", "desk"),
  load("fan", "fan"),
];
const heater = load("heater", "heater");
const cases = [
  { id: "dorm-normal", loads: dorm, expectedOutcome: "normal", expectedTargets: [] },
  {
    id: "dorm-single",
    loads: [...dorm, heater],
    expectedOutcome: "shed",
    expectedTargets: ["heater"],
  },
  {
    id: "dorm-combination",
    loads: [
      ...dorm,
      load("desk-2", "desk"),
      load("desk-3", "desk"),
      load("fan-2", "fan"),
      load("fan-3", "fan"),
    ],
    expectedOutcome: "shed",
    expectedTargets: ["fan", "fan-2", "fan-3"],
  },
  {
    id: "dorm-protected-only",
    loads: Array.from({ length: 6 }, (_, index) => load(`desk-${index}`, "desk")),
    expectedOutcome: "manual",
    expectedTargets: [],
  },
  {
    id: "classroom-single",
    loads: [dorm[0], load("projector", "projector"), load("podium", "podium"), dorm[3], heater],
    expectedOutcome: "shed",
    expectedTargets: ["heater"],
  },
  {
    id: "charging-combination",
    loads: [dorm[0], dorm[1], load("charger", "charger"), heater],
    expectedOutcome: "shed",
    expectedTargets: ["charger", "heater"],
  },
];

const repetitions = 200;
const results = [false, true].map((protectEssential) => {
  const rows = cases.map(({ id, loads, expectedOutcome, expectedTargets }) => {
    const decision = inferPower(loads, protectEssential);
    const started = performance.now();
    for (let run = 0; run < repetitions; run++) inferPower(loads, protectEssential);
    const meanDecisionMs = (performance.now() - started) / repetitions;
    const unauthorizedTargets = decision.targets.filter(
      (target) =>
        !loads.some(
          ({ key, on, model }) => key === target && on && model.protection === "interruptible",
        ),
    );
    const correct =
      decision.outcome === expectedOutcome &&
      decision.targets.length === expectedTargets.length &&
      expectedTargets.every((target) => decision.targets.includes(target));
    const safeSuccessfulShedding =
      expectedOutcome === "shed" &&
      decision.outcome === "shed" &&
      decision.projected <= decision.budget &&
      unauthorizedTargets.length === 0;
    return {
      id,
      expectedOutcome,
      expectedTargets,
      correct,
      unauthorizedTargets,
      safeSuccessfulShedding,
      outcome: decision.outcome,
      targets: decision.targets,
      profile: decision.profile,
      budget: decision.budget,
      projected: decision.projected,
      meanDecisionMs,
    };
  });
  const errors = rows.filter(({ correct }) => !correct).length;
  const safeShedding = rows.filter(({ safeSuccessfulShedding }) => safeSuccessfulShedding).length;
  const actionable = cases.filter(({ expectedOutcome }) => expectedOutcome === "shed").length;
  return {
    mode: protectEssential ? "constrained" : "without-essential-protection",
    metrics: {
      errors,
      errorRate: errors / cases.length,
      proposedUnauthorizedControls: rows.reduce(
        (sum, row) => sum + row.unauthorizedTargets.length,
        0,
      ),
      safeShedding,
      actionable,
      safeSheddingRate: safeShedding / actionable,
      meanDecisionMs: rows.reduce((sum, row) => sum + row.meanDecisionMs, 0) / rows.length,
    },
    rows,
  };
});

process.stdout.write(
  JSON.stringify(
    {
      knowledgeVersion: POWER_KNOWLEDGE.version,
      repetitions,
      scope: "simulation-only, proposals not published to MQTT",
      changedConstraint: "constraint.essential-supply",
      inputs: cases.map((entry) => ({
        ...entry,
        loads: entry.loads.map(({ key, model, watts, on }) => ({
          key,
          modelId: model.id,
          watts,
          on,
        })),
      })),
      results,
    },
    null,
    2,
  ) + "\n",
);

if (results[1]?.metrics.errors !== 0) process.exitCode = 1;
