import type { DeviceEventData } from "@device-agent/iot-platform/providers/default";
import type { DeviceService } from "@device-agent/persistence/device-service";
import { z } from "zod";
import { INVENTORY_COMMAND } from "./appliance-bank";
import { DORM_PRODUCT, POWER_SCENES } from "./dorm-power";
import {
  findAppliance,
  inferPower,
  MAX_POWER_SAMPLE_AGE_MS,
  MAX_POWER_SOCKETS,
  POWER_KNOWLEDGE,
  type PowerCatalog,
  type PowerLoad,
  planSignature,
} from "./power-knowledge";
import { applicableStrategy, type SavedStrategy } from "./power-strategy";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function readPowerAudit(
  service: DeviceService,
  deviceId: string,
  catalog: PowerCatalog = POWER_KNOWLEDGE,
) {
  const applianceLabels = Object.fromEntries(
    catalog.appliances.map(({ id, label }) => [id, label]),
  );
  const decisionEvent = service.getLatestNamedDeviceEvent(DORM_PRODUCT, deviceId, [
    "appliance_overload",
    "protected_overload",
  ]);
  const decision = record(record(decisionEvent?.detail)?.payload);
  const auditEvent = service.getLatestNamedDeviceEvent(DORM_PRODUCT, deviceId, [
    "power_plan_verified",
  ]);
  const audit = record(record(auditEvent?.detail)?.payload);
  const receipt =
    typeof audit?.commandId === "string" ? service.getCommand(audit.commandId) : undefined;
  const verification =
    typeof decision?.episodeId === "string" &&
    decision.episodeId === audit?.episodeId &&
    receipt?.productId === DORM_PRODUCT &&
    receipt.deviceId === deviceId &&
    receipt.command === INVENTORY_COMMAND &&
    receipt.status === "completed" &&
    record(receipt.input)?.episodeId === decision.episodeId
      ? audit
      : null;
  const commands = service.listRecentCommandsInProduct(DORM_PRODUCT, deviceId, 5);
  const linked = verification
    ? receipt
    : commands.find(
        ({ command, input }) =>
          command === INVENTORY_COMMAND &&
          typeof decision?.episodeId === "string" &&
          record(input)?.episodeId === decision.episodeId,
      );
  const summarize = ({
    id,
    command,
    status,
    sentAt,
    completedAt,
    errorCode,
  }: NonNullable<typeof receipt>) => ({ id, command, status, sentAt, completedAt, errorCode });
  return {
    commands: commands.map(summarize),
    decision: decision
      ? { ...decision, applianceLabels, command: linked ? summarize(linked) : null, verification }
      : null,
  };
}

export const powerLoadRows = z
  .array(
    z.object({
      key: z.string().regex(/^\d{1,12}$/),
      modelId: z.string(),
      watts: z.number().int().nonnegative(),
      on: z.boolean(),
    }),
  )
  .max(MAX_POWER_SOCKETS);

export function resolvePowerLoads(
  rows: z.infer<typeof powerLoadRows>,
  catalog: PowerCatalog,
): PowerLoad[] | undefined {
  const keys = new Set<string>();
  const loads: PowerLoad[] = [];
  for (const { key, modelId, watts, on } of rows) {
    const model = findAppliance(modelId, catalog);
    if (!model || watts > model.rated || keys.has(key)) return;
    keys.add(key);
    loads.push({ key, model, watts, on });
  }
  return loads;
}

const riskSample = z.object({
  episodeId: z.uuid(),
  sampledAt: z.number().int(),
  loads: powerLoadRows,
});

export function evaluatePowerEvent(
  productId: string,
  deviceId: string,
  event: DeviceEventData,
  catalog: PowerCatalog = POWER_KNOWLEDGE,
  strategy?: SavedStrategy,
  scenes = POWER_SCENES,
): DeviceEventData {
  if (
    productId !== DORM_PRODUCT ||
    !scenes.some((scene) => scene.deviceId === deviceId) ||
    (event.eventName !== "appliance_overload" && event.eventName !== "protected_overload")
  )
    return event;

  const invalid: DeviceEventData = {
    eventName: "power_decision_rejected",
    eventType: "alert",
    payload: { code: "POWER_RISK_SAMPLE_INVALID" },
  };
  const parsed = riskSample.safeParse(event.payload);
  if (!parsed.success) return invalid;
  const { episodeId, sampledAt, loads } = parsed.data;
  const age = Date.now() - sampledAt;
  if (age < 0 || age > MAX_POWER_SAMPLE_AGE_MS) {
    return { ...invalid, payload: { code: "POWER_RISK_SAMPLE_STALE", episodeId, sampledAt } };
  }

  const resolved = resolvePowerLoads(loads, catalog);
  if (!resolved) return invalid;
  const reasoning = inferPower(resolved, true, catalog, applicableStrategy(strategy, sampledAt));
  return {
    eventName:
      reasoning.outcome === "shed" || reasoning.outcome === "downgrade"
        ? "appliance_overload"
        : reasoning.outcome === "manual"
          ? "protected_overload"
          : "power_decision_not_needed",
    eventType: "alert",
    payload: {
      episodeId,
      sampledAt,
      totalPowerW: reasoning.total,
      executionSite: "edge-gateway",
      planKey: planSignature(reasoning),
      loads,
      reasoning,
    },
  };
}
