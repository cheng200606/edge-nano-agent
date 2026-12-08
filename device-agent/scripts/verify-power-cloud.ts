import { strict as assert } from "node:assert";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type PowerEvent,
  powerEventsPath,
} from "../apps/agent-gateway/src/devices/power-cloud-sync";
import { loginConsole } from "./console-session";
import { socketInput } from "./socket";

const cwd = join(import.meta.dir, "..");
const working = join(cwd, ".device_agent");
await mkdir(working, { recursive: true });
const run = await mkdtemp(join(working, "cloud-rehearsal-"));
const brokerExe =
  process.env.POWER_MOSQUITTO_EXECUTABLE ??
  join(working, "mosquitto-portable", process.platform === "win32" ? "mosquitto.exe" : "mosquitto");
await access(brokerExe).catch(() => {
  throw new Error("POWER_VERIFY_MOSQUITTO_MISSING: set POWER_MOSQUITTO_EXECUTABLE");
});
const reservations = Array.from({ length: 5 }, () =>
  Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  }),
);
const [cloudPort, brokerNorth, brokerSouth, edgeNorth, edgeSouth] = reservations.map(
  ({ port }) => port,
);
for (const reservation of reservations) reservation.stop();

const cloud = `http://127.0.0.1:${cloudPort}`;
const token = crypto.randomUUID();
const password = `power-${crypto.randomUUID()}`;
const headers = { authorization: `Bearer ${token}` };
const newChild = (name: string, cmd: string[], env: Record<string, string>) =>
  Bun.spawn({
    cmd,
    cwd,
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: Bun.file(join(run, `${name}.out.log`)),
    stderr: Bun.file(join(run, `${name}.err.log`)),
  });
const children: Array<{ child: ReturnType<typeof newChild>; graceful: boolean }> = [];
const launch = (name: string, cmd: string[], env: Record<string, string> = {}) => {
  const child = newChild(name, cmd, env);
  children.push({ child, graceful: !name.endsWith("-broker") });
  return child;
};
const script = (name: string, scriptName: string, env: Record<string, string>, ...args: string[]) =>
  launch(name, [process.execPath, "run", scriptName, ...args], env);

async function stop(child: ReturnType<typeof newChild>, graceful = true) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (graceful) {
    child.stdin.write("quit\n");
    child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(2500)]);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await child.exited;
}

async function waitFor<T>(label: string, predicate: () => Promise<T | undefined>): Promise<T> {
  const limit = Date.now() + 18000;
  while (Date.now() < limit) {
    const result = await predicate().catch(() => undefined);
    if (result !== undefined) return result;
    await Bun.sleep(175);
  }
  throw new Error(`POWER_REHEARSAL_TIMEOUT: ${label}`);
}

const evidence: Array<{ check: string; result: unknown }> = [];
function pass(check: string, result: unknown) {
  evidence.push({ check, result });
  process.stdout.write(`PASS ${check}\n`);
}

const cloudEnv = {
  POWER_CLOUD_TOKEN: token,
  POWER_CLOUD_PORT: String(cloudPort),
  POWER_CLOUD_DB: join(run, "cloud.sqlite"),
};
const nodes = [
  { id: "edge-dorm", device: "dorm-301", broker: brokerNorth, port: edgeNorth, startWatts: 400 },
  {
    id: "edge-classroom",
    device: "classroom-201",
    broker: brokerSouth,
    port: edgeSouth,
    startWatts: 920,
  },
].map((node) => ({
  ...node,
  url: `http://127.0.0.1:${node.port}`,
  brokerUrl: `mqtt://127.0.0.1:${node.broker}`,
}));

const [dorm, classroom] = nodes;
type Overview = {
  edges: Array<{ edgeId: string; cursor: number; events: number }>;
  devices: Array<{ edgeId: string; deviceId: string; watts: number }>;
};
type Dashboard = {
  lastSeenAt: number | null;
  status: "offline" | "online" | null;
  overview: Array<{ deviceId: string; status: string }>;
  decision?: {
    episodeId: string;
    command?: { id: string; status: string };
    reasoning: { knowledgeVersion: string; candidates: unknown[] };
    verification?: { commandId: string; status: string; observed: number };
  };
  reported: {
    totalPowerW: number;
    inventory: {
      lastAudit?: {
        commandId: string;
        episodeId: string;
        status: string;
        observed: number;
        plan: { total: number };
      };
    };
  } | null;
  commands: Array<{ command: string; status: string }>;
};
async function cloudJson<T>(path: string): Promise<T> {
  const response = await fetch(cloud + path, { headers, signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw new Error(`POWER_REHEARSAL_CLOUD_${response.status}`);
  return response.json() as Promise<T>;
}

process.stdout.write(`Rehearsal evidence: ${run}\n`);
try {
  const initialCloud = script("cloud-before", "power:cloud", cloudEnv);
  await waitFor("cloud online", async () =>
    (await fetch(`${cloud}/livez`)).ok ? true : undefined,
  );
  assert.equal((await fetch(`${cloud}/api/power/edges`)).status, 401);

  for (const node of nodes) {
    const config = join(run, `${node.id}.conf`);
    await writeFile(
      config,
      `listener ${node.broker} 127.0.0.1\nallow_anonymous true\npersistence false\n`,
    );
    launch(`${node.id}-broker`, [brokerExe, "-c", config]);
    script(node.id, "power:edge", {
      DORM_MQTT_URL: node.brokerUrl,
      DORM_HTTP_PORT: String(node.port),
      DORM_EDGE_HOME: join(run, node.id),
      POWER_EDGE_ID: node.id,
      POWER_CLOUD_URL: cloud,
      POWER_CLOUD_TOKEN: token,
      DEVICE_AGENT_CONSOLE_PASSWORD: password,
    });
  }

  const dashboards = await Promise.all(
    nodes.map(async (node) => {
      const cookie = await waitFor(`${node.id} console`, () => loginConsole(node.url, password));
      return async () => {
        const response = await fetch(`${node.url}/api/dorm-power?deviceId=${node.device}`, {
          headers: { cookie },
        });
        assert.equal(response.status, 200);
        return response.json() as Promise<Dashboard>;
      };
    }),
  );
  for (const read of dashboards) assert.equal((await read()).reported, null);
  const startDevice = (name: string, node: typeof dorm) =>
    script(name, "power:device", { DORM_MQTT_URL: node.brokerUrl }, node.device);
  const dormDevice = startDevice("dorm-device-before", dorm);
  startDevice("classroom-device", classroom);
  const discovered = await waitFor(
    "two isolated edge nodes and their telemetry in cloud",
    async () => {
      const overview = await cloudJson<Overview>("/api/power/edges");
      return nodes.every((node) =>
        overview.devices.some(
          (row) =>
            row.edgeId === node.id && row.deviceId === node.device && row.watts === node.startWatts,
        ),
      )
        ? overview
        : undefined;
    },
  );
  pass(
    "independent simulators register on two brokers and cloud receives both nodes",
    discovered.devices,
  );

  const readDorm = dashboards[0];
  await stop(dormDevice);
  const paused = (await readDorm()).lastSeenAt;
  assert.ok(paused);
  const offline = await waitFor("device is marked offline after telemetry expires", async () => {
    const snapshot = await readDorm();
    return snapshot.status === "offline" ? snapshot : undefined;
  });
  assert.equal(offline.lastSeenAt, paused);
  assert.equal(
    offline.overview.find(({ deviceId }) => deviceId === dorm.device)?.status,
    "offline",
  );
  const cookie = await loginConsole(dorm.url, password);
  const listed = await fetch(`${dorm.url}/api/products/dorm-power/devices?status=offline`, {
    headers: { cookie },
  });
  assert.equal(listed.status, 200);
  const { devices: offlineDevices } = (await listed.json()) as {
    devices: Array<{ id: string; status: string }>;
  };
  assert.ok(offlineDevices.some(({ id, status }) => id === dorm.device && status === "offline"));
  startDevice("dorm-device-restarted", dorm);
  await waitFor("fresh telemetry after independent device restart", async () => {
    const snapshot = await readDorm();
    return snapshot.status === "online" && snapshot.lastSeenAt > paused ? true : undefined;
  });
  pass("device process stops and restarts while edge stays up", {
    device: dorm.device,
    status: ["offline", "online"],
  });

  await stop(initialCloud);
  await assert.rejects(fetch(`${cloud}/livez`, { signal: AbortSignal.timeout(1200) }));
  const after = discovered.edges.find(({ edgeId }) => edgeId === dorm.id)?.cursor ?? 0;
  await socketInput(dorm.device, "add", "heater", undefined, dorm.brokerUrl);
  const audit = await waitFor("verified load shed while cloud process is stopped", async () => {
    const dashboard = await readDorm();
    const result = dashboard.reported?.inventory.lastAudit;
    if (
      result?.status === "verified" &&
      result.plan.total === 1250 &&
      result.observed === 400 &&
      dashboard.commands.some(({ status }) => status === "completed") &&
      dashboard.decision?.verification?.commandId === result.commandId
    ) {
      assert.equal(dashboard.decision.episodeId, result.episodeId);
      assert.equal(dashboard.decision.command?.id, result.commandId);
      assert.equal(dashboard.decision.command?.status, "completed");
      assert.equal(dashboard.decision.verification.status, "verified");
      assert.equal(dashboard.decision.verification.observed, 400);
      assert.ok(dashboard.decision.reasoning.knowledgeVersion);
      assert.equal(dashboard.decision.reasoning.candidates.length, 2);
      return result;
    }
  });
  await assert.rejects(fetch(`${cloud}/livez`, { signal: AbortSignal.timeout(1200) }));
  pass("cloud process stopped, independent edge verifies 1250 W to 400 W", audit);

  script("cloud-restarted", "power:cloud", cloudEnv);
  const saved = await waitFor("verified event replay reaches restarted cloud", async () => {
    const response = await cloudJson<{ events: PowerEvent[] }>(
      `${powerEventsPath(dorm.id)}?after=${after}`,
    );
    return response.events.find(
      ({ summary, detail }) =>
        summary === "power_plan_verified" &&
        (detail.payload as { commandId?: string })?.commandId === audit.commandId,
    );
  });
  const duplicate = await fetch(cloud + powerEventsPath(dorm.id), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ after, events: [saved] }),
  });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { cursor: saved.id, inserted: 0 });
  const { events } = await cloudJson<{ events: PowerEvent[] }>(
    `${powerEventsPath(dorm.id)}?after=${after}`,
  );
  assert.equal(events.filter(({ id }) => id === saved.id).length, 1);
  pass("cloud restart backfills offline audit and replay inserts zero duplicates", {
    eventId: saved.id,
    commandId: audit.commandId,
  });

  await writeFile(
    join(run, "rehearsal.json"),
    JSON.stringify({ date: new Date().toISOString(), checks: evidence }, null, 2),
  );
} finally {
  await Promise.all(children.map(({ child, graceful }) => stop(child, graceful)));
}
