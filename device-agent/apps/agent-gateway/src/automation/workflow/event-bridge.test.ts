/**
 * 事件桥测试：device_events 游标消费 + 设备在线状态迁移。
 * 这是「MQTT 上行 → 规则运行」在网关里真正接通的那一段。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowRuleRecord } from "@device-agent/persistence/workflow-service";
import { createLogger } from "../../utils/logger";
import { createWorkflowEventBridge, type WorkflowEventBridge } from "./event-bridge";
import type { WorkflowRunner } from "./runner";
import { ruleDraftToStored } from "./schema";
import {
  createFakePorts,
  createWorkflowFixture,
  makeRule,
  type WorkflowFixture,
} from "./test-support";
import { assertValidWorkflowRule } from "./validation";

let fx: WorkflowFixture;

beforeEach(() => {
  fx = createWorkflowFixture();
});

afterEach(() => {
  fx.dispose();
});

function saveRule(input: Record<string, unknown>): WorkflowRuleRecord {
  const draft = assertValidWorkflowRule(input);
  const stored = ruleDraftToStored(draft);
  return fx.workflows.upsertRule({
    id: draft.id,
    name: draft.name,
    description: draft.description,
    enabled: draft.enabled,
    trigger: stored.trigger,
    graph: stored.graph,
    scope: stored.scope,
  });
}

function setupBridge(runner?: WorkflowRunner): WorkflowEventBridge {
  return createWorkflowEventBridge({
    runner:
      runner ?? fx.createRunner({ ports: createFakePorts().ports, defaultMinTriggerIntervalMs: 0 }),
    service: fx.service,
    logger: createLogger("TestBridge"),
    pollIntervalMs: 10_000,
  });
}

function registerDemoDevice(): void {
  fx.service.upsertProduct({ id: "p1", name: "Product 1" });
  fx.service.registerDevice("d1", "p1");
}

describe("device_events 游标消费", () => {
  test("遥测行触发规则，游标只前移一次", async () => {
    registerDemoDevice();
    saveRule(
      makeRule({
        id: "wf-bridge-telemetry",
        productId: "p1",
        deviceId: "d1",
        conditions: [
          { path: "payload.temperature", op: "gt", value: 30 },
          // ingress 不单独落 reportedState，适配器用遥测值兜底
          { path: "reportedState.temperature", op: "gte", value: 30 },
        ],
        actions: [
          { type: "log_event", eventType: "alert", message: "hot {{payload.temperature}}" },
        ],
      }),
    );
    const bridge = setupBridge();
    bridge.start();

    fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "telemetry",
      summary: "temperature",
      detail: { values: { temperature: 31 } },
      source: "mqtt",
      occurredAt: Date.now(),
    });

    expect(await bridge.pollOnce()).toBe(1);
    expect(fx.workflows.countRuns("wf-bridge-telemetry")).toBe(1);
    expect(await bridge.pollOnce()).toBe(0);
    expect(fx.workflows.countRuns("wf-bridge-telemetry")).toBe(1);
    bridge.stop();
  });

  test("device_event 行经 eventName / eventType 过滤后触发", async () => {
    registerDemoDevice();
    saveRule(
      makeRule({
        id: "wf-bridge-event",
        productId: "p1",
        deviceId: "d1",
        trigger: { kind: "device_event", eventName: "overheat", eventType: "alert" },
        actions: [{ type: "log_event", eventType: "info", message: "event matched" }],
      }),
    );
    const bridge = setupBridge();
    bridge.start();

    fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "device_event",
      summary: "battery_low",
      detail: { eventType: "alert", payload: {} },
      source: "mqtt",
    });
    expect(await bridge.pollOnce()).toBe(1);
    expect(fx.workflows.countRuns("wf-bridge-event")).toBe(0);

    fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "device_event",
      summary: "overheat",
      detail: { eventType: "alert", payload: {} },
      source: "mqtt",
    });
    expect(await bridge.pollOnce()).toBe(1);
    expect(fx.workflows.countRuns("wf-bridge-event")).toBe(1);
    bridge.stop();
  });

  test("command_response 行触发 command_result 规则", async () => {
    registerDemoDevice();
    saveRule(
      makeRule({
        id: "wf-bridge-command",
        productId: "p1",
        deviceId: "d1",
        trigger: { kind: "command_result" },
        actions: [{ type: "log_event", eventType: "info", message: "command finished" }],
      }),
    );
    const bridge = setupBridge();
    bridge.start();

    fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "command_response",
      summary: "set_mode",
      detail: { commandId: "cmd-1", status: "completed", response: { ok: true } },
      source: "mqtt",
    });
    expect(await bridge.pollOnce()).toBe(1);
    expect(fx.workflows.countRuns("wf-bridge-command")).toBe(1);
    bridge.stop();
  });

  test("start 前的历史事件不重放", async () => {
    registerDemoDevice();
    saveRule(makeRule({ id: "wf-bridge-history" }));
    fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "telemetry",
      summary: "old",
      detail: { values: { temperature: 99 } },
      source: "mqtt",
    });
    const bridge = setupBridge();
    bridge.start();
    expect(await bridge.pollOnce()).toBe(0);
    expect(fx.workflows.countRuns("wf-bridge-history")).toBe(0);
    bridge.stop();
  });
});

describe("设备在线状态迁移", () => {
  test("offline → online 触发 device_online 规则", async () => {
    registerDemoDevice();
    saveRule(
      makeRule({
        id: "wf-bridge-online",
        productId: "p1",
        deviceId: "d1",
        trigger: { kind: "device_online" },
        actions: [{ type: "log_event", eventType: "info", message: "device online" }],
      }),
    );
    const bridge = setupBridge();
    bridge.start();

    fx.service.updateStatus("p1", "d1", "online");
    await bridge.pollOnce();
    expect(fx.workflows.countRuns("wf-bridge-online")).toBe(1);
    bridge.stop();
  });

  test("online → offline 触发 device_offline 规则", async () => {
    registerDemoDevice();
    saveRule(
      makeRule({
        id: "wf-bridge-offline",
        productId: "p1",
        deviceId: "d1",
        trigger: { kind: "device_offline" },
        actions: [{ type: "log_event", eventType: "info", message: "device offline" }],
      }),
    );
    fx.service.updateStatus("p1", "d1", "online");
    const bridge = setupBridge();
    bridge.start();

    fx.service.updateStatus("p1", "d1", "offline");
    await bridge.pollOnce();
    expect(fx.workflows.countRuns("wf-bridge-offline")).toBe(1);
    bridge.stop();
  });
});
