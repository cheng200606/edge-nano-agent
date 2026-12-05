/**
 * 工具装配的公共依赖与工具函数。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/tool-provider.ts
 *
 * 这里只放"每个工具都会用到、且与具体业务无关"的东西：
 *   - AgentToolsDeps：工具执行所需的全部依赖（服务、DB、MQTT 下发器、作用域、审批策略）
 *   - 设备/产品解析：所有设备工具共用同一套可读错误文案
 *   - 结构化结果包装：工具返回的 content 是 JSON，details 给 UI/日志
 *   - 路径/命令的中止信号检查：signal 必须传到工具内部（指南 5.5.3）
 */
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { deviceCommands } from "@device-agent/persistence/db/schema-commands";
import type { DeviceRow, DeviceService } from "@device-agent/persistence/device-service";
import type { WorkflowService } from "@device-agent/persistence/workflow-service";
import type { DeviceSpec } from "@device-agent/shared/device-spec";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  type Static,
  type TLiteral,
  type TOptional,
  type TSchema,
  type TString,
  Type,
} from "@sinclair/typebox";
import { and, desc, eq } from "drizzle-orm";
import type { ApprovalHandler } from "../agent/capability-policy";
import type { SkillCatalog } from "../agent/skills/index";
import type { TimerManager } from "../automation/timers/timer-manager";
import type { SendCommandInput } from "../devices/command-dispatcher";
import type { Logger } from "../utils/logger";

/** 设备工具的作用域。有 productId 才装配设备工具；有 deviceId 时 deviceId 参数为 Literal。 */
export interface AgentScope {
  productId?: string;
  deviceId?: string;
}

/**
 * use_command 只需要"能建台账 + 能发布"的能力。
 * 收窄成接口的收益：单测可以直接注入假下发器，不必起 MQTT。
 */
export interface CommandDispatcherLike {
  send(input: SendCommandInput): {
    commandId: string;
    published: boolean;
    deadlineAt: number;
  };
}

export interface AgentToolsDeps {
  service: DeviceService;
  /** memory_items 等表没有 DeviceService 门面，工具直接走 drizzle（不改表结构） */
  database: DatabaseHandle;
  logger: Logger;
  sessionId: string;
  scope: AgentScope;
  /** 工作区工具的白名单根目录（绝对路径） */
  workspaceRoot: string;
  /** 未注入时 use_command 返回可读错误，而不是静默不下发 */
  dispatcher?: CommandDispatcherLike;
  preauthorizedTools?: readonly string[];
  requestApproval?: ApprovalHandler;
  approvalTimeoutMs?: number;
  now?: () => number;
  /** 技能目录。不传 = 技能系统未接线，不装配 `use_skill`。 */
  skills?: SkillCatalog;
  /** 产品/场景声明的技能白名单；undefined = 不限制 */
  allowedSkillNames?: readonly string[];
  /** 定时任务管理器。不传 = 定时系统未接线，不装配定时组工具。 */
  timerManager?: TimerManager;
  /**
   * 本回合**最终**装配的工具名（过滤完成后才有值）。
   *
   * 定时工具创建任务时要把"当前真实可用的工具"冻结成执行策略快照，
   * 但工具列表此时还没装配完，所以传一个 thunk，执行期再读。
   */
  finalToolNames?: () => readonly string[];
}

export function nowMs(deps: AgentToolsDeps): number {
  return deps.now ? deps.now() : Date.now();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * DeviceService 没有公开底层连接。记忆工具需要 drizzle 直读 memory_items，
 * 这里做一次**带运行时校验**的结构化读取，避免为了取连接再开第二个 SQLite
 * 连接（双连接在 WAL 下会引入不必要的写竞争）。
 *
 * 若 persistence 之后补了公开的 `database` getter，把这里替换成它即可。
 */
export function resolveDatabaseHandle(service: DeviceService): DatabaseHandle {
  const candidate = (service as unknown as { handle?: unknown }).handle;
  if (!isDatabaseHandle(candidate)) {
    throw new Error(
      "The device service does not expose a database handle; database-backed tools are unavailable.",
    );
  }
  return candidate;
}

function isDatabaseHandle(value: unknown): value is DatabaseHandle {
  if (!isRecord(value)) return false;
  return (
    "db" in value &&
    "sqlite" in value &&
    typeof value.path === "string" &&
    typeof value.close === "function"
  );
}

/** 工具成功结果：content 是模型唯一能看到的字段；details 只进日志/UI。 */
export function jsonResult<TDetails>(details: TDetails): AgentToolResult<TDetails> {
  return {
    content: [{ type: "text", text: JSON.stringify(details) }],
    details,
  };
}

/** 中止检查必须发生在任何副作用之前，也要在轮询中重复检查。 */
export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

/** 可中止的等待：命令台账轮询与工作区命令都要能被"停止"立刻打断。 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Operation aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ToolDefinitionOptions<P extends TSchema, TDetails> {
  name: string;
  label: string;
  description: string;
  parameters: P;
  /** 写文件/执行命令/设备命令用 sequential；查询类保持默认并行 */
  executionMode?: "sequential" | "parallel";
  execute: (
    params: Static<P>,
    signal?: AbortSignal,
    toolCallId?: string,
  ) => Promise<AgentToolResult<TDetails>>;
}

/** 收敛 AgentTool 的样板代码，同时保证每个工具都带 parameters/execute。 */
export function defineTool<P extends TSchema, TDetails>(
  options: ToolDefinitionOptions<P, TDetails>,
): AgentTool<P, TDetails> {
  return {
    name: options.name,
    label: options.label,
    description: options.description,
    parameters: options.parameters,
    executionMode: options.executionMode,
    execute: (toolCallId, params, signal) => options.execute(params, signal, toolCallId),
  };
}

/** 设备作用域下 deviceId 是 Literal：模型在结构上只能填当前设备。 */
export function deviceIdParameter(deps: AgentToolsDeps): TLiteral<string> | TString {
  if (deps.scope.deviceId) {
    return Type.Literal(deps.scope.deviceId, { description: "Current device ID." });
  }
  return Type.String({ minLength: 1, description: "The target device ID." });
}

/**
 * 有产品作用域时不再暴露 productId 入参，避免模型跨产品填错。
 * 例外：作用域里的产品在库中不存在时仍暴露该字段，让模型/调用方拿到的
 * 是 "Product ... was not found" 的工具错误，而不是装配期 500。
 */
export function productIdProperties(deps: AgentToolsDeps): {
  productId?: TOptional<TString>;
} {
  const scoped = deps.scope.productId;
  if (scoped && deps.service.getProduct(scoped)) return {};
  return {
    productId: Type.Optional(
      Type.String({ description: "Product id. Omit only when the device belongs to one product." }),
    ),
  };
}

export function requireProductId(deps: AgentToolsDeps, requested?: string): string {
  const productId = requested?.trim() || deps.scope.productId;
  if (!productId) {
    throw new Error("No product scope is set. Select a product before using device tools.");
  }
  if (deps.scope.productId && productId !== deps.scope.productId) {
    throw new Error(
      `Product "${productId}" is outside the current product scope "${deps.scope.productId}".`,
    );
  }
  if (!deps.service.getProduct(productId)) {
    throw new Error(`Product "${productId}" was not found.`);
  }
  return productId;
}

export interface DeviceTarget {
  productId: string;
  device: DeviceRow;
}

/** 设备工具统一入口：产品作用域 → 设备归属 → 当前设备作用域，三层都校验。 */
export function requireDeviceTarget(
  deps: AgentToolsDeps,
  args: { deviceId?: string; productId?: string },
): DeviceTarget {
  const productId = requireProductId(deps, args.productId);
  const deviceId = args.deviceId?.trim() || deps.scope.deviceId;
  if (!deviceId) throw new Error("deviceId is required.");
  if (deps.scope.deviceId && deviceId !== deps.scope.deviceId) {
    throw new Error(
      `Device "${deviceId}" is outside the current device scope "${deps.scope.deviceId}".`,
    );
  }
  const device = deps.service.getDeviceInProduct(productId, deviceId);
  if (!device) {
    throw new Error(`Device "${deviceId}" is not registered for product "${productId}".`);
  }
  return { productId, device };
}

/** 读取并校验 DeviceSpec；失败信息带具体字段路径，便于直接修产品配置。 */
export function loadDeviceSpec(productId: string, deviceSpec: unknown): DeviceSpec {
  const parsed = validateDeviceSpec(deviceSpec);
  if (!parsed.data) {
    const detail = parsed.issues
      .slice(0, 5)
      .map((issue) => `${issue.path || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Product "${productId}" has an invalid device spec: ${detail}`);
  }
  return parsed.data;
}

export function readBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/** 日志/模型里都不要塞几 KB 的原始报文；超长时换成可读的截断标记。 */
export function compactJson(value: unknown, maxChars = 2048): unknown {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    return null;
  }
  if (text.length <= maxChars) return value;
  return { truncated: true, preview: `${text.slice(0, maxChars)}…` };
}

/** inspect_device 用：最近 N 条命令台账（DeviceService 没有按设备查命令的方法）。 */
export function listRecentCommands(
  deps: AgentToolsDeps,
  productId: string,
  deviceId: string,
  limit: number,
) {
  return deps.database.db
    .select()
    .from(deviceCommands)
    .where(and(eq(deviceCommands.productId, productId), eq(deviceCommands.deviceId, deviceId)))
    .orderBy(desc(deviceCommands.createdAt))
    .limit(limit)
    .all();
}
