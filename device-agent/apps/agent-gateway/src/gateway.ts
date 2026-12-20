/**
 * 网关生命周期聚合。
 *
 * 对应真实源码：apps/agent-gateway/src/gateway.ts
 *
 * M0：配置 → 日志 → HTTP
 * M3：+ SQLite（迁移就绪）+ MQTT 链路 + 设备入口 + 命令台账 + 可选模拟器
 * M4：+ Agent 单轮（pi-agent-core 循环 + mock 模型 + 会话 jsonl）与 POST /api/chat（SSE）
 *
 * 降级原则：MQTT 连不上**不阻塞启动**，只是 /readyz 报 mqtt.ready=false。
 * 关闭顺序：停接收并排空 HTTP/Agent → 模拟器 → MQTT → 定时器 → DB。
 */
import { join } from "node:path";
import { AiUsageService } from "@device-agent/persistence/ai-usage-service";
import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import {
  ensureSchema,
  resolveMigrationsFolder,
} from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import {
  type DeviceAgentConfig,
  loadDefaultDeviceAgentConfig,
  loadDeviceAgentConfig,
  summarizeConfig,
} from "@device-agent/shared/device-agent-config";
import { resolveRuntimeBaseDir } from "@device-agent/shared/runtime-paths";
import { resolveDeviceAgentHome } from "@device-agent/shared/workspace-env";
import { A2AService } from "./a2a/service";
import { createRuntimeSkills } from "./agent/skills/registry";
import { TurnService, type TurnServiceOptions } from "./agent/turn";
import { createTimerAutomation } from "./automation/timers/wiring";
import { createTurnWorkflowAgentRunner } from "./automation/workflow/agent-runner";
import { createWorkflowEventBridge } from "./automation/workflow/event-bridge";
import { CommandDispatcher } from "./devices/command-dispatcher";
import { DeviceOnboarding } from "./devices/device-onboarding";
import {
  DORM_DEVICE,
  DORM_PRODUCT,
  DORM_SAMPLE_MS,
  DORM_TELEMETRY_TIMEOUT_MS,
} from "./devices/dorm-power";
import { attachIngress } from "./devices/mqtt-ingress";
import { MqttLink } from "./devices/mqtt-link";
import { evaluatePowerEvent, readPowerAudit } from "./devices/power-edge";
import { PowerIntelligence } from "./devices/power-intelligence";
import { queryPowerKnowledge } from "./devices/power-knowledge";
import { readPowerStrategy, type SavedStrategy } from "./devices/power-strategy";
import { DeviceSimulator } from "./devices/simulator";
import type { ApiDeps } from "./http-api/api-context";
import { createChatHandler } from "./http-api/chat";
import { createDeviceOnboardingHandler } from "./http-api/device-onboarding-api";
import { createSceneRegistry, previewCreation, type SceneFactory } from "./http-api/power-creation";
import { createPowerIntelligenceHandler } from "./http-api/power-intelligence-api";
import { createResourceHandler } from "./http-api/resources";
import { createApiRouter } from "./http-api/routes";
import { createWorkflowRuntime } from "./http-api/workflows-api";
import { ConsoleAuth } from "./standalone/console-auth";
import { createHealthRegistry, type HealthRegistry } from "./standalone/health";
import { resolveHttpSecurity } from "./standalone/http-security";
import { createHttpServer, type HttpServerHandle } from "./standalone/http-server";
import { configureLogging, createLogger } from "./utils/logger";

const COMMAND_SWEEP_INTERVAL_MS = 5_000;

export interface GatewayHandle {
  config: DeviceAgentConfig;
  home: string;
  health: HealthRegistry;
  server: HttpServerHandle;
  service: DeviceService;
  mqtt: MqttLink;
  powerCatalog: () => ReturnType<DeviceOnboarding["catalog"]>;
  powerStrategy: (deviceId: string) => SavedStrategy | undefined;
  dispatcher: CommandDispatcher;
  /** Agent 单轮服务（M4） */
  turn: TurnService;
  simulator?: DeviceSimulator;
  stop(): Promise<void>;
}

export interface GatewayOptions {
  demoBrokerUrl?: string;
  managedDemoMqtt?: boolean;
  startPowerScene?: SceneFactory;
  setDormDemand?: (watts: number, deviceId: string) => void;
  sourceDir?: string;
  home?: string;
  port?: number;
  drainTimeoutMs?: number;
  streamFn?: TurnServiceOptions["streamFn"];
  /** 测试用：覆盖数据库路径 */
  databasePath?: string;
  /** 测试用：强制关闭 MQTT */
  disableMqtt?: boolean;
  /** 测试用：注入控制台会话（默认按 home 自动初始化） */
  consoleAuth?: ConsoleAuth;
  /** 是否启动本地设备模拟器（默认读环境变量 DEVICE_SIMULATOR） */
  enableSimulator?: boolean;
}

export async function startGateway(opts: GatewayOptions = {}): Promise<GatewayHandle> {
  const security = resolveHttpSecurity();
  const sourceDir = opts.sourceDir ?? import.meta.dirname;
  const baseDir = resolveRuntimeBaseDir(sourceDir);
  const home = opts.home ?? resolveDeviceAgentHome(sourceDir);
  const bootstrapLog = createLogger("Bootstrap");

  bootstrapLog.info("Loading configuration", { home });
  const loaded = loadDeviceAgentConfig(home);
  // The private launcher owns an anonymous loopback broker with a fresh port.
  // Never reuse credentials saved for an external MQTT server.
  if (opts.managedDemoMqtt && opts.demoBrokerUrl)
    loaded.config.mqtt = loadDefaultDeviceAgentConfig().mqtt;
  if (opts.demoBrokerUrl) loaded.config.mqtt.brokerUrl = opts.demoBrokerUrl;

  configureLogging({
    level: loaded.config.logging.level,
    console: loaded.config.logging.console,
    file: loaded.config.logging.file,
    dir: home,
  });

  const log = createLogger("Gateway");
  if (loaded.seeded) log.info("Seeded default config", { path: loaded.path });
  if (loaded.issues.length > 0) {
    log.warn("Config issues, falling back to defaults", { issues: loaded.issues });
  }
  for (const line of summarizeConfig(loaded.config)) log.info("config", { detail: line });

  // ---------------- 数据库 ----------------
  const dbPath = opts.databasePath ?? join(home, "device_agent.sqlite");
  const handle: DatabaseHandle = openDatabase({ path: dbPath });
  const migrationsFolder = resolveMigrationsFolder([
    join(baseDir, "drizzle"),
    join(home, "drizzle"),
  ]);
  const applied = ensureSchema(handle, migrationsFolder);
  const service = new DeviceService(handle);
  const registry = createSceneRegistry(service, opts.startPowerScene);
  const onboarding = new DeviceOnboarding(handle, service, registry.scenes);
  // LU-13：AI 用量账本与 TurnService 共用同一个 SQLite 句柄（同事务域，不另开连接）
  const aiUsage = new AiUsageService(handle, loaded.config.aiCredits);
  log.info("database ready", { path: dbPath, appliedMigrations: applied.applied });
  log.info("ai usage metering ready", {
    enabled: loaded.config.aiCredits.enabled,
    currency: loaded.config.aiCredits.currency,
    tokenLimit: loaded.config.aiCredits.defaultLimit,
    rateKeys: Object.keys(loaded.config.aiCredits.rates).length,
  });

  // ---------------- MQTT ----------------
  const mqtt = new MqttLink({
    url: loaded.config.mqtt.brokerUrl,
    clientId: `${loaded.config.mqtt.clientId}-${loaded.config.cloud.instanceId}`,
    username: loaded.config.mqtt.username || undefined,
    password: loaded.config.mqtt.password || undefined,
    keepAliveSeconds: loaded.config.mqtt.keepAliveSeconds,
    reconnectPeriodMs: loaded.config.mqtt.reconnectPeriodMs,
    cleanStart: loaded.config.mqtt.cleanStart,
    logger: createLogger("Mqtt"),
  });

  const dispatcher = new CommandDispatcher(service, mqtt, createLogger("Dispatcher"));
  if (!opts.disableMqtt) {
    attachIngress(mqtt, {
      service,
      logger: createLogger("Ingress"),
      onTelemetry: (productId, deviceId, values) => onboarding.observe(productId, deviceId, values),
      evaluateDeviceEvent: (productId, deviceId, event) => {
        onboarding.observePowerAnnouncement(productId, deviceId, event.eventName, event.payload);
        if (
          productId === DORM_PRODUCT &&
          (event.eventName === "appliance_overload" || event.eventName === "protected_overload")
        ) {
          return evaluatePowerEvent(
            productId,
            deviceId,
            event,
            onboarding.catalog(),
            readPowerStrategy(handle, deviceId),
            registry.scenes,
          );
        }
        return event;
      },
      onCommandResponse: (resp) => dispatcher.handleResponse(resp),
    });
    mqtt.connect();
    log.info("mqtt connecting", { url: loaded.config.mqtt.brokerUrl });
  }

  // ---------------- 健康检查 ----------------
  const health = createHealthRegistry();
  health.register("database", () => service.checkHealth(), { critical: true });
  health.register("mqtt", () => ({ ready: mqtt.isReady(), ...mqtt.snapshot() }), {
    critical: true,
  });

  // ---------------- 超时轮询 ----------------
  const sweep = setInterval(() => {
    try {
      dispatcher.sweepTimeouts();
    } catch (err) {
      log.error("command sweep failed", { error: (err as Error).message });
    }
  }, COMMAND_SWEEP_INTERVAL_MS);
  sweep.unref?.();

  // ---------------- 模拟器 ----------------
  const simulatorEnabled = opts.enableSimulator ?? process.env.DEVICE_SIMULATOR === "1";
  let simulator: DeviceSimulator | undefined;
  if (simulatorEnabled && !opts.disableMqtt) {
    simulator = new DeviceSimulator({
      url: loaded.config.mqtt.brokerUrl,
      productId: process.env.DEVICE_SIM_PRODUCT ?? "demo-plug",
      deviceId: process.env.DEVICE_SIM_ID ?? "demo-dev-1",
      intervalMs: Number(process.env.DEVICE_SIM_INTERVAL_MS ?? 2000),
      logger: createLogger("Simulator"),
      service,
    });
    simulator.start();
  }

  // ---------------- Agent 单轮 ----------------
  const a2a = new A2AService({
    database: handle,
    logger: createLogger("A2A"),
    version: "0.5.1",
  });
  const turn = new TurnService({
    config: loaded.config,
    home,
    service,
    dispatcher,
    logger: createLogger("Agent"),
    streamFn: opts.streamFn,
    database: handle,
    workspaceRoot: home,
    usage: aiUsage,
    a2a,
  });
  a2a.attachTurn(turn);
  const handleOnboarding = createDeviceOnboardingHandler(onboarding, turn);
  const handlePowerIntelligence = createPowerIntelligenceHandler(
    new PowerIntelligence(handle, service, () => onboarding.catalog()),
    turn,
    registry.scenes,
  );

  // ---------------- 技能 / 工作流 / 定时（M5–M8） ----------------
  // 三者都依赖设备库与 Agent 回合，所以只能在 turn 之后构造；
  // 构造完再回挂到 turn（定时工具与工作流工具需要它们）。
  const startedAt = Date.now();
  const skills = createRuntimeSkills({ logger: createLogger("Skills") });
  const apiDeps: ApiDeps = {
    managedDemoMqtt: Boolean(opts.managedDemoMqtt && opts.demoBrokerUrl),
    powerCatalog: () => onboarding.catalog(),
    service,
    config: loaded.config,
    health,
    dispatcher,
    logger: createLogger("HttpApi"),
    version: "0.5.1",
    home,
    startedAt,
    skills,
    logDir: home,
    usage: aiUsage,
    a2a,
  };
  const workflowRuntime = createWorkflowRuntime(apiDeps, {
    agentRunner: createTurnWorkflowAgentRunner(turn),
  });
  const workflowBridge = createWorkflowEventBridge({
    runner: workflowRuntime.runner,
    service,
    logger: createLogger("WorkflowBridge"),
  });
  workflowBridge.start();

  const timers = createTimerAutomation({
    handle,
    turns: turn,
    logger: createLogger("Timers"),
    // 不传 = 空工具集（fail-closed）；显式给部署级白名单
    defaultExecutionPolicy: () => ({ toolNames: loaded.config.permissions.tools }),
  });
  await timers.start();
  turn.attachRuntime({ timerManager: timers.manager, workflows: workflowRuntime.workflows });
  const api = createApiRouter(
    { ...apiDeps, timerManager: timers.manager },
    { timers: timers.manager, workflowRuntime },
  );
  log.info("automation ready", {
    skills: skills.availableNames().length,
    timers: "on",
    workflows: "on",
    apiRoutes: api.routes.length,
    a2aAgents: a2a.listAgents().length,
    a2aInbound: a2a.inboundEnabled ? "on" : "off",
  });
  // 既有的 resources 处理器（本仓库新路由之外的那部分）
  const resourceHandler = createResourceHandler({
    powerCatalog: apiDeps.powerCatalog,
    service,
    dispatcher,
    logger: log,
    allowedTools: loaded.config.permissions.tools,
    // 与 TurnService 一致：让 `query_service_logs` 在目录里也是"真实可用"的工具
    logDir: home,
    a2a,
  });

  // ---------------- HTTP ----------------
  const port = opts.port ?? Number(process.env.PORT ?? 3000);
  const consoleAuth = opts.consoleAuth ?? new ConsoleAuth({ home });
  const consoleInfo = consoleAuth.describe();
  log.info("console auth ready", {
    username: consoleInfo.username,
    secretSource: consoleInfo.secretSource,
    passwordSource: consoleInfo.passwordSource,
    passwordFile: consoleInfo.passwordSource === "file" ? consoleInfo.passwordPath : undefined,
  });
  let server: HttpServerHandle;
  try {
    server = createHttpServer({
      port,
      security,
      health,
      home,
      config: loaded.config,
      consoleAuth,
      resources: async (req) => {
        // 顺序很重要：**既有 resources 处理器优先**。
        // 两条实现线在 /api/products/.../commands 这类路径上重叠，
        // 以既有实现为准（它的 e2e 断言更严格：等 MQTT 回执、跨设备 403）。
        // 既有处理器未命中（返回 undefined）时才落到本仓库的 /api 路由表。
        //
        // 例外：/api/products/validate 是新路由的字面量段，但既有 resources 的
        // /products/:productId 会先把它当成 productId=validate 并返回 405。
        // 这条路径既有实现没有对应能力，必须直接交给新路由表。
        const url = new URL(req.url);
        if (
          url.pathname === "/api/dorm-power/scenes" ||
          url.pathname === "/api/dorm-power/creation-preview"
        ) {
          if (req.method !== "POST")
            return new Response(null, { status: 405, headers: { Allow: "POST" } });
          if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json")
            return Response.json({ code: "JSON_REQUIRED" }, { status: 415 });
          const input = await req.json().catch(() => null);
          return url.pathname.endsWith("/scenes")
            ? registry.create(input)
            : previewCreation(input, turn, req.signal);
        }
        if (url.pathname === "/api/device-onboarding") return handleOnboarding(req);
        if (url.pathname === "/api/dorm-power/intelligence") return handlePowerIntelligence(req);
        if (url.pathname === "/api/dorm-power/knowledge") {
          if (req.method !== "GET") {
            return new Response(null, { status: 405, headers: { Allow: "GET" } });
          }
          const knowledge = queryPowerKnowledge(
            url.searchParams.get("device"),
            url.searchParams.get("scene"),
            onboarding.catalog(),
          );
          if (!knowledge.appliances.length || !knowledge.scenes.length) {
            return Response.json({ code: "POWER_KNOWLEDGE_NOT_FOUND" }, { status: 404 });
          }
          return Response.json(knowledge);
        }
        if (url.pathname === "/api/dorm-power") {
          const device = url.searchParams.get("deviceId") ?? DORM_DEVICE;
          const scene = registry.scenes.find((item) => item.deviceId === device);
          if (!scene) return Response.json({ code: "SCENE_UNKNOWN" }, { status: 404 });
          if (req.method === "GET") {
            const row = service.getDeviceInProduct(DORM_PRODUCT, device);
            return Response.json(
              {
                scene,
                overview: registry.scenes.map(({ deviceId, label }) => {
                  const current = service.getDeviceInProduct(DORM_PRODUCT, deviceId);
                  const values = current?.reportedState as { totalPowerW?: number } | undefined;
                  return {
                    deviceId,
                    label,
                    watts: values?.totalPowerW,
                    status: current?.status ?? null,
                    lastSeenAt: current?.lastSeenAt,
                  };
                }),
                reported: row?.reportedState ?? null,
                lastSeenAt: row?.lastSeenAt ?? null,
                status: row?.status ?? null,
                simulation: Boolean(opts.setDormDemand),
                ...(row
                  ? readPowerAudit(service, device, onboarding.catalog())
                  : { commands: [], decision: null }),
              },
              { headers: { "cache-control": "no-store" } },
            );
          }
          if (req.method !== "POST") {
            return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
          }
          if (!opts.setDormDemand)
            return Response.json({ code: "SIMULATION_DISABLED" }, { status: 409 });
          if (req.headers.get("content-type")?.split(";")[0] !== "application/json") {
            return Response.json({ code: "JSON_REQUIRED" }, { status: 415 });
          }
          const input = await req.json().catch(() => null);
          if (!input || !scene.loads.includes(input.flexDemandW)) {
            return Response.json({ code: "DORM_LOAD_INVALID" }, { status: 400 });
          }
          opts.setDormDemand(input.flexDemandW, device);
          return Response.json({ flexDemandW: input.flexDemandW });
        }
        if (url.pathname === "/api/products/validate") {
          return api.handle(req);
        }
        const inherited = await resourceHandler(req);
        if (inherited) return inherited;
        return api.handle(req);
      },
      chat: createChatHandler({
        turn,
        logger: createLogger("Chat"),
        cloudMode: loaded.config.cloud.worker !== "standalone",
      }),
      a2a: (req) => a2a.handleHttp(req),
    });
  } catch (error) {
    turn.dispose();
    clearInterval(sweep);
    await Promise.allSettled([
      Promise.resolve().then(() => simulator?.stop()),
      Promise.resolve().then(() => mqtt.close()),
    ]);
    service.dispose();
    throw error;
  }
  const reconcilePowerDevices = () => {
    try {
      service.markStaleDevicesOffline(DORM_PRODUCT, Date.now() - DORM_TELEMETRY_TIMEOUT_MS);
    } catch (error) {
      log.error("power device status reconciliation failed", {
        code: "POWER_STATUS_SWEEP_FAILED",
        reason: String(error),
      });
    }
  };
  reconcilePowerDevices();
  const powerStatusSweep = setInterval(reconcilePowerDevices, DORM_SAMPLE_MS);
  powerStatusSweep.unref();
  log.info("Gateway ready", {
    url: server.url,
    mqtt: mqtt.isReady() ? "connected" : "connecting",
    simulator: simulator ? "on" : "off",
    agent: `${turn.model.provider}/${turn.model.id}`,
  });

  let stopping: Promise<void> | undefined;
  async function shutdown() {
    const errors: unknown[] = [];
    async function step(name: string, run: () => void | Promise<void>) {
      log.info(name);
      try {
        await run();
      } catch (error) {
        errors.push(error);
        log.error("shutdown step failed", {
          step: name,
          code: "SHUTDOWN_STEP_FAILED",
          error: String(error),
        });
      }
    }
    await step("draining", async () => {
      // 先拒绝新请求（503 SHUTTING_DOWN），再等已进入的请求跑完
      server.beginDrain();
      const timeout = opts.drainTimeoutMs ?? 5000;
      const idle = await server.waitForIdle(timeout);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const expired = new Promise<true>((resolve) => {
          timer = setTimeout(() => resolve(true), timeout);
        });
        if (await Promise.race([turn.drain().then(() => false), expired])) turn.dispose();
      } finally {
        clearTimeout(timer);
        turn.dispose();
      }
      if (!idle)
        log.warn("HTTP drain timed out; closing with active requests", { code: "DRAIN_TIMEOUT" });
      // 关闭监听放在回合排空之后：SSE 响应体在 handler 返回后仍在写。
      await server.close();
    });
    if (simulator) await step("closing simulator", () => simulator.stop());
    await step("closing workflow bridge", () => workflowBridge.stop());
    await step("stopping timer runner", () => timers.stop());
    await step("closing channels", () => mqtt.close());
    await step("stopping timers", () => {
      clearInterval(sweep);
      clearInterval(powerStatusSweep);
    });
    await step("closing db", () => service.dispose());
    if (errors.length) throw new AggregateError(errors, "GATEWAY_SHUTDOWN_FAILED");
    log.info("Gateway stopped");
  }
  return {
    config: loaded.config,
    home,
    health,
    server,
    service,
    mqtt,
    powerCatalog: () => onboarding.catalog(),
    powerStrategy: (deviceId) => readPowerStrategy(handle, deviceId),
    dispatcher,
    turn,
    simulator,
    stop() {
      stopping ??= shutdown();
      return stopping;
    },
  };
}
