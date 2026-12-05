/**
 * 工作流测试夹具（仅测试使用）。
 *
 * 与 http-api/test-support.ts 同样的原则：起真临时库跑真迁移，
 * 不 mock WorkflowService —— 去重唯一索引、FK 级联、JSON 列这些地方
 * 只有真的 SQLite 才能暴露问题。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import { WorkflowService } from "@device-agent/persistence/workflow-service";

import { configureLogging, createLogger } from "../../utils/logger";
import type { WorkflowActionPorts, WorkflowCommandRequest, WorkflowLogEventInput } from "./actions";
import { WorkflowRunner, type WorkflowRunnerOptions } from "./runner";

export const WORKFLOW_MIGRATIONS_FOLDER = join(import.meta.dir, "../../../../../drizzle");

export interface WorkflowFixture {
  dir: string;
  handle: DatabaseHandle;
  service: DeviceService;
  workflows: WorkflowService;
  createRunner(
    options?: Omit<Partial<WorkflowRunnerOptions>, "workflows" | "logger">,
  ): WorkflowRunner;
  dispose(): void;
}

export function createWorkflowFixture(): WorkflowFixture {
  configureLogging({ level: "error", console: false, file: false });
  const dir = mkdtempSync(join(tmpdir(), "da-wf-"));
  const handle = openDatabase({ path: join(dir, "test.sqlite") });
  ensureSchema(handle, WORKFLOW_MIGRATIONS_FOLDER);
  const service = new DeviceService(handle);
  const workflows = new WorkflowService(handle);

  let disposed = false;
  return {
    dir,
    handle,
    service,
    workflows,
    createRunner(options = {}) {
      return new WorkflowRunner({
        workflows,
        logger: createLogger("TestWorkflow"),
        ...options,
      });
    },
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

export interface FakePortCalls {
  commands: WorkflowCommandRequest[];
  logs: WorkflowLogEventInput[];
  publishes: Array<{ topic: string; payload: unknown; qos: 0 | 1 | 2; retain: boolean }>;
  webhooks: Array<{ endpointId: string; body: unknown }>;
  messages: Array<{ channel: string; target: string; message: string }>;
  states: Array<{ productId: string; deviceId: string; state: Record<string, unknown> }>;
  jobs: Array<{
    productId: string;
    deviceId: string;
    jobId: string;
    input: Record<string, unknown>;
  }>;
}

export interface FakePorts {
  ports: WorkflowActionPorts;
  calls: FakePortCalls;
}

/** 默认全部成功的假端口；要测失败分支就覆盖对应端口。 */
export function createFakePorts(overrides: WorkflowActionPorts = {}): FakePorts {
  const calls: FakePortCalls = {
    commands: [],
    logs: [],
    publishes: [],
    webhooks: [],
    messages: [],
    states: [],
    jobs: [],
  };
  const ports: WorkflowActionPorts = {
    async sendCommand(input) {
      calls.commands.push(input);
      return { commandId: `cmd-${calls.commands.length}`, status: "completed" };
    },
    publishMqtt(input) {
      calls.publishes.push(input);
      return true;
    },
    async postWebhook(input) {
      calls.webhooks.push(input);
      return { ok: true, status: 200 };
    },
    async sendImMessage(input) {
      calls.messages.push(input);
      return { ok: true };
    },
    logEvent(input) {
      calls.logs.push(input);
    },
    updateDeviceState(input) {
      calls.states.push(input);
    },
    async runDeviceJob(input) {
      calls.jobs.push(input);
      return { ok: true, jobId: input.jobId, status: "completed" };
    },
    ...overrides,
  };
  return { ports, calls };
}

/** 构造一份合法规则（深拷贝，测试可安全改写）。 */
export function makeRule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: "wf-test",
    name: "Test workflow",
    enabled: true,
    trigger: { kind: "telemetry" },
    conditions: [],
  };
  // actions 与 flow 二选一：显式给了 flow 时不再塞默认动作
  if (overrides.flow === undefined && overrides.actions === undefined) {
    base.actions = [
      {
        type: "log_event",
        eventType: "info",
        message: "temperature is {{payload.temperature}}",
      },
    ];
  }
  return { ...base, ...overrides };
}

/** 遥测事件工厂。 */
export function makeTelemetryEvent(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    eventId: "evt-1",
    kind: "telemetry",
    productId: "p1",
    deviceId: "d1",
    occurredAt: 1_700_000_000_000,
    source: "mqtt",
    payload: { temperature: 31 },
    reportedState: { mode: "cool" },
    metadata: { floor: 3 },
    ...overrides,
  };
}
