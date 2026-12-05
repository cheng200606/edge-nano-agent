/**
 * 运行器测试（指南 8.7 / 8.8 / 8.9 必测用例）。
 *
 * 每个 test 用独立临时库：规则是全局表，共享夹具会让“上一条规则也命中”污染断言。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type {
  WorkflowRuleRecord,
  WorkflowService,
} from "@device-agent/persistence/workflow-service";
import { executeFlow, type FlowRuntime, type WorkflowAgentRunner } from "./flow";
import {
  type ManualWorkflowRunInput,
  statusFromSteps,
  type WorkflowEvent,
  type WorkflowRunner,
} from "./runner";
import {
  ruleDraftToStored,
  WORKFLOW_CODES,
  type WorkflowAction,
  type WorkflowFlow,
} from "./schema";
import {
  createFakePorts,
  createWorkflowFixture,
  makeRule,
  makeTelemetryEvent,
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

function telemetry(overrides: Record<string, unknown> = {}): WorkflowEvent {
  return makeTelemetryEvent(overrides) as unknown as WorkflowEvent;
}

const logAction = (message: string): WorkflowAction => ({
  type: "log_event",
  eventType: "info",
  message,
});

function quietRunner(options: Parameters<WorkflowFixture["createRunner"]>[0] = {}): WorkflowRunner {
  return fx.createRunner({ defaultMinTriggerIntervalMs: 0, ...options });
}

describe("线性模式与状态判定", () => {
  test("两个动作都成功 → succeeded，步骤落库含 ok/durationMs/details", async () => {
    saveRule(
      makeRule({
        id: "wf-linear",
        actions: [logAction("first {{payload.temperature}}"), logAction("second")],
      }),
    );
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });

    const results = await runner.handleEvent(telemetry());
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("succeeded");
    expect(results[0]?.runId).toBeString();
    expect(results[0]?.steps).toHaveLength(2);
    expect(results[0]?.steps[0]?.ok).toBe(true);
    expect(results[0]?.steps[0]?.durationMs).toBeNumber();
    expect(results[0]?.steps[0]?.details.message).toBe("first 31");

    const storedSteps = fx.workflows.listRunSteps(results[0]?.runId as string);
    expect(storedSteps).toHaveLength(2);
    expect(storedSteps[0]?.type).toBe("action");
    expect(storedSteps[0]?.actionType).toBe("log_event");
    expect(storedSteps[0]?.ok).toBe(true);

    const run = fx.workflows.getRun(results[0]?.runId as string);
    expect(run?.status).toBe("completed");
    // 触发快照完整落库
    const triggerSnapshot = (run?.trigger ?? {}) as Record<string, unknown>;
    expect(triggerSnapshot.eventId).toBe("evt-1");
  });

  test("三个动作一个失败 → partial_failed（既不是成功也不是失败）", async () => {
    saveRule(
      makeRule({
        id: "wf-partial",
        actions: [
          { type: "log_event", eventType: "info", message: "ok-1" },
          { type: "use_command", deviceId: "d1", id: "set_mode", input: { mode: "cool" } },
          { type: "log_event", eventType: "warn", message: "ok-3" },
        ],
      }),
    );
    const fake = createFakePorts({
      async sendCommand(input) {
        fake.calls.commands.push(input);
        return { commandId: "cmd-x", status: "timeout", error: "no response" };
      },
    });
    const runner = quietRunner({ ports: fake.ports });

    const results = await runner.handleEvent(telemetry());
    expect(results[0]?.status).toBe("partial_failed");
    expect(results[0]?.steps.map((step) => step.ok)).toEqual([true, false, true]);
    expect(results[0]?.errorCode).toBeUndefined();
    expect(fx.workflows.getRun(results[0]?.runId as string)?.status).toBe("partial_failed");
  });

  test("全部动作失败 → failed", async () => {
    saveRule(
      makeRule({
        id: "wf-failed",
        actions: [
          { type: "mqtt_publish", topic: "v1/p1/d1/cmd", payload: {} },
          { type: "use_command", deviceId: "d1", id: "set_mode" },
        ],
      }),
    );
    const fake = createFakePorts({
      publishMqtt: () => false,
      async sendCommand() {
        return { commandId: "cmd-y", status: "failed", error: "device rejected" };
      },
    });
    const runner = quietRunner({ ports: fake.ports });

    const results = await runner.handleEvent(telemetry());
    expect(results[0]?.status).toBe("failed");
    expect(fx.workflows.getRun(results[0]?.runId as string)?.status).toBe("failed");
  });

  test("statusFromSteps 三态", () => {
    expect(statusFromSteps([])).toBe("succeeded");
    expect(statusFromSteps([{ ok: true }, { ok: true }])).toBe("succeeded");
    expect(statusFromSteps([{ ok: true }, { ok: false }])).toBe("partial_failed");
    expect(statusFromSteps([{ ok: false }])).toBe("failed");
  });
});

describe("触发器匹配", () => {
  test("kind 不匹配不触发，也不留下运行记录", async () => {
    saveRule(
      makeRule({
        id: "wf-device-event",
        trigger: { kind: "device_event", eventName: "overheat" },
        actions: [logAction("hot")],
      }),
    );
    const runner = quietRunner({ ports: createFakePorts().ports });
    const results = await runner.handleEvent(telemetry());
    expect(results).toEqual([]);
    expect(fx.workflows.countRuns()).toBe(0);
  });

  test("device_event 的 eventName / eventType 过滤生效", async () => {
    saveRule(
      makeRule({
        id: "wf-filter",
        trigger: { kind: "device_event", eventName: "overheat", eventType: "alert" },
        actions: [logAction("filtered")],
      }),
    );
    const runner = quietRunner({ ports: createFakePorts().ports });

    const wrongName = telemetry({
      kind: "device_event",
      eventName: "battery_low",
      eventType: "alert",
    });
    expect(await runner.handleEvent(wrongName)).toEqual([]);

    const wrongType = telemetry({ kind: "device_event", eventName: "overheat", eventType: "info" });
    expect(await runner.handleEvent(wrongType)).toEqual([]);

    const match = telemetry({ kind: "device_event", eventName: "overheat", eventType: "alert" });
    const results = await runner.handleEvent(match);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("succeeded");
  });

  test("条件类型不匹配（字符串温度 vs 数字阈值）不触发", async () => {
    saveRule(
      makeRule({
        id: "wf-type",
        conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
        actions: [logAction("hot")],
      }),
    );
    const runner = quietRunner({ ports: createFakePorts().ports });
    const results = await runner.handleEvent(telemetry({ payload: { temperature: "31" } }));
    expect(results).toEqual([]);
    expect(fx.workflows.countRuns("wf-type")).toBe(0);
  });

  test("状态类触发器：device_online / device_offline / command_result", async () => {
    saveRule(
      makeRule({
        id: "wf-online",
        trigger: { kind: "device_online" },
        actions: [logAction("online")],
      }),
    );
    saveRule(
      makeRule({
        id: "wf-offline",
        trigger: { kind: "device_offline" },
        actions: [logAction("offline")],
      }),
    );
    saveRule(
      makeRule({
        id: "wf-command",
        trigger: { kind: "command_result" },
        actions: [logAction("command done")],
      }),
    );
    const runner = quietRunner({ ports: createFakePorts().ports });

    const online = await runner.handleEvent(telemetry({ kind: "device_online" }));
    expect(online.map((item) => item.workflowId)).toEqual(["wf-online"]);

    const offline = await runner.handleEvent(telemetry({ kind: "device_offline" }));
    expect(offline.map((item) => item.workflowId)).toEqual(["wf-offline"]);

    const command = await runner.handleEvent(
      telemetry({ kind: "command_result", commandId: "cmd-1", commandOk: true }),
    );
    expect(command.map((item) => item.workflowId)).toEqual(["wf-command"]);
  });

  test("产品作用域（rule.productId）隔离其它产品的事件", async () => {
    saveRule(makeRule({ id: "wf-scope", productId: "p1" }));
    const runner = quietRunner({ ports: createFakePorts().ports });
    expect(await runner.handleEvent(telemetry({ productId: "p2" }))).toEqual([]);
    expect(await runner.handleEvent(telemetry({ productId: "p1" }))).toHaveLength(1);
  });
});

describe("去重键", () => {
  test("同一 eventId 只执行一次，第二次返回 skipped", async () => {
    saveRule(makeRule({ id: "wf-dedupe" }));
    const runner = quietRunner({ ports: createFakePorts().ports });

    const first = await runner.handleEvent(telemetry());
    expect(first[0]?.status).toBe("succeeded");

    const second = await runner.handleEvent(telemetry());
    expect(second).toHaveLength(1);
    expect(second[0]?.status).toBe("skipped");
    expect(second[0]?.skippedReason).toBe(WORKFLOW_CODES.DUPLICATE_EVENT);
    expect(second[0]?.runId).toBeNull();

    expect(fx.workflows.countRuns("wf-dedupe")).toBe(1);
    expect(fx.workflows.countDedupeKeys("wf-dedupe")).toBe(1);
  });

  test("去重键有 TTL：过期后同一事件可以再执行", () => {
    const workflows: WorkflowService = fx.workflows;
    expect(
      workflows.tryClaimDedupeKey({
        workflowId: "wf-ttl",
        dedupeKey: "k1",
        ttlMs: 1000,
        now: 1000,
      }),
    ).toBe(true);
    expect(
      workflows.tryClaimDedupeKey({
        workflowId: "wf-ttl",
        dedupeKey: "k1",
        ttlMs: 1000,
        now: 1500,
      }),
    ).toBe(false);
    expect(
      workflows.tryClaimDedupeKey({
        workflowId: "wf-ttl",
        dedupeKey: "k1",
        ttlMs: 1000,
        now: 2500,
      }),
    ).toBe(true);
    expect(workflows.countDedupeKeys("wf-ttl")).toBe(1);
  });

  test("清理过期去重键", () => {
    fx.workflows.tryClaimDedupeKey({
      workflowId: "wf-clean",
      dedupeKey: "old",
      ttlMs: 1000,
      now: 1000,
    });
    expect(fx.workflows.cleanupExpiredDedupeKeys(5000)).toBe(1);
    expect(fx.workflows.countDedupeKeys("wf-clean")).toBe(0);
  });
});

describe("防自激（指南 8.8）", () => {
  test("同一规则产生的 workflow 事件永远不再次触发自己", async () => {
    saveRule(makeRule({ id: "wf-self", ignoreWorkflowEvents: false }));
    const runner = quietRunner({ ports: createFakePorts().ports });
    await runner.handleEvent(telemetry());

    const results = await runner.handleEvent(
      telemetry({
        eventId: "evt-2",
        source: "workflow",
        sourceWorkflowId: "wf-self",
      }),
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("skipped");
    expect(results[0]?.skippedReason).toBe(WORKFLOW_CODES.SELF_TRIGGER);
    expect(fx.workflows.countRuns("wf-self")).toBe(1);
  });

  test("其它工作流产生的事件默认被忽略（ignoreWorkflowEvents 默认 true）", async () => {
    saveRule(makeRule({ id: "wf-ignore" }));
    const runner = quietRunner({ ports: createFakePorts().ports });

    const results = await runner.handleEvent(
      telemetry({ source: "workflow", sourceWorkflowId: "another-rule" }),
    );
    expect(results[0]?.skippedReason).toBe(WORKFLOW_CODES.WORKFLOW_EVENT_IGNORED);
    expect(fx.workflows.countRuns("wf-ignore")).toBe(0);
  });

  test("显式 ignoreWorkflowEvents=false 时允许其它工作流事件，但仍拒绝自己", async () => {
    saveRule(makeRule({ id: "wf-allow", ignoreWorkflowEvents: false }));
    const runner = quietRunner({ ports: createFakePorts().ports });

    const other = await runner.handleEvent(
      telemetry({ eventId: "evt-other", source: "workflow", sourceWorkflowId: "other-rule" }),
    );
    expect(other[0]?.status).toBe("succeeded");

    const self = await runner.handleEvent(
      telemetry({ eventId: "evt-self", source: "workflow", sourceWorkflowId: "wf-allow" }),
    );
    expect(self[0]?.skippedReason).toBe(WORKFLOW_CODES.SELF_TRIGGER);
  });

  test("最小触发间隔：同一规则同一设备 10s 内只执行一次", async () => {
    saveRule(makeRule({ id: "wf-interval" }));
    let clock = 1_700_000_000_000;
    const runner = fx.createRunner({
      ports: createFakePorts().ports,
      now: () => clock,
      defaultMinTriggerIntervalMs: 10_000,
    });

    const first = await runner.handleEvent(telemetry({ eventId: "e1", occurredAt: clock }));
    expect(first[0]?.status).toBe("succeeded");

    clock += 5_000;
    const second = await runner.handleEvent(telemetry({ eventId: "e2", occurredAt: clock }));
    expect(second[0]?.skippedReason).toBe(WORKFLOW_CODES.MIN_TRIGGER_INTERVAL);

    clock += 6_000;
    const third = await runner.handleEvent(telemetry({ eventId: "e3", occurredAt: clock }));
    expect(third[0]?.status).toBe("succeeded");
  });
});

describe("进程重启恢复", () => {
  test("启动时把陈旧 running 收敛成 failed 并带 code", () => {
    saveRule(makeRule({ id: "wf-stale" }));
    fx.workflows.createRun({
      id: "run-stale",
      workflowId: "wf-stale",
      trigger: {},
      startedAt: 1000,
      status: "running",
    });
    const runner = quietRunner();
    const started = runner.start();
    expect(started.interruptedRuns).toBe(1);

    const run = fx.workflows.getRun("run-stale");
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain(WORKFLOW_CODES.RUN_INTERRUPTED);
    expect(run?.finishedAt).toBeNumber();
    // 幂等：再启动不会重复计数
    expect(runner.start().interruptedRuns).toBe(0);
  });
});

describe("模板与动作端口", () => {
  test("模板缺失字段渲染为空串（消息里不出现 undefined）", async () => {
    saveRule(
      makeRule({
        id: "wf-template",
        actions: [
          {
            type: "send_im_message",
            channel: "slack",
            target: "#ops",
            message: "温度={{payload.missing}} device={{deviceId}}",
          },
        ],
      }),
    );
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    await runner.handleEvent(telemetry());

    expect(fake.calls.messages).toHaveLength(1);
    expect(fake.calls.messages[0]?.message).toBe("温度= device=d1");
  });

  test("端口未配置 → 动作明确失败（ACTION_PORT_UNAVAILABLE），不假装成功", async () => {
    saveRule(
      makeRule({
        id: "wf-no-port",
        actions: [
          { type: "webhook", endpointId: "ep-1", body: { value: "{{payload.temperature}}" } },
        ],
      }),
    );
    const runner = quietRunner({ ports: {} });
    const results = await runner.handleEvent(telemetry());
    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.steps[0]?.details.errorCode).toBe(WORKFLOW_CODES.ACTION_PORT_UNAVAILABLE);
  });

  test("update_device_state 与 use_device_job 走端口并渲染模板", async () => {
    saveRule(
      makeRule({
        id: "wf-state",
        actions: [
          {
            type: "update_device_state",
            deviceId: "d1",
            state: { target: "{{payload.temperature}}" },
          },
          {
            type: "use_device_job",
            deviceId: "d1",
            jobId: "ota",
            input: { note: "{{payload.temperature}}" },
          },
        ],
      }),
    );
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    const results = await runner.handleEvent(telemetry());
    expect(results[0]?.status).toBe("succeeded");
    expect(fake.calls.states[0]?.state).toEqual({ target: "31" });
    expect(fake.calls.jobs[0]?.input).toEqual({ note: "31" });
  });
});

describe("图模式", () => {
  const switchFlow = (mode: "firstMatch" | "allMatches"): WorkflowFlow => ({
    steps: [
      {
        id: "s1",
        type: "switch",
        mode,
        cases: [
          { port: "hot", conditions: [{ path: "payload.temperature", op: "gt", value: 30 }] },
          { port: "warm", conditions: [{ path: "payload.temperature", op: "gt", value: 20 }] },
        ],
        defaultPort: "cold",
      },
      { id: "a-hot", type: "action", action: logAction("hot") },
      { id: "a-warm", type: "action", action: logAction("warm") },
      { id: "a-cold", type: "action", action: logAction("cold") },
      { id: "e1", type: "end" },
    ],
    edges: [
      { from: "trigger", to: "s1" },
      { from: "s1", to: "a-hot", sourcePort: "hot" },
      { from: "s1", to: "a-warm", sourcePort: "warm" },
      { from: "s1", to: "a-cold", sourcePort: "cold" },
      { from: "a-hot", to: "e1" },
      { from: "a-warm", to: "e1" },
      { from: "a-cold", to: "e1" },
    ],
  });

  test("switch firstMatch 只走第一条命中的分支", async () => {
    saveRule(makeRule({ id: "wf-switch-first", flow: switchFlow("firstMatch") }));
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    const results = await runner.handleEvent(telemetry());

    expect(fake.calls.logs.map((log) => log.summary)).toEqual(["hot"]);
    const switchStep = results[0]?.steps.find((step) => step.type === "switch");
    expect(switchStep?.details.mode).toBe("firstMatch");
    expect(switchStep?.details.ports).toEqual(["hot"]);
  });

  test("switch allMatches 走所有命中的分支", async () => {
    saveRule(makeRule({ id: "wf-switch-all", flow: switchFlow("allMatches") }));
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    await runner.handleEvent(telemetry());

    expect(fake.calls.logs.map((log) => log.summary).sort()).toEqual(["hot", "warm"]);
  });

  test("switch 无命中走 defaultPort", async () => {
    saveRule(makeRule({ id: "wf-switch-default", flow: switchFlow("firstMatch") }));
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    await runner.handleEvent(telemetry({ payload: { temperature: 10 } }));
    expect(fake.calls.logs.map((log) => log.summary)).toEqual(["cold"]);
  });

  test("join all 等齐两条入边后只执行一次", async () => {
    const flow: WorkflowFlow = {
      steps: [
        { id: "a1", type: "action", action: logAction("a1") },
        { id: "a2", type: "action", action: logAction("a2") },
        { id: "j1", type: "join", mode: "all" },
        { id: "after", type: "action", action: logAction("after") },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "a1" },
        { from: "trigger", to: "a2" },
        { from: "a1", to: "j1" },
        { from: "a2", to: "j1" },
        { from: "j1", to: "after" },
        { from: "after", to: "e1" },
      ],
    };
    saveRule(makeRule({ id: "wf-join-all", flow }));
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    const results = await runner.handleEvent(telemetry());

    expect(fake.calls.logs.map((log) => log.summary)).toEqual(["a1", "a2", "after"]);
    const joinSteps = results[0]?.steps.filter((step) => step.type === "join") ?? [];
    expect(joinSteps).toHaveLength(1);
    expect(joinSteps[0]?.details.expected).toBe(2);
  });

  test("join any 首个入边到达即继续，仍只记录一次", async () => {
    const flow: WorkflowFlow = {
      steps: [
        { id: "a1", type: "action", action: logAction("a1") },
        { id: "a2", type: "action", action: logAction("a2") },
        { id: "j1", type: "join", mode: "any" },
        { id: "after", type: "action", action: logAction("after") },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "a1" },
        { from: "trigger", to: "a2" },
        { from: "a1", to: "j1" },
        { from: "a2", to: "j1" },
        { from: "j1", to: "after" },
        { from: "after", to: "e1" },
      ],
    };
    saveRule(makeRule({ id: "wf-join-any", flow }));
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });
    const results = await runner.handleEvent(telemetry());

    expect(fake.calls.logs.map((log) => log.summary)).toEqual(["a1", "a2", "after"]);
    expect(results[0]?.steps.filter((step) => step.type === "join")).toHaveLength(1);
  });

  test("join all 缺一条入边时不继续；join any 继续", async () => {
    const partialJoinFlow = (mode: "all" | "any"): WorkflowFlow => ({
      steps: [
        {
          id: "s1",
          type: "switch",
          cases: [
            { port: "hot", conditions: [{ path: "payload.temperature", op: "gt", value: 30 }] },
            { port: "warm", conditions: [{ path: "payload.temperature", op: "gt", value: 20 }] },
          ],
        },
        { id: "a-hot", type: "action", action: logAction("hot") },
        { id: "a-warm", type: "action", action: logAction("warm") },
        { id: "j1", type: "join", mode },
        { id: "after", type: "action", action: logAction("after") },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "s1" },
        { from: "s1", to: "a-hot", sourcePort: "hot" },
        { from: "s1", to: "a-warm", sourcePort: "warm" },
        { from: "a-hot", to: "j1" },
        { from: "a-warm", to: "j1" },
        { from: "j1", to: "after" },
        { from: "after", to: "e1" },
      ],
    });

    // join all：只有 hot 分支到达，warm 永远不会来 → join 不执行 → after 不执行
    saveRule(makeRule({ id: "wf-join-all-partial", flow: partialJoinFlow("all") }));
    const allFake = createFakePorts();
    const allRunner = quietRunner({ ports: allFake.ports });
    const allResults = await allRunner.handleEvent(telemetry());
    expect(allFake.calls.logs.map((log) => log.summary)).toEqual(["hot"]);
    expect(allResults[0]?.steps.some((step) => step.type === "join")).toBe(false);

    // 同一个图改成 join any：第一条入边到达就继续 → after 执行
    fx.workflows.deleteRule("wf-join-all-partial");
    saveRule(makeRule({ id: "wf-join-any-partial", flow: partialJoinFlow("any") }));
    const anyFake = createFakePorts();
    const anyRunner = quietRunner({ ports: anyFake.ports });
    const anyResults = await anyRunner.handleEvent(telemetry());
    expect(anyFake.calls.logs.map((log) => log.summary)).toEqual(["hot", "after"]);
    expect(anyResults[0]?.steps.some((step) => step.type === "join")).toBe(true);
  });

  test("决策低置信度走 abstain 端口并记录 decision_error", async () => {
    const flow: WorkflowFlow = {
      steps: [
        {
          id: "dec",
          type: "decision",
          decision: {
            question: "Should cool down?",
            choices: { cool_down: "turn on the AC", ignore: "do nothing" },
          },
        },
        { id: "a-abstain", type: "action", action: logAction("ask human") },
        { id: "a-cool", type: "action", action: logAction("cool") },
        { id: "e1", type: "end" },
        { id: "e2", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "dec" },
        { from: "dec", to: "a-abstain", sourcePort: "insufficient_evidence" },
        { from: "dec", to: "a-cool", sourcePort: "cool_down" },
        { from: "a-abstain", to: "e1" },
        { from: "a-cool", to: "e2" },
      ],
    };
    saveRule(makeRule({ id: "wf-decision", flow }));
    const fake = createFakePorts();
    const runner = quietRunner({
      ports: fake.ports,
      decisionProvider: async () => ({ choice: "cool_down", confidence: 0.3 }),
    });
    const results = await runner.handleEvent(telemetry());

    const decision = results[0]?.steps.find((step) => step.type === "decision");
    expect(decision?.details.port).toBe("insufficient_evidence");
    expect(decision?.details.errorCode).toBe(WORKFLOW_CODES.DECISION_LOW_CONFIDENCE);
    expect(fake.calls.logs.map((log) => log.summary)).toEqual(["ask human"]);
  });

  test("决策供应商缺失也走 abstain 端口，不默认选第一个", async () => {
    const flow: WorkflowFlow = {
      steps: [
        {
          id: "dec",
          type: "decision",
          decision: { question: "q", choices: { a: "A", b: "B" } },
        },
        { id: "a-abstain", type: "action", action: logAction("abstain") },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "dec" },
        { from: "dec", to: "a-abstain", sourcePort: "insufficient_evidence" },
        { from: "a-abstain", to: "e1" },
      ],
    };
    saveRule(makeRule({ id: "wf-decision-missing", flow }));
    const runner = quietRunner({ ports: createFakePorts().ports });
    const results = await runner.handleEvent(telemetry());
    const decision = results[0]?.steps.find((step) => step.type === "decision");
    expect(decision?.details.port).toBe("insufficient_evidence");
    expect(decision?.details.errorCode).toBe(WORKFLOW_CODES.DECISION_PROVIDER_UNAVAILABLE);
  });

  test("Agent 步骤超时 → 步骤失败且运行 failed", async () => {
    const flow: WorkflowFlow = {
      steps: [
        { id: "agent1", type: "agent", agent: { instruction: "handle {{payload.temperature}}" } },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "agent1" },
        { from: "agent1", to: "e1" },
      ],
    };
    saveRule(makeRule({ id: "wf-agent-timeout", flow }));
    const hanging: WorkflowAgentRunner = (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted by timeout")));
      });
    const runner = quietRunner({
      ports: createFakePorts().ports,
      agentRunner: hanging,
      defaultAgentTimeoutMs: 20,
    });
    const results = await runner.handleEvent(telemetry());

    expect(results[0]?.status).toBe("failed");
    const step = results[0]?.steps[0];
    expect(step?.type).toBe("agent");
    expect(step?.ok).toBe(false);
    expect(step?.details.errorCode).toBe(WORKFLOW_CODES.AGENT_STEP_TIMEOUT);
  });

  test("Agent 步骤运行期仍过滤 write_file / execute_command", async () => {
    const flow: WorkflowFlow = {
      steps: [
        {
          id: "agent1",
          type: "agent",
          agent: {
            instruction: "do it",
            allowedTools: ["read_file", "write_file", "execute_command"],
          },
        },
        { id: "e1", type: "end" },
      ],
      edges: [
        { from: "trigger", to: "agent1" },
        { from: "agent1", to: "e1" },
      ],
    };
    // 绕过保存校验直接构造规则对象，验证运行期第二道防线
    const captured: string[][] = [];
    const runtime: FlowRuntime = {
      ports: createFakePorts().ports,
      agentRunner: async (request) => {
        captured.push(request.allowedTools);
        return { ok: true, summary: "done" };
      },
      workflowId: "wf-direct",
      runId: "run-direct",
      now: () => 1000,
      defaultCommandTimeoutMs: 1000,
      defaultAgentTimeoutMs: 1000,
      maxAgentTimeoutMs: 5000,
      decisionTimeoutMs: 1000,
      decisionConfidenceThreshold: 0.6,
      decisionStateMaxBytes: 32 * 1024,
      maxFlowSteps: 10,
      deadlineAt: 1000 + 60_000,
      defaultAllowedTools: [],
      defaultAllowedSkills: [],
      recordStep: () => {},
    };
    const outcome = await executeFlow(flow, telemetry(), runtime);
    expect(outcome.errorCode).toBeUndefined();
    expect(captured[0]).toEqual(["read_file"]);
  });

  test("运行期最大步数兜底（长链路不会无限执行）", async () => {
    const steps: WorkflowFlow["steps"] = [];
    const edges: WorkflowFlow["edges"] = [];
    for (let index = 0; index < 5; index += 1) {
      steps.push({ id: `a${index}`, type: "action", action: logAction(`step-${index}`) });
      edges.push(
        index === 0 ? { from: "trigger", to: "a0" } : { from: `a${index - 1}`, to: `a${index}` },
      );
    }
    const runtime: FlowRuntime = {
      ports: createFakePorts().ports,
      workflowId: "wf-long",
      runId: "run-long",
      now: () => 1000,
      defaultCommandTimeoutMs: 1000,
      defaultAgentTimeoutMs: 1000,
      maxAgentTimeoutMs: 5000,
      decisionTimeoutMs: 1000,
      decisionConfidenceThreshold: 0.6,
      decisionStateMaxBytes: 32 * 1024,
      maxFlowSteps: 3,
      deadlineAt: 1000 + 60_000,
      defaultAllowedTools: [],
      defaultAllowedSkills: [],
      recordStep: () => {},
    };
    const outcome = await executeFlow({ steps, edges }, telemetry(), runtime);
    expect(outcome.errorCode).toBe(WORKFLOW_CODES.FLOW_STEP_LIMIT);
  });
});

describe("手动触发", () => {
  test("手动触发跳过触发器匹配但保留条件", async () => {
    saveRule(
      makeRule({
        id: "wf-manual",
        conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
      }),
    );
    const fake = createFakePorts();
    const runner = quietRunner({ ports: fake.ports });

    const input: ManualWorkflowRunInput = {
      productId: "p1",
      deviceId: "d1",
      payload: { temperature: 35 },
    };
    const result = await runner.runManual("wf-manual", input);
    expect(result.status).toBe("succeeded");
    expect(fake.calls.logs[0]?.summary).toBe("temperature is 35");
  });

  test("条件不满足 → skipped(CONDITIONS_NOT_MATCHED)", async () => {
    saveRule(
      makeRule({
        id: "wf-manual-skip",
        conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
      }),
    );
    const runner = quietRunner({ ports: createFakePorts().ports });
    const result = await runner.runManual("wf-manual-skip", { payload: { temperature: 20 } });
    expect(result.status).toBe("skipped");
    expect(result.skippedReason).toBe(WORKFLOW_CODES.CONDITIONS_NOT_MATCHED);
    expect(fx.workflows.countRuns("wf-manual-skip")).toBe(0);
  });

  test("禁用规则手动触发 → skipped(WORKFLOW_DISABLED)", async () => {
    saveRule(makeRule({ id: "wf-disabled", enabled: false }));
    const runner = quietRunner({ ports: createFakePorts().ports });
    const result = await runner.runManual("wf-disabled");
    expect(result.status).toBe("skipped");
    expect(result.skippedReason).toBe(WORKFLOW_CODES.WORKFLOW_DISABLED);
  });

  test("手动运行越出规则产品作用域 → 拒绝", async () => {
    saveRule(makeRule({ id: "wf-manual-scope", productId: "p1" }));
    const runner = quietRunner({ ports: createFakePorts().ports });
    await expect(
      runner.runManual("wf-manual-scope", { productId: "p2", deviceId: "d1" }),
    ).rejects.toThrow(/outside rule product scope/);
  });

  test("不存在的规则抛出 WORKFLOW_NOT_FOUND", async () => {
    const runner = quietRunner({ ports: createFakePorts().ports });
    await expect(runner.runManual("ghost")).rejects.toThrow("workflow not found");
  });
});

describe("事件适配器", () => {
  test("device_events 行 → 归一化事件后可触发", async () => {
    saveRule(makeRule({ id: "wf-adapter" }));
    const runner = quietRunner({ ports: createFakePorts().ports });

    const eventId = fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "telemetry",
      summary: "temperature",
      detail: { values: { temperature: 32 }, ts: Date.now() },
      source: "mqtt",
      occurredAt: Date.now(),
    });
    const row = fx.service
      .listDeviceEventsInProduct("p1", "d1", 1)
      .find((item) => item.id === eventId);
    expect(row).toBeDefined();

    const results = await runner.handleDeviceEventRow(row as NonNullable<typeof row>);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("succeeded");
  });
});
