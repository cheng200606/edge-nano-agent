/**
 * A2A 控制台/API 路由（全部在 `/api` 下，受 console-auth 保护）：
 *
 *   GET    /api/a2a/agents              已登记 Agent + 入站开关状态
 *   POST   /api/a2a/agents              新增/更新 Agent
 *   PATCH  /api/a2a/agents/:agentId     局部更新
 *   DELETE /api/a2a/agents/:agentId     删除
 *   POST   /api/a2a/agents/:agentId/message  发一条消息（真实出站 JSON-RPC）
 *   GET    /api/a2a/tasks               最近任务
 *   GET    /api/a2a/tasks/:taskId       单条任务
 *
 * 公开的 Agent Card / `/a2a` JSON-RPC 不在这里：它们在 http-server 里绕过 console-auth，
 * 由 A2AService.handleHttp 自己用 Bearer token 鉴权。
 */

import { A2A_ERROR_CODES, A2AError } from "../a2a/types";
import type { ApiDeps } from "./api-context";
import { ApiError, withErrorHandling } from "./errors";
import { errorResponse, jsonResponse } from "./responses";
import { byMethod, type Route } from "./route-table";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function mapA2A<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof A2AError) {
      throw new ApiError(error.status, error.code, error.message);
    }
    throw error;
  }
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "INVALID_JSON", "request body must be valid JSON");
  }
  if (!isRecord(body)) {
    throw new ApiError(400, "INVALID_JSON", "request body must be a JSON object");
  }
  return body;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function createA2ARoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("a2a");
  const unavailable = () =>
    errorResponse(501, "A2A_UNAVAILABLE", "A2A service is not configured in this process.");

  return [
    byMethod("/a2a/agents", {
      GET: withErrorHandling(async () => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        return jsonResponse({
          implemented: true,
          agents: a2a.listAgents(),
          inbound: { enabled: a2a.inboundEnabled, tokenConfigured: a2a.inboundEnabled },
          cardUrl: "/.well-known/agent-card.json",
        });
      }, log),

      POST: withErrorHandling(async (req) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const body = await readBody(req);
        const name = str(body.name) ?? "";
        const url = str(body.url) ?? "";
        const agent = await mapA2A(() =>
          a2a.upsertAgent({
            ...(str(body.id) ? { id: str(body.id) as string } : {}),
            name,
            url,
            ...(str(body.description) !== undefined
              ? { description: str(body.description) as string }
              : {}),
            ...(str(body.token) !== undefined ? { token: str(body.token) as string } : {}),
            ...(bool(body.enabled) !== undefined ? { enabled: bool(body.enabled) as boolean } : {}),
          }),
        );
        return jsonResponse({ agent }, { status: 201 });
      }, log),
    }),

    byMethod("/a2a/agents/:agentId", {
      PATCH: withErrorHandling(async (req, params) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const agentId = params.agentId ?? "";
        const existing = a2a.getAgent(agentId);
        if (!existing) {
          return errorResponse(
            404,
            A2A_ERROR_CODES.A2A_AGENT_NOT_FOUND,
            `agent not found: ${agentId}`,
          );
        }
        const body = await readBody(req);
        const agent = await mapA2A(() =>
          a2a.upsertAgent({
            id: agentId,
            name: str(body.name) ?? existing.name,
            url: str(body.url) ?? existing.url,
            description: str(body.description) ?? existing.description,
            ...(str(body.token) !== undefined ? { token: str(body.token) as string } : {}),
            ...(bool(body.enabled) !== undefined ? { enabled: bool(body.enabled) as boolean } : {}),
          }),
        );
        return jsonResponse({ agent });
      }, log),

      DELETE: withErrorHandling(async (_req, params) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const agentId = params.agentId ?? "";
        if (!a2a.removeAgent(agentId)) {
          return errorResponse(
            404,
            A2A_ERROR_CODES.A2A_AGENT_NOT_FOUND,
            `agent not found: ${agentId}`,
          );
        }
        return jsonResponse({ deleted: true, id: agentId });
      }, log),
    }),

    byMethod("/a2a/agents/:agentId/message", {
      POST: withErrorHandling(async (req, params) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const body = await readBody(req);
        const message = str(body.message)?.trim() ?? "";
        if (message.length === 0) {
          return errorResponse(
            400,
            A2A_ERROR_CODES.A2A_MESSAGE_REQUIRED,
            "message must be a non-empty string",
          );
        }
        const task = await mapA2A(() =>
          a2a.sendMessage(params.agentId ?? "", message, str(body.contextId)?.trim() || undefined),
        );
        return jsonResponse({ task });
      }, log),
    }),

    byMethod("/a2a/tasks", {
      GET: withErrorHandling(async (req) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const url = new URL(req.url);
        const requested = Number(url.searchParams.get("limit") ?? 50);
        const limit = Number.isFinite(requested) ? requested : 50;
        const tasks = a2a.listTasks(limit);
        return jsonResponse({ tasks, count: tasks.length });
      }, log),
    }),

    byMethod("/a2a/tasks/:taskId", {
      GET: withErrorHandling(async (_req, params) => {
        const a2a = deps.a2a;
        if (!a2a) return unavailable();
        const task = a2a.getTask(params.taskId ?? "");
        if (!task) {
          return errorResponse(
            404,
            A2A_ERROR_CODES.A2A_TASK_NOT_FOUND,
            `task not found: ${params.taskId ?? ""}`,
          );
        }
        return jsonResponse({ task });
      }, log),
    }),
  ];
}
