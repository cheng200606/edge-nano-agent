import { randomUUID } from "node:crypto";
import {
  findAppliance,
  inferPower,
  MAX_POWER_SAMPLE_AGE_MS,
  MAX_POWER_SOCKETS,
  POWER_KNOWLEDGE,
  type PowerCatalog,
  type PowerLoad,
  type PowerReasoning,
  planSignature,
} from "./power-knowledge";
import { applicableStrategy, type SavedStrategy } from "./power-strategy";

export { APPLIANCES } from "./power-knowledge";

export const SWITCH_COMMAND = "set_appliance_power";
export const INVENTORY_COMMAND = "apply_appliance_plan";
export const inventoryRule = {
  id: "appliance-selective-shed",
  name: "按设备优先级执行限电方案",
  productId: "dorm-power",
  trigger: { kind: "device_event", productId: "dorm-power", eventName: "appliance_overload" },
  actions: [
    {
      type: "use_command",
      id: INVENTORY_COMMAND,
      input: { episodeId: "{{payload.episodeId}}", planKey: "{{payload.planKey}}" },
      timeoutMs: 5000,
    },
  ],
  minTriggerIntervalMs: 0,
};
type Unit = PowerLoad & {
  instanceId: string;
  lastSwitchCommandId?: string;
  usedMs: number;
  activeSince: number | null;
};

export interface PowerAudit {
  episodeId: string;
  commandId: string;
  executedAt: number;
  sampledAt: number;
  status: "verified" | "mismatch" | "interrupted";
  observed: number;
  plan: PowerReasoning;
}

export class ApplianceBank {
  private units: Unit[] = [];
  private serial = 0;
  private streak = 0;
  private pending = "";
  private pendingSampleAt = 0;
  private retryAt = 0;
  private last = 0;
  private decision = "";
  private admission = "";
  private verification:
    | (Pick<PowerAudit, "episodeId" | "commandId" | "executedAt" | "plan"> & {
        interrupted: boolean;
      })
    | undefined;
  private lastAudit: PowerAudit | undefined;
  constructor(
    initial: string[],
    private readonly clock: () => number = Date.now,
    private readonly catalog: () => PowerCatalog = () => POWER_KNOWLEDGE,
    private readonly strategy: () => SavedStrategy | undefined = () => undefined,
  ) {
    for (const id of initial) this.change({ action: "add", model: id });
  }
  recognizes(modelId: string) {
    return Boolean(findAppliance(modelId, this.catalog()));
  }
  switchPower(
    input: { key?: unknown; instanceId?: unknown; power?: unknown } | undefined,
    commandId: string,
  ) {
    const unit = this.units.find(
      (item) => item.key === input?.key && item.instanceId === input?.instanceId,
    );
    if (!unit || !input || (input.power !== "on" && input.power !== "off"))
      return "POWER_TARGET_INVALID";
    const on = input.power === "on";
    if (unit.on === on) return "POWER_STATE_UNCHANGED";
    if (on && unit.model.rated > this.snapshot().available) return "POWER_CAPACITY_LOW";
    if (!this.change({ action: on ? "resume" : "pause", key: unit.key }))
      return "POWER_SWITCH_REJECTED";
    unit.lastSwitchCommandId = commandId;
    return null;
  }
  change(input: { action?: unknown; model?: unknown; key?: unknown; watts?: unknown }) {
    const now = this.clock();
    const unit = this.units.find((u) => u.key === input.key);
    if (input.action === "add") {
      const model = findAppliance(input.model, this.catalog());
      if (!model || this.units.length >= MAX_POWER_SOCKETS) return false;
      this.units.push({
        key: String(++this.serial),
        instanceId: randomUUID(),
        model,
        watts: model.rated,
        on: true,
        usedMs: 0,
        activeSince: now,
      });
    } else if (!unit) return false;
    else if (input.action === "remove") this.units = this.units.filter((u) => u !== unit);
    else if (
      input.action === "usage" &&
      typeof input.watts === "number" &&
      Number.isInteger(input.watts) &&
      input.watts >= 0 &&
      input.watts <= unit.model.rated
    )
      unit.watts = input.watts;
    else if (input.action === "pause" && unit.on) unit.on = false;
    else if (input.action === "resume" && !unit.on && unit.model.rated <= this.snapshot().available)
      unit.on = true;
    else return false;
    if (unit) this.updateUsage(unit, now);
    if (unit && (input.action === "pause" || input.action === "resume"))
      unit.instanceId = randomUUID();
    if (this.verification) this.verification.interrupted = true;
    const current = this.snapshot(now);
    if (input.action === "add") {
      const added = this.units[this.units.length - 1];
      const outcome =
        current.totalPowerW >= current.limit
          ? "触及限额，开始监测持续超限"
          : current.totalPowerW >= current.warning
            ? "已纳入监控，当前功率进入预警区"
            : "已纳入监控";
      this.admission =
        added.model.label + " #" + added.key + " 接入后 " + current.totalPowerW + " W，" + outcome;
    }
    if (current.totalPowerW < current.limit) this.streak = 0;
    this.pending = "";
    return true;
  }
  private updateUsage(unit: Unit, now: number) {
    if (unit.on && unit.watts > 0) {
      unit.activeSince ??= now;
    } else if (unit.activeSince !== null) {
      unit.usedMs += Math.max(0, now - unit.activeSince);
      unit.activeSince = null;
    }
  }
  snapshot(now = this.clock()) {
    const catalog = this.catalog();
    const reasoning = inferPower(
      this.units,
      true,
      catalog,
      applicableStrategy(this.strategy(), now),
    );
    const { budget, total: totalPowerW, targets } = reasoning;
    const available = Math.max(0, budget - reasoning.reserved);
    return {
      scene: reasoning.scene,
      evidence: reasoning.evidence,
      ambiguous: reasoning.ambiguous,
      budget,
      limit: reasoning.limit,
      warning: reasoning.warning,
      totalPowerW,
      available,
      freeSlots: MAX_POWER_SOCKETS - this.units.length,
      maxSingleW: this.units.length < MAX_POWER_SOCKETS ? available : 0,
      targets,
      downgrades: reasoning.downgrades,
      projected: reasoning.projected,
      reasoning,
      lastAudit: this.lastAudit,
      decision: this.verification ? this.decision + "，等待遥测复核" : this.decision,
      admission: this.admission,
      units: this.units.map((u) => ({
        key: u.key,
        instanceId: u.instanceId,
        lastSwitchCommandId: u.lastSwitchCommandId,
        modelId: u.model.id,
        label: u.model.label,
        rated: u.model.rated,
        watts: u.on ? u.watts : 0,
        on: u.on,
        priority: u.model.priority,
        usedSeconds: Math.floor(
          (u.usedMs + (u.activeSince === null ? 0 : Math.max(0, now - u.activeSince))) / 1000,
        ),
        advice: !u.on
          ? u.model.rated <= available
            ? "余量充足，可手动恢复"
            : "保持断电，等待额定功率余量"
          : targets.includes(u.key)
            ? "持续超限时优先断电"
            : u.model.priority < 2
              ? "保障用电，自动限电时保留"
              : u.watts === 0
                ? "当前空闲，可释放接口"
                : totalPowerW >= reasoning.warning
                  ? "建议降载或错峰使用"
                  : "可继续使用",
      })),
      recommendations: catalog.appliances.map((m) => ({
        id: m.id,
        label: m.label,
        rated: m.rated,
        count: Math.min(MAX_POWER_SOCKETS - this.units.length, Math.floor(available / m.rated)),
      })),
    };
  }
  sample(now: number) {
    if (now - this.last > MAX_POWER_SAMPLE_AGE_MS) {
      this.streak = 0;
      this.pending = "";
    }
    this.last = now;
    const inventory = this.snapshot(now);
    let audit: PowerAudit | undefined;
    if (this.verification && now > this.verification.executedAt) {
      const { episodeId, commandId, executedAt, plan, interrupted } = this.verification;
      const observed = inventory.totalPowerW;
      const targetsOff = plan.targets.every((key) =>
        inventory.units.some((unit) => unit.key === key && !unit.on),
      );
      const status =
        interrupted || now - executedAt > MAX_POWER_SAMPLE_AGE_MS
          ? "interrupted"
          : observed === plan.projected &&
              targetsOff &&
              plan.downgrades.every(({ key, toWatts }) =>
                inventory.units.some(
                  (unit) => unit.key === key && unit.on && unit.watts === toWatts,
                ),
              )
            ? "verified"
            : "mismatch";
      audit = { episodeId, commandId, executedAt, sampledAt: now, status, observed, plan };
      this.lastAudit = audit;
      inventory.lastAudit = audit;
      this.decision +=
        `；遥测复核 ${plan.total} → ${observed} W，` +
        (status === "interrupted"
          ? "期间负载另有变更"
          : status === "verified"
            ? "已回到限额内"
            : "与预计负载不符，请检查");
      this.verification = undefined;
      inventory.decision = this.decision;
    }
    if (inventory.totalPowerW >= inventory.limit) this.streak++;
    else {
      this.streak = 0;
      this.pending = "";
    }
    let event:
      | {
          type: "alert";
          event: string;
          payload: {
            episodeId: string;
            sampledAt: number;
            loads: Array<{ key: string; modelId: string; watts: number; on: boolean }>;
          };
        }
      | undefined;
    if (
      this.pending &&
      (inventory.targets.length || inventory.downgrades.length) &&
      now >= this.retryAt
    )
      this.pending = "";
    if (this.streak >= 3 && !this.pending) {
      this.retryAt = now + 6000;
      this.pending = randomUUID();
      this.pendingSampleAt = now;
      event = {
        type: "alert",
        event:
          inventory.targets.length || inventory.downgrades.length
            ? "appliance_overload"
            : "protected_overload",
        payload: {
          episodeId: this.pending,
          sampledAt: now,
          loads: this.units.map(({ key, model, watts, on }) => ({
            key,
            modelId: model.id,
            watts,
            on,
          })),
        },
      };
    }
    return { inventory, event, audit };
  }
  apply(episode: unknown, planKey: unknown, commandId: string, now: number) {
    if (
      !this.pending ||
      episode !== this.pending ||
      now < this.last ||
      now - this.last > MAX_POWER_SAMPLE_AGE_MS
    )
      return false;
    const plan = inferPower(
      this.units,
      true,
      this.catalog(),
      applicableStrategy(this.strategy(), this.pendingSampleAt),
    );
    if ((!plan.targets.length && !plan.downgrades.length) || planKey !== planSignature(plan))
      return false;
    const shedLabels: string[] = [];
    const downLabels: string[] = [];
    for (const item of plan.downgrades) {
      const unit = this.units.find((candidate) => candidate.key === item.key);
      if (!unit) continue;
      unit.watts = item.toWatts;
      this.updateUsage(unit, now);
      downLabels.push(`${unit.model.label} #${unit.key} 降至 ${item.toWatts} W`);
    }
    for (const unit of this.units)
      if (plan.targets.includes(unit.key)) {
        unit.on = false;
        unit.instanceId = randomUUID();
        this.updateUsage(unit, now);
        shedLabels.push(unit.model.label + " #" + unit.key);
      }
    this.decision = [
      downLabels.length ? "持续超限，已降档 " + downLabels.join("、") : "",
      shedLabels.length
        ? (downLabels.length ? "已停用 " : "持续超限，按供电优先级已停用 ") + shedLabels.join("、")
        : "",
    ]
      .filter(Boolean)
      .join("；");
    this.verification = {
      episodeId: this.pending,
      commandId,
      executedAt: now,
      plan,
      interrupted: false,
    };
    this.pending = "";
    this.streak = 0;
    return true;
  }
}
