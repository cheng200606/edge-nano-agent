/**
 * 网关生命周期聚合。
 *
 * 对应真实源码：apps/agent-gateway/src/gateway.ts
 *
 * M0：配置 → 日志 → HTTP
 * M3：+ SQLite（迁移就绪）+ MQTT 链路 + 设备入口 + 命令台账 + 可选模拟器
 * M4：+ Agent 单轮（pi-agent-core 循环 + mock 模型 + 会话 jsonl）与 POST /api/chat（SSE）
 * M6：+ 产品/设备/命令/标签/运维 REST（http-api 路由表），+ 可重复调用的优雅关闭
 *
 * 降级原则：MQTT 连不上**不阻塞启动**，只是 /readyz 报 mqtt.ready=false。
 *
 * 关闭顺序（指南 7.3 / M6 验收清单，不可乱）：
 *   1. HTTP 进入 drain：新业务请求一律 503，/livez 仍 200（立即停止接收新请求）
 *   2. 停掉内部周期性任务（命令超时轮询、模拟器）——不再产生新工作
 *   3. 等在飞回合结束（有上限，默认 3s；SSE 的回合也算在飞）
 *   4. 中止仍未结束的 Agent 回合（保证 5 不会无限等）
 *   5. 关 HTTP → 关 MQTT → 关 DB（DB 最后关，前面的排查日志才能落库/落盘）
 * 任一步失败只记日志，不阻断后续步骤；`stop()` 可重复调用（共享同一个 Promise）。
 */
import { join } from "node:path";
import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import {
  ensureSchema,
  resolveMigrationsFolder,
} from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import { listAgentToolDescriptors } from "@device-agent/shared/agent-tool-descriptor";
import {
  type DeviceAgentConfig,
  loadDeviceAgentConfig,
  summarizeConfig,
} from "@device-agent/shared/device-agent-config";
import { resolveRuntimeBaseDir } from "@device-agent/shared/runtime-paths";
import { resolveDeviceAgentHome } from "@device-agent/shared/workspace-env";

import { createRuntimeSkills, type SkillRegistry } from "./agent/skills/index";
import { TurnService } from "./agent/turn";
import { createTimerAutomation, type TimerAutomation } from "./automation/timers/wiring";
import {
  createWorkflowEventBridge,
  type WorkflowEventBridge,
} from "./automation/workflow/event-bridge";
import { CommandDispatcher } from "./devices/command-dispatcher";
import { attachIngress } from "./devices/mqtt-ingress";
import { MqttLink } from "./devices/mqtt-link";
import { DeviceSimulator } from "./devices/simulator";
import type { ApiDeps } from "./http-api/api-context";
import { createChatHandler } from "./http-api/chat";
import { createApiRouter } from "./http-api/routes";
import { createWorkflowRuntime, type WorkflowApiRuntime } from "./http-api/workflows-api";
import { createHealthRegistry, type HealthRegistry } from "./standalone/health";
import { createHttpServer, DEFAULT_VERSION, type HttpServerHandle } from "./standalone/http-server";
import { configureLogging, createLogger } from "./utils/logger";

const COMMAND_SWEEP_INTERVAL_MS = 5_000;

/** 等在飞请求（含 SSE 回合）收尾的上限；超时后中止回合再关连接。 */
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;

export interface GatewayHandle {
  config: DeviceAgentConfig;
  home: string;
  health: HealthRegistry;
  server: HttpServerHandle;
  service: DeviceService;
  mqtt: MqttLink;
  dispatcher: CommandDispatcher;
  /** Agent 单轮服务（M4） */
  turn: TurnService;
  /** 技能目录（启动期加载并校验；格式错会让启动失败） */
  skills: SkillRegistry;
  /** 定时自动化（M8）：manager 同时也是 REST 与工具的数据源 */
  timers: TimerAutomation;
  /** 工作流运行时（M7）：REST 与事件桥共用同一个 runner */
  workflowRuntime: WorkflowApiRuntime;
  /** 设备事件 → 工作流触发 */
  workflowBridge: WorkflowEventBridge;
  simulator?: DeviceSimulator;
  /** 可重复调用；并发调用共享同一个关闭 Promise */
  stop(): Promise<void>;
}

export interface GatewayOptions {
  sourceDir?: string;
  port?: number;
  /** 测试用：覆盖数据库路径 */
  databasePath?: string;
  /** 测试用：强制关闭 MQTT */
  disableMqtt?: boolean;
  /** 是否启动本地设备模拟器（默认读环境变量 DEVICE_SIMULATOR） */
  enableSimulator?: boolean;
  /** 优雅关闭时等在飞回合的上限（毫秒），默认 3000 */
  drainTimeoutMs?: number;
}

export async function startGateway(opts: GatewayOptions = {}): Promise<GatewayHandle> {
  const sourceDir = opts.sourceDir ?? import.meta.dirname;
  const baseDir = resolveRuntimeBaseDir(sourceDir);
  const home = resolveDeviceAgentHome(sourceDir);
  const bootstrapLog = createLogger("Bootstrap");

  bootstrapLog.info("Loading configuration", { home });
  const loaded = loadDeviceAgentConfig(home);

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

  const startedAt = Date.now();

  // ---------------- 数据库 ----------------
  const dbPath = opts.databasePath ?? join(home, "device_agent.sqlite");
  const handle: DatabaseHandle = openDatabase({ path: dbPath });
  const migrationsFolder = resolveMigrationsFolder([
    join(baseDir, "drizzle"),
    join(home, "drizzle"),
  ]);
  const applied = ensureSchema(handle, migrationsFolder);
  const service = new DeviceService(handle);
  log.info("database ready", { path: dbPath, appliedMigrations: applied.applied });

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

  // ---------------- 技能（M8）----------------
  // 启动期加载并校验：格式错误直接让启动失败（指南 9.6.2 验收）。
  // requires.tools 的校验基线取"已登记的工具描述符"，它是本仓库真实工具的全集；
  // 具体某个回合是否装了某工具，由 capabilities 的五层裁剪再决定一次。
  const skills = createRuntimeSkills({
    toolNames: listAgentToolDescriptors().map((descriptor) => descriptor.name),
    config: loaded.config as unknown as Record<string, unknown>,
    logger: createLogger("Skills"),
  });

  // ---------------- 定时（M8）----------------
  // 定时执行时要用 TurnService 跑独立会话，但 TurnService 又需要 TimerManager
  // 来装配定时工具，两者互相依赖——先建 timers（内部只持有 thunk），再建 turn。
  let turn!: TurnService;
  const timers = createTimerAutomation({
    handle,
    turns: {
      async runTurn(request, runOptions) {
        const result = await turn.runTurn(request, { signal: runOptions?.signal });
        return { status: result.status, text: result.text, errorCode: result.errorCode };
      },
    },
    logger: createLogger("Timers"),
  });
  await timers.start();

  // ---------------- Agent 单轮 ----------------
  turn = new TurnService({
    config: loaded.config,
    home,
    service,
    logger: createLogger("Agent"),
    // use_command 全链路依赖它；不传时该工具会明确拒绝而不是假装成功
    dispatcher,
    // 记忆工具直接读写同一连接；不传时 TurnService 会退回 DeviceService 内部连接
    database: handle,
    skills,
    timerManager: timers.manager,
  });

  // ---------------- HTTP ----------------
  const port = opts.port ?? Number(process.env.PORT ?? 3000);
  const apiDeps: ApiDeps = {
    service,
    config: loaded.config,
    health,
    dispatcher,
    logger: createLogger("HttpApi"),
    version: DEFAULT_VERSION,
    home,
    startedAt,
    skills,
    timerManager: timers.manager,
  };

  // ---------------- 工作流（M7）----------------
  // 只构造一次运行时：REST 的手动触发与事件桥的自动触发必须命中同一个 runner，
  // 否则同一个事件可能被跑两遍（或在两个实例间丢去重键）。
  const workflowRuntime = createWorkflowRuntime(apiDeps);
  const workflowBridge = createWorkflowEventBridge({
    runner: workflowRuntime.runner,
    service,
    logger: createLogger("WorkflowBridge"),
  });
  workflowBridge.start();

  const api = createApiRouter(apiDeps, {
    timers: timers.manager,
    workflowRuntime,
  });
  const server = createHttpServer({
    port,
    health,
    home,
    config: loaded.config,
    chat: createChatHandler({ turn, logger: createLogger("Chat") }),
    api,
  });
  log.info("Gateway ready", {
    url: server.url,
    mqtt: mqtt.isReady() ? "connected" : "connecting",
    simulator: simulator ? "on" : "off",
    agent: `${turn.model.provider}/${turn.model.id}`,
    apiRoutes: api.routes.length,
    skills: skills.skills.length,
    timers: "on",
    workflows: "on",
  });

  const drainTimeoutMs = opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  let stopPromise: Promise<void> | null = null;

  async function shutdown(): Promise<void> {
    let failures = 0;
    // 每一步独立 try/catch：前一步失败不能跳过后面的清理，否则会留下没关的 DB / MQTT
    const step = async (name: string, run: () => Promise<void> | void): Promise<void> => {
      try {
        await run();
      } catch (err) {
        failures += 1;
        log.error(`shutdown step failed: ${name}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    // 1. 立即停止接收新请求（/livez 仍 200，供编排器判断进程还在）
    server.beginDrain();

    // 2. 停掉内部周期性任务，不再产生新工作（事件桥 → 定时 → 模拟器）
    clearInterval(sweep);
    await step("workflowBridge", () => {
      workflowBridge.stop();
    });
    await step("timers", async () => {
      await timers.stop();
    });
    await step("simulator", async () => {
      if (simulator) await simulator.stop();
    });

    // 3. 等在飞回合结束（有上限）
    let drained = { idle: true, pending: 0, waitedMs: 0 };
    await step("drain", async () => {
      drained = await server.waitForIdle(drainTimeoutMs);
      if (!drained.idle) {
        log.warn("drain timeout, aborting in-flight turns", {
          pending: drained.pending,
          waitedMs: drained.waitedMs,
          drainTimeoutMs,
        });
      }
    });

    // 4. 中止仍然活着的 Agent 回合（否则第 5 步关 HTTP 会一直等 SSE）
    await step("turns", () => {
      turn.dispose();
    });

    // 5. 关 HTTP → MQTT → DB（DB 最后，保证前面的日志与台账写入都已完成）
    await step("http", () => server.close());
    await step("mqtt", () => mqtt.close());
    await step("database", () => {
      service.dispose();
    });

    log.info("Gateway stopped", {
      failures,
      drainedInMs: drained.waitedMs,
      drainTimedOut: !drained.idle,
    });
  }

  return {
    config: loaded.config,
    home,
    health,
    server,
    service,
    mqtt,
    dispatcher,
    turn,
    skills,
    timers,
    workflowRuntime,
    workflowBridge,
    simulator,
    stop(): Promise<void> {
      // 幂等：重复调用（信号处理器 + 测试 finally 同时调）不得重复关 DB / MQTT
      stopPromise ??= shutdown();
      return stopPromise;
    },
  };
}
