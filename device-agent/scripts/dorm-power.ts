import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord } from "../apps/agent-gateway/src/automation/workflow/schema";
import {
  type ApplianceBank,
  INVENTORY_COMMAND,
  inventoryRule,
  SWITCH_COMMAND,
} from "../apps/agent-gateway/src/devices/appliance-bank";
import {
  DORM_DEVICE,
  DORM_PRODUCT,
  DORM_TIMEOUT_MS,
  DORM_WORKFLOW,
  dormSpec,
  POWER_SCENES,
  RESTORE_LOAD,
  SHED_LOAD,
  sceneWorkflows,
} from "../apps/agent-gateway/src/devices/dorm-power";
import {
  type DormPowerSimulator,
  localPowerBroker,
  makePowerSimulator,
} from "../apps/agent-gateway/src/devices/dorm-power-simulator";
import {
  powerSyncSettings,
  startPowerSync,
} from "../apps/agent-gateway/src/devices/power-cloud-sync";
import {
  POWER_KNOWLEDGE,
  type PowerCatalog,
  planSignature,
  type queryPowerKnowledge,
} from "../apps/agent-gateway/src/devices/power-knowledge";
import type { SavedStrategy } from "../apps/agent-gateway/src/devices/power-strategy";
import { type GatewayHandle, startGateway } from "../apps/agent-gateway/src/gateway";
import { createLogger } from "../apps/agent-gateway/src/utils/logger";
import { loginConsole } from "./console-session";
import { socketInput } from "./socket";

const devicePath = `/api/products/${DORM_PRODUCT}/devices/${DORM_DEVICE}`;
const workflowPath = `/api/workflows/${DORM_WORKFLOW}`;

function print(message: string): void {
  process.stdout.write(`${message}\n`);
}

async function waitFor<T>(
  description: string,
  check: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  throw new Error(`DORM_CHECK_TIMEOUT: ${description}`);
}

function makeApi(url: string, password: string, username: string) {
  const session = loginConsole(url, password, username);
  return async <T = unknown>(path: string, body?: object): Promise<T> => {
    const response = await fetch(new URL(path, url), {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie: await session, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new Error(`DORM_HTTP_ERROR: ${path} (${response.status}) ${await response.text()}`);
    }
    return (await response.json()) as T;
  };
}

type DormApi = ReturnType<typeof makeApi>;

function reportedState(
  gw: GatewayHandle,
  deviceId = DORM_DEVICE,
): Record<string, unknown> | undefined {
  const state = gw.service.getDeviceInProduct(DORM_PRODUCT, deviceId)?.reportedState;
  return isRecord(state) ? state : undefined;
}

async function verifyInventory(
  gw: GatewayHandle,
  sim: DormPowerSimulator,
  api: DormApi,
): Promise<void> {
  const read = (deviceId = DORM_DEVICE) =>
    reportedState(gw, deviceId)?.inventory as ReturnType<ApplianceBank["snapshot"]> | undefined;
  const commands = (deviceId = DORM_DEVICE) =>
    gw.service.listRecentCommandsInProduct(DORM_PRODUCT, deviceId, 10);
  const socket = (action: string, value: string) => socketInput(DORM_DEVICE, action, value);
  async function settled(previous: string) {
    const command = await waitFor("new appliance command is dispatched", () => {
      const recent = commands();
      const previousIndex = recent.findIndex(({ id }) => id === previous);
      return previousIndex > 0 ? recent[previousIndex - 1] : undefined;
    });
    return waitFor("new appliance command becomes terminal", () => {
      const row = gw.service.getCommand(command.id);
      return row && row.status !== "pending" ? row : undefined;
    });
  }

  async function verifyAudit(
    deviceId: string,
    before: number,
    after: number,
    label: string,
    count: number,
    profile: string,
  ): Promise<void> {
    const audit = await waitFor(`new telemetry at ${after} W after shedding`, () => {
      const current = read(deviceId)?.lastAudit;
      return current?.plan.total === before && current.observed === after ? current : undefined;
    });
    const row = gw.service.getCommand(audit.commandId);
    const inventory = read(deviceId);
    assert.equal(audit.status, "verified");
    assert.equal(audit.plan.profile, profile);
    assert.equal(audit.plan.projected, after);
    assert.ok(audit.sampledAt > audit.executedAt);
    assert.equal(row?.status, "completed");
    assert.deepEqual(row.input, {
      episodeId: audit.episodeId,
      planKey: planSignature(audit.plan),
    });
    assert.ok(isRecord(row.response) && row.response.episodeId === audit.episodeId);
    assert.equal(inventory?.totalPowerW, after);
    const targets = inventory.units.filter((unit) => audit.plan.targets.includes(unit.key));
    assert.equal(targets.length, count);
    assert.ok(targets.every((unit) => !unit.on && unit.label === label));
    assert.ok(inventory.units.filter((unit) => unit.priority < 2).every((unit) => unit.on));
    const events = () => gw.service.listDeviceEventsInProduct(DORM_PRODUCT, deviceId, 40);
    const decision = events().find(
      (event) =>
        event.summary === "appliance_overload" &&
        isRecord(event.detail) &&
        isRecord(event.detail.payload) &&
        event.detail.payload.episodeId === audit.episodeId,
    );
    const detail = decision?.detail;
    assert.ok(isRecord(detail) && isRecord(detail.payload));
    assert.equal(detail.payload.executionSite, "edge-gateway");
    assert.deepEqual(detail.payload.reasoning, audit.plan);
    await waitFor("verification persisted as a device event", () =>
      events().find(
        (event) =>
          event.summary === "power_plan_verified" &&
          isRecord(event.detail) &&
          isRecord(event.detail.payload) &&
          event.detail.payload.commandId === audit.commandId,
      ),
    );
    assert.ok(row.requestedBy.startsWith(`workflow:${inventoryRule.id}/`));
    const runId = row.requestedBy.split("/")[1];
    await waitFor("workflow run completed", async () => {
      const { runs } = await api<{ runs: Array<{ id: string; status: string }> }>(
        `/api/workflows/${inventoryRule.id}/runs`,
      );
      return runs.find((run) => run.id === runId && run.status === "succeeded");
    });
  }

  const knowledgePath = "/api/dorm-power/knowledge?device=heater&scene=dorm-301";
  const unauthorized = await fetch(new URL(knowledgePath, gw.server.url));
  assert.equal(unauthorized.status, 401);
  const knowledge = await api<ReturnType<typeof queryPowerKnowledge>>(knowledgePath);
  assert.equal(knowledge.appliances[0]?.knowledgeId, "device.heater");
  assert.equal(knowledge.scenes[0]?.knowledgeId, "scene.dorm-301");
  assert.ok(knowledge.rules.some((rule) => rule.id === "constraint.essential-supply"));
  print("PASS authenticated knowledge query by appliance and scene");

  await waitFor("recognized appliances", () => (read()?.scene === "301 宿舍" ? true : undefined));
  await socket("add", "light");
  const lamp = await waitFor("ordinary appliance admitted", () =>
    read()?.admission.includes("480 W，已纳入监控") ? read()?.units.at(-1) : undefined,
  );
  assert.ok(lamp.on && lamp.rated === 80 && lamp.advice && lamp.usedSeconds >= 0);
  await socket("remove", lamp.key);
  await socket("add", "heater");
  await verifyAudit(DORM_DEVICE, 1250, 400, "辅助加热器", 1, DORM_DEVICE);
  const heater = read()?.units.find((unit) => unit.label === "辅助加热器");
  assert.ok(heater);
  await assert.rejects(socket("resume", heater.key), /插座拒绝操作/);
  await socket("remove", heater.key);
  print("PASS ordinary admission, selective trip, protected supply and audited 1250 -> 400 W");

  for (const mode of ["reject", "silent"] as const) {
    sim.mode = mode;
    const previous = commands()[0]?.id;
    assert.ok(previous);
    const previousAudit = read()?.lastAudit?.commandId;
    await socket("add", "heater");
    const command = await settled(previous);
    assert.equal(command.status, mode === "reject" ? "failed" : "timeout");
    assert.equal(read()?.totalPowerW, 1250);
    assert.equal(read()?.lastAudit?.commandId, previousAudit);
    const unit = read()?.units.find((entry) => entry.label === "辅助加热器");
    assert.ok(unit?.on);
    await socket("remove", unit.key);
    await waitFor("original demand restored", () =>
      read()?.totalPowerW === 400 ? true : undefined,
    );
  }
  sim.mode = "normal";
  print(
    "PASS rejected and unanswered commands keep loads powered and have no verification receipt",
  );

  await socket("add", "desk");
  await socket("add", "desk");
  await socket("add", "fan");
  await socket("add", "fan");
  await verifyAudit(DORM_DEVICE, 960, 600, "循环扇", 3, DORM_DEVICE);
  const fan = read()?.units.find((unit) => unit.label === "循环扇");
  const desk = read()?.units.find((unit) => unit.label === "宿舍学习桌");
  assert.ok(fan && desk);
  await assert.rejects(socket("resume", fan.key), /插座拒绝操作/);
  await socket("remove", desk.key);
  await socket("resume", fan.key);
  await waitFor("restored fan raises telemetry to 560 W", () =>
    read()?.totalPowerW === 560 && read()?.units.some((unit) => unit.key === fan.key && unit.on)
      ? true
      : undefined,
  );
  print("PASS multi-device combination and restoration after rated capacity becomes available");

  for (const unit of read()?.units.filter((entry) => entry.label === "宿舍学习桌") ?? []) {
    await socket("remove", unit.key);
  }
  await socket("add", "projector");
  await waitFor("reclassified node", () =>
    read()?.scene === "201 多媒体教室" && read()?.budget === 1100 ? true : undefined,
  );
  print("PASS same node switches from dorm to classroom policy");

  const classroom = POWER_SCENES[1].deviceId;
  await socketInput(classroom, "add", "heater");
  await verifyAudit(classroom, 1770, 920, "辅助加热器", 1, classroom);
  print(
    "PASS classroom reuses the edge reasoning, workflow, command and telemetry verification chain",
  );
}

function restore(api: DormApi) {
  return api<{ requestId: string; status: string }>(`${devicePath}/commands`, {
    id: RESTORE_LOAD,
    input: {},
    timeoutMs: DORM_TIMEOUT_MS,
  });
}

async function verify(gw: GatewayHandle, sim: DormPowerSimulator, api: DormApi): Promise<void> {
  const service = gw.service;
  const events = () => service.listDeviceEventsInProduct(DORM_PRODUCT, DORM_DEVICE, 100);
  const commands = () => service.listRecentCommandsInProduct(DORM_PRODUCT, DORM_DEVICE, 30);
  const state = () => reportedState(gw);
  const total = () => state()?.totalPowerW;

  async function verifyRestore(expected: "completed" | "failed"): Promise<void> {
    const command = await restore(api);
    assert.equal(command.status, expected);
    assert.equal(service.getCommand(command.requestId)?.status, expected);
  }

  async function nextShed(previous: string | undefined) {
    return waitFor("workflow dispatched a new command", () => {
      const latest = commands().find((item) => item.command === SHED_LOAD);
      return latest?.id === previous ? undefined : latest?.id;
    });
  }

  async function finished(id: string, status: "completed" | "failed" | "timeout"): Promise<void> {
    const row = await waitFor(`command ${id} becomes terminal`, () => {
      const current = service.getCommand(id);
      return current && current.status !== "pending" ? current : undefined;
    });
    assert.equal(row.status, status);
    assert.ok(row.requestedBy.startsWith(`workflow:${DORM_WORKFLOW}/`));
    const runId = row.requestedBy.split("/")[1];
    const expected = status === "completed" ? "succeeded" : "failed";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const data = await api<{ runs: Array<{ id: string; status: string }> }>(
        `${workflowPath}/runs`,
      );
      const run = data.runs.find((entry) => entry.id === runId);
      if (run && run.status !== "running") {
        assert.equal(run.status, expected);
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error(`DORM_RUN_TIMEOUT: ${runId}`);
  }

  await waitFor("three startup samples", () =>
    Number(state()?.sampleSeq) >= 3 ? true : undefined,
  );
  await verifyRestore("completed");
  await waitFor("normal 500 W telemetry", () => (total() === 500 ? true : undefined));
  assert.equal(commands().filter((row) => row.command === SHED_LOAD).length, 0);
  print("PASS A1 normal power at 500 W");

  await api("/api/dorm-power", { flexDemandW: 400 });
  await waitFor("warning event", () =>
    events().find((row) => row.type === "device_event" && row.summary === "power_warning"),
  );
  sim.power.setLoads(600);
  await waitFor("single 1000 W spike", () => (total() === 1000 ? true : undefined));
  sim.power.setLoads(100);
  await waitFor("spike cleared", () => (total() === 500 ? true : undefined));
  assert.equal(events().filter((row) => row.summary === "power_over_limit").length, 0);
  assert.equal(commands().filter((row) => row.command === SHED_LOAD).length, 0);
  print("PASS A2 warning without shedding and a single 1000 W spike");

  sim.power.setLoads(600);
  const shed = await nextShed(undefined);
  assert.equal(service.getCommand(shed)?.status, "pending");
  await finished(shed, "completed");
  await waitFor("confirmed drop to 400 W", () => (total() === 400 ? true : undefined));
  const dashboard = await api<{
    reported: { totalPowerW: number; flexEnabled: boolean };
    commands: Array<{ command: string; status: string }>;
  }>("/api/dorm-power");
  assert.equal(dashboard.reported.totalPowerW, 400);
  assert.equal(dashboard.reported.flexEnabled, false);
  assert.ok(
    dashboard.commands.some((row) => row.command === SHED_LOAD && row.status === "completed"),
  );
  assert.equal(state()?.flexEnabled, false);
  assert.equal(state()?.basePowerW, 400);
  assert.equal(state()?.flexPowerW, 0);
  print("PASS A3 MQTT → workflow → pending/completed → 400 W telemetry");

  await Bun.sleep(2100);
  assert.ok(sim.replayOverload());
  let previous = await nextShed(shed);
  await finished(previous, "completed");
  assert.equal(sim.power.appliedSheds, 1);
  print("PASS A5 duplicate overload does not shed twice");

  await verifyRestore("failed");
  sim.power.setLoads(100);
  await Bun.sleep(3100);
  await verifyRestore("completed");
  await waitFor("restored 500 W", () => (total() === 500 ? true : undefined));
  print("PASS A6 restore rejected at projected 1000 W and accepted at 500 W");

  for (const mode of ["reject", "silent"] as const) {
    sim.mode = mode;
    sim.power.setLoads(600);
    const command = await nextShed(previous);
    await finished(command, mode === "reject" ? "failed" : "timeout");
    assert.equal(state()?.flexEnabled, true);
    assert.equal(total(), 1000);
    assert.equal(sim.power.appliedSheds, 1);
    previous = command;
    sim.power.setLoads(100);
    await Bun.sleep(3100);
  }
  print("PASS A4 failed and timed-out commands retain the original load");

  assert.equal(gw.config.models.agent.provider, "mock");
  sim.mode = "normal";
  sim.power.setLoads(600);
  await finished(await nextShed(previous), "completed");
  await waitFor("local-only drop to 400 W", () => (total() === 400 ? true : undefined));
  print("PASS A7 edge workflow completes with the mock model configured and no model calls");
}

async function interact(gw: GatewayHandle, sim: DormPowerSimulator, api: DormApi): Promise<void> {
  print(
    "操作  load <附加瓦数> [基础瓦数] | spike | mode normal/reject/silent | restore | status | quit",
  );
  const input = createInterface({ input: process.stdin, terminal: false });
  process.once("SIGINT", () => input.close());
  process.once("SIGTERM", () => input.close());
  for await (const line of input) {
    const [command, first, second] = line.trim().split(/\s+/);
    try {
      switch (command) {
        case "load":
          sim.power.setLoads(Number(first), second === undefined ? undefined : Number(second));
          break;
        case "spike": {
          const oldDemand = sim.power.requestedFlexPowerW;
          sim.power.setLoads(600);
          const seq = Number(reportedState(gw)?.sampleSeq);
          try {
            await waitFor("injected spike", () => {
              const state = reportedState(gw);
              return Number(state?.sampleSeq) > seq && state?.flexDemandW === 600
                ? true
                : undefined;
            });
          } finally {
            sim.power.setLoads(oldDemand);
          }
          break;
        }
        case "mode":
          if (first !== "normal" && first !== "reject" && first !== "silent") {
            throw new Error("DORM_MODE_INVALID: use normal, reject or silent");
          }
          sim.mode = first;
          break;
        case "restore":
          print(JSON.stringify(await restore(api)));
          break;
        case "status":
          print(JSON.stringify(await api(devicePath), null, 2));
          break;
        case "quit":
          input.close();
          return;
        default:
          if (command) print("Use load, spike, mode, restore, status or quit.");
      }
    } catch (error) {
      print(error instanceof Error ? error.message : String(error));
    }
  }
}

async function main(): Promise<void> {
  const verifying = process.argv.includes("--verify");
  const edgeOnly = process.argv.includes("--edge-only");
  if (verifying && edgeOnly) throw new Error("POWER_EDGE_VERIFY_ENTRY: use verify:power-cloud");
  const broker = localPowerBroker();
  const sync = edgeOnly ? powerSyncSettings() : undefined;
  process.env.HOST = "127.0.0.1";
  const username = "admin";
  const suppliedPassword = edgeOnly ? process.env.DEVICE_AGENT_CONSOLE_PASSWORD : undefined;
  const password = suppliedPassword || `dorm-${crypto.randomUUID().slice(0, 13)}`;
  process.env.DEVICE_AGENT_CONSOLE_USER = username;
  process.env.DEVICE_AGENT_CONSOLE_PASSWORD = password;
  const working = join(import.meta.dir, "..", ".device_agent");
  await mkdir(working, { recursive: true });
  const inventoryMode = edgeOnly || process.argv.includes("--appliances");
  const interactive = inventoryMode && !edgeOnly && !verifying;
  const demoName = "power-demo-" + Number(process.env.DORM_HTTP_PORT ?? 3107);
  const home = sync
    ? (process.env.DORM_EDGE_HOME ?? join(working, "power-edges", sync.edgeId))
    : interactive
      ? join(working, demoName)
      : await mkdtemp(join(working, "dorm-"));
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      cloud: { instanceId: sync?.edgeId ?? `dorm-${crypto.randomUUID()}` },
      mqtt: { brokerUrl: broker.href },
      logging: { console: false },
      ...(interactive
        ? {
            models: {
              agent: {
                provider: "zhipu",
                model: "glm-4.7-flash",
                baseUrl: "https://open.bigmodel.cn/api/paas/v4",
              },
            },
          }
        : {}),
    }),
    { flag: "wx", mode: 0o600 },
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  let catalog: () => PowerCatalog = () => POWER_KNOWLEDGE;
  let strategy: (deviceId: string) => SavedStrategy | undefined = () => undefined;
  const sims = edgeOnly
    ? []
    : POWER_SCENES.map((scene) =>
        makePowerSimulator(
          broker,
          scene,
          inventoryMode,
          () => catalog(),
          () => strategy(scene.deviceId),
        ),
      );
  const sim = sims[0];
  let modelCalls = 0;
  let live = false;
  const gw = await startGateway({
    demoBrokerUrl: interactive ? broker.href : undefined,
    managedDemoMqtt: interactive && process.env.POWER_COMBINED_DEMO === "1",
    databasePath: interactive ? join(working, demoName + ".sqlite") : undefined,
    startPowerScene: interactive
      ? (scene, template) => {
          const simulator = makePowerSimulator(
            broker,
            scene,
            true,
            () => catalog(),
            () => strategy(scene.deviceId),
            template,
          );
          sims.push(simulator);
          if (live) simulator.start();
        }
      : undefined,
    home,
    port: verifying ? 0 : Number(process.env.DORM_HTTP_PORT ?? 3107),
    enableSimulator: false,
    streamFn:
      inventoryMode && verifying
        ? async () => {
            modelCalls++;
            throw new Error("POWER_VERIFY_MODEL_UNAVAILABLE");
          }
        : undefined,
    setDormDemand: inventoryMode
      ? undefined
      : (watts, deviceId) =>
          sims[POWER_SCENES.findIndex((scene) => scene.deviceId === deviceId)].power.setLoads(
            watts,
          ),
  });
  catalog = gw.powerCatalog;
  strategy = gw.powerStrategy;
  let stopSync: (() => Promise<void>) | undefined;
  try {
    await waitFor(`local MQTT broker at ${broker.host}`, () =>
      gw.mqtt.isReady() ? true : undefined,
    );
    const api = makeApi(gw.server.url, password, username);
    const spec = inventoryMode
      ? {
          ...dormSpec,
          commands: {
            [SWITCH_COMMAND]: {
              parameters: {
                key: { type: "string", required: true },
                instanceId: { type: "string", required: true },
                power: { type: "string", required: true },
              },
            },
            [INVENTORY_COMMAND]: {
              parameters: {
                episodeId: { type: "string", required: true },
                planKey: { type: "string", required: true },
              },
            },
          },
          properties: { totalPowerW: { type: "int" }, inventory: { type: "json" } },
          events: {
            appliance_overload: { eventType: "alert" },
            protected_overload: { eventType: "alert" },
            power_plan_verified: { eventType: "info" },
          },
        }
      : dormSpec;
    if (!gw.service.getProduct(DORM_PRODUCT)) {
      await api("/api/products/validate", { deviceSpec: spec });
      await api("/api/products", { id: DORM_PRODUCT, name: dormSpec.name, deviceSpec: spec });
    }
    for (const workflow of inventoryMode ? [inventoryRule] : POWER_SCENES.flatMap(sceneWorkflows)) {
      if (edgeOnly || interactive) {
        const route = new URL(`/api/workflows/${workflow.id}`, gw.server.url);
        const response = await fetch(route, {
          headers: { cookie: await loginConsole(gw.server.url, password, username) },
        });
        if (response.ok) continue;
        if (response.status !== 404) throw new Error(`POWER_WORKFLOW_LOOKUP_${response.status}`);
      }
      await api("/api/workflows/validate", workflow);
      await api("/api/workflows", workflow);
    }
    if (sync?.url && sync.token) {
      stopSync = startPowerSync(
        gw.service,
        sync.edgeId,
        sync.url,
        sync.token,
        createLogger("PowerCloud"),
      );
    }
    for (const simulator of sims) simulator.start();
    live = true;
    print(`Run data: ${home}`);
    if (interactive) {
      const agent = gw.config.models.agent;
      print(`Agent: ${agent.provider} / ${agent.model || "default"}`);
      if (agent.provider === "zhipu" && !agent.apiKey.trim() && !process.env.ZHIPU_API_KEY?.trim())
        print(
          "ZHIPU_API_KEY_REQUIRED: configure the key in Settings. Local monitoring and automation remain active.",
        );
      if (agent.provider === "ollama") {
        const tags = await fetch("http://127.0.0.1:11434/api/tags", {
          signal: AbortSignal.timeout(1500),
          redirect: "error",
        })
          .then(async (r) => (await r.json()) as { models?: { name: string }[] })
          .catch(() => null);
        if (!tags?.models?.some((m) => m.name === agent.model))
          print(
            "LOCAL_MODEL_UNAVAILABLE: run ollama pull qwen3:4b-instruct. Monitoring and automatic shedding remain active.",
          );
      }
      if (
        agent.provider === "deepseek" &&
        !agent.apiKey.trim() &&
        !process.env.DEEPSEEK_API_KEY?.trim()
      )
        print("DEEPSEEK_API_KEY_REQUIRED: configure the key in Settings and restart.");
    }
    if (inventoryMode && verifying) {
      await verifyInventory(gw, sim, api);
      assert.equal(modelCalls, 0);
      print("PASS local edge decisions with a deliberately unavailable model and zero model calls");
    } else if (verifying) {
      const classroom = POWER_SCENES[1];
      const charging = POWER_SCENES[2];
      const setDemand = (id: string, watts: number) =>
        api("/api/dorm-power?deviceId=" + id, { flexDemandW: watts });
      const stateOf = (id: string) =>
        gw.service.getDeviceInProduct(DORM_PRODUCT, id)?.reportedState as
          | Record<string, unknown>
          | undefined;
      await waitFor("all scenes online", () =>
        stateOf(charging.deviceId)?.sampleSeq && stateOf(classroom.deviceId)?.sampleSeq
          ? true
          : undefined,
      );
      await Promise.all([setDemand(classroom.deviceId, 800), setDemand(charging.deviceId, 1600)]);
      await waitFor("independent plans applied", () =>
        stateOf(classroom.deviceId)?.totalPowerW === 1100 &&
        stateOf(charging.deviceId)?.flexEnabled === false
          ? true
          : undefined,
      );
      assert.equal(stateOf(classroom.deviceId)?.capped, true);
      assert.equal(stateOf(charging.deviceId)?.totalPowerW, 300);
      await setDemand(classroom.deviceId, 200);
      await waitFor("automatic restoration", () =>
        stateOf(classroom.deviceId)?.capped === false ? true : undefined,
      );
      assert.equal(stateOf(charging.deviceId)?.flexEnabled, false);
      print(
        "PASS simultaneous classroom cap, charging shed and independent automatic cap recovery",
      );
      await verify(gw, sim, api);
    } else {
      print(
        `Console: ${new URL("/login", gw.server.url)}  username: ${username}${suppliedPassword ? "" : `  password: ${password}`}`,
      );
      if (!inventoryMode)
        await waitFor("three startup samples", () => {
          const state = reportedState(gw);
          return Number(state?.sampleSeq) >= 3 ? true : undefined;
        });
      if (!inventoryMode) print("附加支路启动时关闭。输入 restore 建立 500 W 正常场景。");
      if (inventoryMode) {
        if (edgeOnly) print("在另一个项目终端运行 bun run power:device。");
        if (process.env.POWER_COMBINED_DEMO === "1") {
          print("请打开 Power panel 完整链接模拟设备接入。输入 quit 退出。");
        } else print("运行 bun run socket dorm-301 plug heater 模拟插入加热器。输入 quit 退出。");
        if (process.stdin.isTTY) {
          const lines = createInterface({ input: process.stdin, terminal: false });
          process.once("SIGINT", () => lines.close());
          process.once("SIGTERM", () => lines.close());
          for await (const line of lines)
            if (line.trim() === "quit") {
              lines.close();
              break;
            }
        } else {
          // 后台/CI 里 stdin 直接 EOF：不能立刻退出，否则演示刚启动就关掉。
          // 交互终端走上面的 readline；非 TTY 只等信号，保证能用进程守护方式启动。
          await new Promise<void>((resolve) => {
            process.once("SIGINT", resolve);
            process.once("SIGTERM", resolve);
          });
        }
      } else await interact(gw, sim, api);
    }
  } finally {
    await stopSync?.();
    await Promise.all(sims.map((simulator) => simulator.stop()));
    await gw.stop();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
