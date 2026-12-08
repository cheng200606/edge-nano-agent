/**
 * A2A 服务验收：Agent 注册、出站 JSON-RPC、入站 Bearer 鉴权、任务落库与 Agent Card。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";

import type { TurnService } from "../agent/turn";
import { configureLogging, createLogger } from "../utils/logger";
import { A2AService } from "./service";
import { A2AError } from "./types";

const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "..", "..", "..", "drizzle");
const TOKEN = "a2a-test-token-1234567890";

let dir = "";
let handle: DatabaseHandle;

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  dir = mkdtempSync(join(tmpdir(), "da-a2a-"));
  handle = openDatabase({ path: join(dir, "a2a.sqlite") });
  ensureSchema(handle, MIGRATIONS_FOLDER);
});

afterAll(() => {
  try {
    handle.close();
  } catch {
    // ignore
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function service(token = ""): A2AService {
  return new A2AService({
    database: handle,
    logger: createLogger("A2ATest"),
    version: "0.5.1",
    token,
    fetchFn: fakeFetch as typeof fetch,
  });
}

let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
let fetchResponse: () => Response = () =>
  Response.json({
    jsonrpc: "2.0",
    id: "remote",
    result: { artifacts: [{ parts: [{ kind: "text", text: "peer answer" }] }] },
  });

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  fetchCalls.push({ url: String(input), init });
  return fetchResponse();
}

function resetFetch(): void {
  fetchCalls = [];
  fetchResponse = () =>
    Response.json({
      jsonrpc: "2.0",
      id: "remote",
      result: { artifacts: [{ parts: [{ kind: "text", text: "peer answer" }] }] },
    });
}

beforeEach(() => {
  handle.sqlite.exec("DELETE FROM a2a_tasks; DELETE FROM a2a_agents;");
  resetFetch();
});

describe("A2A service", () => {
  test("注册 Agent：token 不出现在视图里，重复 URL 被拒绝", () => {
    resetFetch();
    const a2a = service();
    const agent = a2a.upsertAgent({
      name: "Peer Power Agent",
      url: "http://127.0.0.1:3200",
      token: "peer-secret-token",
      description: "test peer",
    });
    expect(agent.id).toBe("peer-power-agent");
    expect(agent.hasToken).toBe(true);
    expect(JSON.stringify(agent)).not.toContain("peer-secret-token");
    expect(a2a.listAgents().length).toBe(1);

    expect(() => a2a.upsertAgent({ name: "duplicate", url: "http://127.0.0.1:3200" })).toThrow(
      A2AError,
    );
  });

  test("出站 message/send：解析 artifacts 文本、写任务、带 Bearer token", async () => {
    resetFetch();
    const a2a = service();
    const agent = a2a.upsertAgent({
      name: "Peer A",
      url: "http://127.0.0.1:3201/",
      token: "peer-token",
    });
    const task = await a2a.sendMessage(agent.id, "check the dorm load", "ctx-1");
    expect(task.state).toBe("completed");
    expect(task.responseText).toBe("peer answer");
    expect(task.contextId).toBe("ctx-1");
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe("http://127.0.0.1:3201/a2a");
    const headers = fetchCalls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer peer-token");
    expect(a2a.getAgent(agent.id)?.lastStatus).toBe(200);
    expect(a2a.listTasks().length).toBeGreaterThanOrEqual(1);
  });

  test("出站失败：任务标记 failed，错误码可追溯", async () => {
    resetFetch();
    fetchResponse = () => new Response("boom", { status: 500 });
    const a2a = service();
    const agent = a2a.upsertAgent({ name: "Peer B", url: "http://127.0.0.1:3202" });
    await expect(a2a.sendMessage(agent.id, "hello")).rejects.toBeInstanceOf(A2AError);
    const tasks = a2a.listTasks();
    const failed = tasks.find((task) => task.agentId === agent.id);
    expect(failed?.state).toBe("failed");
    expect(failed?.errorCode).toBe("A2A_SEND_FAILED");
  });

  test("入站 JSON-RPC：无 token 503、错 token 401、正确 token 返回 completed 任务", async () => {
    resetFetch();
    const disabled = service("");
    const disabledResponse = await disabled.handleRpc(
      new Request("http://127.0.0.1:3000/a2a", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "message/send" }),
      }),
    );
    expect(disabledResponse.status).toBe(503);

    const a2a = service(TOKEN);
    const fakeTurn = {
      runTurn: async (request: { sessionId: string }) => ({
        sessionId: request.sessionId,
        status: "completed",
        text: "pong from edge",
        events: [],
        persistedMessages: 0,
      }),
    } as unknown as TurnService;
    a2a.attachTurn(fakeTurn);

    const unauthorized = await a2a.handleRpc(
      new Request("http://127.0.0.1:3000/a2a", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "message/send" }),
      }),
    );
    expect(unauthorized.status).toBe(401);

    const response = await a2a.handleRpc(
      new Request("http://127.0.0.1:3000/a2a", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc-1",
          method: "message/send",
          params: { message: { role: "user", parts: [{ kind: "text", text: "hello" }] } },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: {
        id?: string;
        status?: { state?: string };
        artifacts?: Array<{ parts?: Array<{ text?: string }> }>;
      };
    };
    expect(body.result?.status?.state).toBe("completed");
    expect(body.result?.artifacts?.[0]?.parts?.[0]?.text).toBe("pong from edge");
    const taskId = body.result?.id ?? "";
    const lookup = await a2a.handleRpc(
      new Request("http://127.0.0.1:3000/a2a", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "rpc-2",
          method: "tasks/get",
          params: { id: taskId },
        }),
      }),
    );
    const lookupBody = (await lookup.json()) as { result?: { id?: string } };
    expect(lookupBody.result?.id).toBe(taskId);
  });

  test("Agent Card 与公开入口：GET card 200，GET /a2a 405", async () => {
    const a2a = service();
    const card = await a2a.handleHttp(
      new Request("http://127.0.0.1:3000/.well-known/agent-card.json"),
    );
    expect(card?.status).toBe(200);
    const body = (await card?.json()) as { url?: string; capabilities?: { streaming?: boolean } };
    expect(body.url).toBe("http://127.0.0.1:3000/a2a");
    expect(body.capabilities?.streaming).toBe(false);

    const wrongMethod = await a2a.handleHttp(new Request("http://127.0.0.1:3000/a2a"));
    expect(wrongMethod?.status).toBe(405);
    expect(wrongMethod?.headers.get("allow")).toBe("POST");
  });
});
