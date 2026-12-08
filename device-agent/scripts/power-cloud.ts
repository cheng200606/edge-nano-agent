import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  POWER_BATCH_LIMIT,
  POWER_EDGE_ID,
  powerEventBatch,
} from "../apps/agent-gateway/src/devices/power-cloud-sync";

const token = process.env.POWER_CLOUD_TOKEN;
if (!token || token.length < 32) throw new Error("POWER_CLOUD_TOKEN_REQUIRED");
const credential = Buffer.from(`Bearer ${token}`);
const file =
  process.env.POWER_CLOUD_DB ?? join(import.meta.dir, "..", ".device_agent", "power-cloud.sqlite");
mkdirSync(dirname(file), { recursive: true });
const db = new Database(file);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS power_events (
    edge_id TEXT NOT NULL, event_id INTEGER NOT NULL, device_id TEXT NOT NULL,
    event_type TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL,
    occurred_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (edge_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS power_device_events
    ON power_events(edge_id, device_id, event_type, event_id);
`);
const cursor = db.query<{ id: number }, [string]>(
  "SELECT coalesce(max(event_id),0) AS id FROM power_events WHERE edge_id = ?",
);
const insert = db.query(
  "INSERT INTO power_events VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(edge_id, event_id) DO NOTHING",
);
const ingest = db.transaction(
  (edgeId: string, batch: NonNullable<ReturnType<typeof powerEventBatch.parse>>) => {
    const known = cursor.get(edgeId)?.id ?? 0;
    if (batch.after > known)
      return Response.json({ cursor: known, code: "POWER_CLOUD_CURSOR_AHEAD" }, { status: 409 });
    let inserted = 0;
    for (const event of batch.events) {
      inserted += insert.run(
        edgeId,
        event.id,
        event.deviceId,
        event.type,
        event.summary,
        JSON.stringify(event.detail),
        event.occurredAt,
        event.createdAt,
      ).changes;
    }
    return Response.json({ cursor: batch.events[batch.events.length - 1].id, inserted });
  },
);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.POWER_CLOUD_PORT ?? 3108),
  maxRequestBodySize: 600_000,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/livez" && req.method === "GET") return Response.json({ ok: true });
    const supplied = Buffer.from(req.headers.get("authorization") ?? "");
    if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) {
      return Response.json({ code: "POWER_CLOUD_UNAUTHORIZED" }, { status: 401 });
    }
    if (url.pathname === "/api/power/edges" && req.method === "GET") {
      const edges = db
        .query(`
        SELECT edge_id AS edgeId, count(*) AS events, max(event_id) AS cursor, max(created_at) AS lastEventAt
        FROM power_events GROUP BY edge_id ORDER BY edge_id
      `)
        .all();
      const devices = db
        .query(`
        SELECT edge_id AS edgeId, device_id AS deviceId,
               json_extract(detail,'$.values.totalPowerW') AS watts, occurred_at AS sampledAt
        FROM power_events WHERE event_type = 'telemetry' AND event_id = (
          SELECT max(candidate.event_id) FROM power_events AS candidate WHERE
          candidate.edge_id = power_events.edge_id AND candidate.device_id = power_events.device_id
          AND candidate.event_type = 'telemetry'
        ) ORDER BY edgeId, deviceId
      `)
        .all();
      return Response.json({ edges, devices });
    }
    const match = /^\/api\/power\/edges\/([^/]+)\/events$/.exec(url.pathname);
    if (!match || !POWER_EDGE_ID.test(match[1])) {
      return Response.json({ code: "POWER_CLOUD_ROUTE_UNKNOWN" }, { status: 404 });
    }
    const edgeId = match[1];
    if (req.method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) {
        return Response.json({ code: "POWER_CLOUD_CURSOR_INVALID" }, { status: 400 });
      }
      const rows = db
        .query<
          {
            id: number;
            deviceId: string;
            type: string;
            summary: string;
            detail: string;
            occurredAt: number;
            createdAt: number;
          },
          [string, number, number]
        >(`
        SELECT event_id AS id, device_id AS deviceId, event_type AS type, summary,
               detail, occurred_at AS occurredAt, created_at AS createdAt
        FROM power_events WHERE edge_id = ? AND event_id > ? ORDER BY event_id LIMIT ?
      `)
        .all(edgeId, after, POWER_BATCH_LIMIT);
      return Response.json({
        events: rows.map((row) => ({ ...row, detail: JSON.parse(row.detail) })),
      });
    }
    if (req.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    const parsed = powerEventBatch.safeParse(await req.json().catch(() => null));
    if (
      !parsed.success ||
      parsed.data.events.some(
        (event, index) =>
          event.id <= (index === 0 ? parsed.data.after : parsed.data.events[index - 1].id),
      )
    )
      return Response.json({ code: "POWER_CLOUD_BATCH_INVALID" }, { status: 400 });
    return ingest(edgeId, parsed.data);
  },
});

const lines = createInterface({ input: process.stdin, terminal: false });
process.once("SIGINT", () => lines.close());
process.once("SIGTERM", () => lines.close());
process.stdout.write(`Power cloud: ${server.url}\n`);
try {
  for await (const line of lines) if (line.trim() === "quit") break;
} finally {
  lines.close();
  await server.stop(true);
  db.close();
}
