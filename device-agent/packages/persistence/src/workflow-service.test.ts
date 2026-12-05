/**
 * WorkflowService 单测：真临时库 + 真迁移。
 * 重点覆盖「事后很难补」的四件事：JSON 三列读写、运行/步骤分页、
 * 删除规则的显式级联、去重键的唯一索引与 TTL。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "./db/client";
import { ensureSchema } from "./db/schema-lifecycle";
import {
  DEFAULT_WORKFLOW_DEDUPE_TTL_MS,
  WorkflowService,
  WorkflowServiceError,
} from "./workflow-service";

const migrationsFolder = join(import.meta.dir, "..", "..", "..", "drizzle");

let dir = "";
let handle: DatabaseHandle;
let service: WorkflowService;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "da-wf-svc-"));
  handle = openDatabase({ path: join(dir, "test.sqlite") });
  ensureSchema(handle, migrationsFolder);
  service = new WorkflowService(handle);
});

afterAll(() => {
  try {
    service.dispose();
  } catch {
    // ignore
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 上 WAL 句柄可能短暂占用
  }
});

const ruleInput = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Rule ${id}`,
  description: "",
  enabled: true,
  trigger: { kind: "telemetry" },
  graph: {
    conditions: [],
    actions: [{ type: "log_event", eventType: "info", message: "hi" }],
    ignoreWorkflowEvents: true,
  },
  scope: { productId: "p1" },
  ...overrides,
});

describe("规则 CRUD", () => {
  test("新建后按 id 取回，JSON 三列原样保存", () => {
    const created = service.upsertRule(ruleInput("wf-crud"));
    expect(created.id).toBe("wf-crud");
    expect((created.trigger as Record<string, unknown>).kind).toBe("telemetry");
    expect((created.scope as Record<string, unknown>).productId).toBe("p1");
    expect(service.getRule("wf-crud")?.name).toBe("Rule wf-crud");
  });

  test("同 id 覆盖保留 createdAt、刷新 updatedAt", () => {
    const before = service.getRule("wf-crud");
    const updated = service.upsertRule(ruleInput("wf-crud", { name: "Renamed", enabled: false }));
    expect(updated.name).toBe("Renamed");
    expect(updated.enabled).toBe(false);
    expect(updated.createdAt).toBe(before?.createdAt as number);
  });

  test("listRules 支持 enabled / productId / cursor / limit", () => {
    service.upsertRule(ruleInput("wf-a"));
    service.upsertRule(ruleInput("wf-b", { enabled: false }));
    service.upsertRule(ruleInput("wf-c", { scope: { productId: "p2" } }));

    const enabled = service.listRules({ enabled: true }).map((rule) => rule.id);
    expect(enabled).toContain("wf-a");
    expect(enabled).not.toContain("wf-b");

    const productP2 = service.listRules({ productId: "p2" }).map((rule) => rule.id);
    expect(productP2).toEqual(["wf-c"]);

    const afterCursor = service.listRules({ cursor: "wf-a" }).map((rule) => rule.id);
    expect(afterCursor).not.toContain("wf-a");

    expect(service.listRules({ limit: 1 })).toHaveLength(1);
  });

  test("setRuleEnabled 不存在时返回 undefined", () => {
    expect(service.setRuleEnabled("wf-missing", false)).toBeUndefined();
    const updated = service.setRuleEnabled("wf-a", false);
    expect(updated?.enabled).toBe(false);
  });

  test("删除规则显式级联 runs / steps / dedupe", () => {
    service.upsertRule(ruleInput("wf-delete"));
    service.createRun({
      id: "run-delete",
      workflowId: "wf-delete",
      trigger: { eventId: "e1" },
      startedAt: 1,
    });
    service.appendRunStep({
      runId: "run-delete",
      nodeId: "a1",
      type: "action",
      actionType: "log_event",
      ok: true,
      durationMs: 3,
      details: { message: "hi" },
    });
    service.tryClaimDedupeKey({ workflowId: "wf-delete", dedupeKey: "k", now: 1 });

    expect(service.deleteRule("wf-delete")).toBe(true);
    expect(service.getRule("wf-delete")).toBeUndefined();
    expect(service.getRun("run-delete")).toBeUndefined();
    expect(service.listRunSteps("run-delete")).toEqual([]);
    expect(service.countDedupeKeys("wf-delete")).toBe(0);
    expect(service.deleteRule("wf-delete")).toBe(false);
  });

  test("不存在的规则 getRule 返回 undefined", () => {
    expect(service.getRule("nope")).toBeUndefined();
  });
});

describe("运行与步骤", () => {
  test("createRun → appendRunStep → finishRun", () => {
    service.upsertRule(ruleInput("wf-run"));
    const run = service.createRun({
      id: "run-1",
      workflowId: "wf-run",
      trigger: { eventId: "evt-1", productId: "p1" },
      startedAt: 1000,
    });
    expect(run.status).toBe("running");
    expect(run.finishedAt).toBeNull();

    const stepId = service.appendRunStep({
      runId: "run-1",
      nodeId: "action-1",
      type: "action",
      actionType: "log_event",
      ok: true,
      durationMs: 12,
      details: { message: "hi" },
    });
    expect(stepId).toBeGreaterThan(0);

    const finished = service.finishRun("run-1", {
      status: "completed",
      summary: "succeeded: 1 step",
      finishedAt: 2000,
    });
    expect(finished?.status).toBe("completed");
    expect(finished?.finishedAt).toBe(2000);
    expect(finished?.summary).toBe("succeeded: 1 step");

    const steps = service.listRunSteps("run-1");
    expect(steps).toHaveLength(1);
    expect(steps[0]?.ok).toBe(true);
    expect(steps[0]?.durationMs).toBe(12);
  });

  test("listRuns / countRuns 支持 workflowId / status 过滤且按时间倒序", () => {
    service.upsertRule(ruleInput("wf-list"));
    service.createRun({ id: "run-a", workflowId: "wf-list", trigger: {}, startedAt: 100 });
    service.createRun({ id: "run-b", workflowId: "wf-list", trigger: {}, startedAt: 300 });
    service.finishRun("run-a", { status: "failed", finishedAt: 400 });

    expect(service.listRuns({ workflowId: "wf-list" }).map((run) => run.id)).toEqual([
      "run-b",
      "run-a",
    ]);
    expect(service.countRuns("wf-list")).toBe(2);
    expect(service.countRuns("wf-list", "failed")).toBe(1);
    expect(service.listRuns({ status: "failed" }).map((run) => run.id)).toContain("run-a");
  });

  test("failInterruptedRuns 只收敛 running 且写入 code", () => {
    service.upsertRule(ruleInput("wf-recover"));
    service.createRun({ id: "run-running", workflowId: "wf-recover", trigger: {}, startedAt: 1 });
    service.createRun({ id: "run-done", workflowId: "wf-recover", trigger: {}, startedAt: 2 });
    service.finishRun("run-done", { status: "completed", finishedAt: 3 });

    // 前面的用例可能还留着 running 行（run-b），这里只断言“至少收敛了本条”
    expect(service.failInterruptedRuns(5000)).toBeGreaterThanOrEqual(1);
    const running = service.getRun("run-running");
    expect(running?.status).toBe("failed");
    expect(running?.error).toContain("WORKFLOW_RUN_INTERRUPTED");
    expect(service.getRun("run-done")?.status).toBe("completed");
    expect(service.failInterruptedRuns(6000)).toBe(0);
  });

  test("createRun 重复 id 抛 INVALID_ARGUMENT", () => {
    service.upsertRule(ruleInput("wf-dup-run"));
    service.createRun({ id: "run-dup", workflowId: "wf-dup-run", trigger: {} });
    expect(() =>
      service.createRun({ id: "run-dup", workflowId: "wf-dup-run", trigger: {} }),
    ).toThrow(WorkflowServiceError);
  });
});

describe("去重键", () => {
  test("同 workflowId + dedupeKey 只能抢一次", () => {
    expect(service.tryClaimDedupeKey({ workflowId: "wf-d", dedupeKey: "h1", now: 1 })).toBe(true);
    expect(service.tryClaimDedupeKey({ workflowId: "wf-d", dedupeKey: "h1", now: 2 })).toBe(false);
    // 不同规则可以各抢一次同一事件
    expect(service.tryClaimDedupeKey({ workflowId: "wf-e", dedupeKey: "h1", now: 2 })).toBe(true);
    expect(service.hasDedupeKey("wf-d", "h1")).toBe(true);
  });

  test("过期后可以重新抢占（TTL 生效）", () => {
    const ttl = 1000;
    expect(
      service.tryClaimDedupeKey({ workflowId: "wf-ttl", dedupeKey: "k", ttlMs: ttl, now: 1000 }),
    ).toBe(true);
    expect(
      service.tryClaimDedupeKey({ workflowId: "wf-ttl", dedupeKey: "k", ttlMs: ttl, now: 1500 }),
    ).toBe(false);
    expect(
      service.tryClaimDedupeKey({ workflowId: "wf-ttl", dedupeKey: "k", ttlMs: ttl, now: 2001 }),
    ).toBe(true);
  });

  test("默认 TTL 是 24 小时", () => {
    expect(DEFAULT_WORKFLOW_DEDUPE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    service.tryClaimDedupeKey({ workflowId: "wf-default-ttl", dedupeKey: "k", now: 1000 });
    const expiresAt = handle.sqlite
      .query("SELECT expires_at AS e FROM workflow_dedupe_keys WHERE workflow_id = ?")
      .get("wf-default-ttl") as { e: number };
    expect(expiresAt.e).toBe(1000 + DEFAULT_WORKFLOW_DEDUPE_TTL_MS);
  });

  test("cleanupExpiredDedupeKeys 删除过期行", () => {
    service.tryClaimDedupeKey({ workflowId: "wf-clean-svc", dedupeKey: "k", ttlMs: 10, now: 1000 });
    expect(service.cleanupExpiredDedupeKeys(2000)).toBe(1);
    expect(service.countDedupeKeys("wf-clean-svc")).toBe(0);
  });
});
