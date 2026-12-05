/**
 * M7 真实网关端到端演示（不是组件级 demo）。
 *
 * 跑法：`bun apps/agent-gateway/src/automation/workflow/gateway-demo.ts`
 *
 * 与 `demo.ts` 的区别：这里启动的是完整 `startGateway()`（路由、事件桥、工作流运行时
 * 都由主线接线），然后：
 *   1. 写一条遥测事件到 device_events（模拟 MQTT 上行已落库）
 *   2. 等事件桥把行消费成 telemetry 触发
 *   3. 从 /api/workflows/:id/runs 读回运行与步骤
 *   4. 再用 POST /api/workflows/:id/runs 手动触发一次
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadDefaultDeviceAgentConfig,
  resolveDeviceAgentConfigPath,
} from "@device-agent/shared/device-agent-config";

import { startGateway } from "../../gateway";

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const printJson = (value: unknown): void => {
  out(JSON.stringify(value, null, 2));
};

async function main(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "da-m7-gateway-"));
  process.env.DEVICE_AGENT_HOME = home;
  process.env.DEVICE_AGENT_WORKSPACE = join(home, "workspace");
  mkdirSync(join(home, "workspace"), { recursive: true });

  const config = loadDefaultDeviceAgentConfig();
  config.logging.console = false;
  config.logging.file = false;
  writeFileSync(resolveDeviceAgentConfigPath(home), JSON.stringify(config, null, 2));

  const gateway = await startGateway({
    sourceDir: import.meta.dir,
    port: 0,
    disableMqtt: true,
  });

  const base = gateway.server.url.replace(/\/$/, "");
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
    out(`gateway listening on ${base}`);
    out("");

    out("== 1. POST /api/products ==");
    const product = await http("POST", "/api/products", { id: "p-demo", name: "Demo AC" });
    out(`HTTP ${product.status}`);

    out("== 2. POST /api/products/p-demo/devices ==");
    const device = await http("POST", "/api/products/p-demo/devices", { deviceId: "ac-01" });
    out(`HTTP ${device.status}`);

    out("== 3. POST /api/workflows ==");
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
        { type: "update_device_state", deviceId: "ac-01", state: { mode: "cool" } },
      ],
    });
    out(`HTTP ${created.status}`);
    printJson(created.body);
    out("");

    out("== 4. device_events ← telemetry values.temperature=31, wait for bridge ==");
    gateway.service.logEvent({
      productId: "p-demo",
      deviceId: "ac-01",
      type: "telemetry",
      summary: "temperature",
      detail: { values: { temperature: 31 } },
      source: "mqtt",
      occurredAt: Date.now(),
    });
    // 事件桥默认 1s 轮询；等待两个周期确保消费
    await new Promise((resolve) => setTimeout(resolve, 2200));

    out("== 5. GET /api/workflows/wf-demo/runs ==");
    const runs = await http("GET", "/api/workflows/wf-demo/runs");
    out(`HTTP ${runs.status}`);
    const runList = runs.body as { runs?: Array<Record<string, unknown>> };
    printJson({ count: runList.runs?.length ?? 0, runs: runList.runs ?? [] });
    out("");

    const runId = runList.runs?.[0]?.id;
    out(`== 6. GET /api/workflow-runs/${String(runId)} ==`);
    const detail = await http("GET", `/api/workflow-runs/${String(runId)}`);
    out(`HTTP ${detail.status}`);
    printJson(detail.body);
    out("");

    out("== 7. POST /api/workflows/wf-demo/runs (manual trigger) ==");
    const manual = await http("POST", "/api/workflows/wf-demo/runs", {
      payload: { temperature: 35 },
    });
    out(`HTTP ${manual.status}`);
    printJson(manual.body);
  } finally {
    await gateway.stop();
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // Windows 上偶发占用，忽略
    }
  }
}

await main();
