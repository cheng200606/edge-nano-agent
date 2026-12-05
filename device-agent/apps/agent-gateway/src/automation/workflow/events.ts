/**
 * 运行器看到的事件模型与触发匹配（指南 8.2 / 8.7.2）。
 *
 * MQTT 入口落的是 `device_events` 行；运行器只认识这一层归一化事件。
 * 适配器把三类来源统一成同一形状：
 *   - `device_events` 行（遥测 / 设备事件 / 命令回执 / 状态）
 *   - 设备在线状态迁移（device_online / device_offline）
 *   - 手动运行（source=manual）
 */
import { createHash } from "node:crypto";

import type { DeviceEventRow } from "@device-agent/persistence/device-service";

import type { WorkflowEventType, WorkflowTrigger, WorkflowTriggerKind } from "./schema";
import { WORKFLOW_EVENT_TYPES, WORKFLOW_TRIGGER_KINDS } from "./schema";

export interface WorkflowEvent {
  /** 幂等键的来源；没有 eventId 时只靠最小触发间隔防抖 */
  eventId?: string;
  kind: WorkflowTriggerKind;
  productId: string;
  deviceId: string;
  eventName?: string;
  eventType?: WorkflowEventType;
  payload?: unknown;
  reportedState?: unknown;
  metadata?: unknown;
  occurredAt?: number;
  /** mqtt / api / workflow / manual / dispatcher */
  source?: string;
  /** source=workflow 时记录是哪个规则产生的，用于防自激 */
  sourceWorkflowId?: string;
  commandId?: string;
  commandOk?: boolean;
  summary?: string;
}

export function isWorkflowTriggerKind(value: unknown): value is WorkflowTriggerKind {
  return typeof value === "string" && (WORKFLOW_TRIGGER_KINDS as readonly string[]).includes(value);
}

export function isWorkflowEventType(value: unknown): value is WorkflowEventType {
  return typeof value === "string" && (WORKFLOW_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * 触发器匹配（逐字段 AND）。
 * `eventName` / `eventType` 只对 device_event 生效：schema 已禁止写在其它触发器上，
 * 运行器这里再按 kind 收口一次，保证历史脏数据也不会误匹配。
 */
export function triggerMatches(event: WorkflowEvent, trigger: WorkflowTrigger): boolean {
  if (event.kind !== trigger.kind) return false;
  if (trigger.productId !== undefined && event.productId !== trigger.productId) return false;
  if (trigger.deviceId !== undefined && event.deviceId !== trigger.deviceId) return false;
  if (trigger.kind === "device_event") {
    if (trigger.eventName !== undefined && event.eventName !== trigger.eventName) return false;
    if (trigger.eventType !== undefined && event.eventType !== trigger.eventType) return false;
  }
  return true;
}

/** 去重键：sha256(ruleId|eventId)。按规则隔离，同一事件可被不同规则各执行一次。 */
export function workflowDedupeKey(ruleId: string, eventId: string): string {
  return createHash("sha256").update(`${ruleId}|${eventId}`, "utf8").digest("hex");
}

/** 模板渲染 / 条件求值的根对象：事件快照的浅拷贝。 */
export function eventScope(event: WorkflowEvent): Record<string, unknown> {
  return {
    eventId: event.eventId,
    kind: event.kind,
    productId: event.productId,
    deviceId: event.deviceId,
    eventName: event.eventName,
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    payload: event.payload,
    reportedState: event.reportedState,
    metadata: event.metadata,
    source: event.source,
    workflowId: event.sourceWorkflowId,
    commandId: event.commandId,
    commandOk: event.commandOk,
    summary: event.summary,
  };
}

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * `device_events` 行 → 归一化事件。
 * 返回 null 表示这个事件类型不参与工作流触发（例如 command_sent / audit）。
 */
export function workflowEventFromDeviceEvent(row: DeviceEventRow): WorkflowEvent | null {
  const detail = recordValue(row.detail);
  const base: WorkflowEvent = {
    eventId: `event-${row.id}`,
    kind: "telemetry",
    productId: row.productId,
    deviceId: row.deviceId,
    occurredAt: row.occurredAt,
    source: row.source || "mqtt",
    ...(row.source === "workflow" && optionalString(detail.workflowId)
      ? { sourceWorkflowId: optionalString(detail.workflowId) }
      : {}),
  };

  switch (row.type) {
    case "telemetry": {
      const values = recordValue(detail.values);
      const reported = recordValue(detail.reportedState);
      return {
        ...base,
        kind: "telemetry",
        payload: values,
        // ingress 只落 values；遥测值本身就是设备上报的影子状态
        reportedState: Object.keys(reported).length > 0 ? reported : values,
        metadata: recordValue(detail.metadata),
        summary: row.summary,
      };
    }
    case "device_event":
      return {
        ...base,
        kind: "device_event",
        eventName: row.summary,
        eventType: isWorkflowEventType(detail.eventType) ? detail.eventType : undefined,
        payload: recordValue(detail.payload),
        metadata: recordValue(detail.metadata),
        summary: row.summary,
      };
    case "command_response": {
      const status = detail.status;
      return {
        ...base,
        kind: "command_result",
        commandId: optionalString(detail.commandId),
        commandOk: status === "completed",
        payload: recordValue(detail.response),
        summary: row.summary,
      };
    }
    case "status": {
      const status = detail.status;
      if (status !== "online" && status !== "offline") return null;
      return {
        ...base,
        kind: status === "online" ? "device_online" : "device_offline",
        summary: row.summary,
      };
    }
    default:
      return null;
  }
}

/** 设备状态迁移 → device_online / device_offline 事件。 */
export function workflowEventFromStatusChange(input: {
  productId: string;
  deviceId: string;
  previous: string;
  next: string;
  occurredAt?: number;
}): WorkflowEvent | null {
  if (input.previous === input.next) return null;
  let kind: WorkflowTriggerKind | null = null;
  if (input.next === "online") kind = "device_online";
  if (input.next === "offline" || input.next === "error") kind = "device_offline";
  if (!kind) return null;
  return {
    kind,
    productId: input.productId,
    deviceId: input.deviceId,
    occurredAt: input.occurredAt,
    source: "status",
    eventId: `status-${input.productId}-${input.deviceId}-${kind}-${input.occurredAt ?? Date.now()}`,
    summary: `device status changed from ${input.previous} to ${input.next}`,
  };
}

/** 命令回执 → command_result 事件。 */
export function workflowEventFromCommandResult(input: {
  productId: string;
  deviceId: string;
  commandId: string;
  ok: boolean;
  command?: string;
  occurredAt?: number;
}): WorkflowEvent {
  const occurredAt = input.occurredAt ?? Date.now();
  return {
    kind: "command_result",
    productId: input.productId,
    deviceId: input.deviceId,
    commandId: input.commandId,
    commandOk: input.ok,
    occurredAt,
    source: "mqtt",
    eventId: `command-${input.commandId}`,
    summary: input.command,
  };
}
