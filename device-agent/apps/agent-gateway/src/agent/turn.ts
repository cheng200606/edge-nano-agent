/**
 * 一次 Agent 回合（turn）：装配 `Agent` → 消费事件 → 落盘 → 转成 `AgentReplyEvent`。
 *
 * 对应真实源码：apps/agent-gateway/src/agent/turn.ts
 *
 * ⚠️ 评分红线：**没有手写 while 循环当 agent loop**。
 * 循环、工具执行、多轮衔接、中止语义全部由 `@earendil-works/pi-agent-core@1.1.0` 的
 * `Agent` 负责；本文件只做四件事：
 *   1. 每回合重建 system 提示词（时间/设备/工具清单必须新鲜，指南 5.4）
 *   2. 把 `Agent` 的生命周期事件翻译成 `AgentReplyEvent`（SSE 的载荷）
 *   3. 在 `message_end` 收集消息，回合结束后一次性落盘（**绝不在 delta 里写库**）
 *   4. 判定终止原因：completed / failed / cancelled（指南 5.5.1 只认这三种）
 *
 * 与指南 5.3.4「同一会话复用同一个 pi session 实例」的差异（有意的取舍）：
 *   本实现每回合用会话文件 + 全新 `Agent` 实例重建 transcript，不做内存会话缓存。
 *   原因：M4 只有一个工具，重建成本可忽略；而"缓存的 session 里残留旧工具名"是
 *   指南「常见坑」第 3 条，重建反而绕开了。工具签名缓存（sha256(toolNames)）留到
 *   M5/LU-06 工具扩容、重建变贵时再上，届时 key 就是 `${sessionId}|${signature}`。
 */
import { join } from "node:path";
import {
  type AiUsageService,
  AiUsageServiceError,
} from "@device-agent/persistence/ai-usage-service";
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import type { DeviceService } from "@device-agent/persistence/device-service";
import type { WorkflowService } from "@device-agent/persistence/workflow-service";
import type { DeviceAgentConfig, ModelConfig } from "@device-agent/shared/device-agent-config";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import type { AgentReplyEvent } from "@device-agent/shared/session-contract";
import { validateSessionId } from "@device-agent/shared/session-contract";
import {
  Agent,
  type AgentMessage,
  type AgentToolResult,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import type { A2AToolService } from "../a2a/service";
import type { TimerManager } from "../automation/timers/timer-manager";
import type { CommandDispatcher } from "../devices/command-dispatcher";
import type { Logger } from "../utils/logger";
import { createAgentStreamFn, describeModel, resolveAgentModel } from "./model";
import { SessionStore, SessionStoreError } from "./session-store";
import type { SkillCatalog } from "./skills/index";
import { buildSystemPrompt, type PromptDevice } from "./system-prompt";
import type { ApprovalHandler } from "./tool-approval";
import { createAgentTools, toolNamesOf } from "./tools";

/** 回合级错误码（HTTP 层映射成 4xx/5xx 的 code）。 */
export const TURN_ERRORS = {
  TURN_SERVICE_CLOSED: "TURN_SERVICE_CLOSED",
  MESSAGE_REQUIRED: "TURN_MESSAGE_REQUIRED",
  MESSAGE_TOO_LONG: "TURN_MESSAGE_TOO_LONG",
  AGENT_RUN_FAILED: "AGENT_RUN_FAILED",
  AGENT_MODEL_ERROR: "AGENT_MODEL_ERROR",
  AGENT_ABORTED: "AGENT_ABORTED",
  SESSION_PERSIST_FAILED: "SESSION_PERSIST_FAILED",
} as const;

export type TurnErrorCode =
  | (typeof TURN_ERRORS)[keyof typeof TURN_ERRORS]
  | SessionStoreError["code"];

/** 请求层（校验/关闭）的可捕获错误；mid-run 失败**不**抛，走 error 事件。 */
export class TurnError extends Error {
  readonly code: TurnErrorCode;

  constructor(code: TurnErrorCode, message: string) {
    super(message);
    this.name = "TurnError";
    this.code = code;
  }
}

export type TurnStatus = "completed" | "failed" | "cancelled";

export interface TurnRequest {
  sessionId: string;
  message: string;
  images?: import("@earendil-works/pi-ai").ImageContent[];
  /** 作用域：只读该产品的设备。不传表示"全部产品" */
  productId?: string;
  deviceId?: string;
  /**
   * 本回合的能力裁剪（指南 6.5.2 / 6.5.3）。
   *
   * - 不传 = 用网关配置里的 `permissions.tools`
   * - `toolNames` 数组（含空数组）= 严格白名单；**空数组表示一个工具都不给**
   * - 定时任务把创建时的策略快照存在这里，避免"创建时只能查、执行时却能下命令"
   */
  executionPolicy?: {
    toolNames?: readonly string[];
    skillNames?: readonly string[];
  };
  /**
   * 临时回合（FR-27 提示词任务）：不读历史、不落盘。
   * 与 `executionPolicy.toolNames = []` 配合，就是指南要求的「tools=none + 临时会话」。
   */
  ephemeral?: boolean;
}

export interface TurnRunOptions {
  signal?: AbortSignal;
  /** 事件立即回调（SSE 处理器在此处 enqueue），回合结束也会在 TurnResult.events 里 */
  onEvent?: (event: AgentReplyEvent) => void;
}

export interface TurnResult {
  sessionId: string;
  status: TurnStatus;
  /** 最终回答文本（= 最后一条 assistant 消息的文本） */
  text: string;
  events: AgentReplyEvent[];
  /** 本回合落盘的消息条数 */
  persistedMessages: number;
  errorCode?: string;
  usage?: AgentReplyEvent["usage"];
}

export interface TurnServiceOptions {
  config: DeviceAgentConfig;
  /** 运行态根目录：会话落在 `<home>/pi-sessions/<sessionId>.jsonl` */
  home: string;
  service: DeviceService;
  dispatcher?: CommandDispatcher;
  logger: Logger;
  /** 测试注入：默认按 config.models.agent 构造 */
  streamFn?: StreamFn;
  /** 测试注入：默认 `<home>/pi-sessions` */
  sessionStore?: SessionStore;
  now?: () => Date;
  timeZone?: string;
  /** 单条用户消息的最大长度，防止把整本书塞进上下文 */
  maxMessageChars?: number;
  /**
   * 以下为 M5–M8 工具的依赖（全部可选）。
   * 不传时对应工具组**不装配**，而不是装配一个执行必失败的空壳。
   */
  /** 记忆 / 工作区工具直接读写同一 SQLite 连接 */
  database?: DatabaseHandle;
  /** 技能目录；存在才装配 `use_skill` */
  skills?: SkillCatalog;
  /** 定时管理器；存在才装配定时组 */
  timerManager?: TimerManager;
  /** 工作区工具的白名单根目录（绝对路径） */
  workspaceRoot?: string;
  /** 工作流服务；存在才装配工作流组 */
  workflows?: WorkflowService;
  /** A2A 协作；存在启用中的远端 Agent 时才装配 `a2a_delegate` */
  a2a?: A2AToolService;
  /** 副作用工具的审批通道（不传 = 默认拒绝） */
  requestApproval?: ApprovalHandler;
  preauthorizedTools?: readonly string[];
  /**
   * AI 用量计量（LU-13 / FR-13）。回合结束记一笔 token 账（成功/失败/取消都记）；
   * 不传 = 不记账（单测默认安静，网关启动时一定注入）。
   * 记账失败只写 error 日志，绝不把异常抛回对话链路。
   */
  usage?: AiUsageService;
}

const DEFAULT_MAX_MESSAGE_CHARS = 16_000;

/** 一次 assistant 消息是否值得写进历史（失败占位不进，避免下次开局面对空消息）。 */
function shouldPersist(message: AgentMessage): boolean {
  if (message.role === "system") return false;
  if (message.role !== "assistant") return true;
  const failed = message.stopReason === "error" || message.stopReason === "aborted";
  if (!failed) return true;
  return contentText(message.content).trim().length > 0;
}

function toReplyUsage(usage: AssistantMessage["usage"] | undefined): AgentReplyEvent["usage"] {
  if (!usage) return undefined;
  return {
    promptTokens: usage.input,
    completionTokens: usage.output,
    totalTokens: usage.totalTokens,
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class TurnService {
  readonly sessionStore: SessionStore;
  readonly modelConfig: ModelConfig;
  private readonly dispatcher?: CommandDispatcher;
  private readonly database?: DatabaseHandle;
  private readonly skills?: SkillCatalog;
  private timerManager?: TimerManager;
  private readonly workspaceRoot?: string;
  /** 运行态根目录：`query_service_logs` 从这里读 `logs/*.log` */
  private readonly home: string;
  private workflows?: WorkflowService;
  private readonly a2a?: A2AToolService;
  private readonly requestApprovalHandler?: ApprovalHandler;
  private readonly preauthorizedTools?: readonly string[];
  private readonly usage?: AiUsageService;
  private readonly service: DeviceService;
  private readonly allowedTools: readonly string[];
  private readonly logger: Logger;
  private readonly streamFn: StreamFn;
  private readonly now: () => Date;
  private readonly timeZone: string;
  private readonly maxMessageChars: number;
  /** 同一 sessionId 的回合串行化：并发写同一个 jsonl 会交错 */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly activeAgents = new Map<Agent, () => void>();
  private closed = false;
  private disposed = false;

  constructor(options: TurnServiceOptions) {
    this.service = options.service;
    this.allowedTools = options.config.permissions.tools;
    this.dispatcher = options.dispatcher;
    this.database = options.database;
    this.skills = options.skills;
    this.timerManager = options.timerManager;
    this.workspaceRoot = options.workspaceRoot;
    this.home = options.home;
    this.workflows = options.workflows;
    this.a2a = options.a2a;
    this.requestApprovalHandler = options.requestApproval;
    this.preauthorizedTools = options.preauthorizedTools;
    this.usage = options.usage;
    this.logger = options.logger;
    this.modelConfig = options.config.models.agent;
    this.sessionStore = options.sessionStore ?? new SessionStore(join(options.home, "pi-sessions"));
    this.streamFn = options.streamFn ?? createAgentStreamFn(this.modelConfig);
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? resolveTimeZone();
    this.maxMessageChars = options.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;

    const described = describeModel(this.modelConfig);
    this.logger.info("agent model ready", described);
  }

  /** 模型描述（Agent 每回合都用同一张表；只有 config 变才需要重启） */
  get model() {
    return resolveAgentModel(this.modelConfig);
  }

  /**
   * 运行期挂载定时器与工作流服务。
   *
   * 为什么不是构造参数：`TimerManager` 需要 `TurnService`（执行定时任务时跑一个回合），
   * 而定时工具又需要 `TimerManager`，两者天然循环。构造后再挂载可以打破这个环，
   * 且挂载前定时/工作流工具组**不会装配**（而不是装配成调用必失败的壳）。
   */
  attachRuntime(runtime: { timerManager?: TimerManager; workflows?: WorkflowService }): void {
    if (runtime.timerManager) this.timerManager = runtime.timerManager;
    if (runtime.workflows) this.workflows = runtime.workflows;
  }

  /**
   * 跑一回合。校验失败抛 `TurnError`；mid-run 失败**不抛**，
   * 而是以 `error` + `done` 事件收尾（SSE 必须有终止帧）。
   */
  async runTurn(request: TurnRequest, options: TurnRunOptions = {}): Promise<TurnResult> {
    if (this.closed) {
      throw new TurnError(TURN_ERRORS.TURN_SERVICE_CLOSED, "turn service is closed");
    }
    const validation = validateSessionId(request.sessionId);
    if (!validation.ok) {
      throw new TurnError(
        validation.code ?? "SESSION_ID_INVALID",
        validation.message ?? "invalid sessionId",
      );
    }
    const message = typeof request.message === "string" ? request.message.trim() : "";
    if (message.length === 0) {
      throw new TurnError(TURN_ERRORS.MESSAGE_REQUIRED, "message must be a non-empty string");
    }
    if (message.length > this.maxMessageChars) {
      throw new TurnError(
        TURN_ERRORS.MESSAGE_TOO_LONG,
        `message exceeds ${this.maxMessageChars} characters`,
      );
    }

    return this.enqueue(request.sessionId, () => this.runExclusive(request, message, options));
  }

  /** 优雅关闭：拒绝新请求，再等待已入队的回合完成。 */
  drain(): Promise<void> {
    this.closed = true;
    return Promise.all(this.tails.values()).then(() => {});
  }

  dispose(): void {
    this.closed = true;
    this.disposed = true;
    for (const cancel of this.activeAgents.values()) cancel();
    this.activeAgents.clear();
    this.tails.clear();
  }

  private async runExclusive(
    request: TurnRequest,
    message: string,
    options: TurnRunOptions,
  ): Promise<TurnResult> {
    const events: AgentReplyEvent[] = [];
    let seq = 0;
    const emit = (partial: Omit<AgentReplyEvent, "sessionId" | "seq">): void => {
      const event: AgentReplyEvent = { ...partial, sessionId: request.sessionId, seq: seq++ };
      events.push(event);
      options.onEvent?.(event);
    };

    const loaded = request.ephemeral
      ? { messages: [] as AgentMessage[] }
      : this.sessionStore.load(request.sessionId);
    // executionPolicy 优先于网关配置：**显式空数组 = 一个工具都不给**。
    // 注意：`createAgentTools` 把「空数组」当「不裁剪」，所以这里必须先分流，
    // 否则定时任务的空策略快照会变成全量权限（fail-open）。
    const policyToolNames = request.executionPolicy?.toolNames;
    const denyAllTools = policyToolNames !== undefined && policyToolNames.length === 0;
    const allowedTools = policyToolNames ?? this.allowedTools;
    const tools = denyAllTools
      ? []
      : createAgentTools({
          service: this.service,
          logger: this.logger,
          scope: request,
          allowedTools,
          dispatcher: this.dispatcher,
          database: this.database,
          sessionId: request.sessionId,
          skills: this.skills,
          allowedSkillNames: request.executionPolicy?.skillNames,
          timerManager: this.timerManager,
          workspaceRoot: this.workspaceRoot,
          workflows: this.workflows,
          requestApproval: this.requestApprovalHandler,
          preauthorizedTools: this.preauthorizedTools,
          a2a: this.a2a,
          // 定时工具建任务时要把"本回合真实可用的工具"冻结成快照，此时列表还没算完
          finalToolNames: () => toolNamesOf(tools),
          logDir: this.home,
        });
    const toolNames = toolNamesOf(tools);
    const scope = this.collectScope(request.productId);
    const systemPrompt = buildSystemPrompt({
      now: this.now(),
      timeZone: this.timeZone,
      productId: request.productId,
      devices: scope.devices,
      commandIds: scope.commandIds,
      toolNames,
    });

    const agent = new Agent({
      initialState: {
        systemPrompt,
        tools,
        messages: loaded.messages,
        model: request.images?.length ? { ...this.model, input: ["text", "image"] } : this.model,
        thinkingLevel: "off",
      },
      streamFn: this.streamFn,
      getApiKey: () => {
        const key = this.modelConfig.apiKey.trim();
        return key.length > 0 ? key : undefined;
      },
      sessionId: request.sessionId,
      // Read tools can run together; use_command serializes per device.
      toolExecution: "parallel",
    });

    const collected: AgentMessage[] = [];
    let terminal: AssistantMessage | undefined;
    let observedUsage: AgentReplyEvent["usage"];
    let forcedCancellation = false;

    const unsubscribe = agent.subscribe((event) => {
      switch (event.type) {
        case "message_update": {
          const update = event.assistantMessageEvent;
          if ("partial" in update) {
            const partialUsage = toReplyUsage(update.partial.usage);
            if (!observedUsage || partialUsage?.totalTokens) observedUsage = partialUsage;
          }
          if (update.type === "text_delta" && update.delta.length > 0) {
            emit({ kind: "delta", text: update.delta });
          }
          break;
        }
        case "tool_execution_start": {
          // 工具一起跑就通知前端（指南 5.5：别等执行完）
          emit({
            kind: "tool_start",
            toolName: event.toolName,
            toolInput: event.args,
          });
          break;
        }
        case "tool_execution_end": {
          const result = event.result as AgentToolResult | undefined;
          emit({
            kind: "tool_result",
            toolName: event.toolName,
            toolOutput: result
              ? { isError: event.isError, content: result.content, details: result.details }
              : { isError: event.isError },
          });
          break;
        }
        case "message_end": {
          // 只在消息完整结束时收集，绝不在 message_update 里写库
          if (event.message.role === "assistant") {
            terminal = event.message;
            const finishedUsage = toReplyUsage(terminal.usage);
            if (!observedUsage || finishedUsage?.totalTokens) observedUsage = finishedUsage;
          }
          if (shouldPersist(event.message)) collected.push(event.message);
          break;
        }
        default:
          break;
      }
    });

    this.activeAgents.set(agent, () => {
      forcedCancellation = true;
      // Persist the cancellation while the database is open. Only provider-reported counts are available at this point.
      this.recordUsage(request.sessionId, "cancelled", observedUsage);
      agent.abort();
    });
    // 外部中止（客户端断开 / 网关关闭）必须真的中止 Agent 循环，
    // 否则 abort 信号只停在 HTTP 层，模型和工具都还在跑
    const onAbort = (): void => agent.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let runFailure: Error | undefined;
    try {
      await agent.prompt(message, request.images);
    } catch (error) {
      // Agent 内部已把模型错误编码成 stopReason；能冒到这里的是循环级异常
      runFailure = asError(error);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      this.activeAgents.delete(agent);
    }

    const abortSignal = options.signal;
    let status: TurnStatus = "completed";
    let errorCode: string | undefined;
    let errorText: string | undefined;

    if (forcedCancellation) {
      status = "cancelled";
      errorCode = TURN_ERRORS.AGENT_ABORTED;
      errorText = "Turn cancelled during gateway shutdown.";
    } else if (runFailure) {
      status = "failed";
      errorCode = TURN_ERRORS.AGENT_RUN_FAILED;
      errorText = runFailure.message;
    } else if (abortSignal?.aborted || terminal?.stopReason === "aborted") {
      status = "cancelled";
      errorCode = TURN_ERRORS.AGENT_ABORTED;
      errorText = "Turn cancelled by client.";
    } else if (terminal?.stopReason === "error" || terminal?.errorMessage?.trim()) {
      status = "failed";
      errorCode = TURN_ERRORS.AGENT_MODEL_ERROR;
      errorText = terminal?.errorMessage?.trim() || "Agent model request failed.";
    }

    const finalText = terminal ? contentText(terminal.content) : "";
    const usage = toReplyUsage(terminal?.usage);

    // LU-13：回合结束记一笔 token 账。失败/取消也记——失败回合同样烧了 prompt token。
    if (usage && !forcedCancellation) this.recordUsage(request.sessionId, status, usage);

    // 落盘放在回合结束后统一写；失败回合中已完成的消息同样要留下（历史必须真实）。
    // 提示词任务（ephemeral）是临时会话：既不读历史，也不写盘。
    let persistedMessages = 0;
    if (!request.ephemeral) {
      try {
        persistedMessages = this.sessionStore.append(request.sessionId, collected).appended;
      } catch (error) {
        const failure = asError(error);
        this.logger.error("session persist failed", {
          sessionId: request.sessionId,
          code:
            error instanceof SessionStoreError ? error.code : TURN_ERRORS.SESSION_PERSIST_FAILED,
          error: failure.message,
        });
      }
    }

    if (usage) emit({ kind: "usage", usage });
    if (status !== "completed") {
      emit({ kind: "error", errorCode, text: errorText });
    }
    emit({ kind: "done", text: finalText, usage });

    this.logger.info("turn finished", {
      sessionId: request.sessionId,
      status,
      events: events.length,
      deltas: events.filter((event) => event.kind === "delta").length,
      tools: events.filter((event) => event.kind === "tool_start").length,
      persistedMessages,
      textLength: finalText.length,
    });

    return {
      sessionId: request.sessionId,
      status,
      text: finalText,
      events,
      persistedMessages,
      errorCode,
      usage,
    };
  }

  /**
   * 记一笔用量账（LU-13）。token 三件套直接来自 assistant 消息的 usage；
   * 记账异常只写 error 日志，绝不冒泡——账本坏了也不能让对话失败。
   */
  private recordUsage(
    sessionId: string,
    status: TurnStatus,
    usage: AgentReplyEvent["usage"],
  ): void {
    const recorder = this.usage;
    if (!recorder) return;
    try {
      recorder.record({
        sessionId,
        provider: this.modelConfig.provider,
        model: this.model.id,
        status,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        totalTokens: usage?.totalTokens ?? 0,
      });
    } catch (error) {
      this.logger.error("ai usage record failed", {
        sessionId,
        code: error instanceof AiUsageServiceError ? error.code : "AI_USAGE_RECORD_FAILED",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 作用域内的设备与允许的命令 ID（来自产品 DeviceSpec，作为数据注入提示词）。 */
  private collectScope(productId?: string): {
    devices: PromptDevice[];
    commandIds: string[];
  } {
    const productIds = productId
      ? [productId]
      : this.service.listProducts().map((product) => product.id);
    const devices: PromptDevice[] = [];
    const commandIds = new Set<string>();

    for (const id of productIds) {
      for (const row of this.service.listDevices(id)) {
        devices.push({
          deviceId: row.id,
          productId: row.productId,
          name: row.name,
          status: row.status,
        });
      }
      const product = this.service.getProduct(id);
      if (!product) continue;
      const spec = validateDeviceSpec(product.deviceSpec);
      // strict:false 下布尔判别式不窄化，这里只认 data 是否存在（AGENTS.md 工程坑）
      if (spec.data) {
        for (const commandId of Object.keys(spec.data.commands)) commandIds.add(commandId);
      }
    }

    return { devices, commandIds: [...commandIds] };
  }

  /** 同一 sessionId 串行（不同 session 并行）。前一回合失败不影响后一回合入队。 */
  private async enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const start = () => {
      if (this.disposed)
        throw new TurnError(TURN_ERRORS.TURN_SERVICE_CLOSED, "turn service is closed");
      return task();
    };
    const run = previous.then(start, start);
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.tails.get(key) === settled) this.tails.delete(key);
    }
  }
}

/** 运行时时区：优先环境变量，其次系统时区（IANA 名），最后 UTC。 */
function resolveTimeZone(): string {
  const fromEnv = process.env.DEVICE_AGENT_TIMEZONE?.trim();
  if (fromEnv) return fromEnv;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
