import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { products } from "@device-agent/persistence/db/schema-core";
import { deviceOnboarding } from "@device-agent/persistence/db/schema-onboarding";
import type { DeviceService } from "@device-agent/persistence/device-service";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import { desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { DORM_PRODUCT, POWER_SCENES } from "./dorm-power";
import { findAppliance, POWER_KNOWLEDGE, type PowerCatalog } from "./power-knowledge";

export const onboardingModelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const note = z.string().trim().max(1500);
const draftSchema = z.object({
  name: z.string().trim().min(1).max(120),
  deviceSpec: z.unknown(),
  evidence: z.object({ identity: note, protocol: note, rated: note }),
  power: z
    .object({
      kind: z.string().trim().min(1).max(80),
      rated: z.number().int().positive().max(100_000),
      priority: z.number().int().min(0).max(3),
      protection: z.enum(["essential", "interruptible"]),
      marker: z
        .string()
        .refine((id) => id === "" || POWER_SCENES.some((scene) => scene.deviceId === id)),
    })
    .nullable(),
});

export class OnboardingError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(code);
  }
}

export function parseOnboardingDraft(input: unknown) {
  const draft = draftSchema.safeParse(input);
  if (!draft.success)
    throw new OnboardingError("ONBOARDING_DRAFT_INVALID", 422, draft.error.issues);
  const { data, issues } = validateDeviceSpec(draft.data.deviceSpec);
  if (!data) throw new OnboardingError("ONBOARDING_SPEC_INVALID", 422, issues);
  return { ...draft.data, deviceSpec: data };
}

export const simulationProfile = z
  .object({
    rated: z.number().int().min(1).max(100000),
    priority: z.number().int().min(0).max(3),
    allowShedding: z.boolean(),
  })
  .strict()
  .refine((x) => x.allowShedding === x.priority >= 2);

export function readPublishedPowerCatalog(handle: Pick<DatabaseHandle, "db">): PowerCatalog {
  const approved = handle.db
    .select()
    .from(deviceOnboarding)
    .where(isNotNull(deviceOnboarding.catalogVersion))
    .orderBy(desc(deviceOnboarding.catalogVersion))
    .all();
  const simulated = handle.db
    .select({ id: products.id, name: products.name, metadata: products.metadata })
    .from(products)
    .orderBy(products.id)
    .all()
    .flatMap((row) => {
      const parsed = z.object({ powerSimulation: simulationProfile }).safeParse(row.metadata);
      if (
        !parsed.success ||
        findAppliance(row.id) ||
        approved.some((a) => a.modelId === row.id) ||
        row.id === DORM_PRODUCT
      )
        return [];
      const { rated, priority, allowShedding } = parsed.data.powerSimulation;
      return [
        {
          id: row.id,
          label: row.name,
          rated,
          priority,
          marker: "",
          protection: allowShedding ? ("interruptible" as const) : ("essential" as const),
          category: "device" as const,
          knowledgeId: "device." + row.id,
          source: "console.simulation",
        },
      ];
    });
  const baseVersion = approved.length
    ? `${POWER_KNOWLEDGE.version}+local.${approved[0].catalogVersion}`
    : POWER_KNOWLEDGE.version;
  return {
    version: simulated.length
      ? baseVersion + "+sim." + Bun.hash(JSON.stringify(simulated)).toString(16)
      : baseVersion,
    appliances: [
      ...POWER_KNOWLEDGE.appliances,
      ...simulated,
      ...approved.flatMap((row) => {
        const draft = draftSchema.safeParse(row.draft);
        if (!draft.success || !draft.data.power || !row.modelId) return [];
        const { power } = draft.data;
        const { data } = validateDeviceSpec(draft.data.deviceSpec);
        if (!data) return [];
        return [
          {
            id: row.modelId,
            label: draft.data.name,
            rated: power.rated,
            priority: power.priority,
            protection: power.protection,
            marker: power.marker,
            knowledgeId: `device.${row.modelId}`,
            category: "device" as const,
            source: draft.data.evidence.rated,
            deviceKind: power.kind,
            evidence: draft.data.evidence,
            deviceSpec: data,
          },
        ];
      }),
    ],
  };
}

export class DeviceOnboarding {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly devices: DeviceService,
    private readonly scenes = POWER_SCENES,
  ) {}

  catalog() {
    return readPublishedPowerCatalog(this.handle);
  }

  list() {
    return this.handle.db
      .select()
      .from(deviceOnboarding)
      .orderBy(desc(deviceOnboarding.lastSeenAt))
      .limit(100)
      .all();
  }

  observe(productId: string, deviceId: string, values: Record<string, unknown>) {
    if (productId === DORM_PRODUCT && this.scenes.some((scene) => scene.deviceId === deviceId)) {
      const inventory = z
        .object({
          inventory: z.object({
            units: z.array(z.object({ modelId: onboardingModelId }).passthrough()).max(12),
          }),
        })
        .safeParse(values);
      if (inventory.success) {
        const catalog = this.catalog();
        for (const unit of inventory.data.inventory.units) {
          if (!findAppliance(unit.modelId, catalog))
            this.discover(productId, deviceId, unit, unit.modelId);
        }
      }
    } else if (!this.devices.getProduct(productId)) {
      this.discover(productId, deviceId, values);
    }
  }

  observePowerAnnouncement(
    productId: string,
    deviceId: string,
    eventName: string,
    payload: unknown,
  ) {
    if (
      productId !== DORM_PRODUCT ||
      eventName !== "power_device_discovered" ||
      !this.scenes.some((scene) => scene.deviceId === deviceId)
    )
      return;
    const reported = z.object({ modelId: onboardingModelId }).passthrough().safeParse(payload);
    if (reported.success && !findAppliance(reported.data.modelId, this.catalog())) {
      this.discover(productId, deviceId, reported.data, reported.data.modelId);
    }
  }

  discover(productId: string, deviceId: string, values: Record<string, unknown>, modelId?: string) {
    const now = Date.now();
    const id = JSON.stringify([productId, deviceId, modelId ?? null]);
    const observed = Object.fromEntries(
      Object.entries(values)
        .filter(
          ([key, value]) =>
            key.length <= 80 &&
            (typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
        )
        .slice(0, 24)
        .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 240) : value]),
    );
    this.handle.db
      .insert(deviceOnboarding)
      .values({
        id,
        productId,
        deviceId,
        modelId,
        observed,
        firstSeenAt: now,
        lastSeenAt: now,
        status: "pending",
      })
      .onConflictDoUpdate({
        target: deviceOnboarding.id,
        set: { observed, lastSeenAt: now },
      })
      .run();
  }

  pending(id: string) {
    const row = this.handle.db
      .select()
      .from(deviceOnboarding)
      .where(eq(deviceOnboarding.id, id))
      .get();
    if (!row) throw new OnboardingError("ONBOARDING_NOT_FOUND", 404);
    if (row.status !== "pending") throw new OnboardingError("ONBOARDING_ALREADY_REVIEWED", 409);
    return row;
  }

  save(id: string, input: unknown) {
    this.pending(id);
    const draft = parseOnboardingDraft(input);
    this.handle.db.update(deviceOnboarding).set({ draft }).where(eq(deviceOnboarding.id, id)).run();
    return draft;
  }

  review(id: string, input: unknown, approve: boolean, allowShedding: boolean) {
    return this.handle.sqlite
      .transaction(() => {
        const row = this.pending(id);
        const reviewedAt = Date.now();
        if (!approve) {
          this.handle.db
            .update(deviceOnboarding)
            .set({ status: "rejected", reviewedAt })
            .where(eq(deviceOnboarding.id, id))
            .run();
          return { status: "rejected" };
        }
        const draft = parseOnboardingDraft(input);
        if (!draft.evidence.identity || !draft.evidence.protocol) {
          throw new OnboardingError("ONBOARDING_EVIDENCE_REQUIRED", 422);
        }
        let catalogVersion: number | undefined;
        if (row.modelId) {
          if (!draft.power || !draft.evidence.rated) {
            throw new OnboardingError("ONBOARDING_RATING_EVIDENCE_REQUIRED", 422);
          }
          if (draft.power.protection === "interruptible" && !allowShedding) {
            throw new OnboardingError("ONBOARDING_SHEDDING_APPROVAL_REQUIRED", 422);
          }
          if (draft.power.priority < 2 !== (draft.power.protection === "essential")) {
            throw new OnboardingError("ONBOARDING_PRIORITY_MISMATCH", 422);
          }
          if (findAppliance(row.modelId, this.catalog())) {
            throw new OnboardingError("ONBOARDING_MODEL_EXISTS", 409);
          }
          const latest = this.handle.db
            .select({ version: deviceOnboarding.catalogVersion })
            .from(deviceOnboarding)
            .orderBy(desc(deviceOnboarding.catalogVersion))
            .get();
          catalogVersion = (latest?.version ?? 0) + 1;
        } else {
          if (this.devices.getProduct(row.productId))
            throw new OnboardingError("ONBOARDING_PRODUCT_EXISTS", 409);
          this.devices.upsertProduct({
            id: row.productId,
            name: draft.name,
            deviceSpec: draft.deviceSpec,
          });
          this.devices.registerDevice(row.deviceId, row.productId);
        }
        this.handle.db
          .update(deviceOnboarding)
          .set({
            status: "approved",
            draft,
            reviewedAt,
            catalogVersion,
          })
          .where(eq(deviceOnboarding.id, id))
          .run();
        return { status: "approved", knowledgeVersion: this.catalog().version };
      })
      .immediate();
  }
}
