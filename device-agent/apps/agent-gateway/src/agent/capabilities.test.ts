/**
 * 能力装配与权限策略单测（指南 6.3 / 6.5 / 6.7）。
 *
 * 关键验收项：
 *   - 工具数量随作用域与 DeviceSpec 动态变化（不写死 22/25）
 *   - 产品白名单裁剪后工具真的不存在
 *   - 语音 / 定时快照都是求交集，不是并集
 *   - 动态工具重名 / 占用保留名 → 抛错
 *   - 写文件与执行命令默认需要审批
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import {
  clearDynamicTools,
  registerDynamicTool,
  setDynamicToolEnabled,
} from "../tools/extensions/registry";
import type { AgentScope, AgentToolsDeps } from "../tools/tool-provider";
import { configureLogging, createLogger } from "../utils/logger";
import { getActiveCapabilities, getActiveTools } from "./capabilities";
import {
  type ApprovalDecision,
  applyScheduledTaskPolicy,
  assertNoDynamicToolNameConflicts,
  assertToolApproved,
  type ExecutionPolicySnapshot,
  needsApproval,
  readAgentCapabilityPolicy,
  restrictAgentCapabilities,
} from "./capability-policy";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "..", "drizzle");
const PRODUCT_ID = "p1";

let dir = "";
let handle: DatabaseHandle;
let service: DeviceService;

function makeDeps(scope: AgentScope = { productId: PRODUCT_ID }): AgentToolsDeps {
  return {
    service,
    database: handle,
    logger: createLogger("TestCapabilities"),
    sessionId: "cap-session",
    scope,
    workspaceRoot: join(dir, "workspace"),
  };
}

function names(tools: AgentTool[]): string[] {
  return tools.map((tool) => tool.name);
}

function dummyTool(name: string): AgentTool {
  return {
    name,
    label: name,
    description: `${name} (test extension)`,
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({ content: [{ type: "text", text: "{}" }], details: {} }),
  };
}

function capabilityToolNames(metadata: unknown): string[] {
  const policy = readAgentCapabilityPolicy(metadata);
  return policy.toolNames ?? [];
}

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  dir = mkdtempSync(join(tmpdir(), "da-caps-"));
  handle = openDatabase({ path: join(dir, "caps.sqlite") });
  ensureSchema(handle, migrationsFolder);
  service = new DeviceService(handle);
  service.upsertProduct({
    id: PRODUCT_ID,
    name: "Plug",
    deviceSpec: {
      name: "plug",
      description: "",
      commands: { turn_on: { description: "Turn on", parameters: {} } },
      properties: { power: { type: "bool", description: "Power" } },
      events: {},
    },
  });
  service.registerDevice("dev-1", PRODUCT_ID);
  service.updateStatus(PRODUCT_ID, "dev-1", "online", { power: false });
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

describe("五层装配：数量必须是算出来的", () => {
  test("无作用域 / 产品作用域 / 设备作用域 的数量各不相同", () => {
    const noScope = getActiveTools({ deps: makeDeps({}) });
    const productScope = getActiveTools({ deps: makeDeps({ productId: PRODUCT_ID }) });
    const deviceScope = getActiveTools({
      deps: makeDeps({ productId: PRODUCT_ID, deviceId: "dev-1" }),
    });

    // 产品作用域多出 8 个设备工具（list 类被设备作用域移除）
    expect(productScope.length).toBeGreaterThan(noScope.length);
    expect(deviceScope.length).toBeLessThan(productScope.length);
    expect(new Set(names(productScope)).size).toBe(productScope.length);
  });

  test("设备作用域下不暴露列表工具，use_command 的 deviceId 是 Literal", () => {
    const tools = getActiveTools({ deps: makeDeps({ productId: PRODUCT_ID, deviceId: "dev-1" }) });
    const toolNames = names(tools);
    expect(toolNames).not.toContain("list_product_devices");
    expect(toolNames).not.toContain("list_devices");

    const useCommand = tools.find((tool) => tool.name === "use_command");
    const schema = useCommand?.parameters as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.deviceId?.const).toBe("dev-1");
  });

  test("产品没声明命令时不装配 use_command（数量随 DeviceSpec 变化）", () => {
    service.upsertProduct({
      id: "empty-product",
      name: "No commands",
      deviceSpec: {
        name: "empty",
        description: "",
        commands: {},
        properties: {},
        events: {},
      },
    });
    service.registerDevice("empty-dev", "empty-product");

    const tools = getActiveTools({ deps: makeDeps({ productId: "empty-product" }) });
    expect(names(tools)).not.toContain("use_command");
    expect(names(tools)).toContain("inspect_device");
  });

  test("注入的动态工具会增加数量", () => {
    const base = getActiveTools({ deps: makeDeps() });
    const withDynamic = getActiveTools({
      deps: makeDeps(),
      dynamicTools: [dummyTool("extension_ping")],
    });
    expect(withDynamic.length).toBe(base.length + 1);
    expect(names(withDynamic)).toContain("extension_ping");
  });

  test("动态工具注册表默认启用，显式禁用后不再装配", () => {
    clearDynamicTools();
    try {
      registerDynamicTool(dummyTool("extension_registry_probe"));
      const enabled = getActiveTools({ deps: makeDeps() });
      expect(names(enabled)).toContain("extension_registry_probe");

      expect(setDynamicToolEnabled("extension_registry_probe", false)).toBe(true);
      const disabled = getActiveTools({ deps: makeDeps() });
      expect(names(disabled)).not.toContain("extension_registry_probe");
    } finally {
      clearDynamicTools();
    }
  });

  test("layers 记录每层裁剪后的数量", () => {
    const result = getActiveCapabilities({
      deps: makeDeps(),
      metadata: { agentCapabilities: { toolNames: ["inspect_device"] } },
      dynamicTools: [dummyTool("extension_ping")],
    });
    expect(result.layers.dynamic).toBe(1);
    expect(result.layers.afterCapability).toBe(1);
    expect(result.layers.afterScenario).toBe(1);
    expect(result.tools).toHaveLength(1);
  });
});

describe("五层装配：裁剪与冲突", () => {
  test("产品白名单裁剪后，不在名单里的工具不存在", () => {
    const tools = getActiveTools({
      deps: makeDeps(),
      metadata: { agentCapabilities: { toolNames: ["inspect_device", "not_a_tool"] } },
    });
    expect(names(tools)).toEqual(["inspect_device"]);
  });

  test("部署级 permissions.tools 与产品白名单取交集", () => {
    const tools = getActiveTools({
      deps: makeDeps(),
      metadata: { agentCapabilities: { toolNames: ["inspect_device", "use_command"] } },
      globalToolNames: ["use_command", "query_metric_page"],
    });
    expect(names(tools)).toEqual(["use_command"]);
  });

  test("语音场景工具数 ≤ voiceToolNames 数量", () => {
    const metadata = { voiceToolNames: ["inspect_device", "query_metric_page"] };
    const tools = getActiveTools({
      deps: makeDeps(),
      metadata,
      isVoiceTurn: true,
    });
    expect(tools.length).toBeLessThanOrEqual(2);
    expect(names(tools)).toEqual(["inspect_device", "query_metric_page"]);
  });

  test("非语音回合不应用 voiceToolNames", () => {
    const metadata = { voiceToolNames: ["inspect_device"] };
    const tools = getActiveTools({ deps: makeDeps(), metadata, isVoiceTurn: false });
    expect(tools.length).toBeGreaterThan(1);
  });

  test("定时执行按快照裁剪，且不会越裁越宽", () => {
    const snapshot: ExecutionPolicySnapshot = {
      toolNames: ["inspect_device"],
      skillNames: ["device-control"],
    };
    const tools = getActiveTools({
      deps: makeDeps(),
      metadata: { agentCapabilities: { toolNames: ["inspect_device", "use_command"] } },
      executionPolicy: snapshot,
    });
    expect(names(tools)).toEqual(["inspect_device"]);

    const restricted = applyScheduledTaskPolicy({}, snapshot);
    expect(capabilityToolNames(restricted)).toEqual(["inspect_device"]);
  });

  test("动态工具重名 → 抛错（不静默覆盖）", () => {
    expect(() =>
      getActiveTools({ deps: makeDeps(), dynamicTools: [dummyTool("query_metric_page")] }),
    ).toThrow(/conflicts with a built-in tool/);
    expect(() =>
      assertNoDynamicToolNameConflicts(
        [{ name: "query_metric_page" }],
        [{ name: "query_metric_page" }],
      ),
    ).toThrow(/conflicts/);
  });

  test("动态工具占用保留名 → 抛错", () => {
    expect(() =>
      getActiveTools({ deps: makeDeps(), dynamicTools: [dummyTool("use_command")] }),
    ).toThrow(/reserved tool name/);
  });
});

describe("capability-policy 纯函数", () => {
  test("restrictAgentCapabilities 对已有白名单取交集并保留其它 metadata", () => {
    const restricted = restrictAgentCapabilities(
      { agentCapabilities: { toolNames: ["a", "b"] }, theme: "dark" },
      ["b", "c"],
      ["s1"],
    );
    expect(restricted.theme).toBe("dark");
    const capabilities = restricted.agentCapabilities as Record<string, unknown>;
    expect(capabilities.toolNames).toEqual(["b"]);
    expect(capabilities.skillNames).toEqual(["s1"]);
  });

  test("没有 agentCapabilities 字段 = 不限制", () => {
    expect(readAgentCapabilityPolicy({}).toolNames).toBeUndefined();
    expect(readAgentCapabilityPolicy(undefined).toolNames).toBeUndefined();
  });

  test("写文件/执行命令需要审批，查询类不需要", () => {
    expect(needsApproval("write_file")).toBe(true);
    expect(needsApproval("execute_command")).toBe(true);
    expect(needsApproval("read_file")).toBe(false);
    expect(needsApproval("inspect_device")).toBe(false);
  });

  test("审批：无通道默认拒绝、预授权放行、用户拒绝有明确文案", async () => {
    await expect(assertToolApproved("write_file", {}, { sessionId: "s1" })).rejects.toThrow(
      /requires user approval/,
    );

    await expect(
      assertToolApproved("write_file", {}, { sessionId: "s1", preauthorizedTools: ["write_file"] }),
    ).resolves.toBeUndefined();

    await expect(
      assertToolApproved(
        "write_file",
        {},
        {
          sessionId: "s1",
          requestApproval: async () => "deny",
        },
      ),
    ).rejects.toThrow(/denied by the user/);

    await expect(
      assertToolApproved(
        "write_file",
        {},
        {
          sessionId: "s1",
          requestApproval: () => new Promise<ApprovalDecision>(() => {}),
          timeoutMs: 20,
        },
      ),
    ).rejects.toThrow(/approval timed out/);
  });

  test("审批超时后不会挂起会话（真实计时器）", async () => {
    const started = Date.now();
    await expect(
      assertToolApproved(
        "execute_command",
        {},
        {
          sessionId: "s1",
          requestApproval: () => new Promise<ApprovalDecision>(() => {}),
          timeoutMs: 30,
        },
      ),
    ).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
  });
});
