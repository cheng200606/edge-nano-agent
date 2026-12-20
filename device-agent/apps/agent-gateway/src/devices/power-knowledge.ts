import type { DeviceSpec } from "@device-agent/shared/device-spec";
import { POWER_SCENES } from "./dorm-power";
import type { SavedStrategy, Strategy } from "./power-strategy";

const applianceProfiles = [
  { id: "light", label: "照明", rated: 80, priority: 0, protection: "essential", marker: "" },
  { id: "router", label: "网络设备", rated: 40, priority: 0, protection: "essential", marker: "" },
  {
    id: "desk",
    label: "宿舍学习桌",
    rated: 160,
    priority: 1,
    protection: "essential",
    marker: "dorm-301",
  },
  {
    id: "projector",
    label: "教学投影",
    rated: 320,
    priority: 1,
    protection: "essential",
    marker: "classroom-201",
    minWatts: 160,
  },
  {
    id: "podium",
    label: "教学终端",
    rated: 400,
    priority: 1,
    protection: "essential",
    marker: "classroom-201",
  },
  {
    id: "charger",
    label: "车辆充电终端",
    rated: 800,
    priority: 2,
    protection: "interruptible",
    marker: "charging-01",
    minWatts: 300,
  },
  {
    id: "fan",
    label: "循环扇",
    rated: 120,
    priority: 2,
    protection: "interruptible",
    marker: "",
    minWatts: 40,
  },
  {
    id: "heater",
    label: "辅助加热器",
    rated: 850,
    priority: 3,
    protection: "interruptible",
    marker: "",
    minWatts: 250,
  },
] as const;

export const APPLIANCES = applianceProfiles.map((profile) => ({
  ...profile,
  knowledgeId: `device.${profile.id}`,
  category: "device" as const,
  source: "simulated-device-profile" as const,
}));

const powerScenes = [
  ...POWER_SCENES.map((scene) => ({ ...scene, profile: scene.deviceId })),
  { ...POWER_SCENES[0], deviceId: "conservative", profile: "conservative", label: "保守方案" },
].map((scene) => ({
  ...scene,
  knowledgeId: `scene.${scene.profile}`,
  category: "scene" as const,
  source: "simulation-scenario-policy" as const,
}));

const rules = {
  scene: {
    id: "rule.scene-match",
    category: "rule",
    description: "Use a conservative profile when scene markers are missing or mixed.",
  },
  admission: {
    id: "rule.rated-capacity",
    category: "rule",
    description: "Reserve rated capacity for powered devices and enforce the socket limit.",
  },
  protection: {
    id: "constraint.essential-supply",
    category: "constraint",
    description: "Essential devices are ineligible for automatic shedding.",
  },
  selection: {
    id: "rule.minimum-impact",
    category: "rule",
    description:
      "Among feasible sets, minimize higher-priority outages, then outage count, honor preferred cuts, then minimize released watts and adjustments.",
  },
  feasibility: {
    id: "constraint.recovery-budget",
    category: "constraint",
    description:
      "Keep supply unchanged and request manual handling if no eligible set can reach the recovery budget.",
  },
  verification: {
    id: "constraint.plan-freshness",
    category: "constraint",
    description:
      "Require a current episode and matching targets, then verify subsequent telemetry.",
  },
} as const;

export const POWER_KNOWLEDGE = {
  version: "1.1.0",
  source: "course-power-simulation",
  rules: Object.values(rules).map((rule) => ({ ...rule, source: "simulation-operating-rule" })),
  scenes: powerScenes,
  appliances: APPLIANCES,
};

export interface ApplianceModel {
  id: string;
  label: string;
  rated: number;
  priority: number;
  protection: "essential" | "interruptible";
  marker: string;
  knowledgeId: string;
  category: "device";
  source: string;
  deviceKind?: string;
  evidence?: { identity: string; protocol: string; rated: string };
  deviceSpec?: DeviceSpec;
  /**
   * 可调下限（瓦）。省略表示该设备只能通断、不能降档。
   * 有值时表示"降档运行"合法：保持供电，把功率压到 `minWatts..rated` 之间，
   * 这是限电的首选手段，切除只在降档仍不足以回到预算时使用。
   */
  minWatts?: number;
}

export interface PowerCatalog {
  version: string;
  appliances: readonly ApplianceModel[];
}

export function findAppliance(id: unknown, catalog: PowerCatalog = POWER_KNOWLEDGE) {
  return catalog.appliances.find((profile) => profile.id === id);
}

export function queryPowerKnowledge(
  device: string | null,
  scene: string | null,
  catalog: PowerCatalog = POWER_KNOWLEDGE,
) {
  return {
    ...POWER_KNOWLEDGE,
    version: catalog.version,
    appliances:
      device === null
        ? catalog.appliances
        : catalog.appliances.filter((profile) => profile.id === device),
    scenes:
      scene === null ? powerScenes : powerScenes.filter((profile) => profile.profile === scene),
  };
}

export const MAX_POWER_SOCKETS = 12;
export const MAX_POWER_SAMPLE_AGE_MS = 2000;

export interface PowerLoad {
  key: string;
  model: ApplianceModel;
  watts: number;
  on: boolean;
}

export function inferPower(
  loads: readonly PowerLoad[],
  protectEssential = true,
  catalog: PowerCatalog = POWER_KNOWLEDGE,
  strategy?: Strategy | SavedStrategy,
) {
  const markers = [...new Set(loads.map(({ model }) => model.marker).filter(Boolean))];
  const scene =
    markers.length === 1
      ? POWER_KNOWLEDGE.scenes.find(({ profile }) => profile === markers[0])
      : undefined;
  const policy = scene ?? powerScenes[powerScenes.length - 1];
  const { recovery: budget, limit, warning } = policy;
  const active = loads.filter(({ on }) => on);
  const total = active.reduce((sum, load) => sum + load.watts, 0);
  const reserved = active.reduce((sum, load) => sum + load.model.rated, 0);
  const additionallyProtected = new Set(strategy?.protectedModelIds);
  const preferred = new Set(strategy?.preferShedModelIds);
  const protectedLoads = active.filter(
    ({ model }) => model.protection === "essential" || additionallyProtected.has(model.id),
  );
  const candidates = active.filter(
    ({ model, watts }) =>
      watts > 0 &&
      !additionallyProtected.has(model.id) &&
      (!protectEssential || model.protection === "interruptible"),
  );
  const required = total >= limit ? total - budget : 0;
  const candidateWatts = candidates.reduce((sum, item) => sum + item.watts, 0);

  // Explore mutually exclusive actions per socket. Stop as soon as a branch
  // meets the budget: every further action would only increase disruption.
  const targets: string[] = [];
  const downgrades: { key: string; toWatts: number }[] = [];
  type Choice = {
    important: number;
    preferredCount: number;
    released: number;
    targets: string[];
    downs: typeof downgrades;
  };
  let solution: Choice | undefined;
  function search(
    index: number,
    remaining: number,
    released: number,
    important: number,
    preferredCount: number,
  ) {
    const best = solution;
    if (
      released + remaining < required ||
      (best &&
        (important > best.important ||
          (important === best.important && targets.length > best.targets.length)))
    )
      return;
    if (released >= required) {
      if (best && important === best.important && targets.length === best.targets.length) {
        if (preferredCount < best.preferredCount) return;
        if (
          preferredCount === best.preferredCount &&
          (released > best.released ||
            (released === best.released && downgrades.length >= best.downs.length))
        )
          return;
      }
      solution = {
        important,
        preferredCount,
        released,
        targets: [...targets].reverse(),
        downs: [...downgrades].reverse(),
      };
      return;
    }
    const item = candidates[candidates.length - 1 - index];
    if (!item) return;
    const { key, watts, model } = item;
    const rest = remaining - watts;
    search(index + 1, rest, released, important, preferredCount);
    if (strategy?.allowDowngrade && model.minWatts !== undefined && model.minWatts < watts) {
      downgrades.push({ key, toWatts: model.minWatts });
      search(index + 1, rest, released + watts - model.minWatts, important, preferredCount);
      downgrades.pop();
    }
    targets.push(key);
    search(
      index + 1,
      rest,
      released + watts,
      important + Number(model.priority < 3),
      preferredCount + Number(preferred.has(model.id)),
    );
    targets.pop();
  }
  if (required > 0 && candidates.length <= MAX_POWER_SOCKETS) search(0, candidateWatts, 0, 0, 0);
  const released = solution?.released ?? 0;
  if (solution) {
    targets.push(...solution.targets);
    downgrades.push(...solution.downs);
  }
  const downgrade = downgrades.length > 0 && targets.length === 0;
  const outcome =
    total < limit
      ? total < warning
        ? "normal"
        : "warning"
      : downgrade
        ? "downgrade"
        : solution
          ? "shed"
          : "manual";
  return {
    knowledgeVersion: catalog.version,
    strategyVersion: strategy && "version" in strategy ? strategy.version : null,
    profile: policy.profile,
    scene: policy.label,
    evidence: [
      ...new Set(loads.filter(({ model }) => model.marker).map(({ model }) => model.label)),
    ],
    ambiguous: !scene,
    budget,
    limit,
    warning,
    total,
    reserved,
    required,
    projected: total - released,
    protected: protectedLoads.map(({ key, model }) => ({ key, model: model.id })),
    candidates: candidates.map(({ key, model, watts }) => ({
      key,
      model: model.id,
      watts,
      priority: model.priority,
    })),
    targets,
    downgrades,
    outcome,
    explanation: {
      knowledgeIds: [
        policy.knowledgeId,
        ...new Set(loads.map(({ model }) => model.knowledgeId)),
        rules.scene.id,
        rules.admission.id,
        ...(protectEssential ? [rules.protection.id] : []),
        ...(required > 0 ? [rules.feasibility.id] : []),
        ...(solution ? [rules.selection.id, rules.verification.id] : []),
      ],
      reason:
        outcome === "manual"
          ? "INSUFFICIENT_ELIGIBLE_POWER"
          : solution
            ? "MINIMUM_IMPACT_COMBINATION"
            : "BELOW_SHED_LIMIT",
      candidateWatts,
      released,
      score: solution
        ? {
            higherPriorityOutages: solution.important,
            outages: targets.length,
            excessWatts: released - required,
          }
        : null,
    },
  };
}

export type PowerReasoning = ReturnType<typeof inferPower>;

/**
 * 方案指纹：网关下发与设备执行必须对同一个方案达成一致。
 *
 * 无降档时恰好等于 `targets.join(",")`，与历史契约逐字节兼容；
 * 有降档时追加 `|key:toWatts,...`，避免"切断集合相同但调功不同"被判为同一方案。
 */
export function planSignature(plan: {
  targets: readonly string[];
  downgrades?: readonly { key: string; toWatts: number }[];
}): string {
  const down = (plan.downgrades ?? []).map((item) => `${item.key}:${item.toWatts}`).join(",");
  return down ? `${plan.targets.join(",")}|${down}` : plan.targets.join(",");
}
