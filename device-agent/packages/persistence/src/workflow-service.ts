/**
 * WorkflowService：workflow_rules / workflow_runs / workflow_run_steps /
 * workflow_dedupe_keys 四张表的唯一数据入口。
 *
 * 对应真实源码：packages/persistence/src/workflow-service.ts
 *
 * 职责边界（与 DeviceService 一致）：只做「读 / 写 / 事务」，**不含业务规则**。
 * 触发器匹配、条件求值、图执行属于 apps/agent-gateway/src/automation/workflow/。
 *
 * 三个容易写错的点：
 *   a) 去重键必须用 (workflowId, dedupeKey) 唯一索引 + INSERT OR IGNORE 抢锁，
 *      先查后插在并发下会重复执行。
 *   b) 进程重启时 `running` 行是上一进程的尸体，必须收敛成 failed 并带 code，
 *      否则前端永远看到「运行中」。
 *   c) 删除规则要显式删 runs/steps/dedupe：runs 有 FK 级联，dedupe 没有。
 *
 * 实现说明：bun:sqlite 是同步 API，因此方法全部同步，调用方无需 await。
 */
import { and, asc, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";

import type { DatabaseHandle } from "./db/client";
import {
  type WorkflowRunStatus,
  workflowDedupeKeys,
  workflowRules,
  workflowRunSteps,
  workflowRuns,
} from "./db/schema-automation";
import type { DeviceService } from "./device-service";

export const WORKFLOW_SERVICE_ERRORS = {
  WORKFLOW_NOT_FOUND: "WORKFLOW_NOT_FOUND",
  WORKFLOW_RUN_NOT_FOUND: "WORKFLOW_RUN_NOT_FOUND",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  DATABASE_UNAVAILABLE: "DATABASE_UNAVAILABLE",
} as const;

export type WorkflowServiceErrorCode =
  (typeof WORKFLOW_SERVICE_ERRORS)[keyof typeof WORKFLOW_SERVICE_ERRORS];

export class WorkflowServiceError extends Error {
  readonly code: WorkflowServiceErrorCode;

  constructor(code: WorkflowServiceErrorCode, message: string) {
    super(message);
    this.name = "WorkflowServiceError";
    this.code = code;
  }
}

/** 去重键默认 TTL：24 小时（指南 8.7.2）。 */
export const DEFAULT_WORKFLOW_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;

export interface WorkflowRuleRecord {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** 触发器 JSON（由 gateway 的 schema 解释） */
  trigger: unknown;
  /** 条件 / 动作 / 流程图 JSON */
  graph: unknown;
  /** 作用域 JSON：{ productId?, deviceId? } */
  scope: unknown;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowRuleUpsert {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
  trigger: unknown;
  graph: unknown;
  scope?: unknown;
  createdBy?: string;
}

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  trigger: unknown;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  summary: string;
  error: string | null;
  createdAt: number;
}

export interface WorkflowRunStepRecord {
  id: number;
  runId: string;
  nodeId: string;
  type: string;
  actionType: string;
  ok: boolean;
  durationMs: number;
  details: unknown;
  createdAt: number;
}

export interface CreateWorkflowRunInput {
  id: string;
  workflowId: string;
  trigger: unknown;
  startedAt?: number;
  status?: WorkflowRunStatus;
}

export interface FinishWorkflowRunInput {
  status: WorkflowRunStatus;
  summary?: string;
  error?: string;
  finishedAt?: number;
}

export interface AppendWorkflowRunStepInput {
  runId: string;
  nodeId?: string;
  type: string;
  actionType?: string;
  ok: boolean;
  durationMs?: number;
  details?: unknown;
}

export interface ListWorkflowRulesOptions {
  enabled?: boolean;
  productId?: string;
  limit?: number;
  cursor?: string;
}

export interface ListWorkflowRunsOptions {
  workflowId?: string;
  status?: WorkflowRunStatus;
  limit?: number;
}

export interface ClaimDedupeKeyInput {
  workflowId: string;
  dedupeKey: string;
  ttlMs?: number;
  now?: number;
}

const nowMs = () => Date.now();

interface RunOutcome {
  lastInsertRowid?: number | bigint;
  changes?: number;
}

/**
 * drizzle 的同步 `.run()` 在类型声明上是 void，但 bun:sqlite 运行时会返回
 * `{ lastInsertRowid, changes }`。与 DeviceService 一样收口成一次显式断言。
 */
function outcome(result: unknown): RunOutcome {
  return result as RunOutcome;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class WorkflowService {
  private readonly handle: DatabaseHandle;

  constructor(handle: DatabaseHandle) {
    this.handle = handle;
  }

  /**
   * HTTP 层 / 工具层只拿得到 DeviceService 门面（ApiDeps 里没有 DatabaseHandle）。
   * DeviceService 内部持有本包自己的 DatabaseHandle，这里做一次带运行时校验的
   * 结构化读取，避免为了工作流再开第二个 SQLite 连接（WAL 下双连接徒增写竞争）。
   */
  static fromDeviceService(service: DeviceService): WorkflowService {
    const candidate = (service as unknown as { handle?: unknown }).handle;
    if (!isDatabaseHandle(candidate)) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.DATABASE_UNAVAILABLE,
        "the device service does not expose its database handle",
      );
    }
    return new WorkflowService(candidate);
  }

  private get db() {
    return this.handle.db;
  }

  // ---------------------------------------------------------------- 规则

  listRules(options: ListWorkflowRulesOptions = {}): WorkflowRuleRecord[] {
    const limit = clampInt(options.limit, 1, 500, 100);
    const rows = this.db
      .select()
      .from(workflowRules)
      .where(options.enabled === undefined ? undefined : eq(workflowRules.enabled, options.enabled))
      .orderBy(asc(workflowRules.id))
      .all();

    let records = rows.map((row) => this.toRuleRecord(row));
    if (options.productId !== undefined) {
      records = records.filter(
        (record) => readScopedId(record.scope, "productId") === options.productId,
      );
    }
    if (options.cursor !== undefined) {
      records = records.filter((record) => record.id > (options.cursor as string));
    }
    return records.slice(0, limit);
  }

  getRule(id: string): WorkflowRuleRecord | undefined {
    const row = this.db.select().from(workflowRules).where(eq(workflowRules.id, id)).get();
    return row ? this.toRuleRecord(row) : undefined;
  }

  /**
   * 保存规则（POST /api/workflows 语义）。
   * 同 id 覆盖：保留 createdAt，刷新 updatedAt。不用 INSERT OR REPLACE，
   * 那会先删后插，把 workflow_runs 的 FK 级联触发掉（历史运行记录会消失）。
   */
  upsertRule(input: WorkflowRuleUpsert): WorkflowRuleRecord {
    if (!input.id || input.id.trim().length === 0) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.INVALID_ARGUMENT,
        "workflow id is required",
      );
    }
    const existing = this.getRule(input.id);
    const timestamp = nowMs();
    if (existing) {
      this.db
        .update(workflowRules)
        .set({
          name: input.name,
          description: input.description ?? existing.description,
          enabled: input.enabled ?? existing.enabled,
          trigger: input.trigger as never,
          graph: input.graph as never,
          scope: (input.scope ?? existing.scope) as never,
          updatedAt: timestamp,
        })
        .where(eq(workflowRules.id, input.id))
        .run();
      return this.getRule(input.id) as WorkflowRuleRecord;
    }

    this.db
      .insert(workflowRules)
      .values({
        id: input.id,
        name: input.name,
        description: input.description ?? "",
        enabled: input.enabled ?? true,
        trigger: input.trigger as never,
        graph: input.graph as never,
        scope: (input.scope ?? {}) as never,
        createdBy: input.createdBy ?? "",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    return this.getRule(input.id) as WorkflowRuleRecord;
  }

  setRuleEnabled(id: string, enabled: boolean): WorkflowRuleRecord | undefined {
    const result = outcome(
      this.db
        .update(workflowRules)
        .set({ enabled, updatedAt: nowMs() })
        .where(eq(workflowRules.id, id))
        .run(),
    );
    if (Number(result.changes ?? 0) === 0) return undefined;
    return this.getRule(id);
  }

  /** 删除规则并清掉它的运行历史与去重键（dedupe 表没有 FK）。 */
  deleteRule(id: string): boolean {
    const runIds = this.db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(eq(workflowRuns.workflowId, id))
      .all()
      .map((row) => row.id);

    return this.db.transaction((tx) => {
      // SQLite 单条语句变量上限 999；运行历史可能很多，分批删
      for (let offset = 0; offset < runIds.length; offset += 400) {
        const batch = runIds.slice(offset, offset + 400);
        tx.delete(workflowRunSteps).where(inArray(workflowRunSteps.runId, batch)).run();
        tx.delete(workflowRuns).where(inArray(workflowRuns.id, batch)).run();
      }
      tx.delete(workflowDedupeKeys).where(eq(workflowDedupeKeys.workflowId, id)).run();
      const result = outcome(tx.delete(workflowRules).where(eq(workflowRules.id, id)).run());
      return Number(result.changes ?? 0) > 0;
    });
  }

  countRules(): number {
    const row = this.db.select({ n: sql<number>`count(*)` }).from(workflowRules).get();
    return Number(row?.n ?? 0);
  }

  // ---------------------------------------------------------------- 运行

  createRun(input: CreateWorkflowRunInput): WorkflowRunRecord {
    const startedAt = input.startedAt ?? nowMs();
    let result: RunOutcome;
    try {
      result = outcome(
        this.db
          .insert(workflowRuns)
          .values({
            id: input.id,
            workflowId: input.workflowId,
            trigger: input.trigger as never,
            status: input.status ?? "running",
            startedAt,
            summary: "",
            createdAt: startedAt,
          })
          .run(),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new WorkflowServiceError(
          WORKFLOW_SERVICE_ERRORS.INVALID_ARGUMENT,
          `workflow run already exists: ${input.id}`,
        );
      }
      throw error;
    }
    if (Number(result.changes ?? 0) === 0) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.INVALID_ARGUMENT,
        `workflow run already exists: ${input.id}`,
      );
    }
    return this.getRun(input.id) as WorkflowRunRecord;
  }

  finishRun(runId: string, input: FinishWorkflowRunInput): WorkflowRunRecord | undefined {
    const finishedAt = input.finishedAt ?? nowMs();
    const result = outcome(
      this.db
        .update(workflowRuns)
        .set({
          status: input.status,
          finishedAt,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.error !== undefined ? { error: input.error } : {}),
        })
        .where(eq(workflowRuns.id, runId))
        .run(),
    );
    if (Number(result.changes ?? 0) === 0) return undefined;
    return this.getRun(runId);
  }

  appendRunStep(input: AppendWorkflowRunStepInput): number {
    const result = outcome(
      this.db
        .insert(workflowRunSteps)
        .values({
          runId: input.runId,
          nodeId: input.nodeId ?? "",
          type: input.type,
          actionType: input.actionType ?? "",
          ok: input.ok,
          durationMs: input.durationMs ?? 0,
          details: (input.details ?? {}) as never,
          createdAt: nowMs(),
        })
        .run(),
    );
    return Number(result.lastInsertRowid ?? 0);
  }

  listRuns(options: ListWorkflowRunsOptions = {}): WorkflowRunRecord[] {
    const limit = clampInt(options.limit, 1, 500, 50);
    const conditions = [];
    if (options.workflowId !== undefined) {
      conditions.push(eq(workflowRuns.workflowId, options.workflowId));
    }
    if (options.status !== undefined) {
      conditions.push(eq(workflowRuns.status, options.status));
    }
    const rows = this.db
      .select()
      .from(workflowRuns)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(workflowRuns.startedAt), desc(workflowRuns.createdAt))
      .limit(limit)
      .all();
    return rows.map((row) => this.toRunRecord(row));
  }

  getRun(runId: string): WorkflowRunRecord | undefined {
    const row = this.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
    return row ? this.toRunRecord(row) : undefined;
  }

  listRunSteps(runId: string): WorkflowRunStepRecord[] {
    const rows = this.db
      .select()
      .from(workflowRunSteps)
      .where(eq(workflowRunSteps.runId, runId))
      .orderBy(asc(workflowRunSteps.id))
      .all();
    return rows.map((row) => this.toStepRecord(row));
  }

  countRuns(workflowId?: string, status?: WorkflowRunStatus): number {
    const conditions = [];
    if (workflowId !== undefined) conditions.push(eq(workflowRuns.workflowId, workflowId));
    if (status !== undefined) conditions.push(eq(workflowRuns.status, status));
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(workflowRuns)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .get();
    return Number(row?.n ?? 0);
  }

  /**
   * 进程重启后的收敛：上一进程留下的 `running` 不可能再有人 finish，一律 failed。
   * 返回被收敛的行数（网关启动日志要记录它）。
   */
  failInterruptedRuns(now = nowMs(), code = "WORKFLOW_RUN_INTERRUPTED"): number {
    const error = `${code}: workflow run was interrupted before completion (process restart)`;
    const result = outcome(
      this.db
        .update(workflowRuns)
        .set({ status: "failed", finishedAt: now, error })
        .where(eq(workflowRuns.status, "running"))
        .run(),
    );
    return Number(result.changes ?? 0);
  }

  // ---------------------------------------------------------------- 去重

  /**
   * 抢占去重键。返回 true = 本次事件第一次到达，可以执行。
   *
   * 过期行先删再插：唯一索引 (workflow_id, dedupe_key) 仍然生效，
   * 但 TTL 到期后同一事件允许重新执行（清理任务没来得及跑也不影响正确性）。
   */
  tryClaimDedupeKey(input: ClaimDedupeKeyInput): boolean {
    const now = input.now ?? nowMs();
    const expiresAt = now + (input.ttlMs ?? DEFAULT_WORKFLOW_DEDUPE_TTL_MS);
    return this.db.transaction((tx) => {
      tx.delete(workflowDedupeKeys)
        .where(
          and(
            eq(workflowDedupeKeys.workflowId, input.workflowId),
            eq(workflowDedupeKeys.dedupeKey, input.dedupeKey),
            lt(workflowDedupeKeys.expiresAt, now),
          ),
        )
        .run();
      const result = outcome(
        tx
          .insert(workflowDedupeKeys)
          .values({
            workflowId: input.workflowId,
            dedupeKey: input.dedupeKey,
            expiresAt,
            createdAt: now,
          })
          .onConflictDoNothing()
          .run(),
      );
      return Number(result.changes ?? 0) > 0;
    });
  }

  hasDedupeKey(workflowId: string, dedupeKey: string): boolean {
    const row = this.db
      .select({ id: workflowDedupeKeys.id })
      .from(workflowDedupeKeys)
      .where(
        and(
          eq(workflowDedupeKeys.workflowId, workflowId),
          eq(workflowDedupeKeys.dedupeKey, dedupeKey),
        ),
      )
      .get();
    return row !== undefined;
  }

  cleanupExpiredDedupeKeys(now = nowMs()): number {
    const result = outcome(
      this.db.delete(workflowDedupeKeys).where(lt(workflowDedupeKeys.expiresAt, now)).run(),
    );
    return Number(result.changes ?? 0);
  }

  /** 供测试与运维观察：去重表当前行数。 */
  countDedupeKeys(workflowId?: string): number {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(workflowDedupeKeys)
      .where(workflowId === undefined ? undefined : eq(workflowDedupeKeys.workflowId, workflowId))
      .get();
    return Number(row?.n ?? 0);
  }

  /**
   * 游标查询用：id 严格大于 cursor 的规则（HTTP 层做内存分页时也可直接用）。
   * 单列出来是为了让分页逻辑不必了解 JSON 列。
   */
  listRuleIdsAfter(cursor: string, limit = 100): string[] {
    return this.db
      .select({ id: workflowRules.id })
      .from(workflowRules)
      .where(gt(workflowRules.id, cursor))
      .orderBy(asc(workflowRules.id))
      .limit(limit)
      .all()
      .map((row) => row.id);
  }

  dispose(): void {
    this.handle.close();
  }

  // ---------------------------------------------------------------- 映射

  private toRuleRecord(row: typeof workflowRules.$inferSelect): WorkflowRuleRecord {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      trigger: row.trigger,
      graph: row.graph,
      scope: row.scope,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private toRunRecord(row: typeof workflowRuns.$inferSelect): WorkflowRunRecord {
    return {
      id: row.id,
      workflowId: row.workflowId,
      trigger: row.trigger,
      status: row.status,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      summary: row.summary,
      error: row.error,
      createdAt: row.createdAt,
    };
  }

  private toStepRecord(row: typeof workflowRunSteps.$inferSelect): WorkflowRunStepRecord {
    return {
      id: row.id,
      runId: row.runId,
      nodeId: row.nodeId,
      type: row.type,
      actionType: row.actionType,
      ok: row.ok,
      durationMs: row.durationMs,
      details: row.details,
      createdAt: row.createdAt,
    };
  }
}

function readScopedId(scope: unknown, field: "productId" | "deviceId"): string | undefined {
  if (!isRecord(scope)) return undefined;
  const value = scope[field];
  return typeof value === "string" ? value : undefined;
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

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** bun:sqlite 的唯一约束错误只给字符串；这里只识别"同 id 已存在"这一种。 */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
