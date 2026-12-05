/**
 * `use_command`：设备建模命令的全链路（L3 走查文件）。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/device-tools.ts 的 useCommandTool
 *
 * 链路：
 *   1. 作用域解析（产品 → 设备 → 设备作用域）
 *   2. DeviceSpec 校验：命令必须存在、入参不得多/少/类型错
 *   3. CommandDispatcher.send 建台账（pending）并发布 MQTT
 *   4. **轮询台账**直到 completed / failed / timeout —— 不用 setTimeout 猜结果
 *   5. 返回结构化结果 { ok, status, requestId, error?, state? }，不返回原始 MQTT 报文
 *
 * 错误文案标准（指南 6.4.3）：能被用户直接读懂，不含内部实现细节。
 * 台账里 response 字段可能是几 KB 的原始报文，本工具**不**透传给模型。
 */
import type { DeviceSpec } from "@device-agent/shared/device-spec";
import { commandInputSchema, commandNameSchema } from "@device-agent/shared/device-spec-tools";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type TUnsafe, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import {
  type AgentToolsDeps,
  abortableSleep,
  asRecord,
  assertNotAborted,
  defineTool,
  deviceIdParameter,
  isRecord,
  jsonResult,
  nowMs,
  productIdProperties,
  readBoundedInt,
  requireDeviceTarget,
} from "./tool-provider";

export const USE_COMMAND_TOOL = "use_command";

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const MIN_COMMAND_TIMEOUT_MS = 100;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 50;

export type CommandResultStatus = "completed" | "failed" | "timeout";

export interface UseCommandDetails {
  ok: boolean;
  status: CommandResultStatus;
  requestId: string;
  error?: string;
  state?: Record<string, unknown>;
}

function commandIdSchema(spec: DeviceSpec): TUnsafe<string> {
  // commandNameSchema 是 shared 的权威实现；它的返回类型被擦成 TSchema，
  // 这里收窄回 TUnsafe<string> 以便 parameters 的 Static 推导出 string
  const base = commandNameSchema(spec.commands) as TUnsafe<string>;
  return {
    ...base,
    description:
      "Command id declared by the product DeviceSpec. It must be one of the listed enum values.",
  };
}

function normalizeStatus(raw: string): CommandResultStatus {
  if (raw === "completed" || raw === "failed") return raw;
  // pending 只可能是"已到截止时刻但清理轮询尚未把行改成 timeout"的竞态，按超时上报
  return "timeout";
}

/** 入参类型校验的错误文案：优先给枚举选项，其次给声明类型。 */
function describeInvalidInput(
  spec: DeviceSpec,
  commandId: string,
  input: Record<string, unknown>,
): string | undefined {
  const schema = commandInputSchema(spec, commandId);
  if (Value.Check(schema, input)) return undefined;

  const first = [...Value.Errors(schema, input)][0];
  const field = first?.path?.replace(/^\//, "").split("/")[0] ?? "";
  const definition = field ? spec.commands[commandId]?.parameters?.[field] : undefined;

  if (definition?.enum && definition.enum.length > 0) {
    const options = definition.enum.map((value) => JSON.stringify(value)).join(", ");
    return `Field "${field}" must be one of ${options}.`;
  }
  if (definition) return `Field "${field}" must be of type "${definition.type}".`;
  return `Command input is invalid: ${first?.message ?? "schema validation failed"}.`;
}

export function createUseCommandTool(
  deps: AgentToolsDeps,
  productId: string,
  spec: DeviceSpec,
): AgentTool {
  const parameters = Type.Object(
    {
      ...productIdProperties(deps),
      deviceId: deviceIdParameter(deps),
      id: commandIdSchema(spec),
      input: Type.Record(Type.String(), Type.Unknown(), {
        description:
          "Fields declared by the selected command in the product DeviceSpec. Use {} when the command takes no input; unknown fields are rejected.",
      }),
      timeoutMs: Type.Optional(
        Type.Number({
          minimum: MIN_COMMAND_TIMEOUT_MS,
          maximum: MAX_COMMAND_TIMEOUT_MS,
          description: "How long to wait for the device response. Default: 10000.",
        }),
      ),
    },
    { additionalProperties: false },
  );

  return defineTool({
    name: USE_COMMAND_TOOL,
    label: "Use device command",
    description:
      "Send one modeled device command and wait for its ledger response. Returns {ok,status,requestId,error?,state?} with status completed|failed|timeout. Use only for actions the user asked for; prefer this over raw MQTT. Do not use while the device is offline.",
    parameters,
    executionMode: "sequential",
    execute: async (params, signal) => {
      assertNotAborted(signal);

      const target = requireDeviceTarget(deps, params);
      const deviceId = target.device.id;

      // 离线设备在结构上就不可能回执；提前拒绝比等 10 秒超时更可读
      if (target.device.status === "offline") {
        throw new Error(`Device "${deviceId}" is offline; the command was not sent.`);
      }

      const command = spec.commands[params.id];
      if (!command) {
        throw new Error(`Command "${params.id}" is not defined for product "${productId}".`);
      }

      const input = params.input;
      if (!isRecord(input)) {
        throw new Error("Command input must be an object; use {} when the command takes no input.");
      }
      const declared = command.parameters ?? {};
      const unknownFields = Object.keys(input).filter((key) => !Object.hasOwn(declared, key));
      if (unknownFields.length > 0) {
        throw new Error(
          `Unknown input field(s) for command "${params.id}": ${unknownFields.join(", ")}.`,
        );
      }
      for (const [name, definition] of Object.entries(declared)) {
        if (definition.required && input[name] === undefined) {
          throw new Error(`Missing required input "${name}" for command "${params.id}".`);
        }
      }
      const invalid = describeInvalidInput(spec, params.id, input);
      if (invalid) throw new Error(invalid);

      const timeoutMs = readBoundedInt(
        params.timeoutMs,
        DEFAULT_COMMAND_TIMEOUT_MS,
        MIN_COMMAND_TIMEOUT_MS,
        MAX_COMMAND_TIMEOUT_MS,
        "timeoutMs",
      );

      const dispatcher = deps.dispatcher;
      if (!dispatcher) {
        throw new Error(
          "Command delivery is not available in this runtime; the command was not sent.",
        );
      }

      let sent: { commandId: string; published: boolean; deadlineAt: number };
      try {
        sent = dispatcher.send({
          productId,
          deviceId,
          command: params.id,
          input,
          requestedBy: `agent:${deps.sessionId}`,
          timeoutMs,
        });
      } catch (error) {
        deps.logger.error("use_command dispatch failed", {
          productId,
          deviceId,
          command: params.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error(`Command "${params.id}" could not be queued; the device was not changed.`);
      }

      if (!sent.published) {
        // 台账已建（仍 pending，由清理任务收敛），但下行没有发出去
        return jsonResult<UseCommandDetails>({
          ok: false,
          status: "failed",
          requestId: sent.commandId,
          error: "Command could not be delivered because the MQTT link is not connected.",
        });
      }

      // 关键纪律：下发成功 ≠ 成功。只认台账状态。
      let row = deps.service.getCommand(sent.commandId);
      while (row?.status === "pending") {
        assertNotAborted(signal);
        const remaining = sent.deadlineAt - nowMs(deps);
        if (remaining <= 0) {
          deps.service.expireCommands(nowMs(deps));
          row = deps.service.getCommand(sent.commandId);
          break;
        }
        await abortableSleep(Math.min(POLL_INTERVAL_MS, remaining), signal);
        row = deps.service.getCommand(sent.commandId);
      }

      if (!row) {
        throw new Error(`Command request "${sent.commandId}" disappeared from the ledger.`);
      }

      const status = normalizeStatus(row.status);
      let error: string | undefined;
      if (status === "timeout") {
        error = `No response from device "${deviceId}" within ${timeoutMs}ms.`;
      } else if (status === "failed") {
        error =
          row.errorMessage?.trim() || `Command "${params.id}" failed on device "${deviceId}".`;
      }

      const fresh = deps.service.getDeviceInProduct(productId, deviceId);
      const state = asRecord(fresh?.reportedState);
      const details: UseCommandDetails = {
        ok: status === "completed",
        status,
        requestId: row.id,
        ...(error ? { error } : {}),
        // 只回当前上报值（小对象）；原始 response 报文留在台账，不进模型上下文
        ...(status === "completed" && Object.keys(state).length > 0 ? { state } : {}),
      };

      deps.logger.info("use_command finished", {
        productId,
        deviceId,
        command: params.id,
        requestId: row.id,
        status,
      });
      return jsonResult(details);
    },
  });
}
