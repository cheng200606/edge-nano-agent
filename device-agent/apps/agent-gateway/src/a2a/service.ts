/**
 * A2A 协作服务：本地登记远端 Agent，出站走 JSON-RPC `message/send`，
 * 同时把自己的 Agent Card 和 `/a2a` 端点暴露给其他 Agent。
 *
 * 安全边界：
 *   - 入站必须带 `DEVICE_AGENT_A2A_TOKEN` 的 Bearer token；未配置时端点 503，不假装可用。
 *   - 出站 token 只存在 SQLite，API 只回 `hasToken`，永不回显。
 *   - 只允许 http/https，拒绝 file: 等协议；默认 30 秒超时。
 */
import { timingSafeEqual } from "node:crypto";
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { a2aAgents, a2aTasks } from "@device-agent/persistence/db/schema-a2a";
import { asc, desc, eq } from "drizzle-orm";

import type { TurnService } from "../agent/turn";
import type { Logger } from "../utils/logger";
import {
  A2A_ERROR_CODES,
  type A2AAgentCard,
  type A2AAgentInput,
  type A2AAgentView,
  A2AError,
  type A2AJsonRpcFailure,
  type A2AJsonRpcSuccess,
  type A2ATaskView,
} from "./types";

type AgentRow = typeof a2aAgents.$inferSelect;
type TaskRow = typeof a2aTasks.$inferSelect;

const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_MESSAGE_CHARS = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : `agent-${crypto.randomUUID().slice(0, 8)}`;
}

function validateUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_INVALID, "agent url must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_INVALID, "agent url must use http or https");
  }
  return url.toString().replace(/\/$/, "");
}

function resolveEndpoint(raw: string): URL {
  const url = new URL(validateUrl(raw));
  if (!url.pathname.endsWith("/a2a")) {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/a2a`;
  }
  return url;
}

function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const out: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === "string") out.push(part.text);
  }
  return out.join("");
}

function extractA2AText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!isRecord(result)) return "";
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  const fromArtifacts = artifacts
    .map((artifact) => (isRecord(artifact) ? textFromParts(artifact.parts) : ""))
    .join("");
  if (fromArtifacts.length > 0) return fromArtifacts;
  const status = isRecord(result.status) ? result.status : undefined;
  const statusMessage = status && isRecord(status.message) ? status.message : undefined;
  const fromStatus = statusMessage ? textFromParts(statusMessage.parts) : "";
  if (fromStatus.length > 0) return fromStatus;
  const message = isRecord(result.message) ? result.message : undefined;
  const fromMessage = message ? textFromParts(message.parts) : "";
  if (fromMessage.length > 0) return fromMessage;
  const fromParts = textFromParts(result.parts);
  if (fromParts.length > 0) return fromParts;
  if (typeof result.text === "string") return result.text;
  return "";
}

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (!isRecord(message)) return "";
  const fromParts = textFromParts(message.parts);
  if (fromParts.length > 0) return fromParts;
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  return "";
}

function toAgentView(row: AgentRow): A2AAgentView {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    enabled: row.enabled,
    hasToken: row.token.trim().length > 0,
    lastStatus: row.lastStatus,
    lastCheckedAt: row.lastCheckedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toTaskView(row: TaskRow): A2ATaskView {
  return {
    id: row.id,
    direction: row.direction === "inbound" ? "inbound" : "outbound",
    agentId: row.agentId,
    contextId: row.contextId,
    state:
      row.state === "working" || row.state === "completed" || row.state === "failed"
        ? row.state
        : "submitted",
    requestText: row.requestText,
    responseText: row.responseText,
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorText ? { errorText: row.errorText } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** A2A 的两种视角：控制台/API 看完整视图，Agent 工具只需要 id/name 与发送能力。 */
export interface A2AToolService {
  listAgents(): A2AAgentView[];
  sendMessage(agentId: string, message: string, contextId?: string): Promise<A2ATaskView>;
}

export interface A2AServiceOptions {
  database: DatabaseHandle;
  logger: Logger;
  version: string;
  /** 入站 Bearer token；不传时读 DEVICE_AGENT_A2A_TOKEN */
  token?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export class A2AService implements A2AToolService {
  private readonly database: DatabaseHandle;
  private readonly logger: Logger;
  private readonly version: string;
  private readonly inboundToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private turn?: TurnService;

  constructor(options: A2AServiceOptions) {
    this.database = options.database;
    this.logger = options.logger;
    this.version = options.version;
    this.inboundToken = (options.token ?? process.env.DEVICE_AGENT_A2A_TOKEN ?? "").trim();
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 入站回合需要 TurnService；构造顺序决定只能后挂载（与 TimerManager 同样的环）。 */
  attachTurn(turn: TurnService): void {
    this.turn = turn;
  }

  get inboundEnabled(): boolean {
    return this.inboundToken.length > 0;
  }

  listAgents(): A2AAgentView[] {
    return this.database.db
      .select()
      .from(a2aAgents)
      .orderBy(asc(a2aAgents.createdAt))
      .all()
      .map(toAgentView);
  }

  getAgent(id: string): A2AAgentView | undefined {
    const row = this.database.db.select().from(a2aAgents).where(eq(a2aAgents.id, id)).get();
    return row ? toAgentView(row) : undefined;
  }

  upsertAgent(input: A2AAgentInput): A2AAgentView {
    const name = input.name?.trim() ?? "";
    if (name.length === 0 || name.length > 80) {
      throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_INVALID, "agent name must be 1-80 characters");
    }
    const url = validateUrl(input.url?.trim() ?? "");
    const explicitId = input.id?.trim();
    if (explicitId && !AGENT_ID_PATTERN.test(explicitId)) {
      throw new A2AError(
        A2A_ERROR_CODES.A2A_AGENT_INVALID,
        "agent id must match [A-Za-z0-9_-]{1,64}",
      );
    }
    const now = this.now();

    const duplicateUrl = this.database.db
      .select()
      .from(a2aAgents)
      .where(eq(a2aAgents.url, url))
      .all()
      .find((row) => row.id !== explicitId);
    if (duplicateUrl) {
      throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_INVALID, "agent url is already registered");
    }

    const existing = explicitId
      ? this.database.db.select().from(a2aAgents).where(eq(a2aAgents.id, explicitId)).get()
      : undefined;

    if (existing) {
      this.database.db
        .update(a2aAgents)
        .set({
          name,
          url,
          description: input.description?.trim() ?? existing.description,
          ...(input.token !== undefined ? { token: input.token } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updatedAt: now,
        })
        .where(eq(a2aAgents.id, existing.id))
        .run();
      return this.getAgent(existing.id) as A2AAgentView;
    }

    let id = explicitId ?? slugify(name);
    let suffix = 2;
    while (this.getAgent(id)) {
      id = `${slugify(name)}-${suffix}`;
      suffix += 1;
    }
    this.database.db
      .insert(a2aAgents)
      .values({
        id,
        name,
        url,
        description: input.description?.trim() ?? "",
        token: input.token ?? "",
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return this.getAgent(id) as A2AAgentView;
  }

  removeAgent(id: string): boolean {
    const existing = this.getAgent(id);
    if (!existing) return false;
    this.database.db.delete(a2aAgents).where(eq(a2aAgents.id, id)).run();
    return true;
  }

  listTasks(limit = 50): A2ATaskView[] {
    const capped = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
    return this.database.db
      .select()
      .from(a2aTasks)
      .orderBy(desc(a2aTasks.createdAt))
      .limit(capped)
      .all()
      .map(toTaskView);
  }

  getTask(id: string): A2ATaskView | undefined {
    const row = this.database.db.select().from(a2aTasks).where(eq(a2aTasks.id, id)).get();
    return row ? toTaskView(row) : undefined;
  }

  /** 出站：发一条 JSON-RPC `message/send`，把结果写进 a2a_tasks。 */
  async sendMessage(agentId: string, message: string, contextId?: string): Promise<A2ATaskView> {
    const text = message.trim();
    if (text.length === 0) {
      throw new A2AError(A2A_ERROR_CODES.A2A_MESSAGE_REQUIRED, "message must not be empty");
    }
    if (text.length > MAX_MESSAGE_CHARS) {
      throw new A2AError(
        A2A_ERROR_CODES.A2A_MESSAGE_REQUIRED,
        `message exceeds ${MAX_MESSAGE_CHARS} characters`,
        413,
      );
    }
    const agentRow = this.database.db
      .select()
      .from(a2aAgents)
      .where(eq(a2aAgents.id, agentId))
      .get();
    if (!agentRow) {
      throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_NOT_FOUND, `agent not found: ${agentId}`, 404);
    }
    if (!agentRow.enabled) {
      throw new A2AError(A2A_ERROR_CODES.A2A_AGENT_DISABLED, `agent is disabled: ${agentId}`, 409);
    }

    const taskId = `a2a-out-${crypto.randomUUID()}`;
    const ctx = contextId?.trim() || taskId;
    const now = this.now();
    this.database.db
      .insert(a2aTasks)
      .values({
        id: taskId,
        direction: "outbound",
        agentId,
        contextId: ctx,
        state: "submitted",
        requestText: text,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    let statusCode = 0;
    try {
      this.updateTask(taskId, { state: "working" });
      const endpoint = resolveEndpoint(agentRow.url);
      const headers: Record<string, string> = { "content-type": "application/json" };
      const token = agentRow.token.trim();
      if (token.length > 0) headers.authorization = `Bearer ${token}`;
      const response = await this.fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: taskId,
          method: "message/send",
          params: {
            message: {
              role: "user",
              messageId: `${taskId}-message`,
              parts: [{ kind: "text", text }],
            },
            contextId: ctx,
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      statusCode = response.status;
      const raw = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = undefined;
      }
      const rpcError = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
      if (!response.ok || rpcError) {
        const messageText =
          (rpcError && typeof rpcError.message === "string" && rpcError.message) ||
          `remote agent returned HTTP ${response.status}`;
        throw new A2AError(A2A_ERROR_CODES.A2A_SEND_FAILED, messageText, 502);
      }
      const result = isRecord(payload) ? payload.result : undefined;
      const responseText = extractA2AText(result) || JSON.stringify(result ?? null);
      this.updateTask(taskId, { state: "completed", responseText });
      this.touchAgent(agentId, response.status);
      this.logger.info("a2a outbound completed", { agentId, taskId, status: response.status });
      return this.getTask(taskId) as A2ATaskView;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.updateTask(taskId, {
        state: "failed",
        errorCode: error instanceof A2AError ? error.code : A2A_ERROR_CODES.A2A_SEND_FAILED,
        errorText: failure.message,
      });
      this.touchAgent(agentId, statusCode);
      this.logger.warn("a2a outbound failed", {
        agentId,
        taskId,
        status: statusCode,
        error: failure.message,
      });
      if (error instanceof A2AError) throw error;
      throw new A2AError(A2A_ERROR_CODES.A2A_SEND_FAILED, failure.message, 502);
    }
  }

  /** 生成我们自己的 Agent Card；url 用请求 origin，保证反向代理下也对。 */
  agentCard(origin: string): A2AAgentCard {
    return {
      name: "Multi-Scenario Power Safety and Load-Shedding Edge Agent",
      description:
        "Device-Agent 0.5.1 edge gateway for multi-scenario power safety, constrained autonomous load shedding, workflow automation and agent collaboration.",
      url: `${origin.replace(/\/$/, "")}/a2a`,
      version: this.version,
      protocolVersion: "0.2.0",
      capabilities: {
        streaming: false,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [
        {
          id: "power-autonomy",
          name: "Power safety and load shedding",
          description:
            "Evaluates multi-scenario power loads, protects essential equipment and applies constrained shedding plans.",
          tags: ["power", "edge", "autonomy"],
        },
        {
          id: "device-control",
          name: "Device control",
          description:
            "Reads device state, telemetry and events, and dispatches commands through the MQTT command ledger.",
          tags: ["device", "mqtt", "commands"],
        },
        {
          id: "workflow-automation",
          name: "Workflow automation",
          description:
            "Runs deterministic event-driven workflows with deduplication and command verification.",
          tags: ["workflow", "automation"],
        },
        {
          id: "agent-collaboration",
          name: "Agent collaboration",
          description:
            "Registers peer agents and delegates tasks through the A2A JSON-RPC message/send interface.",
          tags: ["a2a", "collaboration"],
        },
      ],
    };
  }

  /** 公开 HTTP 入口：Agent Card 与 JSON-RPC。未命中返回 undefined。 */
  async handleHttp(req: Request): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (
      url.pathname === "/.well-known/agent-card.json" ||
      url.pathname === "/.well-known/agent.json"
    ) {
      if (req.method !== "GET") return methodNotAllowed("GET");
      return Response.json(this.agentCard(url.origin), {
        headers: { "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/a2a") {
      if (req.method !== "POST") return methodNotAllowed("POST");
      return this.handleRpc(req);
    }
    return undefined;
  }

  /** JSON-RPC 入站：`message/send` 与 `tasks/get`。 */
  async handleRpc(req: Request): Promise<Response> {
    if (!this.inboundEnabled) {
      return Response.json(
        {
          code: A2A_ERROR_CODES.A2A_DISABLED,
          message: "inbound A2A is disabled; set DEVICE_AGENT_A2A_TOKEN to enable it.",
        },
        { status: 503 },
      );
    }
    const authorization = req.headers.get("authorization") ?? "";
    const expected = `Bearer ${this.inboundToken}`;
    if (!safeEqual(authorization, expected)) {
      return Response.json(
        { code: A2A_ERROR_CODES.A2A_UNAUTHORIZED, message: "invalid A2A bearer token." },
        { status: 401 },
      );
    }

    let payload: unknown;
    try {
      payload = await req.json();
    } catch {
      return rpcFailure(null, -32700, "request body must be valid JSON");
    }
    if (!isRecord(payload) || payload.jsonrpc !== "2.0" || typeof payload.method !== "string") {
      return rpcFailure(null, -32600, "invalid JSON-RPC request");
    }
    const id = typeof payload.id === "string" || typeof payload.id === "number" ? payload.id : null;
    const method = payload.method;

    try {
      if (method === "message/send") {
        const params = isRecord(payload.params) ? payload.params : {};
        const text = extractMessageText(params.message).trim();
        if (text.length === 0)
          throw new A2AError(A2A_ERROR_CODES.A2A_MESSAGE_REQUIRED, "message is required");
        if (!this.turn) {
          throw new A2AError(
            A2A_ERROR_CODES.A2A_INBOUND_UNAVAILABLE,
            "inbound agent is not ready.",
            503,
          );
        }
        const taskId = `a2a-in-${crypto.randomUUID()}`;
        const contextId =
          typeof params.contextId === "string" && params.contextId.trim().length > 0
            ? params.contextId.trim()
            : taskId;
        const now = this.now();
        this.database.db
          .insert(a2aTasks)
          .values({
            id: taskId,
            direction: "inbound",
            contextId,
            state: "working",
            requestText: text,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        const result = await this.turn.runTurn({
          sessionId: taskId,
          message: text,
          ephemeral: true,
          executionPolicy: { toolNames: [] },
        });
        if (result.status !== "completed") {
          this.updateTask(taskId, {
            state: "failed",
            errorCode: result.errorCode ?? A2A_ERROR_CODES.A2A_INBOUND_UNAVAILABLE,
            errorText: result.text || "inbound turn failed",
          });
          throw new A2AError(
            A2A_ERROR_CODES.A2A_INBOUND_UNAVAILABLE,
            result.errorCode ?? "inbound turn failed",
            502,
          );
        }
        this.updateTask(taskId, { state: "completed", responseText: result.text });
        return rpcSuccess(id, this.toRpcTask(taskId));
      }

      if (method === "tasks/get") {
        const params = isRecord(payload.params) ? payload.params : {};
        const taskId = typeof params.id === "string" ? params.id : "";
        const task = taskId ? this.getTask(taskId) : undefined;
        if (!task) throw new A2AError(A2A_ERROR_CODES.A2A_TASK_NOT_FOUND, "task not found", 404);
        return rpcSuccess(id, this.toRpcTask(task.id));
      }

      throw new A2AError(
        A2A_ERROR_CODES.A2A_METHOD_NOT_FOUND,
        `method not supported: ${method}`,
        404,
      );
    } catch (error) {
      if (error instanceof A2AError) {
        return rpcFailure(id, -32000, error.message, { code: error.code });
      }
      return rpcFailure(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  /** A2A Task 形状：status + artifacts，兼容常见客户端读取方式。 */
  private toRpcTask(taskId: string): Record<string, unknown> {
    const task = this.getTask(taskId);
    if (!task) throw new A2AError(A2A_ERROR_CODES.A2A_TASK_NOT_FOUND, "task not found", 404);
    return {
      id: task.id,
      contextId: task.contextId,
      status: {
        state: task.state,
        timestamp: new Date(task.updatedAt).toISOString(),
        ...(task.responseText || task.errorText
          ? {
              message: {
                role: "agent",
                parts: [{ kind: "text", text: task.responseText || task.errorText }],
              },
            }
          : {}),
      },
      ...(task.responseText
        ? {
            artifacts: [
              {
                artifactId: `${task.id}-answer`,
                name: "answer",
                parts: [{ kind: "text", text: task.responseText }],
              },
            ],
          }
        : {}),
      metadata: {
        direction: task.direction,
        agentId: task.agentId,
        ...(task.errorCode ? { errorCode: task.errorCode } : {}),
      },
    };
  }

  private updateTask(
    taskId: string,
    patch: Partial<{
      state: A2ATaskView["state"];
      responseText: string;
      errorCode: string;
      errorText: string;
    }>,
  ): void {
    this.database.db
      .update(a2aTasks)
      .set({ ...patch, updatedAt: this.now() })
      .where(eq(a2aTasks.id, taskId))
      .run();
  }

  private touchAgent(agentId: string, status: number): void {
    this.database.db
      .update(a2aAgents)
      .set({ lastStatus: status, lastCheckedAt: this.now(), updatedAt: this.now() })
      .where(eq(a2aAgents.id, agentId))
      .run();
  }
}

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { code: "METHOD_NOT_ALLOWED", message: "unsupported method." },
    { status: 405, headers: { allow } },
  );
}

function rpcSuccess(id: string | number | null, result: unknown): Response {
  const body: A2AJsonRpcSuccess = { jsonrpc: "2.0", id: id ?? "unknown", result };
  return Response.json(body);
}

function rpcFailure(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  const body: A2AJsonRpcFailure = {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
  return Response.json(body);
}
