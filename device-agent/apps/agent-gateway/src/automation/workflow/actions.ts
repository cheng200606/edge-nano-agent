/**
 * 7 种动作的执行器（指南 8.4）。
 *
 * 设计要点：
 *   - 动作只依赖 `WorkflowActionPorts`（端口），不直接 import MQTT / webhook / IM。
 *     单测注入假端口即可覆盖 7 种动作；生产装配见 `createDefaultWorkflowPorts`。
 *   - 端口没配置时**明确失败**（ACTION_PORT_UNAVAILABLE），绝不假装成功。
 *   - 所有模板字段在发送前渲染，缺失字段回退空串（见 templates.ts）。
 *   - 每个动作返回可审计 details：输入（渲染后）、输出、错误 code。
 */
import type { DeviceService } from "@device-agent/persistence/device-service";
import type { WorkflowEvent } from "./events";
import { WORKFLOW_CODES, type WorkflowAction, type WorkflowActionType } from "./schema";
import { renderDeep } from "./templates";

export interface WorkflowCommandRequest {
  productId: string;
  deviceId: string;
  command: string;
  input: Record<string, unknown>;
  timeoutMs: number;
  requestedBy: string;
}

export type WorkflowCommandStatus = "completed" | "failed" | "timeout" | "pending";

export interface WorkflowCommandResult {
  commandId: string;
  status: WorkflowCommandStatus;
  error?: string;
}

export interface WorkflowLogEventInput {
  productId: string;
  deviceId: string;
  type: string;
  summary: string;
  detail: Record<string, unknown>;
  source: "workflow";
  occurredAt: number;
}

/**
 * 动作端口：生产环境由 `createDefaultWorkflowPorts` 补齐；
 * 缺哪个端口，对应动作就返回 ACTION_PORT_UNAVAILABLE。
 */
export interface WorkflowActionPorts {
  sendCommand?(input: WorkflowCommandRequest): Promise<WorkflowCommandResult>;
  publishMqtt?(input: {
    topic: string;
    payload: unknown;
    qos: 0 | 1 | 2;
    retain: boolean;
  }): boolean;
  postWebhook?(input: {
    endpointId: string;
    body: unknown;
  }): Promise<{ ok: boolean; status?: number; error?: string }>;
  sendImMessage?(input: {
    channel: string;
    target: string;
    message: string;
  }): Promise<{ ok: boolean; error?: string }>;
  logEvent?(input: WorkflowLogEventInput): void;
  updateDeviceState?(input: {
    productId: string;
    deviceId: string;
    state: Record<string, unknown>;
  }): void;
  runDeviceJob?(input: {
    productId: string;
    deviceId: string;
    jobId: string;
    input: Record<string, unknown>;
  }): Promise<{ ok: boolean; jobId?: string; status?: string; error?: string }>;
}

export interface WorkflowActionContext {
  event: WorkflowEvent;
  /** 模板根对象（eventScope(event)） */
  scope: Record<string, unknown>;
  ports: WorkflowActionPorts;
  workflowId: string;
  runId: string;
  now: () => number;
  defaultCommandTimeoutMs: number;
}

export interface WorkflowActionResult {
  ok: boolean;
  actionType: WorkflowActionType;
  durationMs: number;
  details: Record<string, unknown>;
}

class ActionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ActionError";
    this.code = code;
  }
}

/** 统一动作执行入口：吞掉异常并转成可审计的失败结果。 */
export async function executeWorkflowAction(
  action: WorkflowAction,
  ctx: WorkflowActionContext,
): Promise<WorkflowActionResult> {
  const started = ctx.now();
  // 模板里 {{workflowId}} / {{runId}} 指向当前规则本身（事件来源的 workflowId 另存于 eventScope）
  const scoped: WorkflowActionContext = {
    ...ctx,
    scope: { ...ctx.scope, workflowId: ctx.workflowId, runId: ctx.runId },
  };
  try {
    const outcome = await runAction(action, scoped);
    return {
      ok: outcome.ok,
      actionType: action.type,
      durationMs: Math.max(0, ctx.now() - started),
      details: outcome.details,
    };
  } catch (error) {
    const code = error instanceof ActionError ? error.code : WORKFLOW_CODES.ACTION_FAILED;
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      actionType: action.type,
      durationMs: Math.max(0, ctx.now() - started),
      details: { errorCode: code, error: message },
    };
  }
}

async function runAction(
  action: WorkflowAction,
  ctx: WorkflowActionContext,
): Promise<{ ok: boolean; details: Record<string, unknown> }> {
  switch (action.type) {
    case "use_command":
      return runUseCommand(action, ctx);
    case "mqtt_publish":
      return runMqttPublish(action, ctx);
    case "webhook":
      return runWebhook(action, ctx);
    case "send_im_message":
      return runSendImMessage(action, ctx);
    case "log_event":
      return runLogEvent(action, ctx);
    case "update_device_state":
      return runUpdateDeviceState(action, ctx);
    case "use_device_job":
      return runUseDeviceJob(action, ctx);
  }
}

function requirePort<T>(port: T | undefined, name: string): T {
  if (port === undefined) {
    throw new ActionError(
      WORKFLOW_CODES.ACTION_PORT_UNAVAILABLE,
      `action port "${name}" is not configured in this runtime`,
    );
  }
  return port;
}

function resolveDeviceTarget(
  ctx: WorkflowActionContext,
  productId: string | undefined,
  deviceId: string | undefined,
): { productId: string; deviceId: string } {
  if (productId !== undefined && ctx.event.productId && productId !== ctx.event.productId) {
    throw new ActionError(
      WORKFLOW_CODES.PRODUCT_SCOPE_VIOLATION,
      `action product "${productId}" does not match trigger product "${ctx.event.productId}"`,
    );
  }
  const resolvedProduct = productId ?? ctx.event.productId;
  const resolvedDevice = deviceId ?? ctx.event.deviceId;
  if (!resolvedProduct || !resolvedDevice) {
    throw new ActionError(
      WORKFLOW_CODES.ACTION_TARGET_MISSING,
      "action target is missing: provide deviceId or trigger the rule from a device event",
    );
  }
  return { productId: resolvedProduct, deviceId: resolvedDevice };
}

async function runUseCommand(
  action: Extract<WorkflowAction, { type: "use_command" }>,
  ctx: WorkflowActionContext,
): Promise<{ ok: boolean; details: Record<string, unknown> }> {
  const target = resolveDeviceTarget(ctx, action.productId, action.deviceId);
  const input = action.input ? asRecord(renderDeep(action.input, ctx.scope)) : {};
  const port = requirePort(ctx.ports.sendCommand, "sendCommand");
  const timeoutMs = action.timeoutMs ?? ctx.defaultCommandTimeoutMs;
  const result = await port({
    ...target,
    command: action.id,
    input,
    timeoutMs,
    requestedBy: `workflow:${ctx.workflowId}/${ctx.runId}`,
  });
  return {
    ok: result.status === "completed",
    details: {
      commandId: result.commandId,
      command: action.id,
      status: result.status,
      input,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

function runMqttPublish(
  action: Extract<WorkflowAction, { type: "mqtt_publish" }>,
  ctx: WorkflowActionContext,
): { ok: boolean; details: Record<string, unknown> } {
  const port = requirePort(ctx.ports.publishMqtt, "publishMqtt");
  const topic = renderString(action.topic, ctx.scope);
  if (topic.includes("+") || topic.includes("#")) {
    throw new ActionError(
      WORKFLOW_CODES.ACTION_FAILED,
      `rendered topic "${topic}" contains MQTT wildcards and cannot be published to`,
    );
  }
  const payload = action.payload === undefined ? {} : renderDeep(action.payload, ctx.scope);
  const qos = action.qos ?? 0;
  const retain = action.retain ?? false;
  const published = port({ topic, payload, qos, retain });
  return {
    ok: published,
    details: {
      topic,
      payload,
      qos,
      retain,
      published,
      ...(published
        ? {}
        : { errorCode: WORKFLOW_CODES.ACTION_FAILED, error: "MQTT link is not connected" }),
    },
  };
}

async function runWebhook(
  action: Extract<WorkflowAction, { type: "webhook" }>,
  ctx: WorkflowActionContext,
): Promise<{ ok: boolean; details: Record<string, unknown> }> {
  const port = requirePort(ctx.ports.postWebhook, "postWebhook");
  const body = action.body === undefined ? {} : renderDeep(action.body, ctx.scope);
  const result = await port({ endpointId: action.endpointId, body });
  return {
    ok: result.ok,
    details: {
      endpointId: action.endpointId,
      body,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

async function runSendImMessage(
  action: Extract<WorkflowAction, { type: "send_im_message" }>,
  ctx: WorkflowActionContext,
): Promise<{ ok: boolean; details: Record<string, unknown> }> {
  const port = requirePort(ctx.ports.sendImMessage, "sendImMessage");
  const channel = renderString(action.channel, ctx.scope);
  const target = renderString(action.target, ctx.scope);
  const message = renderString(action.message, ctx.scope);
  const result = await port({ channel, target, message });
  return {
    ok: result.ok,
    details: {
      channel,
      target,
      message,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

function runLogEvent(
  action: Extract<WorkflowAction, { type: "log_event" }>,
  ctx: WorkflowActionContext,
): { ok: boolean; details: Record<string, unknown> } {
  const port = requirePort(ctx.ports.logEvent, "logEvent");
  const message = renderString(action.message, ctx.scope);
  const target = resolveDeviceTarget(ctx, undefined, undefined);
  port({
    ...target,
    type: "device_event",
    summary: message,
    detail: {
      eventType: action.eventType,
      message,
      workflowId: ctx.workflowId,
      runId: ctx.runId,
    },
    source: "workflow",
    occurredAt: ctx.now(),
  });
  return {
    ok: true,
    details: { eventType: action.eventType, message, ...target },
  };
}

function runUpdateDeviceState(
  action: Extract<WorkflowAction, { type: "update_device_state" }>,
  ctx: WorkflowActionContext,
): { ok: boolean; details: Record<string, unknown> } {
  const port = requirePort(ctx.ports.updateDeviceState, "updateDeviceState");
  const target = resolveDeviceTarget(ctx, undefined, action.deviceId);
  const state = asRecord(renderDeep(action.state, ctx.scope));
  port({ ...target, state });
  return { ok: true, details: { ...target, state } };
}

async function runUseDeviceJob(
  action: Extract<WorkflowAction, { type: "use_device_job" }>,
  ctx: WorkflowActionContext,
): Promise<{ ok: boolean; details: Record<string, unknown> }> {
  const port = requirePort(ctx.ports.runDeviceJob, "runDeviceJob");
  const target = resolveDeviceTarget(ctx, undefined, action.deviceId);
  const input = action.input ? asRecord(renderDeep(action.input, ctx.scope)) : {};
  const result = await port({ ...target, jobId: action.jobId, input });
  return {
    ok: result.ok,
    details: {
      jobId: result.jobId ?? action.jobId,
      ...(result.status !== undefined ? { status: result.status } : {}),
      input,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}

function renderString(template: string, scope: Record<string, unknown>): string {
  // 单独 import 会绕开 renderDeep 的“只处理值”语义；这里复用同一实现
  const rendered = renderDeep(template, scope);
  return typeof rendered === "string" ? rendered : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------- 生产端口

export interface WorkflowCommandSender {
  send(input: {
    productId: string;
    deviceId: string;
    command: string;
    input?: unknown;
    requestedBy?: string;
    timeoutMs?: number;
  }): { commandId: string; published: boolean; deadlineAt: number };
}

export interface DefaultWorkflowPortsDeps {
  service: DeviceService;
  dispatcher?: WorkflowCommandSender;
  pollIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 50;

/**
 * 默认端口：use_command 走命令台账闭环（轮询到 completed/failed/timeout），
 * log_event / update_device_state 落本地事件（source=workflow，供防自激使用）。
 * mqtt_publish / webhook / send_im_message / use_device_job 没有对应服务时保持缺省，
 * 由动作执行器明确报 ACTION_PORT_UNAVAILABLE。
 */
export function createDefaultWorkflowPorts(deps: DefaultWorkflowPortsDeps): WorkflowActionPorts {
  const now = deps.now ?? (() => Date.now());
  const pollIntervalMs = Math.max(10, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const ports: WorkflowActionPorts = {
    logEvent(input) {
      deps.service.logEvent({
        productId: input.productId,
        deviceId: input.deviceId,
        type: input.type,
        summary: input.summary,
        detail: input.detail,
        source: input.source,
        occurredAt: input.occurredAt,
      });
    },
    updateDeviceState(input) {
      deps.service.updateDesiredState(input.productId, input.deviceId, input.state);
      deps.service.logEvent({
        productId: input.productId,
        deviceId: input.deviceId,
        type: "state_update",
        summary: "desired state updated by workflow",
        detail: { state: input.state },
        source: "workflow",
        occurredAt: now(),
      });
    },
  };

  if (deps.dispatcher) {
    const dispatcher = deps.dispatcher;
    ports.sendCommand = async (input) => {
      const sent = dispatcher.send({
        productId: input.productId,
        deviceId: input.deviceId,
        command: input.command,
        input: input.input,
        requestedBy: input.requestedBy,
        timeoutMs: input.timeoutMs,
      });
      if (!sent.published) {
        return {
          commandId: sent.commandId,
          status: "failed",
          error: "command could not be delivered because the MQTT link is not connected",
        };
      }
      let row = deps.service.getCommand(sent.commandId);
      while (row?.status === "pending") {
        const remaining = sent.deadlineAt - now();
        if (remaining <= 0) {
          deps.service.expireCommands(now());
          row = deps.service.getCommand(sent.commandId);
          break;
        }
        await sleep(Math.min(pollIntervalMs, remaining));
        row = deps.service.getCommand(sent.commandId);
      }
      if (!row) {
        return {
          commandId: sent.commandId,
          status: "failed",
          error: "command request disappeared from the ledger",
        };
      }
      if (row.status === "completed") {
        return { commandId: row.id, status: "completed" };
      }
      if (row.status === "failed") {
        return {
          commandId: row.id,
          status: "failed",
          error: row.errorMessage?.trim() || `command "${input.command}" failed on the device`,
        };
      }
      return {
        commandId: row.id,
        status: "timeout",
        error: `no response from device "${input.deviceId}" within ${input.timeoutMs}ms`,
      };
    };
  }

  return ports;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
