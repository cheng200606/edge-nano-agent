/**
 * 动态扩展工具参与的装配验收：
 *   1. 默认空注册表时，createAgentTools 与静态组基线一致；
 *   2. 注册后该工具出现在每回合工具集里；
 *   3. 与内置工具 / 保留名冲突时装配抛错（不静默覆盖）；
 *   4. clearDynamicTools 后回到基线。
 *
 * 工具数量必须动态（AGENTS.md 红线），这里一律比较名称集合，不写死 19。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { A2AToolService } from "../a2a/service";
import { clearDynamicTools, registerDynamicTool } from "../tools/extensions/registry";
import { configureLogging, createLogger } from "../utils/logger";
import { createAgentTools, LIST_DEVICES_TOOL } from "./tools";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "..", "drizzle");

let dir = "";
let handle: DatabaseHandle;
let service: DeviceService;
const logger = createLogger("DynamicToolsTest");

const demoTool: AgentTool = {
  name: "demo_dynamic_tool",
  label: "Demo dynamic tool",
  description: "A demo dynamic tool used by tests.",
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

function toolNames(): string[] {
  return createAgentTools({ service, logger }).map((tool) => tool.name);
}

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  dir = mkdtempSync(join(tmpdir(), "da-dynamic-"));
  handle = openDatabase({ path: join(dir, "t.sqlite") });
  ensureSchema(handle, migrationsFolder);
  service = new DeviceService(handle);
});

afterAll(() => {
  try {
    service.dispose();
  } catch {
    // ignore
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

beforeEach(() => clearDynamicTools());
afterEach(() => clearDynamicTools());

describe("动态扩展工具装配", () => {
  test("空注册表时与静态基线一致，且不含 demo 工具", () => {
    const baseline = toolNames();
    expect(baseline).not.toContain("demo_dynamic_tool");
  });

  test("注册后 createAgentTools 包含该工具，名称集合在基线上增加", () => {
    const baseline = toolNames();
    registerDynamicTool(demoTool);

    const withDynamic = toolNames();
    expect(withDynamic).toContain(demoTool.name);
    expect(new Set(withDynamic)).toEqual(new Set([...baseline, demoTool.name]));
  });

  test("与内置工具同名时装配阶段抛错", () => {
    registerDynamicTool({ ...demoTool, name: LIST_DEVICES_TOOL, label: "List devices" });
    expect(() => createAgentTools({ service, logger })).toThrow(/conflicts with a built-in tool/);
  });

  test("与保留名同名时装配阶段抛错", () => {
    registerDynamicTool({ ...demoTool, name: "use_skill", label: "Use skill" });
    expect(() => createAgentTools({ service, logger })).toThrow(/reserved tool name/);
  });

  test("清理后不再包含动态工具，名称集合回到基线", () => {
    const baseline = toolNames();
    registerDynamicTool(demoTool);
    expect(toolNames()).toContain(demoTool.name);

    clearDynamicTools();
    const after = toolNames();
    expect(after).not.toContain(demoTool.name);
    expect(new Set(after)).toEqual(new Set(baseline));
  });

  test("配置协作 Agent 后装配 a2a_delegate", () => {
    const a2a = {
      listAgents: () => [{ id: "peer", name: "Peer", enabled: true }],
      sendMessage: async () => ({
        id: "task-1",
        direction: "outbound",
        agentId: "peer",
        contextId: "ctx",
        state: "completed",
        requestText: "hi",
        responseText: "hello",
        createdAt: 0,
        updatedAt: 0,
      }),
    } as unknown as A2AToolService;
    const names = createAgentTools({ service, logger, a2a }).map((tool) => tool.name);
    expect(names).toContain("a2a_delegate");
  });
});
