/**
 * HTTP API 测试夹具（**仅测试使用**，不进生产依赖图）。
 *
 * 每个 test 文件用 `createApiFixture()` 拿一套独立环境：
 *   临时 SQLite（跑真实迁移） + DeviceService + HealthRegistry + CommandDispatcher + 路由表
 *
 * 为什么不 mock DeviceService：这一层的价值就在于「路由 → service → SQLite」真的通。
 * 只 mock 的话，游标分页、级联删除、幂等注册这些真正容易错的地方全都测不到。
 *
 * 为什么 MQTT 用真实 MqttLink 但不 connect：CommandDispatcher 的 publish 会返回 false，
 * 正好覆盖「MQTT 断开时命令台账仍然 pending」这条红线（下发 ≠ 完成）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AiUsageService } from "@device-agent/persistence/ai-usage-service";
import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import {
  type DeviceAgentConfig,
  loadDefaultDeviceAgentConfig,
} from "@device-agent/shared/device-agent-config";
import { A2AService } from "../a2a/service";
import { CommandDispatcher } from "../devices/command-dispatcher";
import { MqttLink } from "../devices/mqtt-link";
import { createHealthRegistry, type HealthRegistry } from "../standalone/health";
import { configureLogging, createLogger } from "../utils/logger";
import type { ApiDeps } from "./api-context";
import { type ApiRouter, createApiRouter } from "./routes";

/** 与 chat.test.ts 同一份迁移目录：<repo>/drizzle */
export const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "..", "..", "..", "drizzle");

export interface ApiFixtureOptions {
  managedDemoMqtt?: boolean;
  config?: DeviceAgentConfig;
  /** health 里那个 stub 依赖是否就绪（默认 true） */
  ready?: boolean;
  /** A2A 出站 fetch 注入；默认走真实 fetch */
  a2aFetch?: typeof fetch;
  /** A2A 入站 token；默认空 = 入站关闭 */
  a2aToken?: string;
}

export interface ApiFixture {
  dir: string;
  deps: ApiDeps;
  router: ApiRouter;
  service: DeviceService;
  health: HealthRegistry;
  mqtt: MqttLink;
  handle: DatabaseHandle;
  dispose(): void;
}

export function createApiFixture(options: ApiFixtureOptions = {}): ApiFixture {
  configureLogging({ level: "error", console: false, file: false });
  const dir = mkdtempSync(join(tmpdir(), "da-api-"));
  const handle = openDatabase({ path: join(dir, "test.sqlite") });
  ensureSchema(handle, MIGRATIONS_FOLDER);
  const service = new DeviceService(handle);

  const health = createHealthRegistry();
  health.register("database", () => service.checkHealth(), { critical: true });
  // 独立的 stub：测 /api/health 的 503 分支时可以只让它挂掉
  health.register("stub", () => ({ ready: options.ready ?? true }), { critical: true });

  const mqtt = new MqttLink({
    url: "mqtt://127.0.0.1:1",
    clientId: `api-test-${Date.now().toString(36)}`,
    logger: createLogger("TestMqtt"),
  });
  const dispatcher = new CommandDispatcher(service, mqtt, createLogger("TestDispatcher"));

  const config = options.config ?? loadDefaultDeviceAgentConfig();
  const deps: ApiDeps = {
    managedDemoMqtt: options.managedDemoMqtt,
    service,
    config,
    health,
    dispatcher,
    logger: createLogger("TestApi"),
    version: "0.5.1",
    home: dir,
    startedAt: Date.now(),
    // 计量默认接线：没接线的 501 分支由 usage-api.test.ts 单独构造 deps 覆盖
    usage: new AiUsageService(handle, config.aiCredits),
    a2a: new A2AService({
      database: handle,
      logger: createLogger("TestA2A"),
      version: "0.5.1",
      token: options.a2aToken ?? "",
      ...(options.a2aFetch ? { fetchFn: options.a2aFetch } : {}),
    }),
  };

  let disposed = false;
  return {
    dir,
    deps,
    router: createApiRouter(deps),
    service,
    health,
    mqtt,
    handle,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        service.dispose();
      } catch {
        // 已关闭：忽略
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows 上偶发占用，忽略
      }
    },
  };
}

export interface ApiCall<T> {
  status: number;
  headers: Headers;
  json: T;
  text: string;
}

/** 直接调路由表（不占端口），断言协议层看到的东西。 */
export async function callApi<T = Record<string, unknown>>(
  router: ApiRouter,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiCall<T>> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await router.handle(new Request(`http://127.0.0.1:3000${path}`, init));
  const text = await res.text();
  let json: T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    json = undefined as T;
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** 错误体形状断言用。 */
export interface ErrorBody {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  allow?: string[];
}
