import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { powerStrategies } from "@device-agent/persistence/db/schema-power-strategy";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";

const modelIds = z
  .array(z.string().max(64))
  .max(12)
  .transform((ids) => [...new Set(ids)].sort());
const hour = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const strategySchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    protectedModelIds: modelIds,
    preferShedModelIds: modelIds,
    window: z.object({ start: hour, end: hour }).nullable(),
    /**
     * 是否允许"降档运行"：优先把可调设备压到额定下限，而不是直接切除。
     * 默认 false，保持既有"二态切除"行为不变（历史策略记录没有该字段也按 false 处理）。
     */
    allowDowngrade: z.boolean().default(false),
  })
  .refine(
    (value) =>
      !value.protectedModelIds.some((id) => value.preferShedModelIds.includes(id)) &&
      (!value.window || value.window.start !== value.window.end),
  );

export type Strategy = z.infer<typeof strategySchema>;
export type SavedStrategy = Strategy & { version: number };
type StrategyDb = Pick<DatabaseHandle, "db">;

function latestStrategy(handle: StrategyDb, deviceId: string) {
  return handle.db
    .select()
    .from(powerStrategies)
    .where(eq(powerStrategies.deviceId, deviceId))
    .orderBy(desc(powerStrategies.id))
    .limit(1)
    .get();
}

export function powerStrategyRevision(handle: StrategyDb, deviceId: string) {
  return latestStrategy(handle, deviceId)?.id ?? null;
}

export function readPowerStrategy(handle: StrategyDb, deviceId: string): SavedStrategy | undefined {
  const latest = latestStrategy(handle, deviceId);
  const parsed = strategySchema.safeParse(latest?.definition);
  if (parsed.success && latest) return { ...parsed.data, version: latest.id };
}

export function setPowerStrategy(
  handle: StrategyDb,
  deviceId: string,
  definition: Strategy | null,
) {
  const { id } = handle.db
    .insert(powerStrategies)
    .values({ deviceId, definition, createdAt: Date.now() })
    .returning({ id: powerStrategies.id })
    .get();
  return id;
}

const timeOfDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function applicableStrategy<T extends Strategy>(
  strategy: T | undefined,
  sampledAt: number,
): T | undefined {
  if (!strategy?.window) return strategy;
  const { start, end } = strategy.window;
  const time = timeOfDay.format(sampledAt);
  if (start < end ? start <= time && time < end : start <= time || time < end) return strategy;
}
