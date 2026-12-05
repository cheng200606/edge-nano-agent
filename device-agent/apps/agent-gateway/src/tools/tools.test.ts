/**
 * LU-06 工具系统单测：直接调 tool.execute，不经过模型（指南 6.7）。
 *
 * 覆盖验收线：
 *   - 未知命令 / 未知参数 / 缺必填 / 枚举外取值
 *   - 设备不在产品 / 设备离线 / 命令超时
 *   - deviceId 是 Literal、id 是枚举、每个工具 additionalProperties=false
 *   - 台账轮询四态、结构化返回、断链与中止
 *   - 记忆作用域隔离、工作区路径白名单、写操作审批默认拒绝
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

import { type CreateAgentToolsOptions, createAgentTools } from "../agent/tools";
import type { SendCommandInput } from "../devices/command-dispatcher";
import { CommandDispatcher } from "../devices/command-dispatcher";
import type { MqttLink } from "../devices/mqtt-link";
import { configureLogging, createLogger } from "../utils/logger";
import type { CommandDispatcherLike } from "./tool-provider";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "..", "drizzle");
const PRODUCT_ID = "p1";

let dir = "";
let handle: DatabaseHandle;
let service: DeviceService;

interface ExecutableTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<AgentToolResult<unknown>>;
}

function requireTool(tools: AgentTool[], name: string): AgentTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  return tool;
}

async function exec(
  tool: AgentTool | undefined,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
  if (!tool) throw new Error("tool not found");
  return (tool as unknown as ExecutableTool).execute("call-1", params, signal);
}

function detailsOf(result: AgentToolResult<unknown>): Record<string, unknown> {
  const details = result.details;
  return typeof details === "object" && details !== null && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : {};
}

function toolsFor(overrides: Partial<CreateAgentToolsOptions> = {}): AgentTool[] {
  return createAgentTools({
    service,
    database: handle,
    logger: createLogger("TestTools"),
    sessionId: "test-session",
    scope: { productId: PRODUCT_ID },
    workspaceRoot: join(dir, "workspace"),
    ...overrides,
  });
}

interface FakeDispatcher extends CommandDispatcherLike {
  calls: SendCommandInput[];
}

function fakeDispatcher(behavior: "complete" | "fail" | "pending"): FakeDispatcher {
  const calls: SendCommandInput[] = [];
  return {
    calls,
    send(input: SendCommandInput) {
      calls.push(input);
      const deadlineAt = Date.now() + (input.timeoutMs ?? 1_000);
      const record = service.createCommand({
        productId: input.productId,
        deviceId: input.deviceId,
        command: input.command,
        input: input.input ?? {},
        requestedBy: input.requestedBy,
        deadlineAt,
      });
      if (behavior === "complete") service.completeCommand(record.id, true, { ok: true });
      if (behavior === "fail") {
        service.completeCommand(record.id, false, undefined, {
          code: "E_DEVICE",
          message: "Device rejected the command.",
        });
      }
      if (behavior !== "pending") {
        service.logEvent({
          productId: input.productId,
          deviceId: input.deviceId,
          type: "command_sent",
          summary: input.command,
          detail: { commandId: record.id },
          source: "dispatcher",
        });
      }
      return { commandId: record.id, published: true, deadlineAt };
    },
  };
}

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  dir = mkdtempSync(join(tmpdir(), "da-tools-"));
  handle = openDatabase({ path: join(dir, "tools.sqlite") });
  ensureSchema(handle, migrationsFolder);
  service = new DeviceService(handle);
  service.upsertProduct({
    id: PRODUCT_ID,
    name: "Air conditioner",
    deviceSpec: {
      name: "ac",
      description: "",
      commands: {
        turn_on: { description: "Turn on", parameters: {} },
        set_mode: {
          description: "Set mode",
          parameters: {
            mode: {
              type: "enum",
              description: "cool or heat",
              required: true,
              enum: ["cool", "heat"],
            },
            level: { type: "int", description: "Fan level", required: false },
          },
        },
      },
      properties: {
        power: { type: "bool", description: "Power" },
        mode: { type: "enum", description: "Mode", enum: ["cool", "heat"] },
      },
      events: {},
    },
  });
  service.registerDevice("dev-1", PRODUCT_ID);
  service.updateStatus(PRODUCT_ID, "dev-1", "online", { power: true, mode: "cool" });
  service.registerDevice("dev-2", PRODUCT_ID);
  service.updateStatus(PRODUCT_ID, "dev-2", "online", { power: false });
  service.registerDevice("dev-offline", PRODUCT_ID);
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

describe("use_command 参数契约", () => {
  test("id 是 DeviceSpec 命令枚举，设备作用域下 deviceId 是 Literal", () => {
    const tool = requireTool(
      toolsFor({ scope: { productId: PRODUCT_ID, deviceId: "dev-1" } }),
      "use_command",
    );
    const schema = tool.parameters as {
      additionalProperties?: unknown;
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.deviceId?.const).toBe("dev-1");
    expect(schema.properties.id?.enum).toEqual(["turn_on", "set_mode"]);
  });

  test("所有工具的顶层参数都 additionalProperties=false", () => {
    for (const tool of toolsFor()) {
      const schema = tool.parameters as { additionalProperties?: unknown };
      expect(schema.additionalProperties).toBe(false);
    }
  });

  test("写操作/设备命令标记 sequential，查询工具保持并行", () => {
    const tools = toolsFor();
    for (const name of ["use_command", "update_device_state", "write_file", "execute_command"]) {
      expect(requireTool(tools, name).executionMode).toBe("sequential");
    }
    for (const name of ["inspect_device", "query_metric_page", "read_file"]) {
      expect(requireTool(tools, name).executionMode).not.toBe("sequential");
    }
  });

  test("未知命令被拒绝", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(exec(tool, { deviceId: "dev-1", id: "not_exist", input: {} })).rejects.toThrow(
      /not defined/,
    );
  });

  test("未知输入字段被拒绝", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(
      exec(tool, { deviceId: "dev-1", id: "turn_on", input: { bogus: 1 } }),
    ).rejects.toThrow(/Unknown input field/);
  });

  test("缺必填输入被拒绝", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(exec(tool, { deviceId: "dev-1", id: "set_mode", input: {} })).rejects.toThrow(
      /Missing required input "mode"/,
    );
  });

  test("枚举外的取值被拒绝且文案给出选项", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(
      exec(tool, { deviceId: "dev-1", id: "set_mode", input: { mode: "dry" } }),
    ).rejects.toThrow(/must be one of .*cool.*heat/);
  });

  test("设备不在产品下被拒绝", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(exec(tool, { deviceId: "ghost-dev", id: "turn_on", input: {} })).rejects.toThrow(
      /not registered for product/,
    );
  });

  test("设备离线时不发命令", async () => {
    const dispatcher = fakeDispatcher("complete");
    const tool = requireTool(toolsFor({ dispatcher }), "use_command");
    await expect(exec(tool, { deviceId: "dev-offline", id: "turn_on", input: {} })).rejects.toThrow(
      /offline; the command was not sent/,
    );
    expect(dispatcher.calls).toHaveLength(0);
  });

  test("预中止的信号不会下发命令", async () => {
    const dispatcher = fakeDispatcher("complete");
    const tool = requireTool(toolsFor({ dispatcher }), "use_command");
    const controller = new AbortController();
    controller.abort();
    await expect(
      exec(tool, { deviceId: "dev-1", id: "turn_on", input: {} }, controller.signal),
    ).rejects.toThrow(/aborted/);
    expect(dispatcher.calls).toHaveLength(0);
  });

  test("没有下发器时返回可读错误而不是静默成功", async () => {
    const tool = requireTool(toolsFor(), "use_command");
    await expect(exec(tool, { deviceId: "dev-1", id: "turn_on", input: {} })).rejects.toThrow(
      /delivery is not available/,
    );
  });
});

describe("use_command 台账四态", () => {
  test("收到成功回执 → {ok:true,status:completed,requestId}", async () => {
    const dispatcher = fakeDispatcher("complete");
    const tool = requireTool(toolsFor({ dispatcher }), "use_command");
    const result = await exec(tool, { deviceId: "dev-1", id: "turn_on", input: {} });
    const details = detailsOf(result);

    expect(details.ok).toBe(true);
    expect(details.status).toBe("completed");
    expect(typeof details.requestId).toBe("string");
    expect((details.requestId as string).length).toBeGreaterThan(0);
    // 不返回整包 MQTT 报文/台账 response
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).not.toContain("payload");
    expect(text).not.toContain("response");
    expect(dispatcher.calls).toHaveLength(1);
    expect(dispatcher.calls[0]?.command).toBe("turn_on");
  });

  test("设备回执失败 → status=failed 且错误文案可直接读懂", async () => {
    const tool = requireTool(toolsFor({ dispatcher: fakeDispatcher("fail") }), "use_command");
    const details = detailsOf(await exec(tool, { deviceId: "dev-1", id: "turn_on", input: {} }));
    expect(details.ok).toBe(false);
    expect(details.status).toBe("failed");
    expect(details.error).toBe("Device rejected the command.");
  });

  test("回执超时 → status=timeout，错误里带毫秒数", async () => {
    const tool = requireTool(toolsFor({ dispatcher: fakeDispatcher("pending") }), "use_command");
    const details = detailsOf(
      await exec(tool, { deviceId: "dev-1", id: "turn_on", input: {}, timeoutMs: 100 }),
    );
    expect(details.ok).toBe(false);
    expect(details.status).toBe("timeout");
    expect(String(details.error)).toContain("No response from device");
    expect(String(details.error)).toContain("100ms");
  });

  test("与真实 CommandDispatcher 串联：建台账 → 发布 → 回执 → completed", async () => {
    const published: Array<{ topic: string; payload: string }> = [];
    let dispatcher: CommandDispatcher | undefined;

    const link = {
      publish: (topic: string, payload: string) => {
        published.push({ topic, payload });
        const parsed = JSON.parse(payload) as { commandId: string };
        // 模拟设备异步回执：先返回 published=true，再回填台账
        setTimeout(() => {
          dispatcher?.handleResponse({
            productId: PRODUCT_ID,
            deviceId: "dev-1",
            commandId: parsed.commandId,
            ok: true,
            response: { accepted: true },
          });
        }, 5);
        return true;
      },
      isReady: () => true,
    } as unknown as MqttLink;
    dispatcher = new CommandDispatcher(service, link, createLogger("TestDispatcher"));

    const tool = requireTool(toolsFor({ dispatcher }), "use_command");
    const details = detailsOf(await exec(tool, { deviceId: "dev-1", id: "turn_on", input: {} }));

    expect(details.status).toBe("completed");
    expect(published).toHaveLength(1);
    expect(published[0]?.topic).toContain("p1");
    expect(published[0]?.topic).toContain("dev-1");
    expect(published[0]?.payload).toContain("turn_on");
  });
});

describe("其他设备工具", () => {
  test("update_device_state 写 desired_state 并支持合并", async () => {
    const tools = toolsFor();
    const tool = requireTool(tools, "update_device_state");
    const first = detailsOf(await exec(tool, { deviceId: "dev-1", state: { mode: "heat" } }));
    expect(first.desiredState).toEqual({ mode: "heat" });

    const second = detailsOf(await exec(tool, { deviceId: "dev-1", state: { power: false } }));
    expect(second.desiredState).toEqual({ mode: "heat", power: false });
    expect(service.getDeviceInProduct(PRODUCT_ID, "dev-1")?.desiredState).toEqual({
      mode: "heat",
      power: false,
    });

    await expect(exec(tool, { deviceId: "dev-1", state: { not_a_property: 1 } })).rejects.toThrow(
      /Unknown device property/,
    );
  });

  test("log_event 落 device_event，inspect_device 能读回", async () => {
    const tools = toolsFor();
    const logged = detailsOf(
      await exec(requireTool(tools, "log_event"), {
        deviceId: "dev-1",
        eventType: "alert",
        summary: "temperature spike",
        detail: { celsius: 42 },
      }),
    );
    expect(typeof logged.eventId).toBe("number");

    const inspected = detailsOf(
      await exec(requireTool(tools, "inspect_device"), { deviceId: "dev-1" }),
    );
    const device = inspected.device as Record<string, unknown>;
    expect(device.deviceId).toBe("dev-1");
    expect(JSON.stringify(inspected.recentEvents)).toContain("temperature spike");
  });

  test("query_metric_page 游标分页不会重复", async () => {
    service.logEvent({
      productId: PRODUCT_ID,
      deviceId: "dev-1",
      type: "telemetry",
      summary: "t1",
      detail: { values: { temperature: 10 } },
      occurredAt: 1_000,
    });
    service.logEvent({
      productId: PRODUCT_ID,
      deviceId: "dev-1",
      type: "telemetry",
      summary: "t2",
      detail: { values: { temperature: 20 } },
      occurredAt: 2_000,
    });

    const tool = requireTool(toolsFor(), "query_metric_page");
    const page1 = detailsOf(await exec(tool, { deviceId: "dev-1", limit: 1 }));
    expect(page1.count).toBe(1);
    const firstId = (page1.items as Array<Record<string, unknown>>)[0]?.id;
    expect(typeof firstId).toBe("number");

    const page2 = detailsOf(await exec(tool, { deviceId: "dev-1", limit: 1, beforeId: firstId }));
    expect(page2.count).toBe(1);
    const secondId = (page2.items as Array<Record<string, unknown>>)[0]?.id;
    expect(secondId).not.toBe(firstId);
  });

  test("aggregate_device_history 给出 count/avg/min/max", async () => {
    const tool = requireTool(toolsFor(), "aggregate_device_history");
    const details = detailsOf(
      await exec(tool, {
        deviceId: "dev-2",
        metrics: ["temperature"],
        windowMs: 100_000,
        untilMs: 200_000,
      }),
    );
    // dev-2 没有遥测：count=0，但 metrics 键仍按请求返回，模型不会拿到 undefined
    const metrics = details.metrics as Record<string, Record<string, unknown>>;
    expect(metrics.temperature?.count).toBe(0);

    for (const [occurredAt, value] of [
      [100_000, 10],
      [110_000, 20],
      [120_000, 30],
    ] as const) {
      service.logEvent({
        productId: PRODUCT_ID,
        deviceId: "dev-2",
        type: "telemetry",
        summary: "agg",
        detail: { values: { temperature: value } },
        occurredAt,
      });
    }
    const aggregated = detailsOf(
      await exec(tool, {
        deviceId: "dev-2",
        metrics: ["temperature"],
        windowMs: 100_000,
        untilMs: 200_000,
      }),
    );
    const agg = (aggregated.metrics as Record<string, Record<string, unknown>>).temperature;
    expect(agg?.count).toBe(3);
    expect(agg?.avg).toBe(20);
    expect(agg?.min).toBe(10);
    expect(agg?.max).toBe(30);
    expect(agg?.last).toBe(30);
  });

  test("query_service_logs 能查到命令投递日志", async () => {
    const dispatcher = fakeDispatcher("complete");
    const tools = toolsFor({ dispatcher });
    await exec(requireTool(tools, "use_command"), {
      deviceId: "dev-1",
      id: "turn_on",
      input: {},
    });
    const logs = detailsOf(
      await exec(requireTool(tools, "query_service_logs"), { deviceId: "dev-1" }),
    );
    expect(JSON.stringify(logs.items)).toContain("command_sent");
  });
});

describe("记忆工具", () => {
  test("remember → search → list → forget 全链路", async () => {
    const tools = toolsFor({ scope: { productId: PRODUCT_ID, deviceId: "dev-1" } });

    const remembered = detailsOf(
      await exec(requireTool(tools, "remember_memory"), {
        key: "favorite_color",
        value: "blue",
        kind: "preference",
        importance: 80,
      }),
    );
    expect(remembered.created).toBe(true);

    const searched = detailsOf(await exec(requireTool(tools, "search_memory"), { query: "blue" }));
    expect(searched.count).toBe(1);

    const listed = detailsOf(await exec(requireTool(tools, "list_memories"), {}));
    expect(listed.count).toBe(1);

    const forgotten = detailsOf(
      await exec(requireTool(tools, "forget_memory"), { key: "favorite_color" }),
    );
    expect(forgotten.deleted).toBe(true);
    const after = detailsOf(await exec(requireTool(tools, "list_memories"), {}));
    expect(after.count).toBe(0);
  });

  test("同一 key 再写是更新而不是重复", async () => {
    const tools = toolsFor({ scope: { productId: PRODUCT_ID, deviceId: "dev-1" } });
    await exec(requireTool(tools, "remember_memory"), { key: "unit", value: "C" });
    const second = detailsOf(
      await exec(requireTool(tools, "remember_memory"), { key: "unit", value: "F" }),
    );
    expect(second.created).toBe(false);
    const listed = detailsOf(await exec(requireTool(tools, "list_memories"), {}));
    expect(listed.count).toBe(1);
    expect(JSON.stringify(listed.items)).toContain('"value":"F"');
  });

  test("记忆按作用域隔离（dev-1 写入，dev-2 看不到）", async () => {
    const dev1 = toolsFor({ scope: { productId: PRODUCT_ID, deviceId: "dev-1" } });
    const dev2 = toolsFor({ scope: { productId: PRODUCT_ID, deviceId: "dev-2" } });
    await exec(requireTool(dev1, "remember_memory"), { key: "secret", value: "only-dev-1" });

    const other = detailsOf(
      await exec(requireTool(dev2, "search_memory"), { query: "only-dev-1" }),
    );
    expect(other.count).toBe(0);
  });
});

describe("工作区工具", () => {
  test("写文件无审批通道 → 默认拒绝且不落盘", async () => {
    const tool = requireTool(toolsFor(), "write_file");
    await expect(exec(tool, { path: "notes.txt", content: "hello" })).rejects.toThrow(
      /requires user approval/,
    );
    expect(existsSync(join(dir, "workspace", "notes.txt"))).toBe(false);
  });

  test("预授权后可写可读，路径逃逸被拒绝", async () => {
    const tools = toolsFor({ preauthorizedTools: ["write_file"] });
    const written = detailsOf(
      await exec(requireTool(tools, "write_file"), { path: "notes.txt", content: "hello" }),
    );
    expect(written.created).toBe(true);
    expect(written.bytesWritten).toBe(5);

    const read = detailsOf(await exec(requireTool(tools, "read_file"), { path: "notes.txt" }));
    expect(read.content).toBe("hello");

    const listed = detailsOf(await exec(requireTool(tools, "list_directory"), { path: "." }));
    expect(JSON.stringify(listed.entries)).toContain("notes.txt");

    await expect(
      exec(requireTool(tools, "write_file"), { path: "../escape.txt", content: "x" }),
    ).rejects.toThrow(/outside the workspace/);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
  });

  test("执行命令无审批 → 拒绝（不会 spawn）", async () => {
    const tool = requireTool(toolsFor(), "execute_command");
    await expect(exec(tool, { command: "echo", args: ["hi"] })).rejects.toThrow(
      /requires user approval/,
    );
  });
});
