/**
 * 设备组工具（use_command 除外，单独在 use-command.ts）：
 *   inspect_device / query_metric_page / query_event_page / aggregate_device_history
 *   update_device_state / log_event / query_service_logs
 *
 * 对应真实源码：apps/agent-gateway/src/tools/device-tools.ts
 *
 * 两条实现纪律：
 *   - 所有设备工具先过 requireDeviceTarget：产品作用域 → 设备归属 → 当前设备作用域。
 *   - 查询工具的 limit / 时间窗都必须有界，否则模型一次拉全表会把上下文打爆。
 */
import { DEVICE_EVENT_TYPES, deviceEvents } from "@device-agent/persistence/db/schema-core";
import type { DeviceSpec } from "@device-agent/shared/device-spec";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { and, desc, eq, gte, inArray, lt, lte } from "drizzle-orm";
import {
  type AgentToolsDeps,
  asRecord,
  assertNotAborted,
  compactJson,
  defineTool,
  deviceIdParameter,
  isRecord,
  jsonResult,
  listRecentCommands,
  loadDeviceSpec,
  nowMs,
  productIdProperties,
  readBoundedInt,
  requireDeviceTarget,
  requireProductId,
} from "./tool-provider";
import { createUseCommandTool } from "./use-command";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const AGGREGATE_SAMPLE_LIMIT = 5_000;

const SERVICE_LOG_TYPES = [
  "command_sent",
  "command_response",
  "command_timeout",
  "command_failed",
  "validation_error",
] as const;

function pageLimit(value: unknown): number {
  return readBoundedInt(value, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, "limit");
}

function cursor(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("beforeId must be a positive integer (the last id of the previous page).");
  }
  return value;
}

function createInspectDeviceTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "inspect_device",
    label: "Inspect device",
    description:
      "Read one device's current status, reported and desired state, recent events and recent command ledger rows. Read-only and safe to run in parallel. Use before acting on a device; do not use it to change anything.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        limit: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: 50,
            description: "How many recent events and commands to include. Default: 20.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      const limit = readBoundedInt(params.limit, 20, 1, 50, "limit");
      const events = deps.service.listDeviceEventsInProduct(
        target.productId,
        target.device.id,
        limit,
      );
      const commands = listRecentCommands(deps, target.productId, target.device.id, limit);

      return jsonResult({
        device: {
          deviceId: target.device.id,
          productId: target.device.productId,
          name: target.device.name,
          status: target.device.status,
          lastSeenAt: target.device.lastSeenAt,
          reportedState: compactJson(target.device.reportedState, 1024),
          desiredState: compactJson(target.device.desiredState, 1024),
          metadata: compactJson(target.device.metadata, 512),
        },
        recentEvents: events.map((event) => ({
          id: event.id,
          type: event.type,
          summary: event.summary,
          occurredAt: event.occurredAt,
          source: event.source,
          detail: compactJson(event.detail, 512),
        })),
        recentCommands: commands.map((command) => ({
          requestId: command.id,
          command: command.command,
          status: command.status,
          input: compactJson(command.input, 512),
          sentAt: command.sentAt,
          deadlineAt: command.deadlineAt,
          completedAt: command.completedAt,
          errorCode: command.errorCode,
          errorMessage: command.errorMessage,
        })),
      });
    },
  });
}

function createQueryMetricPageTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "query_metric_page",
    label: "Query metric page",
    description:
      "Page through recent telemetry samples of one device using an id cursor. Returns at most 100 rows per page plus nextBeforeId. Read-only; use aggregate_device_history when you need averages or maxima instead of raw samples.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: 100, description: "Default: 20." }),
        ),
        beforeId: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "Id cursor: return rows older than this event id.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      const limit = pageLimit(params.limit);
      const beforeId = cursor(params.beforeId);

      const conditions = [
        eq(deviceEvents.productId, target.productId),
        eq(deviceEvents.deviceId, target.device.id),
        eq(deviceEvents.type, "telemetry"),
      ];
      if (beforeId !== undefined) conditions.push(lt(deviceEvents.id, beforeId));

      const rows = deps.database.db
        .select()
        .from(deviceEvents)
        .where(and(...conditions))
        .orderBy(desc(deviceEvents.id))
        .limit(limit)
        .all();

      const items = rows.map((row) => ({
        id: row.id,
        occurredAt: row.occurredAt,
        values: asRecord(asRecord(row.detail).values),
        source: row.source,
      }));
      return jsonResult({
        deviceId: target.device.id,
        count: items.length,
        nextBeforeId: items.length > 0 ? Math.min(...items.map((item) => item.id)) : undefined,
        items,
      });
    },
  });
}

function createQueryEventPageTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "query_event_page",
    label: "Query event page",
    description:
      "Page through device events (or another event type) using an id cursor. Read-only. Defaults to type=device_event; use query_metric_page for telemetry samples.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        type: eventTypeParameter(),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: 100, description: "Default: 20." }),
        ),
        beforeId: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "Id cursor: return rows older than this event id.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      const limit = pageLimit(params.limit);
      const beforeId = cursor(params.beforeId);
      const type = params.type ?? "device_event";

      const conditions = [
        eq(deviceEvents.productId, target.productId),
        eq(deviceEvents.deviceId, target.device.id),
        eq(deviceEvents.type, type),
      ];
      if (beforeId !== undefined) conditions.push(lt(deviceEvents.id, beforeId));

      const rows = deps.database.db
        .select()
        .from(deviceEvents)
        .where(and(...conditions))
        .orderBy(desc(deviceEvents.id))
        .limit(limit)
        .all();

      const items = rows.map((row) => ({
        id: row.id,
        type: row.type,
        summary: row.summary,
        occurredAt: row.occurredAt,
        source: row.source,
        detail: compactJson(row.detail, 1024),
      }));
      return jsonResult({
        deviceId: target.device.id,
        count: items.length,
        nextBeforeId: items.length > 0 ? Math.min(...items.map((item) => item.id)) : undefined,
        items,
      });
    },
  });
}

interface MetricBucket {
  count: number;
  sum: number;
  min: number | null;
  max: number | null;
  last: number | null;
  lastAt: number | null;
}

interface MetricAggregate {
  count: number;
  avg: number | null;
  min: number | null;
  max: number | null;
  last: number | null;
  lastAt: number | null;
}

function createAggregateHistoryTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "aggregate_device_history",
    label: "Aggregate device history",
    description:
      "Aggregate numeric telemetry over a bounded time window: count, average, minimum, maximum and latest value per metric. Read-only. Window defaults to 24h and is capped at 7 days; use query_metric_page to inspect raw samples.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        windowMs: Type.Optional(
          Type.Number({
            minimum: 60_000,
            maximum: 7 * 24 * 60 * 60 * 1000,
            description: "Lookback window in milliseconds. Default: 86400000 (24h).",
          }),
        ),
        untilMs: Type.Optional(
          Type.Number({ minimum: 1, description: "Window end timestamp in ms. Default: now." }),
        ),
        metrics: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            maxItems: 20,
            description:
              "Only aggregate these metric names. Omit to aggregate every numeric field.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      const windowMs = readBoundedInt(
        params.windowMs,
        24 * 60 * 60 * 1000,
        60_000,
        7 * 24 * 60 * 60 * 1000,
        "windowMs",
      );
      const untilMs = params.untilMs === undefined ? nowMs(deps) : params.untilMs;
      if (!Number.isInteger(untilMs) || untilMs <= 0) {
        throw new Error("untilMs must be a positive integer timestamp in milliseconds.");
      }
      const fromMs = untilMs - windowMs;

      const requested = Array.isArray(params.metrics)
        ? params.metrics.filter(
            (name): name is string => typeof name === "string" && name.length > 0,
          )
        : undefined;

      const rows = deps.database.db
        .select()
        .from(deviceEvents)
        .where(
          and(
            eq(deviceEvents.productId, target.productId),
            eq(deviceEvents.deviceId, target.device.id),
            eq(deviceEvents.type, "telemetry"),
            gte(deviceEvents.occurredAt, fromMs),
            lte(deviceEvents.occurredAt, untilMs),
          ),
        )
        .orderBy(desc(deviceEvents.occurredAt), desc(deviceEvents.id))
        .limit(AGGREGATE_SAMPLE_LIMIT)
        .all();

      const buckets = new Map<string, MetricBucket>();
      if (requested) {
        for (const name of requested) {
          buckets.set(name, { count: 0, sum: 0, min: null, max: null, last: null, lastAt: null });
        }
      }

      for (const row of rows) {
        const values = asRecord(asRecord(row.detail).values);
        for (const [name, raw] of Object.entries(values)) {
          if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
          if (requested && !requested.includes(name)) continue;
          const bucket = buckets.get(name) ?? {
            count: 0,
            sum: 0,
            min: null,
            max: null,
            last: null,
            lastAt: null,
          };
          // rows 按 occurredAt 倒序，第一条就是最新值
          if (bucket.last === null) {
            bucket.last = raw;
            bucket.lastAt = row.occurredAt;
          }
          bucket.min = bucket.min === null ? raw : Math.min(bucket.min, raw);
          bucket.max = bucket.max === null ? raw : Math.max(bucket.max, raw);
          bucket.sum += raw;
          bucket.count += 1;
          buckets.set(name, bucket);
        }
      }

      const metrics: Record<string, MetricAggregate> = {};
      for (const [name, bucket] of buckets) {
        metrics[name] = {
          count: bucket.count,
          avg: bucket.count > 0 ? Math.round((bucket.sum / bucket.count) * 100) / 100 : null,
          min: bucket.min,
          max: bucket.max,
          last: bucket.last,
          lastAt: bucket.lastAt,
        };
      }

      return jsonResult({
        deviceId: target.device.id,
        from: fromMs,
        to: untilMs,
        sampleCount: rows.length,
        truncated: rows.length >= AGGREGATE_SAMPLE_LIMIT,
        metrics,
      });
    },
  });
}

function createUpdateDeviceStateTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "update_device_state",
    label: "Update desired device state",
    description:
      "Write the device's desired state in the local shadow. This does not send a command or change the physical device. Use only when the user asks to record a target state.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        state: Type.Record(Type.String(), Type.Unknown(), {
          description:
            "Desired state patch; keys must be properties declared by the product DeviceSpec.",
        }),
        merge: Type.Optional(
          Type.Boolean({ description: "Merge into existing desired state. Default: true." }),
        ),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      if (!isRecord(params.state)) throw new Error("state must be an object.");
      const keys = Object.keys(params.state);
      if (keys.length === 0) throw new Error("state must contain at least one property.");

      const spec = loadDeviceSpec(
        target.productId,
        requireProductRow(deps, target.productId).deviceSpec,
      );
      const declared = Object.keys(spec.properties ?? {});
      const unknown = keys.filter((key) => !declared.includes(key));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown device property/properties for product "${target.productId}": ${unknown.join(", ")}.`,
        );
      }

      const previous = asRecord(target.device.desiredState);
      const merge = params.merge !== false;
      const desiredState = merge ? { ...previous, ...params.state } : { ...params.state };

      deps.service.updateDesiredState(target.productId, target.device.id, desiredState);
      deps.service.logEvent({
        productId: target.productId,
        deviceId: target.device.id,
        type: "state_update",
        summary: keys.join(","),
        detail: { desiredState },
        source: "agent",
      });

      return jsonResult({
        deviceId: target.device.id,
        merge,
        previousState: previous,
        desiredState,
      });
    },
  });
}

function createLogEventTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "log_event",
    label: "Log local device event",
    description:
      "Append a locally authored info/alert/error event to the device event stream. Only works for devices already registered in this product. This does not reach the physical device.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deviceIdParameter(deps),
        eventType: Type.Union(
          [Type.Literal("info"), Type.Literal("alert"), Type.Literal("error")],
          {
            description: "Severity of the local event.",
          },
        ),
        summary: Type.String({ minLength: 1, maxLength: 500, description: "One-line summary." }),
        detail: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description: "Optional structured detail (kept small; large payloads are truncated).",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const target = requireDeviceTarget(deps, params);
      const eventId = deps.service.logEvent({
        productId: target.productId,
        deviceId: target.device.id,
        type: "device_event",
        summary: params.summary,
        detail: {
          eventType: params.eventType,
          payload: params.detail ?? {},
        },
        source: "agent",
      });
      return jsonResult({
        eventId,
        deviceId: target.device.id,
        eventType: params.eventType,
      });
    },
  });
}

function createQueryServiceLogsTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "query_service_logs",
    label: "Query service delivery logs",
    description:
      "Read recent command-delivery and validation log rows for one device or the current product. Read-only; useful to diagnose why a command did not reach a device.",
    parameters: Type.Object(
      {
        ...productIdProperties(deps),
        deviceId: deps.scope.deviceId
          ? Type.Optional(Type.Literal(deps.scope.deviceId, { description: "Current device ID." }))
          : Type.Optional(
              Type.String({
                minLength: 1,
                description: "Omit to query every device in the product.",
              }),
            ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: 100, description: "Default: 20." }),
        ),
        beforeId: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "Id cursor: return rows older than this event id.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const productId = requireProductId(deps, params.productId);
      const deviceId = params.deviceId?.trim() || deps.scope.deviceId;
      if (deviceId) {
        // 校验设备归属，避免靠日志接口探测其它产品的设备是否存在
        requireDeviceTarget(deps, { productId, deviceId });
      }
      const limit = pageLimit(params.limit);
      const beforeId = cursor(params.beforeId);

      const conditions = [
        eq(deviceEvents.productId, productId),
        inArray(deviceEvents.type, [...SERVICE_LOG_TYPES]),
      ];
      if (deviceId) conditions.push(eq(deviceEvents.deviceId, deviceId));
      if (beforeId !== undefined) conditions.push(lt(deviceEvents.id, beforeId));

      const rows = deps.database.db
        .select()
        .from(deviceEvents)
        .where(and(...conditions))
        .orderBy(desc(deviceEvents.id))
        .limit(limit)
        .all();

      const items = rows.map((row) => ({
        id: row.id,
        type: row.type,
        deviceId: row.deviceId,
        summary: row.summary,
        occurredAt: row.occurredAt,
        source: row.source,
        detail: compactJson(row.detail, 1024),
      }));
      return jsonResult({
        productId,
        count: items.length,
        nextBeforeId: items.length > 0 ? Math.min(...items.map((item) => item.id)) : undefined,
        items,
      });
    },
  });
}

/** 少数工具需要 products.deviceSpec；集中在一个地方取，错误信息一致。 */
function requireProductRow(deps: AgentToolsDeps, productId: string) {
  const product = deps.service.getProduct(productId);
  if (!product) throw new Error(`Product "${productId}" was not found.`);
  return product;
}

function eventTypeParameter() {
  // 复用持久化层的设备事件类型表，避免工具与控制台各自维护一份字面量
  return Type.Optional(
    Type.Unsafe<string>({
      type: "string",
      enum: [...DEVICE_EVENT_TYPES],
      description: "Event type filter. Default: device_event.",
    }),
  );
}

/**
 * 组装 8 个设备工具。
 * `use_command` 只有在产品确实声明了命令时才装配 —— 工具数量随 DeviceSpec 变化，
 * 不是写死的 9 个（指南 6.2 的「数字对不上是正常的」）。
 */
export function createDeviceTools(
  deps: AgentToolsDeps,
  productId: string,
  spec: DeviceSpec,
): AgentTool[] {
  const tools: AgentTool[] = [
    createInspectDeviceTool(deps),
    createQueryMetricPageTool(deps),
    createQueryEventPageTool(deps),
    createAggregateHistoryTool(deps),
    createUpdateDeviceStateTool(deps),
    createLogEventTool(deps),
    createQueryServiceLogsTool(deps),
  ];
  if (Object.keys(spec.commands ?? {}).length > 0) {
    tools.push(createUseCommandTool(deps, productId, spec));
  }
  return tools;
}
