/**
 * 对外视图：REST 与 Agent 工具共用同一份序列化，避免两个入口返回不同形状。
 *
 * 状态口径：数据库 check 约束只允许 running / completed / partial_failed / failed，
 * 运行器对外使用 succeeded / partial_failed / failed / skipped。这里把 completed
 * 映射成 succeeded，并保留 `dbStatus` 便于排查；`skipped` 的运行没有数据库行。
 */
import type {
  WorkflowRuleRecord,
  WorkflowRunRecord,
  WorkflowRunStepRecord,
} from "@device-agent/persistence/workflow-service";

import { isRecord, storedRecordToRuleDraft } from "./schema";

export type WorkflowExternalRunStatus =
  | "running"
  | "succeeded"
  | "partial_failed"
  | "failed"
  | "skipped";

export interface WorkflowRuleView {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  productId?: string;
  deviceId?: string;
  trigger: unknown;
  conditions: unknown[];
  actions?: unknown;
  flow?: unknown;
  allowedTools?: unknown;
  allowedSkills?: unknown;
  ignoreWorkflowEvents: boolean;
  minTriggerIntervalMs?: number;
  createdAt: number;
  updatedAt: number;
}

/** 规则视图不 parse：历史脏数据也要看得见、修得动（校验由保存入口负责）。 */
export function toWorkflowRuleView(record: WorkflowRuleRecord): WorkflowRuleView {
  const draft = storedRecordToRuleDraft(record);
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    enabled: record.enabled,
    ...(typeof draft.productId === "string" ? { productId: draft.productId } : {}),
    ...(typeof draft.deviceId === "string" ? { deviceId: draft.deviceId } : {}),
    trigger: draft.trigger,
    conditions: Array.isArray(draft.conditions) ? draft.conditions : [],
    ...(draft.actions !== undefined ? { actions: draft.actions } : {}),
    ...(draft.flow !== undefined ? { flow: draft.flow } : {}),
    ...(draft.allowedTools !== undefined ? { allowedTools: draft.allowedTools } : {}),
    ...(draft.allowedSkills !== undefined ? { allowedSkills: draft.allowedSkills } : {}),
    ignoreWorkflowEvents: draft.ignoreWorkflowEvents !== false,
    ...(typeof draft.minTriggerIntervalMs === "number"
      ? { minTriggerIntervalMs: draft.minTriggerIntervalMs }
      : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface WorkflowRunView {
  id: string;
  workflowId: string;
  trigger: unknown;
  status: WorkflowExternalRunStatus;
  dbStatus: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number;
  summary: string;
  error: string | null;
  errorCode: string | null;
}

export function mapStoredRunStatus(status: string): WorkflowExternalRunStatus {
  if (status === "completed") return "succeeded";
  if (status === "partial_failed" || status === "failed" || status === "running") return status;
  return "failed";
}

/** 运行器把错误写成 `CODE: message`；这里拆出前端可分支的 code。 */
export function extractErrorCode(error: string | null): string | null {
  if (!error) return null;
  const match = /^([A-Z][A-Z0-9_]+):/.exec(error);
  return match ? match[1] : null;
}

export function toWorkflowRunView(record: WorkflowRunRecord, now = Date.now()): WorkflowRunView {
  const finishedAt = record.finishedAt;
  return {
    id: record.id,
    workflowId: record.workflowId,
    trigger: record.trigger,
    status: mapStoredRunStatus(record.status),
    dbStatus: record.status,
    startedAt: record.startedAt,
    finishedAt,
    durationMs: Math.max(0, (finishedAt ?? now) - record.startedAt),
    summary: record.summary,
    error: record.error,
    errorCode: extractErrorCode(record.error),
  };
}

export interface WorkflowRunStepView {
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

export function toWorkflowRunStepView(record: WorkflowRunStepRecord): WorkflowRunStepView {
  return {
    id: record.id,
    runId: record.runId,
    nodeId: record.nodeId,
    type: record.type,
    actionType: record.actionType,
    ok: record.ok,
    durationMs: record.durationMs,
    details: record.details,
    createdAt: record.createdAt,
  };
}

/** 规整 allowedTools / allowedSkills 这类字符串数组。 */
export function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export { isRecord };
