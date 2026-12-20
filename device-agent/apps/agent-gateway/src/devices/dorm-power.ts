import { randomUUID } from "node:crypto";

import type { CommandResponseData } from "@device-agent/iot-platform/providers/default";

export const DORM_PRODUCT = "dorm-power";
export const DORM_DEVICE = "dorm-301";
export const DORM_WORKFLOW = "dorm-301-shed-load";
export const DORM_SAMPLE_MS = 1000;
export const DORM_TELEMETRY_TIMEOUT_MS = 5 * DORM_SAMPLE_MS;
export const DORM_TIMEOUT_MS = 5000;
export const SHED_LOAD = "shed_flex_load";
export const RESTORE_LOAD = "restore_flex_load";

export const CAP_LOAD = "cap_flex_load";
export const POWER_SCENES = [
  {
    deviceId: DORM_DEVICE,
    label: "301 宿舍",
    base: 400,
    warning: 750,
    limit: 900,
    recovery: 700,
    severe: 900,
    loads: [100, 400, 600],
  },
  {
    deviceId: "classroom-201",
    label: "201 多媒体教室",
    base: 800,
    warning: 1200,
    limit: 1500,
    recovery: 1100,
    severe: 1900,
    loads: [200, 500, 800, 1200],
  },
  {
    deviceId: "charging-01",
    label: "校园充电区",
    base: 300,
    warning: 1000,
    limit: 1300,
    recovery: 900,
    severe: 1800,
    loads: [300, 750, 1100, 1600],
  },
];
export type PowerScene = (typeof POWER_SCENES)[number];
const SAMPLE_COUNT = 3;
const MAX_SAMPLE_GAP_MS = 2 * DORM_SAMPLE_MS;

const eventFields = {
  episodeId: { type: "string", required: true },
  totalPowerW: { type: "int", required: true },
  limitW: { type: "int", required: true },
  sampleSeq: { type: "int", required: true },
} as const;

export const dormSpec = {
  name: "用电监测与控制节点",
  properties: {
    sampleSeq: { type: "int" },
    totalPowerW: { type: "int", description: "Total active power (W)" },
    basePowerW: { type: "int", description: "Base circuit power (W)" },
    flexPowerW: { type: "int", description: "Flexible circuit power (W)" },
    flexDemandW: { type: "int", description: "Flexible circuit requested power (W)" },
    flexEnabled: { type: "bool" },
    capped: { type: "bool" },
  },
  events: {
    power_restore_ready: { eventType: "info", outputData: eventFields },
    power_warning: { eventType: "alert", outputData: eventFields },
    power_over_limit: { eventType: "alert", outputData: eventFields },
    power_residual_over_limit: { eventType: "alert", outputData: eventFields },
  },
  commands: {
    [CAP_LOAD]: {
      description: "Limit flexible circuit power",
      parameters: { episodeId: { type: "string", required: true } },
    },
    [SHED_LOAD]: {
      description: "Disable the flexible circuit for a current overload episode",
      parameters: { episodeId: { type: "string", required: true } },
    },
    [RESTORE_LOAD]: {
      description: "Restore the flexible circuit if its projected load is stable",
    },
  },
} as const;

export const dormWorkflow = {
  id: DORM_WORKFLOW,
  name: "宿舍 301 持续超限停用附加支路",
  productId: DORM_PRODUCT,
  deviceId: DORM_DEVICE,
  trigger: {
    kind: "device_event",
    productId: DORM_PRODUCT,
    deviceId: DORM_DEVICE,
    eventName: "power_over_limit",
    eventType: "alert",
  },
  conditions: [{ path: "payload.totalPowerW", op: "gte", value: POWER_SCENES[0].limit }],
  actions: [
    {
      type: "use_command",
      id: SHED_LOAD,
      input: { episodeId: "{{payload.episodeId}}" },
      timeoutMs: DORM_TIMEOUT_MS,
    },
  ],
  minTriggerIntervalMs: 2000,
};

export function sceneWorkflows(scene: PowerScene) {
  const make = (cap: boolean) => ({
    ...dormWorkflow,
    id: cap ? scene.deviceId + "-cap-load" : scene.deviceId + "-shed-load",
    name: scene.label + (cap ? " · 降功率运行" : " · 切除附加负载"),
    deviceId: scene.deviceId,
    trigger: { ...dormWorkflow.trigger, deviceId: scene.deviceId },
    conditions: cap
      ? [
          { path: "payload.totalPowerW", op: "gte", value: scene.limit },
          { path: "payload.totalPowerW", op: "lt", value: scene.severe },
        ]
      : [{ path: "payload.totalPowerW", op: "gte", value: scene.severe }],
    actions: [{ ...dormWorkflow.actions[0], id: cap ? CAP_LOAD : SHED_LOAD }],
  });
  if (scene.limit === scene.severe) return [make(false)];
  const restore = {
    ...make(true),
    id: scene.deviceId + "-restore-cap",
    name: scene.label + " · 解除限功率",
    trigger: { ...make(true).trigger, eventName: "power_restore_ready", eventType: "info" },
    conditions: [],
    actions: [{ type: "use_command", id: RESTORE_LOAD, input: {}, timeoutMs: DORM_TIMEOUT_MS }],
  };
  return [make(true), make(false), restore];
}

export interface DormCommand {
  commandId: string;
  command: string;
  deadlineAt: number;
  input?: {
    episodeId?: unknown;
    planKey?: unknown;
    key?: unknown;
    instanceId?: unknown;
    power?: unknown;
  };
}

type EventName =
  | "power_restore_ready"
  | "power_warning"
  | "power_over_limit"
  | "power_residual_over_limit";

export class DormPower {
  private basePowerW: number;
  private capped = false;
  constructor(private readonly scene: PowerScene = POWER_SCENES[0]) {
    this.basePowerW = scene.base;
    this.flexDemandW = scene.loads[0];
    this.flexEnabled = scene.deviceId !== DORM_DEVICE;
  }
  private flexDemandW = 100;
  private flexEnabled = false;
  private sampleSeq = 0;
  private lastSampleAt: number | undefined;
  private warningSamples = 0;
  private overloadSamples = 0;
  private safeSamples = 0;
  private restoreSamples = 0;
  private warned = false;
  private overloadId: string | undefined;
  private residualReported = false;
  private shedCount = 0;

  setLoads(flexDemandW: number, basePowerW = this.basePowerW): void {
    const valid = (watts: number) => Number.isInteger(watts) && watts >= 0 && watts <= 5000;
    if (!valid(flexDemandW) || !valid(basePowerW)) {
      throw new Error("DORM_LOAD_INVALID: use integer loads from 0 to 5000 W");
    }
    if (this.flexDemandW === flexDemandW && this.basePowerW === basePowerW) return;
    this.flexDemandW = flexDemandW;
    this.basePowerW = basePowerW;
    this.resetSamples();
  }

  private resetSamples(): void {
    this.warningSamples = 0;
    this.overloadSamples = 0;
    this.safeSamples = 0;
    this.restoreSamples = 0;
  }

  interruptSampling(): void {
    this.lastSampleAt = undefined;
    this.resetSamples();
  }

  private readValues() {
    const flexPowerW = this.flexEnabled
      ? Math.min(
          this.flexDemandW,
          this.capped ? Math.max(0, this.scene.recovery - this.basePowerW) : Infinity,
        )
      : 0;
    return {
      sampleSeq: this.sampleSeq,
      capped: this.capped,
      totalPowerW: this.basePowerW + flexPowerW,
      basePowerW: this.basePowerW,
      flexPowerW,
      flexDemandW: this.flexDemandW,
      flexEnabled: this.flexEnabled,
    };
  }

  get appliedSheds(): number {
    return this.shedCount;
  }

  get requestedFlexPowerW(): number {
    return this.flexDemandW;
  }

  sample(ts: number) {
    if (!Number.isFinite(ts) || (this.lastSampleAt !== undefined && ts <= this.lastSampleAt))
      return;
    if (this.lastSampleAt === undefined || ts - this.lastSampleAt > MAX_SAMPLE_GAP_MS) {
      this.resetSamples();
    }
    this.lastSampleAt = ts;
    this.sampleSeq += 1;
    const values = this.readValues();
    const { totalPowerW } = values;
    this.safeSamples = totalPowerW <= this.scene.recovery ? this.safeSamples + 1 : 0;
    this.warningSamples =
      totalPowerW >= this.scene.warning && totalPowerW < this.scene.limit
        ? this.warningSamples + 1
        : 0;
    this.overloadSamples = totalPowerW >= this.scene.limit ? this.overloadSamples + 1 : 0;
    const projectedPower = this.basePowerW + this.flexDemandW;
    this.restoreSamples =
      (!this.flexEnabled || this.capped) && projectedPower <= this.scene.recovery
        ? this.restoreSamples + 1
        : 0;
    if (this.safeSamples >= SAMPLE_COUNT) {
      this.warned = false;
      this.residualReported = false;
      if (this.flexEnabled) this.overloadId = undefined;
    }

    let event: EventName | undefined;
    let episodeId: string | undefined;
    if (this.overloadSamples >= SAMPLE_COUNT) {
      if (this.flexEnabled && !this.overloadId) {
        this.overloadId = randomUUID();
        episodeId = this.overloadId;
        event = "power_over_limit";
      } else if (!this.flexEnabled && !this.residualReported) {
        this.residualReported = true;
        event = "power_residual_over_limit";
      }
    } else if (this.capped && this.restoreSamples === SAMPLE_COUNT) {
      event = "power_restore_ready";
    } else if (this.warningSamples >= SAMPLE_COUNT && !this.warned) {
      this.warned = true;
      event = "power_warning";
    }
    return {
      telemetry: { ts, values },
      event: event
        ? {
            event,
            type: event === "power_restore_ready" ? "info" : "alert",
            payload: {
              episodeId: episodeId ?? randomUUID(),
              totalPowerW,
              limitW: event === "power_warning" ? this.scene.warning : this.scene.limit,
              sampleSeq: this.sampleSeq,
            },
          }
        : undefined,
    };
  }

  apply(command: DormCommand, now: number): CommandResponseData {
    const { commandId } = command;
    if (now >= command.deadlineAt) {
      return this.reject(commandId, "DORM_COMMAND_EXPIRED", "Command deadline has elapsed");
    }
    if (this.lastSampleAt === undefined || now - this.lastSampleAt > MAX_SAMPLE_GAP_MS) {
      return this.reject(commandId, "DORM_TELEMETRY_STALE", "No fresh telemetry is available");
    }
    switch (command.command) {
      case CAP_LOAD:
      case SHED_LOAD:
        if (!this.overloadId || command.input?.episodeId !== this.overloadId) {
          return this.reject(
            commandId,
            "DORM_EPISODE_STALE",
            "Unknown or expired overload episode",
          );
        }
        if (this.flexEnabled && !(this.capped && command.command === CAP_LOAD)) {
          if (
            this.overloadSamples < SAMPLE_COUNT ||
            this.readValues().totalPowerW < this.scene.limit
          ) {
            return this.reject(
              commandId,
              "DORM_OVERLOAD_CLEARED",
              "Overload is no longer sustained",
            );
          }
          const shouldCap = this.readValues().totalPowerW < this.scene.severe;
          if (shouldCap !== (command.command === CAP_LOAD)) {
            return this.reject(commandId, "PLAN_STALE", "Selected plan no longer matches load");
          }
          this.capped = shouldCap;
          this.flexEnabled = shouldCap;
          if (!shouldCap) this.shedCount += 1;
          this.resetSamples();
        }
        break;
      case RESTORE_LOAD:
        if (!this.flexEnabled || this.capped) {
          const projectedPower = this.basePowerW + this.flexDemandW;
          if (this.restoreSamples < SAMPLE_COUNT || projectedPower > this.scene.recovery) {
            return this.reject(
              commandId,
              "DORM_RESTORE_BLOCKED",
              "Projected load is not safe and stable",
            );
          }
          this.capped = false;
          this.flexEnabled = true;
          this.overloadId = undefined;
          this.resetSamples();
        }
        break;
      default:
        return this.reject(commandId, "DORM_COMMAND_UNKNOWN", "Unknown dorm power command");
    }
    return { commandId, ok: true, response: this.readValues() };
  }

  private reject(commandId: string, errorCode: string, errorMessage: string): CommandResponseData {
    return { commandId, ok: false, errorCode, errorMessage };
  }
}
