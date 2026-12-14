import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { deviceEvents } from "@device-agent/persistence/db/schema-core";
import type { DeviceService } from "@device-agent/persistence/device-service";
import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import { INVENTORY_COMMAND } from "./appliance-bank";
import { DORM_PRODUCT, DORM_TELEMETRY_TIMEOUT_MS } from "./dorm-power";
import { powerLoadRows, resolvePowerLoads } from "./power-edge";
import {
  findAppliance,
  inferPower,
  MAX_POWER_SOCKETS,
  type PowerCatalog,
  type PowerLoad,
} from "./power-knowledge";
import {
  applicableStrategy,
  powerStrategyRevision,
  readPowerStrategy,
  type SavedStrategy,
  type Strategy,
} from "./power-strategy";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POWER_EVENTS = [
  "appliance_overload",
  "protected_overload",
  "power_plan_verified",
  "power_decision_rejected",
];

export const proposedLoads = z
  .array(
    z.object({
      modelId: z.string().max(64),
      count: z.number().int().min(1).max(12),
      durationMinutes: z.number().int().min(1).max(120),
    }),
  )
  .min(1)
  .max(8);
type ProposedLoads = z.infer<typeof proposedLoads>;

export class PowerAnalysisError extends Error {
  constructor(
    readonly code: string,
    readonly status = 422,
  ) {
    super(code);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function summarizePlan(plan: ReturnType<typeof inferPower>, loads: readonly PowerLoad[]) {
  const labels = new Map(loads.map((load) => [load.key, load.model.label]));
  return {
    outcome: plan.outcome,
    watts: plan.total,
    limit: plan.limit,
    warning: plan.warning,
    budget: plan.budget,
    projectedWatts: plan.projected,
    reservedWatts: plan.reserved,
    targets: plan.targets.map((key) => ({ key, label: labels.get(key) ?? key })),
    downgrades: plan.downgrades.map((item) => ({
      ...item,
      label: labels.get(item.key) ?? item.key,
    })),
    policyVersion: plan.strategyVersion,
  };
}

interface RunLoad extends PowerLoad {
  durationMinutes: number;
}

function simulateSchedule(
  base: PowerLoad[],
  pending: RunLoad[],
  sequential: boolean,
  catalog: PowerCatalog,
  now: number,
  strategy?: SavedStrategy,
  extraProtected: readonly string[] = [],
) {
  let offset = 0;
  const intervals = pending.map((load) => {
    const start = sequential ? offset : 0;
    const end = start + load.durationMinutes;
    offset = end;
    return { start, end, load };
  });
  const end = Math.max(...intervals.map((item) => item.end));
  const changePoints = new Set(intervals.flatMap((item) => [item.start, item.end]));
  if (strategy?.window) {
    // Strategy windows are specified to the minute in Asia/Shanghai time.
    let previous = applicableStrategy(strategy, now);
    for (let next = MINUTE - (now % MINUTE); next < end * MINUTE; next += MINUTE) {
      const active = applicableStrategy(strategy, now + next);
      if (previous !== active) changePoints.add(next / MINUTE);
      previous = active;
    }
  }
  const boundaries = [...changePoints].sort((a, b) => a - b);
  const phases = boundaries.slice(0, -1).map((start, index) => {
    const running = intervals
      .filter((item) => item.start <= start && start < item.end)
      .map((item) => item.load);
    const loads = [...base, ...running];
    const active = applicableStrategy(strategy, Math.round(now + start * MINUTE));
    const effective = extraProtected.length
      ? {
          name: "Simulation protections",
          preferShedModelIds: active?.preferShedModelIds ?? [],
          window: null,
          ...active,
          protectedModelIds: [...(active?.protectedModelIds ?? []), ...extraProtected],
        }
      : active;
    const plan = inferPower(loads, true, catalog, effective);
    return {
      start,
      end: boundaries[index + 1],
      running: running.map(({ model }) => model.label),
      ...summarizePlan(plan, loads),
    };
  });
  return {
    peakWatts: Math.max(...phases.map((row) => row.watts)),
    overLimitMinutes: phases.reduce(
      (sum, row) => sum + (row.watts >= row.limit ? row.end - row.start : 0),
      0,
    ),
    durationMinutes: end,
    phases,
  };
}

export function compareSchedules(
  base: PowerLoad[],
  proposed: ProposedLoads,
  catalog: PowerCatalog,
  now: number,
  strategy?: SavedStrategy,
  extraProtected: readonly string[] = [],
) {
  const count = proposed.reduce((total, row) => total + row.count, base.length);
  if (count > MAX_POWER_SOCKETS) throw new PowerAnalysisError("POWER_SIMULATION_SOCKET_LIMIT");
  let key = 0;
  const pending = proposed.flatMap((row) => {
    const model = findAppliance(row.modelId, catalog);
    if (!model) throw new PowerAnalysisError("POWER_ANALYSIS_MODEL_UNKNOWN");
    return Array.from({ length: row.count }, () => ({
      key: `new-${++key}`,
      model,
      watts: model.rated,
      on: true,
      durationMinutes: row.durationMinutes,
    }));
  });
  return {
    simultaneous: simulateSchedule(base, pending, false, catalog, now, strategy, extraProtected),
    staggered: simulateSchedule(base, pending, true, catalog, now, strategy, extraProtected),
  };
}

export class PowerIntelligence {
  constructor(
    readonly handle: DatabaseHandle,
    private readonly devices: DeviceService,
    readonly catalog: () => PowerCatalog,
  ) {}

  private sample(deviceId: string, at: number) {
    return this.handle.db
      .select()
      .from(deviceEvents)
      .where(
        and(
          eq(deviceEvents.productId, DORM_PRODUCT),
          eq(deviceEvents.deviceId, deviceId),
          eq(deviceEvents.type, "telemetry"),
          lt(deviceEvents.occurredAt, at),
        ),
      )
      .orderBy(desc(deviceEvents.occurredAt), desc(deviceEvents.id))
      .limit(1)
      .get();
  }

  private decisions(deviceId: string, start: number, end: number) {
    return this.handle.db
      .select()
      .from(deviceEvents)
      .where(
        and(
          eq(deviceEvents.productId, DORM_PRODUCT),
          eq(deviceEvents.deviceId, deviceId),
          eq(deviceEvents.type, "device_event"),
          inArray(deviceEvents.summary, POWER_EVENTS),
          gte(deviceEvents.occurredAt, start),
          lt(deviceEvents.occurredAt, end),
        ),
      )
      .orderBy(desc(deviceEvents.id))
      .limit(500)
      .all();
  }

  incidents(deviceId: string, hours: number, now = Date.now()) {
    const start = now - hours * HOUR;
    const events = this.decisions(deviceId, start, now);
    const commands = this.devices.listRecentCommandsInProduct(DORM_PRODUCT, deviceId, 500);
    const catalog = this.catalog();
    const labels = new Map(catalog.appliances.map((item) => [item.id, item.label]));
    const latestByEpisode = new Set<string>();
    const audits = new Map<string, Record<string, unknown>>();
    for (const event of events) {
      const payload = record(record(event.detail)?.payload);
      if (event.summary !== "power_plan_verified" || typeof payload?.commandId !== "string")
        continue;
      if (!audits.has(payload.commandId))
        audits.set(payload.commandId, { ...payload, eventId: event.id });
    }
    const items = events.flatMap((event) => {
      if (event.summary === "power_plan_verified") return [];
      const payload = record(record(event.detail)?.payload);
      const episodeId = typeof payload?.episodeId === "string" ? payload.episodeId : null;
      if (episodeId && latestByEpisode.has(episodeId)) return [];
      if (episodeId) latestByEpisode.add(episodeId);
      const decision = record(payload?.reasoning);
      const command = episodeId
        ? commands.find(
            (entry) =>
              entry.command === INVENTORY_COMMAND && record(entry.input)?.episodeId === episodeId,
          )
        : undefined;
      const audit = command?.status === "completed" ? audits.get(command.id) : undefined;
      const verification = audit?.episodeId === episodeId && audit ? audit : undefined;
      const supplied = powerLoadRows.safeParse(payload?.loads);
      const nearby =
        !supplied.success && decision ? this.sample(deviceId, event.occurredAt + 1) : undefined;
      const nearbyValues = record(record(nearby?.detail)?.values);
      const legacy =
        nearby &&
        event.occurredAt - nearby.occurredAt <= 2000 &&
        nearbyValues?.totalPowerW === decision?.total
          ? powerLoadRows.safeParse(record(nearbyValues?.inventory)?.units)
          : undefined;
      const sample = supplied.success ? supplied : (legacy ?? supplied);
      const reason = record(decision?.explanation);
      const candidates = z
        .array(z.object({ key: z.string(), model: z.string(), watts: z.number() }))
        .safeParse(decision?.candidates);
      const targets = z.array(z.string()).safeParse(decision?.targets);
      const reductions = z
        .array(z.object({ key: z.string(), toWatts: z.number() }))
        .safeParse(decision?.downgrades);
      const selected =
        candidates.success && targets.success
          ? candidates.data
              .filter((item) => targets.data.includes(item.key))
              .map((item) => ({ ...item, label: labels.get(item.model) ?? item.model }))
          : [];
      const before = this.sample(deviceId, event.occurredAt - 3_000);
      const precedingValues = record(record(before?.detail)?.values);
      const previousUnits = powerLoadRows.safeParse(record(precedingValues?.inventory)?.units);
      const previousWatts =
        before && event.occurredAt - before.occurredAt <= 12_000
          ? readNumber(precedingValues?.totalPowerW)
          : null;
      const previousKeys = new Set(
        previousWatts !== null && previousUnits.success
          ? previousUnits.data.map((load) => load.key)
          : [],
      );
      const newLoads =
        previousWatts !== null && previousUnits.success && sample.success
          ? sample.data
              .filter((load) => load.on && !previousKeys.has(load.key))
              .map((load) => ({ ...load, label: labels.get(load.modelId) ?? load.modelId }))
          : [];
      return [
        {
          eventId: event.id,
          episodeId,
          event: event.summary,
          at: event.occurredAt,
          priorTelemetryId: previousWatts !== null ? before?.id : undefined,
          previousWatts,
          detectedWatts: readNumber(decision?.total),
          limit: readNumber(decision?.limit),
          projectedWatts: readNumber(decision?.projected),
          knowledgeVersion: decision?.knowledgeVersion,
          policyVersion: decision?.strategyVersion,
          reason: reason?.reason ?? payload?.code,
          knowledgeIds: reason?.knowledgeIds,
          selected,
          reductions: reductions.success ? reductions.data : [],
          newLoads,
          sample: sample.success ? sample.data : null,
          sampleEventId: !supplied.success && sample.success ? nearby?.id : undefined,
          command: command
            ? { id: command.id, status: command.status, errorCode: command.errorCode }
            : null,
          verification: verification
            ? {
                status: verification.status,
                watts: verification.observed,
                at: verification.sampledAt,
                eventId: verification.eventId,
              }
            : null,
        },
      ];
    });
    return { start, end: now, truncated: events.length === 500, items };
  }

  switchLoads(deviceId: string) {
    const device = this.devices.getDeviceInProduct(DORM_PRODUCT, deviceId);
    const rows = powerLoadRows.safeParse(record(record(device?.reportedState)?.inventory)?.units);
    if (
      !rows.success ||
      device?.status !== "online" ||
      !device.lastSeenAt ||
      Date.now() - device.lastSeenAt > DORM_TELEMETRY_TIMEOUT_MS
    )
      throw new PowerAnalysisError("POWER_TELEMETRY_STALE", 409);
    const loads = resolvePowerLoads(rows.data, this.catalog());
    if (!loads) throw new PowerAnalysisError("POWER_RISK_SAMPLE_INVALID");
    return loads;
  }

  diagnose(deviceId: string, hours: number, episodeId?: string) {
    const now = Date.now();
    const history = this.incidents(deviceId, hours, now);
    const device = this.devices.getDeviceInProduct(DORM_PRODUCT, deviceId);
    const metric = this.devices.aggregateTelemetry(
      DORM_PRODUCT,
      deviceId,
      "totalPowerW",
      history.start,
      now,
    );
    const incident = episodeId
      ? history.items.find((item) => item.episodeId === episodeId)
      : history.items[0];
    // Re-evaluate only confirmed events. Never modify the active policy here.
    const current = readPowerStrategy(this.handle, deviceId);
    const catalog = this.catalog();
    let compared = 0;
    let avoided = 0;
    const examples: number[] = [];
    if (!current?.allowDowngrade) {
      const candidate: Strategy = {
        name: "adaptive-preview",
        window: current?.window ?? null,
        protectedModelIds: current?.protectedModelIds ?? [],
        preferShedModelIds: current?.preferShedModelIds ?? [],
        allowDowngrade: true,
      };
      for (const item of history.items) {
        if (
          item.verification?.status !== "verified" ||
          !item.sample ||
          !applicableStrategy(candidate, item.at)
        )
          continue;
        const loads = resolvePowerLoads(item.sample, catalog);
        if (!loads) continue;
        const base = inferPower(loads, true, catalog, current);
        if (!base.targets.length) continue;
        const alternative = inferPower(loads, true, catalog, candidate);
        if (alternative.projected > alternative.budget) continue;
        compared++;
        const saved = base.targets.length - alternative.targets.length;
        if (saved > 0) {
          avoided += saved;
          if (examples.length < 3) examples.push(item.eventId);
        }
      }
    }
    return {
      ...history,
      downgradePreview: avoided ? { compared, avoided, examples } : null,
      items: undefined,
      incident: incident ?? null,
      nodeStatus: device?.status ?? "unknown",
      lastSeenAt: device?.lastSeenAt ?? null,
      metric,
    };
  }

  simulate(deviceId: string, proposed: ProposedLoads, extraProtected: readonly string[] = []) {
    const now = Date.now();
    const device = this.devices.getDeviceInProduct(DORM_PRODUCT, deviceId);
    const rows = powerLoadRows.safeParse(record(record(device?.reportedState)?.inventory)?.units);
    if (
      !device ||
      device.status !== "online" ||
      !device.lastSeenAt ||
      now - device.lastSeenAt > DORM_TELEMETRY_TIMEOUT_MS ||
      !rows.success
    ) {
      throw new PowerAnalysisError("POWER_ANALYSIS_FRESH_INVENTORY_REQUIRED", 409);
    }
    const catalog = this.catalog();
    if (extraProtected.some((id) => !findAppliance(id, catalog)))
      throw new PowerAnalysisError("POWER_ANALYSIS_MODEL_UNKNOWN");
    const base = resolvePowerLoads(rows.data, catalog);
    if (!base) throw new PowerAnalysisError("POWER_ANALYSIS_INVALID_INVENTORY");
    return {
      snapshotAt: device.lastSeenAt,
      baselineWatts: base.reduce((sum, row) => sum + (row.on ? row.watts : 0), 0),
      extraProtected: extraProtected.map((id) => findAppliance(id, catalog)?.label ?? id),
      ...compareSchedules(
        base,
        proposed,
        catalog,
        now,
        readPowerStrategy(this.handle, deviceId),
        extraProtected,
      ),
    };
  }

  suggest(deviceId: string, hours: number) {
    const history = this.incidents(deviceId, hours);
    const catalog = this.catalog();
    const observed = new Map<string, { count: number; models: string[]; example: number }>();
    for (const incident of history.items) {
      const flex = (incident.sample ?? []).filter(
        (row) =>
          row.on &&
          row.watts > 0 &&
          findAppliance(row.modelId, catalog)?.protection === "interruptible",
      );
      if (flex.length < 2) continue;
      const models = flex.map((row) => row.modelId).sort();
      const key = models.join(",");
      const previous = observed.get(key);
      observed.set(key, {
        count: (previous?.count ?? 0) + 1,
        models,
        example: previous?.example ?? incident.eventId,
      });
    }
    const groups = [...observed.values()]
      .sort((left, right) => right.count - left.count)
      .slice(0, 8)
      .map((group) => {
        const incident = history.items.find(({ eventId }) => eventId === group.example);
        const sample = incident?.sample ? resolvePowerLoads(incident.sample, catalog) : undefined;
        const base = sample?.filter(({ model }) => !group.models.includes(model.id));
        const active = sample?.filter((load) => load.on && group.models.includes(load.model.id));
        const running = active?.map((load) => ({ ...load, durationMinutes: 15 }));
        const simultaneous =
          base && running?.length
            ? simulateSchedule(base, running, false, catalog, incident?.at ?? history.end).peakWatts
            : null;
        const staggered =
          base && running?.length
            ? simulateSchedule(base, running, true, catalog, incident?.at ?? history.end).peakWatts
            : null;
        return {
          ...group,
          simultaneous,
          staggered,
          labels: group.models.map((id) => findAppliance(id, catalog)?.label ?? id),
        };
      });
    return { start: history.start, end: history.end, truncated: history.truncated, groups };
  }

  replay(deviceId: string, hours: number, strategy: Strategy) {
    const history = this.incidents(deviceId, hours);
    const catalog = this.catalog();
    const current = readPowerStrategy(this.handle, deviceId);
    const rows = history.items.flatMap((incident) => {
      const loads = incident.sample && resolvePowerLoads(incident.sample, catalog);
      if (!loads) return [];
      return [
        {
          eventId: incident.eventId,
          at: incident.at,
          baseline: summarizePlan(
            inferPower(loads, true, catalog, applicableStrategy(current, incident.at)),
            loads,
          ),
          proposed: summarizePlan(
            inferPower(loads, true, catalog, applicableStrategy(strategy, incident.at)),
            loads,
          ),
        },
      ];
    });
    return {
      start: history.start,
      end: history.end,
      truncated: history.truncated,
      skipped: history.items.length - rows.length,
      rows,
      currentVersion: current?.version ?? null,
      reviewRevision: powerStrategyRevision(this.handle, deviceId),
    };
  }

  report(deviceId: string, hours: number) {
    const history = this.incidents(deviceId, hours);
    const counts: Record<string, number> = {};
    const issues = new Map<string, { count: number; eventIds: number[] }>();
    for (const incident of history.items) {
      const status = incident.verification?.status ?? incident.command?.status ?? incident.event;
      if (typeof status === "string") counts[status] = (counts[status] ?? 0) + 1;
      const issue =
        incident.command?.errorCode ||
        (status === "mismatch" ||
        status === "interrupted" ||
        status === "timeout" ||
        status === "failed"
          ? status
          : undefined);
      if (issue) {
        const previous = issues.get(issue);
        issues.set(issue, {
          count: (previous?.count ?? 0) + 1,
          eventIds: [...(previous?.eventIds ?? []), incident.eventId],
        });
      }
    }
    return {
      ...history,
      counts,
      issues: [...issues].map(([code, issue]) => ({ code, ...issue })),
      items: history.items.map(({ sample: _, ...item }) => item),
    };
  }
}
