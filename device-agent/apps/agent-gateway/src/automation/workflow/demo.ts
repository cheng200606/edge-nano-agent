/**
 * M7 / LU-09 端到端演示脚本（不依赖 MQTT broker、不依赖真实模型）。
 *
 * 跑法：`bun apps/agent-gateway/src/automation/workflow/demo.ts`
 *
 * 演示链路：
 *   1. 起临时 SQLite（真迁移）、真 API 路由与临时 HTTP 端口
 *   2. POST /api/products、POST /api/products/:id/devices
 *   3. POST /api/workflows 创建一条“温度 > 30 → 记事件 + 写期望状态”的规则
 *   4. 用真实 `WorkflowRunner.handleEvent` 投递一条遥测事件（模拟 MQTT 上行）
 *   5. GET /api/workflows/:id/runs 与 /api/workflow-runs/:runId 查看步骤
 *   6. 重复同一 eventId → 去重命中（skipped / DUPLICATE_EVENT）
 *   7. 投递 source=workflow 的事件 → 防自激命中（skipped / SELF_TRIGGER）
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { CommandDispatcher } from "../../devices/command-dispatcher";
import { MqttLink } from "../../devices/mqtt-link";
import type { ApiDeps } from "../../http-api/api-context";
import { createDeviceRoutes } from "../../http-api/devices-api";
import { createProductRoutes } from "../../http-api/products-api";
import { createRouter, prefixHttpRoutes } from "../../http-api/routing";
import { createWorkflowRoutes, createWorkflowRuntime } from "../../http-api/workflows-api";
import { createHealthRegistry } from "../../standalone/health";
import { configureLogging, createLogger } from "../../utils/logger";
import type { WorkflowEvent } from "./runner";

const output = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const printJson = (value: unknown): void => {
  output(JSON.stringify(value, null, 2));
};

const MIGRATIONS_FOLDER = join(import.meta.dir, "../../../../../drizzle");

async function main(): Promise<void> {
  configureLogging({ level: "error", console: false, file: false });
  const log = createLogger("Demo");

  const dir = mkdtempSync(join(tmpdir(), "da-m7-demo-"));
  const handle = openDatabase({ path: join(dir, "demo.sqlite") });
  ensureSchema(handle, MIGRATIONS_FOLDER);
  const service = new DeviceService(handle);

  const mqtt = new MqttLink({ url: "mqtt://127.0.0.1:1", clientId: "demo", logger: log });
  const dispatcher = new CommandDispatcher(service, mqtt, log);
  const health = createHealthRegistry();
  health.register("database", () => service.checkHealth(), { critical: true });

  const deps: ApiDeps = {
    service,
    config: loadDefaultDeviceAgentConfig(),
    health,
    dispatcher,
    logger: log,
    version: "0.5.1",
    home: dir,
    startedAt: Date.now(),
  };

  const runtime = createWorkflowRuntime(deps);
  const routes = prefixHttpRoutes("/api", [
    ...createProductRoutes(deps),
    ...createDeviceRoutes(deps),
    ...createWorkflowRoutes(deps, runtime),
  ]);
  const router = createRouter(routes);
  const server = Bun.serve({ port: 0, fetch: (req) => router.handle(req) });
  const base = `http://127.0.0.1:${server.port}`;

  const http = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, init);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  try {
    output(`M7 workflow demo listening on ${base}`);
    output("");

    output("== 1. POST /api/products ==");
    const product = await http("POST", "/api/products", {
      id: "p-demo",
      name: "Demo AC",
      description: "workflow demo product",
    });
    output(`HTTP ${product.status}`);
    printJson(product.body);
    output("");

    output("== 2. POST /api/products/p-demo/devices ==");
    const device = await http("POST", "/api/products/p-demo/devices", {
      deviceId: "ac-01",
      metadata: { model: "X1" },
    });
    output(`HTTP ${device.status}`);
    printJson(device.body);
    output("");

    output("== 3. POST /api/workflows ==");
    const created = await http("POST", "/api/workflows", {
      id: "wf-demo",
      name: "Demo cool down",
      enabled: true,
      productId: "p-demo",
      deviceId: "ac-01",
      trigger: { kind: "telemetry" },
      conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
      actions: [
        {
          type: "log_event",
          eventType: "alert",
          message: "high temperature {{payload.temperature}}C on {{deviceId}}",
        },
        {
          type: "update_device_state",
          deviceId: "ac-01",
          state: { mode: "cool", target: 22 },
        },
      ],
      // 演示去重：显式关闭 10s 最小触发间隔，让重复事件走到去重键
      minTriggerIntervalMs: 0,
    });
    output(`HTTP ${created.status}`);
    printJson(created.body);
    output("");

    output("== 4. trigger: telemetry payload.temperature=31 ==");
    const event: WorkflowEvent = {
      eventId: "demo-evt-1",
      kind: "telemetry",
      productId: "p-demo",
      deviceId: "ac-01",
      payload: { temperature: 31 },
      reportedState: { mode: "auto" },
      occurredAt: Date.now(),
      source: "mqtt",
    };
    const results = await runtime.runner.handleEvent(event);
    printJson(results);
    output("");

    const runId = results[0]?.runId;
    output("== 5. GET /api/workflows/wf-demo/runs ==");
    const runs = await http("GET", "/api/workflows/wf-demo/runs");
    output(`HTTP ${runs.status}`);
    printJson(runs.body);
    output("");

    output(`== 6. GET /api/workflow-runs/${String(runId)} ==`);
    const detail = await http("GET", `/api/workflow-runs/${String(runId)}`);
    output(`HTTP ${detail.status}`);
    printJson(detail.body);
    output("");

    output("== 7. trigger same eventId again (dedupe) ==");
    const duplicate = await runtime.runner.handleEvent(event);
    printJson(duplicate);
    output("");

    output("== 8. trigger workflow-sourced event (anti self-trigger) ==");
    const selfTrigger = await runtime.runner.handleEvent({
      ...event,
      eventId: "demo-evt-2",
      source: "workflow",
      sourceWorkflowId: "wf-demo",
    });
    printJson(selfTrigger);
    output("");

    output("== 9. GET /api/workflow-runs ==");
    const allRuns = await http("GET", "/api/workflow-runs");
    output(`HTTP ${allRuns.status}`);
    printJson(allRuns.body);
  } finally {
    server.stop(true);
    await mqtt.close();
    service.dispose();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上偶发占用，忽略
    }
  }
}

await main();
