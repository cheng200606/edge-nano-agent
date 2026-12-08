import type { DeviceService } from "@device-agent/persistence/device-service";
import { z } from "zod";
import type { Logger } from "../utils/logger";
import { DORM_PRODUCT } from "./dorm-power";

export const POWER_EDGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const POWER_BATCH_LIMIT = 32;
export const powerEventsPath = (edgeId: string) => `/api/power/edges/${edgeId}/events`;
export const powerEventBatch = z.object({
  after: z.number().int().nonnegative(),
  events: z
    .array(
      z.object({
        id: z.number().int().positive(),
        deviceId: z.string().max(128),
        type: z.string().min(1).max(64),
        summary: z.string().max(1024),
        detail: z.record(z.string(), z.unknown()),
        occurredAt: z.number().int().nonnegative(),
        createdAt: z.number().int().nonnegative(),
      }),
    )
    .min(1)
    .max(POWER_BATCH_LIMIT),
});
export type PowerEvent = z.infer<typeof powerEventBatch>["events"][number];

export function powerSyncSettings() {
  const edgeId = process.env.POWER_EDGE_ID ?? "power-edge";
  if (!POWER_EDGE_ID.test(edgeId)) throw new Error("POWER_EDGE_ID_INVALID");
  const endpoint = process.env.POWER_CLOUD_URL;
  if (!endpoint) return { edgeId };
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
  ) {
    throw new Error("POWER_CLOUD_URL_INVALID");
  }
  const token = process.env.POWER_CLOUD_TOKEN;
  if (!token || token.length < 32) throw new Error("POWER_CLOUD_TOKEN_REQUIRED");
  return { edgeId, url, token };
}

export function startPowerSync(
  service: DeviceService,
  edgeId: string,
  url: URL,
  token: string,
  log: Logger,
) {
  let cursor = 0;
  let active: Promise<void> | undefined;
  let offline = false;
  const stop = new AbortController();
  const endpoint = new URL(powerEventsPath(edgeId), url);

  async function upload(): Promise<void> {
    const rows = service.listDeviceEventsAfter(DORM_PRODUCT, undefined, cursor, POWER_BATCH_LIMIT);
    if (!rows.length) return;
    const events = rows.map(({ id, deviceId, type, summary, detail, occurredAt, createdAt }) => ({
      id,
      deviceId: deviceId ?? "",
      type,
      summary,
      detail,
      occurredAt,
      createdAt,
    }));
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ after: cursor, events }),
        redirect: "error",
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(1500)]),
      });
      if (!response.ok && response.status !== 409)
        throw new Error(`POWER_CLOUD_HTTP_${response.status}`);
      const { cursor: acknowledged } = z
        .object({ cursor: z.number().int().nonnegative() })
        .parse(await response.json());
      const expected = rows[rows.length - 1].id;
      if (response.status === 409 ? acknowledged >= cursor : acknowledged !== expected) {
        throw new Error("POWER_CLOUD_ACK_INVALID");
      }
      cursor = acknowledged;
      if (offline) log.info("power cloud replication recovered", { edgeId, cursor });
      offline = false;
    } catch (error) {
      if (stop.signal.aborted) return;
      if (!offline)
        log.warn("power cloud replication pending", {
          code: "POWER_CLOUD_SYNC_PENDING",
          edgeId,
          cursor,
          reason: error instanceof Error ? error.message : String(error),
        });
      offline = true;
    }
  }

  const timer = setInterval(() => {
    active ??= upload().finally(() => {
      active = undefined;
    });
  }, 450);
  timer.unref();
  return async () => {
    clearInterval(timer);
    stop.abort();
    await active;
  };
}
