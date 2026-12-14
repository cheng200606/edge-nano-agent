/**
 * A2A 控制台 REST：Agent 增删改查、真实出站发消息、任务历史与错误码。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { createApiFixture } from "./test-support";

const fixture = createApiFixture({
  a2aFetch: (async () =>
    Response.json({
      jsonrpc: "2.0",
      id: "peer",
      result: { artifacts: [{ parts: [{ kind: "text", text: "peer says hi" }] }] },
    })) as unknown as typeof fetch,
});

afterAll(() => fixture.dispose());
beforeEach(() => {
  fixture.handle.sqlite.exec("DELETE FROM a2a_tasks; DELETE FROM a2a_agents;");
});

async function fetchApi(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown; text: string }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fixture.router.handle(new Request(`http://127.0.0.1:3000${path}`, init));
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

async function createPeer(): Promise<void> {
  const created = await fetchApi("POST", "/api/a2a/agents", {
    name: "Peer Power",
    url: "http://127.0.0.1:3299",
    token: "peer-secret",
  });
  expect(created.status).toBe(201);
}

describe("A2A REST", () => {
  test("初始列表 implemented=true，入站默认关闭", async () => {
    const res = await fetchApi("GET", "/api/a2a/agents");
    expect(res.status).toBe(200);
    const body = res.json as {
      implemented: boolean;
      agents: unknown[];
      inbound: { enabled: boolean };
      cardUrl: string;
    };
    expect(body.implemented).toBe(true);
    expect(body.agents).toEqual([]);
    expect(body.inbound.enabled).toBe(false);
    expect(body.cardUrl).toBe("/.well-known/agent-card.json");
  });

  test("新增 Agent 201，token 不回显；重复 URL 400", async () => {
    await createPeer();
    const list = await fetchApi("GET", "/api/a2a/agents");
    const agents = (list.json as { agents: Array<{ id: string; hasToken: boolean }> }).agents;
    expect(agents[0]?.id).toBe("peer-power");
    expect(agents[0]?.hasToken).toBe(true);
    expect(list.text).not.toContain("peer-secret");

    const duplicate = await fetchApi("POST", "/api/a2a/agents", {
      name: "duplicate",
      url: "http://127.0.0.1:3299",
    });
    expect(duplicate.status).toBe(400);
    expect((duplicate.json as { code: string }).code).toBe("A2A_AGENT_INVALID");
  });

  test("发消息返回真实出站任务，并写入任务历史", async () => {
    await createPeer();
    const sent = await fetchApi("POST", "/api/a2a/agents/peer-power/message", {
      message: "hello peer",
    });
    expect(sent.status).toBe(200);
    const task = (sent.json as { task: { state: string; responseText: string } }).task;
    expect(task.state).toBe("completed");
    expect(task.responseText).toBe("peer says hi");

    const history = await fetchApi("GET", "/api/a2a/tasks?limit=10");
    expect(history.status).toBe(200);
    const tasks = (history.json as { tasks: Array<{ state: string }> }).tasks;
    expect(tasks.some((row) => row.state === "completed")).toBe(true);
  });

  test("PATCH 更新描述、DELETE 后任务 404", async () => {
    await createPeer();
    const patched = await fetchApi("PATCH", "/api/a2a/agents/peer-power", {
      description: "updated",
    });
    expect(patched.status).toBe(200);
    expect((patched.json as { agent: { description: string } }).agent.description).toBe("updated");

    const deleted = await fetchApi("DELETE", "/api/a2a/agents/peer-power");
    expect(deleted.status).toBe(200);
    const missing = await fetchApi("GET", "/api/a2a/tasks/none");
    expect(missing.status).toBe(404);
    expect((missing.json as { code: string }).code).toBe("A2A_TASK_NOT_FOUND");
  });
});
