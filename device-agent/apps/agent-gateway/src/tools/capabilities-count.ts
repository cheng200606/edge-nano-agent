/**
 * 自证脚本（不参与应用启动）：
 * `bun apps/agent-gateway/src/tools/capabilities-count.ts`
 *
 * 打印不同作用域 / 白名单下的实际工具数量与每层裁剪结果，
 * 证明 getActiveTools() 的数量是**算出来的**，不是写死的 22/25。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";

import { getActiveCapabilities, getActiveTools } from "../agent/capabilities";
import { createAgentTools } from "../agent/tools";
import { configureLogging, createLogger } from "../utils/logger";
import type { AgentToolsDeps } from "./tool-provider";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "..", "drizzle");
const dir = mkdtempSync(join(tmpdir(), "da-tools-count-"));
const handle: DatabaseHandle = openDatabase({ path: join(dir, "count.sqlite") });

try {
  configureLogging({ level: "error", console: false, file: false });
  ensureSchema(handle, migrationsFolder);
  const service = new DeviceService(handle);
  service.upsertProduct({
    id: "demo-plug",
    name: "Demo plug",
    deviceSpec: {
      name: "plug",
      description: "",
      commands: { turn_on: { description: "on", parameters: {} } },
      properties: { power: { type: "bool", description: "" } },
      events: {},
    },
  });
  service.registerDevice("demo-dev-1", "demo-plug");
  service.updateStatus("demo-plug", "demo-dev-1", "online", { power: false });

  const logger = createLogger("ToolCount");
  const makeDeps = (scope: AgentToolsDeps["scope"]): AgentToolsDeps => ({
    service,
    database: handle,
    logger,
    sessionId: "count-session",
    scope,
    workspaceRoot: join(dir, "workspace"),
  });

  const noScope = getActiveCapabilities({ deps: makeDeps({}) });
  const productScope = getActiveCapabilities({ deps: makeDeps({ productId: "demo-plug" }) });
  const deviceScope = getActiveCapabilities({
    deps: makeDeps({ productId: "demo-plug", deviceId: "demo-dev-1" }),
  });
  const whitelisted = getActiveCapabilities({
    deps: makeDeps({ productId: "demo-plug" }),
    metadata: { agentCapabilities: { toolNames: ["inspect_device", "use_command"] } },
  });
  const voice = getActiveCapabilities({
    deps: makeDeps({ productId: "demo-plug" }),
    metadata: { voiceToolNames: ["inspect_device", "query_metric_page"] },
    isVoiceTurn: true,
  });
  // 直接调用 getActiveTools() 的计数，证明这个入口返回的也是动态数组
  const directActiveToolsCount = getActiveTools({
    deps: makeDeps({ productId: "demo-plug" }),
  }).length;

  const report = {
    noScope: { count: noScope.tools.length, toolNames: noScope.tools.map((t) => t.name) },
    productScope: {
      count: productScope.tools.length,
      layers: productScope.layers,
      toolNames: productScope.tools.map((t) => t.name),
    },
    deviceScope: {
      count: deviceScope.tools.length,
      layers: deviceScope.layers,
      toolNames: deviceScope.tools.map((t) => t.name),
    },
    whitelisted: {
      count: whitelisted.tools.length,
      toolNames: whitelisted.tools.map((t) => t.name),
    },
    voice: { count: voice.tools.length, toolNames: voice.tools.map((t) => t.name) },
    directActiveToolsCount,
    dynamicProbe: {
      count: createAgentTools({
        service,
        database: handle,
        logger,
        sessionId: "count-session",
        scope: { productId: "demo-plug" },
        workspaceRoot: join(dir, "workspace"),
      }).length,
    },
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  service.dispose();
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
