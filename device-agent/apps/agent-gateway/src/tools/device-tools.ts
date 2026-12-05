import { setTimeout as delay } from "node:timers/promises";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import { commandInputSchema, commandNameSchema } from "@device-agent/shared/device-spec-tools";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { guardTool, ToolError } from "../agent/capability-policy";
import type { AgentToolsDeps } from "../agent/tools";
import type { CommandDispatcher } from "../devices/command-dispatcher";

const queues = new WeakMap<CommandDispatcher, Map<string, Promise<void>>>();
function result<T>(details: T) {
  return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
}

/** 设备回执超过 1 KB 时只留预览，避免原始报文挤占模型上下文 */
export function summarizeResponse(response: unknown): unknown {
  if (response === undefined || response === null) return response;
  let text: string;
  try {
    text = JSON.stringify(response);
  } catch {
    return "[unserializable]";
  }
  if (text.length <= 1024) return response;
  return { truncated: true, preview: text.slice(0, 512) };
}

export function scopedDeviceTools(deps: AgentToolsDeps): AgentTool[] {
  const { service, dispatcher, scope = {} } = deps;
  const productId = scope.productId;
  if (!productId) return [];
  const deviceId = scope.deviceId ? Type.Literal(scope.deviceId) : Type.String({ minLength: 1 });
  const target = { productId: Type.Optional(Type.String()), deviceId };
  const strict = { additionalProperties: false };
  function device(name: string, args: { deviceId: string; productId?: string }) {
    guardTool(service, scope, name, args, deps.allowedTools);
    const row = service.getDeviceInProduct(productId, args.deviceId);
    if (!row)
      throw new ToolError("DEVICE_NOT_FOUND", "Device is unavailable in this product.", 404);
    return row;
  }
  const inspect = Type.Object(target, strict);
  const inspectTool: AgentTool<typeof inspect> = {
    name: "inspect_device",
    label: "Inspect device",
    description: "Read device state, recent events, telemetry and command history.",
    parameters: inspect,
    execute: async (_, args) =>
      result({
        device: device("inspect_device", args),
        events: service.listDeviceEventsInProduct(productId, args.deviceId, 10),
        telemetry: service.listDeviceEventsInProduct(
          productId,
          args.deviceId,
          10,
          undefined,
          "telemetry",
        ),
        commands: service.listRecentCommandsInProduct(productId, args.deviceId),
      }),
  };
  const page = Type.Object(
    {
      ...target,
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      beforeId: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    strict,
  );
  const events: AgentTool<typeof page> = {
    name: "query_event_page",
    label: "Query events",
    description: "Read device events newest first, using beforeId for the next page.",
    parameters: page,
    execute: async (_, args) => {
      device("query_event_page", args);
      return result(
        service.listDeviceEventsInProduct(productId, args.deviceId, args.limit, args.beforeId),
      );
    },
  };
  const metrics: AgentTool<typeof page> = {
    name: "query_metric_page",
    label: "Query telemetry",
    description: "Read telemetry samples newest first. Use beforeId for the next page.",
    parameters: page,
    execute: async (_, args) => {
      device("query_metric_page", args);
      return result(
        service.listDeviceEventsInProduct(
          productId,
          args.deviceId,
          args.limit,
          args.beforeId,
          "telemetry",
        ),
      );
    },
  };
  const window = Type.Object(
    {
      ...target,
      metric: Type.String({ minLength: 1 }),
      startMs: Type.Integer({ minimum: 0 }),
      endMs: Type.Integer({ minimum: 1 }),
    },
    strict,
  );
  const aggregate: AgentTool<typeof window> = {
    name: "aggregate_device_history",
    label: "Aggregate telemetry",
    description:
      "Count numeric samples and compute mean and maximum for a metric over [startMs, endMs), up to 31 days.",
    parameters: window,
    execute: async (_, args) => {
      device("aggregate_device_history", args);
      return result(
        service.aggregateTelemetry(productId, args.deviceId, args.metric, args.startMs, args.endMs),
      );
    },
  };
  const state = Type.Object(
    { ...target, state: Type.Record(Type.String(), Type.Unknown()) },
    strict,
  );
  const desired: AgentTool<typeof state> = {
    name: "update_device_state",
    label: "Update desired state",
    description: "Store desired state without sending a device command.",
    parameters: state,
    execute: async (_, args) => {
      device("update_device_state", args);
      service.updateDesiredState(productId, args.deviceId, args.state);
      return result({ state: args.state });
    },
  };
  const tools: AgentTool[] = [inspectTool, events, metrics, aggregate, desired];
  const note = Type.Object(
    {
      ...target,
      summary: Type.String({ minLength: 1, maxLength: 512 }),
      detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    },
    strict,
  );
  const logEvent: AgentTool<typeof note> = {
    name: "log_event",
    label: "Log local event",
    description: "Append a manual event for a locally registered device.",
    parameters: note,
    execute: async (_, args) => {
      device("log_event", args);
      return result({
        eventId: service.logEvent({
          productId,
          deviceId: args.deviceId,
          type: "manual_action",
          source: "agent",
          summary: args.summary,
          detail: args.detail,
        }),
      });
    },
  };
  tools.push(logEvent);
  if (!scope.deviceId) {
    const params = Type.Object({}, strict);
    const list: AgentTool<typeof params> = {
      name: "list_product_devices",
      label: "List product devices",
      description: "List devices registered to the current product.",
      parameters: params,
      execute: async () => {
        guardTool(service, scope, "list_product_devices", { productId }, deps.allowedTools);
        return result(
          service.listDevices(productId).map(({ id, name, status, lastSeenAt }) => ({
            deviceId: id,
            name,
            status,
            lastSeenAt,
          })),
        );
      },
    };
    tools.push(list);
  }
  const spec = validateDeviceSpec(service.getProduct(productId)?.deviceSpec).data;
  if (!dispatcher || !spec || !Object.keys(spec.commands).length) return tools;
  const params = Type.Object(
    {
      ...target,
      id: commandNameSchema(spec.commands),
      input: Type.Record(Type.String(), Type.Unknown()),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000 })),
    },
    strict,
  );
  const command: AgentTool<typeof params> = {
    name: "use_command",
    label: "Use command",
    description: "Send a modeled command to an online device and wait for its ledger result.",
    parameters: params,
    execute: async (_, args, signal) => {
      device("use_command", args);
      const key = JSON.stringify([productId, args.deviceId]);
      let pending = queues.get(dispatcher);
      if (!pending) {
        pending = new Map();
        queues.set(dispatcher, pending);
      }
      const work = async () => {
        signal?.throwIfAborted();
        const row = device("use_command", args);
        const current = validateDeviceSpec(service.getProduct(productId)?.deviceSpec).data;
        if (typeof args.id !== "string" || !current || !Object.hasOwn(current.commands, args.id))
          throw new ToolError("COMMAND_UNKNOWN", "Command is not defined for this product.");
        const fields = current.commands[args.id].parameters;
        if (
          Object.keys(args.input).some((k) => !Object.hasOwn(fields, k)) ||
          Object.entries(fields).some(
            ([k, p]) =>
              p.type === "int" && args.input[k] !== undefined && !Number.isInteger(args.input[k]),
          ) ||
          !Value.Check(commandInputSchema(current, args.id), args.input)
        )
          throw new ToolError(
            "COMMAND_INPUT_INVALID",
            "Command input does not match the product specification.",
          );
        if (row.status !== "online")
          throw new ToolError("DEVICE_OFFLINE", "Device is offline.", 409);
        const { commandId } = dispatcher.send({
          productId,
          deviceId: args.deviceId,
          command: args.id,
          input: args.input,
          requestedBy: "agent",
          timeoutMs: args.timeoutMs ?? 10000,
        });
        for (;;) {
          signal?.throwIfAborted();
          dispatcher.sweepTimeouts();
          const ledger = service.getCommand(commandId);
          if (!ledger)
            throw new ToolError("COMMAND_NOT_FOUND", "Command record no longer exists.", 404);
          if (ledger.status !== "pending")
            return result({
              ok: ledger.status === "completed",
              status: ledger.status,
              requestId: commandId,
              // 设备回执可能几 KB：原样塞进上下文会挤掉真正的对话内容，这里截断
              response: summarizeResponse(ledger.response),
              error: ledger.errorCode,
            });
          await delay(50);
        }
      };
      const job = (pending.get(key) ?? Promise.resolve()).then(work);
      const tail = job.then(
        () => {},
        () => {},
      );
      pending.set(key, tail);
      try {
        return await job;
      } finally {
        if (pending.get(key) === tail) pending.delete(key);
      }
    },
  };
  tools.push(command);
  return tools;
}
