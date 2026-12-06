/**
 * 工作流 REST 测试：真 SQLite + 真路由表（不占端口）。
 *
 * 覆盖契约：CRUD、启停、手动触发、运行历史、能力清单、工具目录，
 * 以及“校验错误必须指到字段”和“删除级联运行历史”。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRouter, flattenRoutes, prefixHttpRoutes } from "./route-table";
import type { ApiRouter } from "./routes";
import { type ApiCall, type ApiFixture, createApiFixture } from "./test-support";
import {
  createWorkflowRoutes,
  createWorkflowRuntime,
  type WorkflowApiRuntime,
} from "./workflows-api";

let fx: ApiFixture;
let runtime: WorkflowApiRuntime;
let router: ApiRouter;

const ruleBody = (overrides: Record<string, unknown> = {}) => ({
  id: "wf-api",
  name: "API workflow",
  enabled: true,
  productId: "p1",
  deviceId: "d1",
  trigger: { kind: "telemetry" },
  conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
  actions: [{ type: "log_event", eventType: "info", message: "too hot: {{payload.temperature}}" }],
  ...overrides,
});

async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiCall<T>> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await router.handle(new Request(`http://127.0.0.1:3000${path}`, init));
  const text = await res.text();
  let json: T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    json = undefined as T;
  }
  return { status: res.status, headers: res.headers, json, text };
}

beforeAll(() => {
  fx = createApiFixture();
  runtime = createWorkflowRuntime(fx.deps);
  const routes = prefixHttpRoutes("/api", createWorkflowRoutes(fx.deps, runtime));
  const base = createRouter(routes);
  router = {
    routes,
    handle: (req) => base.handle(req),
    describe: () => base.describe(),
    table: () => flattenRoutes(routes),
  };
});

afterAll(() => {
  fx.dispose();
});

describe("工作流 CRUD", () => {
  test("POST /api/workflows 新建返回 201 + workflow", async () => {
    const { status, json } = await call("POST", "/api/workflows", ruleBody());
    expect(status).toBe(201);
    const workflow = (json as { workflow: Record<string, unknown> }).workflow;
    expect(workflow.id).toBe("wf-api");
    expect(workflow.enabled).toBe(true);
    expect(workflow.productId).toBe("p1");
    expect(workflow.trigger).toEqual({ kind: "telemetry" });
    expect(workflow.actions).toHaveLength(1);
  });

  test("GET /api/workflows 返回分页信封与 workflows 兼容字段", async () => {
    const { status, json } = await call<{
      items: unknown[];
      count: number;
      workflows: unknown[];
    }>("GET", "/api/workflows");
    expect(status).toBe(200);
    expect(json.count).toBe(1);
    expect(json.items).toHaveLength(1);
    expect(json.workflows).toHaveLength(1);
  });

  test("GET /api/workflows/:id 与 PUT 更新", async () => {
    const detail = await call<{ workflow: Record<string, unknown> }>(
      "GET",
      "/api/workflows/wf-api",
    );
    expect(detail.status).toBe(200);
    expect(detail.json.workflow.id).toBe("wf-api");

    const updated = await call<{ workflow: Record<string, unknown> }>(
      "PUT",
      "/api/workflows/wf-api",
      ruleBody({ name: "Renamed", enabled: false }),
    );
    expect(updated.status).toBe(200);
    expect(updated.json.workflow.name).toBe("Renamed");
    expect(updated.json.workflow.enabled).toBe(false);
  });

  test("PUT 不存在的规则 → 404 WORKFLOW_NOT_FOUND", async () => {
    const { status, json } = await call("PUT", "/api/workflows/ghost", ruleBody({ id: "ghost" }));
    expect(status).toBe(404);
    expect((json as { code: string }).code).toBe("WORKFLOW_NOT_FOUND");
  });

  test("非法规则（actions + flow）→ 400 且 issues 指到字段", async () => {
    const { status, json } = await call("POST", "/api/workflows", {
      ...ruleBody({ id: "wf-bad" }),
      flow: { steps: [{ id: "e1", type: "end" }], edges: [{ from: "trigger", to: "e1" }] },
    });
    expect(status).toBe(400);
    const body = json as { code: string; details: { issues: Array<{ path: string }> } };
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.details.issues.some((issue) => issue.path === "actions")).toBe(true);
  });

  test("未知字段被拒绝", async () => {
    const { status, json } = await call("POST", "/api/workflows", {
      ...ruleBody({ id: "wf-unknown" }),
      secret: "x",
    });
    expect(status).toBe(400);
    expect((json as { code: string }).code).toBe("VALIDATION_FAILED");
  });
});

describe("POST /api/workflows/validate", () => {
  test("合法规则 → 200 { ok: true }，且不落库", async () => {
    const { status, json } = await call<{ ok: boolean }>(
      "POST",
      "/api/workflows/validate",
      ruleBody({ id: "wf-validate" }),
    );
    expect(status).toBe(200);
    expect(json.ok).toBe(true);

    const saved = await call("GET", "/api/workflows/wf-validate");
    expect(saved.status).toBe(404);
  });

  test("非法图（边指向未知节点）→ 400，issues 带 path/code/message/nodeId", async () => {
    const { status, json } = await call<{
      code: string;
      message: string;
      details: {
        issues: Array<{ path: string; code: string; message: string; nodeId?: string }>;
      };
    }>("POST", "/api/workflows/validate", {
      id: "wf-bad-validate",
      name: "bad flow",
      enabled: true,
      trigger: { kind: "telemetry" },
      flow: {
        steps: [{ id: "done", type: "end" }],
        edges: [{ from: "trigger", to: "ghost" }],
      },
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.message).toBe("workflow rule is invalid");
    const issue = json.details.issues.find((item) => item.code === "UNKNOWN_EDGE_TARGET");
    expect(issue).toBeDefined();
    expect(issue?.path).toBe("flow.edges[0].to");
    expect(typeof issue?.message).toBe("string");
    expect(issue?.nodeId).toBe("ghost");
  });

  test("结构非法（actions + flow 同时给）→ 400 且 issues 指到字段", async () => {
    const { status, json } = await call<{
      code: string;
      details: { issues: Array<{ path: string; code: string }> };
    }>("POST", "/api/workflows/validate", {
      ...ruleBody({ id: "wf-bad-validate-schema" }),
      flow: { steps: [{ id: "done", type: "end" }], edges: [{ from: "trigger", to: "done" }] },
    });
    expect(status).toBe(400);
    expect(json.code).toBe("VALIDATION_FAILED");
    expect(json.details.issues.some((issue) => issue.path === "actions")).toBe(true);
    expect(json.details.issues[0]?.code).toBe("SCHEMA_VALIDATION_FAILED");
  });

  test("未知字段 → 400；GET /api/workflows/validate 是 405（字面量优先）", async () => {
    const unknown = await call("POST", "/api/workflows/validate", {
      ...ruleBody({ id: "wf-validate-unknown" }),
      secret: "x",
    });
    expect(unknown.status).toBe(400);
    expect((unknown.json as { code: string }).code).toBe("VALIDATION_FAILED");
    expect(
      (
        unknown.json as {
          details: { unsupportedFields: string[]; allowedFields: string[] };
        }
      ).details,
    ).toEqual({
      unsupportedFields: ["secret"],
      allowedFields: [
        "id",
        "name",
        "description",
        "enabled",
        "productId",
        "deviceId",
        "trigger",
        "conditions",
        "actions",
        "flow",
        "allowedTools",
        "allowedSkills",
        "ignoreWorkflowEvents",
        "minTriggerIntervalMs",
      ],
    });

    const wrongMethod = await call("GET", "/api/workflows/validate");
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
  });
});

describe("启停与手动触发", () => {
  test("POST /api/workflows/:id/enable 启停", async () => {
    const { status, json } = await call<{ workflow: Record<string, unknown> }>(
      "POST",
      "/api/workflows/wf-api/enable",
      { enabled: true },
    );
    expect(status).toBe(200);
    expect(json.workflow.enabled).toBe(true);

    const patched = await call<{ workflow: Record<string, unknown> }>(
      "PATCH",
      "/api/workflows/wf-api/enable",
      { enabled: false },
    );
    expect(patched.status).toBe(200);
    expect(patched.json.workflow.enabled).toBe(false);

    // 手动运行需要规则是启用的
    await call("PATCH", "/api/workflows/wf-api/enable", { enabled: true });
  });

  test("enable 缺 enabled 字段 → 400", async () => {
    const { status, json } = await call("POST", "/api/workflows/wf-api/enable", {});
    expect(status).toBe(400);
    expect((json as { code: string }).code).toBe("VALIDATION_FAILED");
  });

  test("POST /api/workflows/:id/runs 手动触发 → 运行记录与步骤", async () => {
    const { status, json } = await call<{
      run: Record<string, unknown>;
      steps: Array<Record<string, unknown>>;
    }>("POST", "/api/workflows/wf-api/runs", { payload: { temperature: 35 } });
    expect(status).toBe(200);
    expect(json.run.status).toBe("succeeded");
    expect(json.run.stepCount).toBe(1);
    expect(json.steps).toHaveLength(1);
    expect(json.steps[0]?.type).toBe("action");
    expect(json.steps[0]?.ok).toBe(true);
  });

  test("条件不满足的手动触发 → skipped", async () => {
    const { status, json } = await call<{ run: Record<string, unknown> }>(
      "POST",
      "/api/workflows/wf-api/runs",
      { payload: { temperature: 10 } },
    );
    expect(status).toBe(200);
    expect(json.run.status).toBe("skipped");
    expect(json.run.skippedReason).toBe("CONDITIONS_NOT_MATCHED");
  });

  test("不存在的规则手动触发 → 404", async () => {
    const { status, json } = await call("POST", "/api/workflows/ghost/runs", {});
    expect(status).toBe(404);
    expect((json as { code: string }).code).toBe("WORKFLOW_NOT_FOUND");
  });
});

describe("运行历史查询", () => {
  test("GET /api/workflows/:id/runs 与 /api/workflow-runs", async () => {
    const byWorkflow = await call<{ runs: unknown[]; count: number }>(
      "GET",
      "/api/workflows/wf-api/runs",
    );
    expect(byWorkflow.status).toBe(200);
    expect(byWorkflow.json.count).toBe(1);

    const global = await call<{ runs: unknown[]; total: number }>("GET", "/api/workflow-runs");
    expect(global.status).toBe(200);
    expect(global.json.total).toBe(1);

    const succeeded = await call<{ runs: Array<{ status: string; dbStatus: string }> }>(
      "GET",
      "/api/workflow-runs?status=succeeded",
    );
    expect(succeeded.json.runs[0]?.status).toBe("succeeded");
    expect(succeeded.json.runs[0]?.dbStatus).toBe("completed");
  });

  test("GET /api/workflow-runs/:runId 返回步骤；未知 runId → 404", async () => {
    const list = await call<{ runs: Array<{ id: string }> }>("GET", "/api/workflow-runs");
    const runId = list.json.runs[0]?.id as string;

    const detail = await call<{ run: Record<string, unknown>; steps: unknown[] }>(
      "GET",
      `/api/workflow-runs/${runId}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.json.run.id).toBe(runId);
    expect(detail.json.steps).toHaveLength(1);

    const missing = await call("GET", "/api/workflow-runs/run-missing");
    expect(missing.status).toBe(404);
    expect((missing.json as { code: string }).code).toBe("WORKFLOW_RUN_NOT_FOUND");
  });
});

describe("事件触发链路（runtime.runner）", () => {
  test("device_events 行触发规则 → 运行可从 REST 查到", async () => {
    await call(
      "POST",
      "/api/workflows",
      ruleBody({
        id: "wf-event",
        conditions: [{ path: "payload.temperature", op: "gt", value: 30 }],
      }),
    );
    // 停掉前一条同触发器规则，避免同一事件命中两条规则
    await call("PATCH", "/api/workflows/wf-api/enable", { enabled: false });

    const eventId = fx.service.logEvent({
      productId: "p1",
      deviceId: "d1",
      type: "telemetry",
      summary: "temperature",
      detail: { values: { temperature: 33 } },
      source: "mqtt",
      occurredAt: Date.now(),
    });
    const row = fx.service
      .listDeviceEventsInProduct("p1", "d1", 5)
      .find((item) => item.id === eventId);
    expect(row).toBeDefined();

    const results = await runtime.runner.handleDeviceEventRow(row as NonNullable<typeof row>);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("succeeded");

    const runs = await call<{ runs: Array<{ workflowId: string; status: string }> }>(
      "GET",
      "/api/workflows/wf-event/runs",
    );
    expect(runs.json.runs[0]?.workflowId).toBe("wf-event");
    expect(runs.json.runs[0]?.status).toBe("succeeded");
  });
});

describe("能力清单 / 工具目录", () => {
  test("GET /api/workflow-capabilities", async () => {
    const { status, json } = await call<{
      triggerKinds: string[];
      conditionOps: string[];
      actionTypes: string[];
      nodeTypes: string[];
      decision: { abstainPort: string };
    }>("GET", "/api/workflow-capabilities");
    expect(status).toBe(200);
    expect(json.triggerKinds).toEqual([
      "telemetry",
      "device_event",
      "device_online",
      "device_offline",
      "command_result",
    ]);
    expect(json.conditionOps).toHaveLength(8);
    expect(json.actionTypes).toHaveLength(7);
    expect(json.nodeTypes).toHaveLength(6);
    expect(json.decision.abstainPort).toBe("insufficient_evidence");
  });

  test("GET /api/tool-catalog 含工作流四工具", async () => {
    const { status, json } = await call<{ count: number; tools: Array<{ name: string }> }>(
      "GET",
      "/api/tool-catalog",
    );
    expect(status).toBe(200);
    expect(json.count).toBeGreaterThan(0);
    const names = json.tools.map((tool) => tool.name);
    expect(names).toContain("save_workflow");
    expect(names).toContain("list_workflows");
    expect(names).toContain("set_workflow_enabled");
    expect(names).toContain("delete_workflow");
  });
});

describe("删除与降级", () => {
  test("DELETE 规则级联删除运行历史", async () => {
    const deleted = await call("DELETE", "/api/workflows/wf-api");
    expect(deleted.status).toBe(200);
    expect((deleted.json as { deleted: boolean }).deleted).toBe(true);

    const runs = await call<{ runs: unknown[] }>("GET", "/api/workflow-runs?workflowId=wf-api");
    expect(runs.json.runs).toEqual([]);

    const missing = await call("GET", "/api/workflows/wf-api");
    expect(missing.status).toBe(404);
  });

  test("DELETE /api/workflows 仍是 405 + Allow（方法未实现，不是路径不存在）", async () => {
    const { status, headers } = await call("DELETE", "/api/workflows");
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET, POST");
  });

  test("未接线时 createWorkflowRoutes() 返回 501 而不是崩溃", async () => {
    const fallback = createRouter(prefixHttpRoutes("/api", createWorkflowRoutes()));
    const res = await fallback.handle(
      new Request("http://127.0.0.1:3000/api/workflows", { method: "GET" }),
    );
    expect(res.status).toBe(501);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("WORKFLOWS_NOT_IMPLEMENTED");
  });
});
