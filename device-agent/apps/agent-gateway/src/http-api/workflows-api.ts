/**
 * 工作流 REST（LU-09 / 指南 7.5「工作流」组）。
 *
 *   GET    /api/workflows                     列表（enabled / productId / limit / cursor）
 *   POST   /api/workflows                     保存（同 id 覆盖，201=新建 / 200=更新）
 *   POST   /api/workflows/validate            只校验规则，不落库（200 + ok / 400 + issues）
 *   GET    /api/workflows/:workflowId         详情
 *   PUT    /api/workflows/:workflowId         更新（不存在 404）
 *   DELETE /api/workflows/:workflowId         删除（级联运行历史与去重键）
 *   POST   /api/workflows/:workflowId/enable  启停（PATCH 同义）
 *   GET    /api/workflows/:workflowId/runs    该规则运行历史
 *   POST   /api/workflows/:workflowId/runs    手动触发（扩展：契约只要求 GET）
 *   GET    /api/workflow-runs                 全局运行列表
 *   GET    /api/workflow-runs/:runId          运行详情（含步骤）
 *   GET    /api/workflow-capabilities         可用触发器/操作符/动作/节点/禁用工具清单
 *   GET    /api/tool-catalog                  工具目录（前端工具开关页）
 *
 * 为什么 `deps` 可选：M7 期间 routes.ts 的接线由主线负责，未接线时
 * `createWorkflowRoutes()` 仍返回 501 而不是崩溃；接好 `createWorkflowRoutes(deps)`
 * 后全部变成真实实现。
 */

import type { WorkflowRunStatus } from "@device-agent/persistence/db/schema-automation";
import {
  WORKFLOW_SERVICE_ERRORS,
  type WorkflowRuleRecord,
  WorkflowService,
  WorkflowServiceError,
} from "@device-agent/persistence/workflow-service";
import { getAgentToolDescriptor } from "@device-agent/shared/agent-tool-descriptor";
import { createAgentTools } from "../agent/tools";
import {
  createDefaultWorkflowPorts,
  type WorkflowActionPorts,
} from "../automation/workflow/actions";
import type { WorkflowAgentRunner, WorkflowDecisionProvider } from "../automation/workflow/flow";
import {
  type ManualWorkflowRunInput,
  WorkflowRunner,
  type WorkflowRunnerOptions,
  type WorkflowRunResult,
} from "../automation/workflow/runner";
import {
  ruleDraftToStored,
  WORKFLOW_ACTION_TYPES,
  WORKFLOW_AGENT_DEFAULT_TOOLS,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_DECISION_ABSTAIN_PORT,
  WORKFLOW_DENIED_AGENT_TOOLS,
  WORKFLOW_EVENT_TYPES,
  WORKFLOW_LIMITS,
  WORKFLOW_NODE_TYPES,
  WORKFLOW_TEMPLATE_ROOTS,
  WORKFLOW_TRIGGER_KINDS,
  type WorkflowRuleDraft,
} from "../automation/workflow/schema";
import {
  assertValidWorkflowRule,
  WorkflowValidationError,
} from "../automation/workflow/validation";
import {
  toWorkflowRuleView,
  toWorkflowRunStepView,
  toWorkflowRunView,
} from "../automation/workflow/views";
import { resolveDatabaseHandle } from "../tools/tool-provider";
import { createWorkflowTools } from "../tools/workflow-tools";
import type { ApiDeps } from "./api-context";
import { API_CODES, ApiError, badRequest, notFound, withErrorHandling } from "./errors";
import { jsonResponse, pageBody } from "./responses";
import { byMethod, type Route } from "./route-table";
import {
  assertKnownFields,
  isSafePathParam,
  optionalEnumField,
  paginateByCursor,
  readEnumQuery,
  readJsonBody,
  readLimitQuery,
  readPathParam,
  readStringQuery,
  requireStringField,
} from "./validation";

/** POST/PUT body 允许的完整规则字段（与 schema 一一对应）。 */
const RULE_FIELDS = [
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
] as const;

const MANUAL_RUN_FIELDS = [
  "productId",
  "deviceId",
  "eventName",
  "eventType",
  "payload",
  "reportedState",
  "metadata",
  "eventId",
] as const;

const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

const RUN_STATUS_QUERY = ["running", "completed", "succeeded", "partial_failed", "failed"] as const;

const ENABLE_FIELDS = ["enabled"] as const;

export interface WorkflowApiRuntime {
  workflows: WorkflowService;
  runner: WorkflowRunner;
  ports: WorkflowActionPorts;
}

export interface WorkflowRuntimeOptions {
  /** 在默认端口之上覆盖/补充动作端口（例如接入 mqtt.publish） */
  ports?: WorkflowActionPorts;
  /** 生产上接 `createTurnWorkflowAgentRunner(turn)` */
  agentRunner?: WorkflowAgentRunner;
  decisionProvider?: WorkflowDecisionProvider;
  /** 其余运行器参数（并发上限、超时、去重 TTL 等） */
  runnerOptions?: Omit<
    Partial<WorkflowRunnerOptions>,
    "workflows" | "logger" | "ports" | "agentRunner" | "decisionProvider"
  >;
}

/**
 * 构造工作流运行时（HTTP + MQTT 接线共用）。
 * 网关里应当只构造一次：`const runtime = createWorkflowRuntime(deps)`，
 * 再把 `runtime.runner` 挂到上行事件、把 runtime 传给 createWorkflowRoutes。
 * 重复构造是安全的（stale 收敛幂等），但会多一个空闲运行器。
 */
export function createWorkflowRuntime(
  deps: ApiDeps,
  options: WorkflowRuntimeOptions = {},
): WorkflowApiRuntime {
  const log = deps.logger.child("workflows");
  const workflows = WorkflowService.fromDeviceService(deps.service);
  const basePorts = createDefaultWorkflowPorts({
    service: deps.service,
    dispatcher: deps.dispatcher,
  });
  const ports: WorkflowActionPorts = options.ports ? { ...basePorts, ...options.ports } : basePorts;
  const runner = new WorkflowRunner({
    workflows,
    logger: log,
    ports,
    ...(options.agentRunner !== undefined ? { agentRunner: options.agentRunner } : {}),
    ...(options.decisionProvider !== undefined
      ? { decisionProvider: options.decisionProvider }
      : {}),
    ...options.runnerOptions,
  });
  const startup = runner.start();
  log.info("workflow runtime ready", {
    interruptedRuns: startup.interruptedRuns,
    expiredDedupeKeys: startup.expiredDedupeKeys,
    rules: workflows.countRules(),
  });
  return { workflows, runner, ports };
}

export function createWorkflowRoutes(
  deps?: ApiDeps,
  providedRuntime?: WorkflowApiRuntime,
): Route[] {
  if (!deps) return createNotConfiguredRoutes();

  const log = deps.logger.child("workflows");
  const runtime = providedRuntime ?? createWorkflowRuntime(deps);
  const { workflows, runner } = runtime;

  const getRuleOrThrow = (workflowId: string): WorkflowRuleRecord => {
    const record = workflows.getRule(workflowId);
    if (!record) {
      throw notFound(
        WORKFLOW_SERVICE_ERRORS.WORKFLOW_NOT_FOUND,
        `workflow not found: ${workflowId}`,
        { workflowId },
      );
    }
    return record;
  };

  return [
    // ------------------------------------------------------------ 列表 / 保存
    byMethod("/workflows", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 500 });
        const enabled = readBooleanQuery(url, "enabled");
        const productId = readStringQuery(url, "productId", 64);
        const cursor = readStringQuery(url, "cursor", 64);
        if (cursor !== undefined && !isSafePathParam(cursor)) {
          throw badRequest(API_CODES.INVALID_QUERY_PARAM, 'query parameter "cursor" is invalid', {
            field: "cursor",
            value: cursor,
          });
        }
        const records = workflows.listRules({
          ...(enabled !== undefined ? { enabled } : {}),
          ...(productId !== undefined ? { productId } : {}),
          limit: 500,
        });
        const page = paginateByCursor(
          records.map((record) => toWorkflowRuleView(record)),
          { limit, ...(cursor !== undefined ? { cursor } : {}) },
        );
        // `workflows` 是兼容别名的字段（原工程列表用 .workflows），分页信封仍是 {items,...}
        return jsonResponse({
          ...pageBody(page.items, page.total, page.nextCursor),
          workflows: page.items,
        });
      }, log),

      POST: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        assertKnownFields(body, RULE_FIELDS);
        const draft = parseRule(body);
        const stored = ruleDraftToStored(draft);
        const created = workflows.getRule(draft.id) === undefined;
        const record = runWorkflowCall(() =>
          workflows.upsertRule({
            id: draft.id,
            name: draft.name,
            description: draft.description,
            enabled: draft.enabled,
            trigger: stored.trigger,
            graph: stored.graph,
            scope: stored.scope,
            createdBy: "api",
          }),
        );
        log.info("workflow saved", { workflowId: record.id, created });
        return jsonResponse(
          { workflow: toWorkflowRuleView(record) },
          {
            status: created ? 201 : 200,
            headers: { location: `/api/workflows/${record.id}` },
          },
        );
      }, log),
    }),

    // ------------------------------------------------------------ 校验（不落库）
    // 字面量段：必须先于 /workflows/:workflowId 匹配（specificity 排序保证）。
    byMethod("/workflows/validate", {
      POST: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        assertKnownFields(body, RULE_FIELDS);
        parseRule(body);
        return jsonResponse({ ok: true });
      }, log),
    }),

    // ------------------------------------------------------------ 详情 / 更新 / 删除
    byMethod("/workflows/:workflowId", {
      GET: withErrorHandling(async (_req, params) => {
        const workflowId = readPathParam(params, "workflowId");
        return jsonResponse({ workflow: toWorkflowRuleView(getRuleOrThrow(workflowId)) });
      }, log),

      PUT: withErrorHandling(async (req, params) => {
        const workflowId = readPathParam(params, "workflowId");
        getRuleOrThrow(workflowId);
        const body = await readJsonBody(req);
        assertKnownFields(body, RULE_FIELDS);
        if (body.id !== undefined && body.id !== workflowId) {
          throw badRequest(
            API_CODES.VALIDATION_FAILED,
            `body id "${String(body.id)}" does not match path id "${workflowId}"`,
            { field: "id", pathId: workflowId },
          );
        }
        const draft = parseRule({ ...body, id: workflowId });
        const stored = ruleDraftToStored(draft);
        const record = runWorkflowCall(() =>
          workflows.upsertRule({
            id: draft.id,
            name: draft.name,
            description: draft.description,
            enabled: draft.enabled,
            trigger: stored.trigger,
            graph: stored.graph,
            scope: stored.scope,
          }),
        );
        log.info("workflow updated", { workflowId: record.id });
        return jsonResponse({ workflow: toWorkflowRuleView(record) });
      }, log),

      DELETE: withErrorHandling(async (_req, params) => {
        const workflowId = readPathParam(params, "workflowId");
        getRuleOrThrow(workflowId);
        const deleted = runWorkflowCall(() => workflows.deleteRule(workflowId));
        log.info("workflow deleted", { workflowId, deleted });
        return jsonResponse({ deleted: true, workflowId });
      }, log),
    }),

    // ------------------------------------------------------------ 启停
    byMethod("/workflows/:workflowId/enable", {
      POST: withErrorHandling(async (req, params) => {
        return enableWorkflow(req, params);
      }, log),
      PATCH: withErrorHandling(async (req, params) => {
        return enableWorkflow(req, params);
      }, log),
    }),

    // ------------------------------------------------------------ 运行历史 / 手动触发
    byMethod("/workflows/:workflowId/runs", {
      GET: withErrorHandling(async (req, params) => {
        const workflowId = readPathParam(params, "workflowId");
        getRuleOrThrow(workflowId);
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 200 });
        const status = readRunStatusQuery(url);
        const records = runWorkflowCall(() =>
          workflows.listRuns({
            workflowId,
            ...(status !== undefined ? { status } : {}),
            limit,
          }),
        );
        const total = runWorkflowCall(() => workflows.countRuns(workflowId, status));
        return jsonResponse({
          ...pageBody(
            records.map((record) => toWorkflowRunView(record)),
            total,
            null,
          ),
          workflowId,
          runs: records.map((record) => toWorkflowRunView(record)),
        });
      }, log),

      POST: withErrorHandling(async (req, params) => {
        const workflowId = readPathParam(params, "workflowId");
        getRuleOrThrow(workflowId);
        const input = await readManualRunInput(req);
        let result: WorkflowRunResult;
        try {
          result = await runner.runManual(workflowId, input);
        } catch (error) {
          throwWorkflowError(error);
        }
        log.info("workflow triggered manually", {
          workflowId,
          status: result.status,
          runId: result.runId,
        });
        return jsonResponse({ run: toRunResultView(result), steps: result.steps });
      }, log),
    }),

    // ------------------------------------------------------------ 全局运行
    byMethod("/workflow-runs", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 200 });
        const workflowId = readStringQuery(url, "workflowId", 64);
        const status = readRunStatusQuery(url);
        const records = runWorkflowCall(() =>
          workflows.listRuns({
            ...(workflowId !== undefined ? { workflowId } : {}),
            ...(status !== undefined ? { status } : {}),
            limit,
          }),
        );
        const total = runWorkflowCall(() => workflows.countRuns(workflowId, status));
        return jsonResponse({
          ...pageBody(
            records.map((record) => toWorkflowRunView(record)),
            total,
            null,
          ),
          runs: records.map((record) => toWorkflowRunView(record)),
        });
      }, log),
    }),

    byMethod("/workflow-runs/:runId", {
      GET: withErrorHandling(async (_req, params) => {
        const runId = readPathParam(params, "runId");
        const record = runWorkflowCall(() => workflows.getRun(runId));
        if (!record) {
          throw notFound(
            WORKFLOW_SERVICE_ERRORS.WORKFLOW_RUN_NOT_FOUND,
            `workflow run not found: ${runId}`,
            { runId },
          );
        }
        const steps = runWorkflowCall(() => workflows.listRunSteps(runId));
        return jsonResponse({
          run: toWorkflowRunView(record),
          steps: steps.map((step) => toWorkflowRunStepView(step)),
        });
      }, log),
    }),

    // ------------------------------------------------------------ 能力清单
    byMethod("/workflow-capabilities", {
      GET: withErrorHandling(async () => {
        return jsonResponse({
          triggerKinds: WORKFLOW_TRIGGER_KINDS,
          conditionOps: WORKFLOW_CONDITION_OPS,
          actionTypes: WORKFLOW_ACTION_TYPES,
          nodeTypes: WORKFLOW_NODE_TYPES,
          eventTypes: WORKFLOW_EVENT_TYPES,
          decision: {
            minChoices: WORKFLOW_LIMITS.minDecisionChoices,
            maxChoices: WORKFLOW_LIMITS.maxDecisionChoices,
            abstainPort: WORKFLOW_DECISION_ABSTAIN_PORT,
            stateMaxBytes: WORKFLOW_LIMITS.maxDecisionStateBytes,
            confidenceThreshold: 0.6,
          },
          templates: { roots: WORKFLOW_TEMPLATE_ROOTS },
          agentStep: {
            defaultTools: WORKFLOW_AGENT_DEFAULT_TOOLS,
            deniedTools: WORKFLOW_DENIED_AGENT_TOOLS,
          },
          deniedAgentTools: WORKFLOW_DENIED_AGENT_TOOLS,
          limits: WORKFLOW_LIMITS,
          runtime: runner.snapshot(),
        });
      }, log),
    }),

    // ------------------------------------------------------------ 工具目录
    byMethod("/tool-catalog", {
      GET: withErrorHandling(async () => {
        const agentTools = createAgentTools({
          service: deps.service,
          logger: log.child("catalog"),
          sessionId: "tool-catalog",
          database: resolveDatabaseHandle(deps.service),
          workspaceRoot: deps.home,
          // 目录必须与真实装配一致：技能与定时已接线时也要列出来，
          // 否则控制台少两个开关，用户改了白名单也看不到效果。
          skills: deps.skills,
          timerManager: deps.timerManager,
          a2a: deps.a2a,
          ...(deps.logDir ? { logDir: deps.logDir } : {}),
        });
        const workflowTools = createWorkflowTools({
          service: deps.service,
          workflows,
          logger: log.child("catalog"),
        });
        const seen = new Set<string>();
        const tools: Array<Record<string, unknown>> = [];
        for (const tool of [...agentTools, ...workflowTools]) {
          if (seen.has(tool.name)) continue;
          seen.add(tool.name);
          const descriptor = getAgentToolDescriptor(tool.name);
          tools.push({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            group: descriptor?.group ?? "unknown",
            approval: descriptor?.approval ?? null,
          });
        }
        return jsonResponse({ count: tools.length, tools });
      }, log),
    }),
  ];

  // ---------------------------------------------------------------- 内部处理器

  async function enableWorkflow(req: Request, params: Record<string, string>): Promise<Response> {
    const workflowId = readPathParam(params, "workflowId");
    getRuleOrThrow(workflowId);
    const body = await readJsonBody(req);
    assertKnownFields(body, ENABLE_FIELDS);
    if (typeof body.enabled !== "boolean") {
      throw badRequest(API_CODES.VALIDATION_FAILED, 'field "enabled" must be a boolean', {
        field: "enabled",
      });
    }
    const enabled = body.enabled;
    const updated = runWorkflowCall(() => workflows.setRuleEnabled(workflowId, enabled));
    if (!updated) {
      throw notFound(
        WORKFLOW_SERVICE_ERRORS.WORKFLOW_NOT_FOUND,
        `workflow not found: ${workflowId}`,
        { workflowId },
      );
    }
    log.info("workflow enabled state changed", { workflowId, enabled });
    return jsonResponse({ workflow: toWorkflowRuleView(updated), enabled: updated.enabled });
  }
}

// ---------------------------------------------------------------- 校验 / 错误映射

function parseRule(input: unknown): WorkflowRuleDraft {
  try {
    return assertValidWorkflowRule(input);
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      throw badRequest(API_CODES.VALIDATION_FAILED, "workflow rule is invalid", {
        issues: error.issues,
      });
    }
    throw error;
  }
}

function readBooleanQuery(url: URL, field: string): boolean | undefined {
  const raw = url.searchParams.get(field);
  if (raw === null || raw.trim() === "") return undefined;
  const value = raw.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  throw badRequest(
    API_CODES.INVALID_QUERY_PARAM,
    `query parameter "${field}" must be "true" or "false"`,
    { field, value },
  );
}

function readRunStatusQuery(url: URL): WorkflowRunStatus | undefined {
  const value = readEnumQuery(url, "status", RUN_STATUS_QUERY);
  if (value === undefined) return undefined;
  // 对外 succeeded，落库 completed；两种写法都接受
  return value === "succeeded" ? "completed" : value;
}

async function readManualRunInput(req: Request): Promise<ManualWorkflowRunInput> {
  const body = await readJsonBody(req, { optional: true });
  assertKnownFields(body, MANUAL_RUN_FIELDS);
  const input: ManualWorkflowRunInput = {};
  if (body.productId !== undefined) {
    input.productId = requireStringField(body, "productId", {
      maxLength: 64,
      pattern: PRODUCT_ID_PATTERN,
      patternHint: "must match ^[A-Za-z0-9_-]{1,64}$",
    });
  }
  if (body.deviceId !== undefined) {
    input.deviceId = requireStringField(body, "deviceId", {
      maxLength: 128,
      pattern: DEVICE_ID_PATTERN,
      patternHint: "must match ^[A-Za-z0-9_.:-]{1,128}$",
    });
  }
  if (body.eventName !== undefined) {
    input.eventName = requireStringField(body, "eventName", { maxLength: 128 });
  }
  const eventType = optionalEnumField(body, "eventType", WORKFLOW_EVENT_TYPES);
  if (eventType !== undefined) input.eventType = eventType;
  if (body.eventId !== undefined) {
    input.eventId = requireStringField(body, "eventId", { maxLength: 256 });
  }
  if (body.payload !== undefined) input.payload = body.payload;
  if (body.reportedState !== undefined) input.reportedState = body.reportedState;
  if (body.metadata !== undefined) input.metadata = body.metadata;
  return input;
}

/** 把持久化层的 WorkflowServiceError 映射成带状态码的 ApiError。 */
function runWorkflowCall<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throwWorkflowError(error);
  }
}

function throwWorkflowError(error: unknown): never {
  if (error instanceof WorkflowServiceError) {
    if (
      error.code === WORKFLOW_SERVICE_ERRORS.WORKFLOW_NOT_FOUND ||
      error.code === WORKFLOW_SERVICE_ERRORS.WORKFLOW_RUN_NOT_FOUND
    ) {
      throw notFound(error.code, error.message);
    }
    if (error.code === WORKFLOW_SERVICE_ERRORS.DATABASE_UNAVAILABLE) {
      throw new ApiError(503, "WORKFLOW_RUNTIME_UNAVAILABLE", error.message);
    }
    throw badRequest(error.code, error.message);
  }
  if (error instanceof WorkflowValidationError) {
    throw badRequest(API_CODES.VALIDATION_FAILED, "workflow rule is invalid", {
      issues: error.issues,
    });
  }
  throw error;
}

function toRunResultView(result: WorkflowRunResult): Record<string, unknown> {
  return {
    runId: result.runId,
    workflowId: result.workflowId,
    status: result.status,
    ...(result.skippedReason !== undefined ? { skippedReason: result.skippedReason } : {}),
    ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    summary: result.summary,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    durationMs: Math.max(0, result.finishedAt - result.startedAt),
    stepCount: result.steps.length,
  };
}

// ---------------------------------------------------------------- 未接线时的降级

function createNotConfiguredRoutes(): Route[] {
  const handler = async (): Promise<Response> => {
    return jsonResponse(
      {
        code: API_CODES.WORKFLOWS_NOT_IMPLEMENTED,
        message:
          "workflow REST handlers are implemented but the runtime is not wired yet; pass ApiDeps to createWorkflowRoutes()",
      },
      { status: 501 },
    );
  };
  return [
    byMethod("/workflows", { GET: handler, POST: handler }),
    byMethod("/workflows/validate", { POST: handler }),
    byMethod("/workflows/:workflowId", { GET: handler, PUT: handler, DELETE: handler }),
    byMethod("/workflows/:workflowId/enable", { POST: handler, PATCH: handler }),
    byMethod("/workflows/:workflowId/runs", { GET: handler, POST: handler }),
    byMethod("/workflow-runs", { GET: handler }),
    byMethod("/workflow-runs/:runId", { GET: handler }),
    byMethod("/workflow-capabilities", { GET: handler }),
    byMethod("/tool-catalog", { GET: handler }),
  ];
}
