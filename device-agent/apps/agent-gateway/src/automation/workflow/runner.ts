/**
 * 工作流运行器（指南 8.7 / 8.8）。
 *
 * 一次运行的生命周期：
 *   list enabled rules → 触发器匹配 → 作用域/条件过滤 → 防自激 → 最小间隔
 *   → 去重键抢占 → 建 running 运行 → 执行（线性动作 / 图）→ 逐步落库 → 收敛状态
 *
 * 必须守住的六条：
 *   1. 同一事件按 sha256(ruleId|eventId) 只执行一次（workflow_dedupe_keys）。
 *   2. 工作流动作产生的事件不得再触发同一规则（source=workflow + sourceWorkflowId）。
 *   3. 进程重启时陈旧的 running 运行一律 failed（带 WORKFLOW_RUN_INTERRUPTED）。
 *   4. 步骤级记录 ok / durationMs / details，状态区分 succeeded / failed / partial_failed / skipped。
 *   5. 触发快照完整落库，事后可复现“当时事件长什么样”。
 *   6. Agent 步骤限时，且禁用工具在 schema + 运行期双重过滤。
 */
import { randomUUID } from "node:crypto";
import type { DeviceEventRow } from "@device-agent/persistence/device-service";
import {
  WORKFLOW_SERVICE_ERRORS,
  type WorkflowRuleRecord,
  type WorkflowService,
  WorkflowServiceError,
} from "@device-agent/persistence/workflow-service";

import type { Logger } from "../../utils/logger";
import { executeWorkflowAction, type WorkflowActionPorts } from "./actions";
import { conditionsMatch } from "./conditions";
import {
  eventScope,
  triggerMatches,
  type WorkflowEvent,
  workflowDedupeKey,
  workflowEventFromCommandResult,
  workflowEventFromDeviceEvent,
  workflowEventFromStatusChange,
} from "./events";
import {
  executeFlow,
  type FlowRuntime,
  type WorkflowAgentRunner,
  type WorkflowDecisionProvider,
  type WorkflowStepResult,
} from "./flow";
import {
  WORKFLOW_AGENT_DEFAULT_TOOLS,
  WORKFLOW_CODES,
  WORKFLOW_LIMITS,
  type WorkflowRuleDraft,
} from "./schema";
import {
  assertStoredWorkflow,
  validateStoredWorkflow,
  WorkflowValidationError,
} from "./validation";

export type WorkflowRunOutcome = "succeeded" | "failed" | "partial_failed" | "skipped";
/** 真正会落 workflow_runs 的三态（skipped 不建运行记录）。 */
export type WorkflowCompletedOutcome = Exclude<WorkflowRunOutcome, "skipped">;

export interface WorkflowRunResult {
  runId: string | null;
  workflowId: string;
  status: WorkflowRunOutcome;
  /** status=skipped 时给出原因 code */
  skippedReason?: string;
  errorCode?: string;
  error?: string;
  summary: string;
  startedAt: number;
  finishedAt: number;
  steps: WorkflowStepResult[];
}

export interface ManualWorkflowRunInput {
  productId?: string;
  deviceId?: string;
  eventName?: string;
  eventType?: WorkflowEvent["eventType"];
  payload?: unknown;
  reportedState?: unknown;
  metadata?: unknown;
  eventId?: string;
}

export interface WorkflowRunnerOptions {
  workflows: WorkflowService;
  logger: Logger;
  /** 动作端口；缺省时所有动作都会明确报 ACTION_PORT_UNAVAILABLE */
  ports?: WorkflowActionPorts;
  agentRunner?: WorkflowAgentRunner;
  decisionProvider?: WorkflowDecisionProvider;
  now?: () => number;
  dedupeTtlMs?: number;
  defaultMinTriggerIntervalMs?: number;
  maxConcurrentRuns?: number;
  defaultCommandTimeoutMs?: number;
  defaultAgentTimeoutMs?: number;
  maxAgentTimeoutMs?: number;
  decisionTimeoutMs?: number;
  decisionConfidenceThreshold?: number;
  decisionStateMaxBytes?: number;
  maxFlowSteps?: number;
  runTimeoutMs?: number;
}

export interface WorkflowRunnerSnapshot {
  activeRuns: number;
  waitingRuns: number;
  deferredTotal: number;
  recoveredInterruptedRuns: number;
}

const DB_STATUS = {
  succeeded: "completed",
  partial_failed: "partial_failed",
  failed: "failed",
} as const;

export class WorkflowRunner {
  private readonly workflows: WorkflowService;
  private readonly logger: Logger;
  private readonly ports: WorkflowActionPorts;
  private readonly agentRunner: WorkflowAgentRunner | undefined;
  private readonly decisionProvider: WorkflowDecisionProvider | undefined;
  private readonly now: () => number;
  private readonly dedupeTtlMs: number;
  private readonly defaultMinTriggerIntervalMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly defaultCommandTimeoutMs: number;
  private readonly defaultAgentTimeoutMs: number;
  private readonly maxAgentTimeoutMs: number;
  private readonly decisionTimeoutMs: number;
  private readonly decisionConfidenceThreshold: number;
  private readonly decisionStateMaxBytes: number;
  private readonly maxFlowSteps: number;
  private readonly runTimeoutMs: number;

  private activeRuns = 0;
  private waitingRuns: Array<() => void> = [];
  private deferredTotal = 0;
  private recoveredInterruptedRuns = 0;
  private readonly lastTriggerAt = new Map<string, number>();

  constructor(options: WorkflowRunnerOptions) {
    this.workflows = options.workflows;
    this.logger = options.logger;
    this.ports = options.ports ?? {};
    this.agentRunner = options.agentRunner;
    this.decisionProvider = options.decisionProvider;
    this.now = options.now ?? (() => Date.now());
    this.dedupeTtlMs = options.dedupeTtlMs ?? WORKFLOW_LIMITS.dedupeTtlMs;
    this.defaultMinTriggerIntervalMs =
      options.defaultMinTriggerIntervalMs ?? WORKFLOW_LIMITS.defaultMinTriggerIntervalMs;
    this.maxConcurrentRuns = Math.max(1, options.maxConcurrentRuns ?? 4);
    this.defaultCommandTimeoutMs =
      options.defaultCommandTimeoutMs ?? WORKFLOW_LIMITS.defaultActionTimeoutMs;
    this.defaultAgentTimeoutMs =
      options.defaultAgentTimeoutMs ?? WORKFLOW_LIMITS.defaultAgentTimeoutMs;
    this.maxAgentTimeoutMs = options.maxAgentTimeoutMs ?? WORKFLOW_LIMITS.maxAgentTimeoutMs;
    this.decisionTimeoutMs = options.decisionTimeoutMs ?? WORKFLOW_LIMITS.defaultDecisionTimeoutMs;
    this.decisionConfidenceThreshold = options.decisionConfidenceThreshold ?? 0.6;
    this.decisionStateMaxBytes =
      options.decisionStateMaxBytes ?? WORKFLOW_LIMITS.maxDecisionStateBytes;
    this.maxFlowSteps = options.maxFlowSteps ?? WORKFLOW_LIMITS.maxFlowSteps;
    this.runTimeoutMs = options.runTimeoutMs ?? WORKFLOW_LIMITS.defaultRunTimeoutMs;
  }

  /**
   * 进程启动时调用（HTTP 层构造路由时就会调用一次）：
   * 把上一进程留下的 running 运行收敛成 failed，并清掉过期去重键。
   */
  start(): { interruptedRuns: number; expiredDedupeKeys: number } {
    const now = this.now();
    const interruptedRuns = this.workflows.failInterruptedRuns(now, WORKFLOW_CODES.RUN_INTERRUPTED);
    const expiredDedupeKeys = this.workflows.cleanupExpiredDedupeKeys(now);
    this.recoveredInterruptedRuns = interruptedRuns;
    if (interruptedRuns > 0) {
      this.logger.warn("stale workflow runs marked as failed", {
        count: interruptedRuns,
        code: WORKFLOW_CODES.RUN_INTERRUPTED,
      });
    }
    return { interruptedRuns, expiredDedupeKeys };
  }

  snapshot(): WorkflowRunnerSnapshot {
    return {
      activeRuns: this.activeRuns,
      waitingRuns: this.waitingRuns.length,
      deferredTotal: this.deferredTotal,
      recoveredInterruptedRuns: this.recoveredInterruptedRuns,
    };
  }

  /**
   * 分发一个设备事件：可能命中多条规则，因此返回结果数组。
   * 未命中任何规则（或条件不满足）返回空数组——调用方不必区分“没规则”和“规则不想跑”。
   */
  async handleEvent(event: WorkflowEvent): Promise<WorkflowRunResult[]> {
    const normalized: WorkflowEvent = {
      ...event,
      occurredAt: event.occurredAt ?? this.now(),
    };
    const records = this.workflows.listRules({ enabled: true, limit: 500 });
    const results: WorkflowRunResult[] = [];

    for (const record of records) {
      const rule = this.parseRule(record);
      if (!rule) continue;
      if (!this.scopeMatches(rule, normalized)) continue;
      if (!triggerMatches(normalized, rule.trigger)) continue;

      const skip = this.preRunSkip(rule, normalized);
      if (skip) {
        results.push(this.skippedResult(rule.id, skip, normalized));
        continue;
      }
      if (!conditionsMatch(normalized, rule.conditions)) continue;

      const dedupeKey = this.claimDedupe(rule, normalized);
      if (dedupeKey === false) {
        results.push(this.skippedResult(rule.id, WORKFLOW_CODES.DUPLICATE_EVENT, normalized));
        continue;
      }

      results.push(await this.executeRule(rule, normalized));
    }

    return results;
  }

  /** 手动触发：跳过触发器匹配与最小触发间隔，但保留条件、去重与禁用规则检查。 */
  async runManual(
    workflowId: string,
    input: ManualWorkflowRunInput = {},
  ): Promise<WorkflowRunResult> {
    const record = this.workflows.getRule(workflowId);
    if (!record) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.WORKFLOW_NOT_FOUND,
        `workflow not found: ${workflowId}`,
      );
    }
    const rule = this.parseRuleOrThrow(record);
    if (!rule.enabled) {
      return this.skippedResult(rule.id, WORKFLOW_CODES.WORKFLOW_DISABLED, undefined);
    }
    // 手动运行也不能越出规则的产品/设备作用域
    if (
      input.productId !== undefined &&
      rule.productId !== undefined &&
      input.productId !== rule.productId
    ) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.INVALID_ARGUMENT,
        `manual run product "${input.productId}" is outside rule product scope "${rule.productId}"`,
      );
    }
    if (
      input.deviceId !== undefined &&
      rule.deviceId !== undefined &&
      input.deviceId !== rule.deviceId
    ) {
      throw new WorkflowServiceError(
        WORKFLOW_SERVICE_ERRORS.INVALID_ARGUMENT,
        `manual run device "${input.deviceId}" is outside rule device scope "${rule.deviceId}"`,
      );
    }
    const event = this.manualEvent(rule, input);
    if (!conditionsMatch(event, rule.conditions)) {
      return this.skippedResult(rule.id, WORKFLOW_CODES.CONDITIONS_NOT_MATCHED, event);
    }
    if (this.claimDedupe(rule, event) === false) {
      return this.skippedResult(rule.id, WORKFLOW_CODES.DUPLICATE_EVENT, event);
    }
    return this.executeRule(rule, event);
  }

  /** 便捷入口：传数据库事件行（适配器转换后分发）。 */
  async handleDeviceEventRow(row: DeviceEventRow): Promise<WorkflowRunResult[]> {
    const event = workflowEventFromDeviceEvent(row);
    if (!event) return [];
    return this.handleEvent(event);
  }

  // ---------------------------------------------------------------- 内部

  private parseRule(record: WorkflowRuleRecord): WorkflowRuleDraft | null {
    const result = validateStoredWorkflow(record);
    if (result.ok && result.rule) return result.rule;
    this.logger.warn("workflow rule is invalid; skipped", {
      workflowId: record.id,
      issueCount: result.issues.length,
      firstIssue: result.issues[0]?.message,
    });
    return null;
  }

  private parseRuleOrThrow(record: WorkflowRuleRecord): WorkflowRuleDraft {
    return assertStoredWorkflow(record);
  }

  private scopeMatches(rule: WorkflowRuleDraft, event: WorkflowEvent): boolean {
    if (rule.productId !== undefined && rule.productId !== event.productId) return false;
    if (rule.deviceId !== undefined && rule.deviceId !== event.deviceId) return false;
    return true;
  }

  /**
   * 防自激（指南 8.8 第 1、2 道防线）：
   *   - 自己产生的事件永远忽略（即使 ignoreWorkflowEvents=false）
   *   - 其它工作流产生的事件默认忽略（ignoreWorkflowEvents 默认 true）
   *   - 同一规则 + 同一设备的最小触发间隔（默认 10s）
   */
  private preRunSkip(rule: WorkflowRuleDraft, event: WorkflowEvent): string | null {
    if (event.source === "workflow") {
      if (event.sourceWorkflowId === rule.id) return WORKFLOW_CODES.SELF_TRIGGER;
      if (rule.ignoreWorkflowEvents !== false) return WORKFLOW_CODES.WORKFLOW_EVENT_IGNORED;
    }
    const interval = rule.minTriggerIntervalMs ?? this.defaultMinTriggerIntervalMs;
    if (interval > 0) {
      const key = `${rule.id}|${event.deviceId}`;
      const last = this.lastTriggerAt.get(key);
      if (last !== undefined && this.now() - last < interval) {
        return WORKFLOW_CODES.MIN_TRIGGER_INTERVAL;
      }
    }
    return null;
  }

  /**
   * 抢占去重键。
   * 返回 true = 可执行；false = 重复事件；undefined = 事件没有 eventId（只靠最小间隔防抖）。
   */
  private claimDedupe(rule: WorkflowRuleDraft, event: WorkflowEvent): boolean | undefined {
    if (!event.eventId) return undefined;
    const dedupeKey = workflowDedupeKey(rule.id, event.eventId);
    const claimed = this.workflows.tryClaimDedupeKey({
      workflowId: rule.id,
      dedupeKey,
      ttlMs: this.dedupeTtlMs,
      now: this.now(),
    });
    return claimed;
  }

  private manualEvent(rule: WorkflowRuleDraft, input: ManualWorkflowRunInput): WorkflowEvent {
    const now = this.now();
    return {
      kind: rule.trigger.kind,
      productId: input.productId ?? rule.productId ?? rule.trigger.productId ?? "",
      deviceId: input.deviceId ?? rule.deviceId ?? rule.trigger.deviceId ?? "",
      eventName: input.eventName ?? rule.trigger.eventName,
      eventType: input.eventType ?? rule.trigger.eventType,
      payload: input.payload ?? {},
      reportedState: input.reportedState ?? {},
      metadata: input.metadata ?? {},
      occurredAt: now,
      source: "manual",
      eventId: input.eventId,
    };
  }

  private async executeRule(
    rule: WorkflowRuleDraft,
    event: WorkflowEvent,
  ): Promise<WorkflowRunResult> {
    const startedAt = this.now();
    await this.acquireSlot();
    const runId = `run-${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`;
    const steps: WorkflowStepResult[] = [];
    let errorCode: string | undefined;
    let error: string | undefined;

    try {
      this.workflows.createRun({
        id: runId,
        workflowId: rule.id,
        trigger: event,
        startedAt,
        status: "running",
      });
      this.lastTriggerAt.set(`${rule.id}|${event.deviceId}`, startedAt);

      const recordStep = (step: WorkflowStepResult): void => {
        steps.push(step);
        try {
          this.workflows.appendRunStep({
            runId,
            nodeId: step.nodeId,
            type: step.type,
            actionType: step.actionType ?? "",
            ok: step.ok,
            durationMs: step.durationMs,
            details: compactDetails(step.details),
          });
        } catch (stepError) {
          this.logger.error("workflow run step could not be persisted", {
            runId,
            nodeId: step.nodeId,
            error: stepError instanceof Error ? stepError.message : String(stepError),
          });
        }
      };

      const scope = eventScope(event);
      const deadlineAt = startedAt + this.runTimeoutMs;

      if (rule.flow) {
        const runtime: FlowRuntime = {
          ports: this.ports,
          agentRunner: this.agentRunner,
          decisionProvider: this.decisionProvider,
          workflowId: rule.id,
          runId,
          now: this.now,
          defaultCommandTimeoutMs: this.defaultCommandTimeoutMs,
          defaultAgentTimeoutMs: this.defaultAgentTimeoutMs,
          maxAgentTimeoutMs: this.maxAgentTimeoutMs,
          decisionTimeoutMs: this.decisionTimeoutMs,
          decisionConfidenceThreshold: this.decisionConfidenceThreshold,
          decisionStateMaxBytes: this.decisionStateMaxBytes,
          maxFlowSteps: this.maxFlowSteps,
          deadlineAt,
          ...(rule.allowedTools !== undefined ? { ruleAllowedTools: rule.allowedTools } : {}),
          ...(rule.allowedSkills !== undefined ? { ruleAllowedSkills: rule.allowedSkills } : {}),
          defaultAllowedTools: [...WORKFLOW_AGENT_DEFAULT_TOOLS],
          defaultAllowedSkills: [],
          recordStep,
        };
        const outcome = await executeFlow(rule.flow, event, runtime);
        if (outcome.errorCode) {
          errorCode = outcome.errorCode;
          error = outcome.error;
        }
      } else {
        const actions = rule.actions ?? [];
        for (let index = 0; index < actions.length; index += 1) {
          if (this.now() > deadlineAt) {
            errorCode = WORKFLOW_CODES.RUN_TIMEOUT;
            error = "workflow run exceeded its total timeout";
            break;
          }
          const action = actions[index];
          const result = await executeWorkflowAction(action, {
            event,
            scope,
            ports: this.ports,
            workflowId: rule.id,
            runId,
            now: this.now,
            defaultCommandTimeoutMs: this.defaultCommandTimeoutMs,
          });
          recordStep({
            nodeId: `action-${index + 1}`,
            type: "action",
            actionType: result.actionType,
            ok: result.ok,
            durationMs: result.durationMs,
            details: result.details,
          });
        }
      }
    } catch (runError) {
      errorCode = codeFromError(runError) ?? WORKFLOW_CODES.RUN_CRASHED;
      error = runError instanceof Error ? runError.message : String(runError);
    } finally {
      this.releaseSlot();
    }

    const finishedAt = this.now();
    let status = statusFromSteps(steps);
    if (errorCode && status === "succeeded") status = "failed";
    const summary = summarize(status, steps);
    const finishError =
      errorCode !== undefined ? `${errorCode}: ${error ?? "workflow run failed"}` : undefined;

    try {
      this.workflows.finishRun(runId, {
        status: DB_STATUS[status],
        summary,
        ...(finishError !== undefined ? { error: truncate(finishError, 1000) } : {}),
        finishedAt,
      });
    } catch (finishFailure) {
      this.logger.error("workflow run could not be finalized", {
        runId,
        error: finishFailure instanceof Error ? finishFailure.message : String(finishFailure),
      });
    }

    this.logger.info("workflow run finished", {
      workflowId: rule.id,
      runId,
      status,
      steps: steps.length,
      ...(errorCode ? { errorCode } : {}),
    });

    return {
      runId,
      workflowId: rule.id,
      status,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(error !== undefined ? { error } : {}),
      summary,
      startedAt,
      finishedAt,
      steps,
    };
  }

  private skippedResult(
    workflowId: string,
    reason: string,
    event: WorkflowEvent | undefined,
  ): WorkflowRunResult {
    const at = event?.occurredAt ?? this.now();
    return {
      runId: null,
      workflowId,
      status: "skipped",
      skippedReason: reason,
      errorCode: reason,
      summary: `skipped: ${reason}`,
      startedAt: at,
      finishedAt: this.now(),
      steps: [],
    };
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeRuns < this.maxConcurrentRuns) {
      this.activeRuns += 1;
      return;
    }
    this.deferredTotal += 1;
    await new Promise<void>((resolve) => {
      this.waitingRuns.push(resolve);
    });
    this.deferredTotal -= 1;
  }

  private releaseSlot(): void {
    const next = this.waitingRuns.shift();
    if (next) {
      next();
      return;
    }
    this.activeRuns = Math.max(0, this.activeRuns - 1);
  }
}

/** 状态判定（指南 8.7.1）：部分成功是最有价值的一态。 */
export function statusFromSteps(steps: ReadonlyArray<{ ok: boolean }>): WorkflowCompletedOutcome {
  if (steps.length === 0) return "succeeded";
  const okCount = steps.filter((step) => step.ok).length;
  if (okCount === steps.length) return "succeeded";
  if (okCount === 0) return "failed";
  return "partial_failed";
}

function summarize(status: WorkflowRunOutcome, steps: WorkflowStepResult[]): string {
  const failed = steps.filter((step) => !step.ok).length;
  if (steps.length === 0) return `${status}: no steps were executed`;
  if (status === "succeeded") return `succeeded: ${steps.length} step(s) completed`;
  return `${status}: ${failed} of ${steps.length} step(s) failed`;
}

function codeFromError(error: unknown): string | undefined {
  if (error instanceof WorkflowValidationError) return WORKFLOW_CODES.RULE_INVALID;
  if (error instanceof WorkflowServiceError) return error.code;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** details 可能包含设备回执原文；落库前限制体积，避免单行 JSON 过大。 */
function compactDetails(details: unknown, maxChars = 4096): unknown {
  if (details === undefined) return {};
  let text: string;
  try {
    text = JSON.stringify(details) ?? "{}";
  } catch {
    return { truncated: true, reason: "details are not serializable" };
  }
  if (text.length <= maxChars) return details;
  return { truncated: true, preview: `${text.slice(0, maxChars)}…` };
}

export type { WorkflowEvent } from "./events";
export type {
  WorkflowAgentRequest,
  WorkflowAgentResult,
  WorkflowAgentRunner,
  WorkflowDecisionProvider,
  WorkflowDecisionRequest,
  WorkflowDecisionResult,
  WorkflowStepResult,
} from "./flow";
// 事件适配器转发：网关接线只需要从 runner 一个模块 import。
export {
  triggerMatches,
  workflowDedupeKey,
  workflowEventFromCommandResult,
  workflowEventFromDeviceEvent,
  workflowEventFromStatusChange,
};
