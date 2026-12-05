/**
 * 规则校验：schema 结构 + 指南 8.5.1 的六条图校验 + 跨字段语义。
 *
 * 设计目标：一份 issue 清单同时给 HTTP(400 details.issues)、Agent 工具、运行器使用。
 * 每条 issue 都带 JSON 风格 path（如 `flow.edges[2].sourcePort`）和 nodeId，
 * 前端画布可以直接把红点标到具体节点/字段上。
 */
import type { WorkflowRuleRecord } from "@device-agent/persistence/workflow-service";

import {
  isRecord,
  storedRecordToRuleDraft,
  WORKFLOW_CODES,
  WORKFLOW_DECISION_ABSTAIN_PORT,
  WORKFLOW_DENIED_AGENT_TOOLS,
  type WorkflowAction,
  type WorkflowFlow,
  type WorkflowFlowNode,
  type WorkflowRuleDraft,
  workflowRuleSchema,
} from "./schema";
import { collectTemplateIssues, type TemplateIssue } from "./templates";

export interface WorkflowValidationIssue {
  /** JSON 风格字段路径：`trigger.eventName` / `flow.edges[1].to` */
  path: string;
  code: string;
  message: string;
  nodeId?: string;
}

export class WorkflowValidationError extends Error {
  readonly code = WORKFLOW_CODES.VALIDATION_FAILED;
  readonly issues: WorkflowValidationIssue[];

  constructor(issues: WorkflowValidationIssue[]) {
    const first = issues[0];
    super(
      first
        ? `${WORKFLOW_CODES.VALIDATION_FAILED}: ${first.path}: ${first.message}`
        : `${WORKFLOW_CODES.VALIDATION_FAILED}: workflow rule is invalid`,
    );
    this.name = "WorkflowValidationError";
    this.issues = issues;
  }
}

export interface WorkflowValidationResult {
  ok: boolean;
  rule?: WorkflowRuleDraft;
  issues: WorkflowValidationIssue[];
}

const DENIED_TOOLS = new Set<string>(WORKFLOW_DENIED_AGENT_TOOLS);

/** 完整校验：结构 → 图 → 语义。 */
export function validateWorkflowRule(input: unknown): WorkflowValidationResult {
  const parsed = workflowRuleSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.join(".") : "<root>",
        code: "SCHEMA_VALIDATION_FAILED",
        message: issue.message,
      })),
    };
  }

  const rule = parsed.data;
  const issues: WorkflowValidationIssue[] = [];
  if (rule.flow) issues.push(...validateFlowGraph(rule.flow));
  issues.push(...validateRuleSemantics(rule));

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, rule, issues: [] };
}

/** 校验失败抛带 issue 清单的错误；工具层与运行器都走这里。 */
export function assertValidWorkflowRule(input: unknown): WorkflowRuleDraft {
  const result = validateWorkflowRule(input);
  if (!result.ok || !result.rule) throw new WorkflowValidationError(result.issues);
  return result.rule;
}

/** 从数据库三列 JSON 还原并校验（历史脏数据会得到完整 issue 清单）。 */
export function validateStoredWorkflow(record: WorkflowRuleRecord): WorkflowValidationResult {
  return validateWorkflowRule(storedRecordToRuleDraft(record));
}

export function assertStoredWorkflow(record: WorkflowRuleRecord): WorkflowRuleDraft {
  const result = validateStoredWorkflow(record);
  if (!result.ok || !result.rule) {
    const issues = result.issues.map((issue) => ({
      ...issue,
      path: `workflow "${record.id}" ${issue.path}`,
    }));
    throw new WorkflowValidationError(issues);
  }
  return result.rule;
}

// ---------------------------------------------------------------- 六条图校验

/**
 * 指南 8.5.1 的六条规则，全部在这里落地：
 *   1. step.id 不能是 "trigger"（保留给入口）
 *   2. step.id 全局唯一
 *   3. 至少一条边从 "trigger" 出发
 *   4. 边的 from / to 必须存在
 *   5. sourcePort 必须属于源节点的端口集合
 *   6. 不能有环（运行器另有最大步数上限，双保险）
 *
 * 第 5 条这里比指南更严一点：switch / decision 的边**必须**写 sourcePort，
 * 否则这条边永远不会被触发（“存得进去、跑不起来”的典型）。
 */
export function validateFlowGraph(flow: WorkflowFlow): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const firstIndexById = new Map<string, number>();
  const nodeById = new Map<string, WorkflowFlowNode>();

  flow.steps.forEach((step, index) => {
    // 1. 保留 id
    if (step.id === "trigger") {
      issues.push({
        path: `flow.steps[${index}].id`,
        code: "RESERVED_STEP_ID",
        message: 'step id "trigger" is reserved for the trigger entry',
        nodeId: step.id,
      });
    }
    // 2. 唯一
    const firstIndex = firstIndexById.get(step.id);
    if (firstIndex !== undefined) {
      issues.push({
        path: `flow.steps[${index}].id`,
        code: "DUPLICATE_STEP_ID",
        message: `duplicate step id "${step.id}" (already defined at flow.steps[${firstIndex}])`,
        nodeId: step.id,
      });
    } else {
      firstIndexById.set(step.id, index);
      nodeById.set(step.id, step);
    }

    if (step.type === "switch") {
      const seenPorts = new Set<string>();
      step.cases.forEach((switchCase, caseIndex) => {
        if (seenPorts.has(switchCase.port)) {
          issues.push({
            path: `flow.steps[${index}].cases[${caseIndex}].port`,
            code: "DUPLICATE_SOURCE_PORT",
            message: `duplicate switch port "${switchCase.port}"`,
            nodeId: step.id,
          });
        }
        seenPorts.add(switchCase.port);
      });
    }
  });

  const stepIds = new Set(nodeById.keys());

  // 3. 入口边
  if (!flow.edges.some((edge) => edge.from === "trigger")) {
    issues.push({
      path: "flow.edges",
      code: "NO_TRIGGER_EDGE",
      message: 'flow must contain at least one edge with from "trigger"',
    });
  }

  flow.edges.forEach((edge, index) => {
    // 4. 端点必须存在
    if (edge.from !== "trigger" && !stepIds.has(edge.from)) {
      issues.push({
        path: `flow.edges[${index}].from`,
        code: "UNKNOWN_EDGE_SOURCE",
        message: `edge starts from unknown step "${edge.from}"`,
        nodeId: edge.from,
      });
    }
    if (!stepIds.has(edge.to)) {
      issues.push({
        path: `flow.edges[${index}].to`,
        code: "UNKNOWN_EDGE_TARGET",
        message: `edge points to unknown step "${edge.to}"`,
        nodeId: edge.to,
      });
    }

    // 5. sourcePort 必须属于源节点端口集合
    if (edge.from === "trigger") {
      if (edge.sourcePort !== undefined) {
        issues.push({
          path: `flow.edges[${index}].sourcePort`,
          code: "UNEXPECTED_SOURCE_PORT",
          message: 'the "trigger" entry has no source ports',
        });
      }
      return;
    }
    const source = nodeById.get(edge.from);
    if (!source) return; // 端点错误已经报过
    const ports = sourcePorts(source);
    if (ports === null) {
      if (edge.sourcePort !== undefined) {
        issues.push({
          path: `flow.edges[${index}].sourcePort`,
          code: "UNEXPECTED_SOURCE_PORT",
          message: `node "${source.id}" (${source.type}) has no source ports`,
          nodeId: source.id,
        });
      }
      return;
    }
    if (edge.sourcePort === undefined) {
      issues.push({
        path: `flow.edges[${index}].sourcePort`,
        code: "MISSING_SOURCE_PORT",
        message: `edge from "${source.id}" (${source.type}) must set sourcePort (one of: ${ports.join(", ")})`,
        nodeId: source.id,
      });
      return;
    }
    if (!ports.includes(edge.sourcePort)) {
      issues.push({
        path: `flow.edges[${index}].sourcePort`,
        code: "UNKNOWN_SOURCE_PORT",
        message: `"${edge.sourcePort}" is not a port of node "${source.id}" (${source.type}); allowed: ${ports.join(", ")}`,
        nodeId: source.id,
      });
    }
  });

  // 6. 无环
  const cycle = findCycle(flow);
  if (cycle) {
    issues.push({
      path: "flow.edges",
      code: "FLOW_CYCLE",
      message: `cycle detected: ${cycle.join(" -> ")}`,
    });
  }

  return issues;
}

/** 节点的端口集合；null = 该类型没有分支端口。 */
function sourcePorts(node: WorkflowFlowNode): string[] | null {
  if (node.type === "switch") {
    const ports = node.cases.map((switchCase) => switchCase.port);
    if (node.defaultPort !== undefined) ports.push(node.defaultPort);
    return ports;
  }
  if (node.type === "decision") {
    return [...Object.keys(node.decision.choices), WORKFLOW_DECISION_ABSTAIN_PORT];
  }
  return null;
}

/** 从任意节点出发做三色 DFS；`trigger` 不是节点，不参与。 */
function findCycle(flow: WorkflowFlow): string[] | null {
  const adjacency = new Map<string, string[]>();
  for (const edge of flow.edges) {
    if (edge.from === "trigger") continue;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }

  const state = new Map<string, number>(); // 0=未访问 1=栈中 2=已完成
  const stack: string[] = [];

  const visit = (nodeId: string): string[] | null => {
    const status = state.get(nodeId) ?? 0;
    if (status === 1) {
      const start = stack.indexOf(nodeId);
      return [...stack.slice(start), nodeId];
    }
    if (status === 2) return null;
    state.set(nodeId, 1);
    stack.push(nodeId);
    for (const next of adjacency.get(nodeId) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(nodeId, 2);
    return null;
  };

  for (const step of flow.steps) {
    const cycle = visit(step.id);
    if (cycle) return cycle;
  }
  return null;
}

// ---------------------------------------------------------------- 跨字段语义

function validateRuleSemantics(rule: WorkflowRuleDraft): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];

  // 产品 / 设备作用域与触发器不能互相矛盾
  if (
    rule.productId !== undefined &&
    rule.trigger.productId !== undefined &&
    rule.productId !== rule.trigger.productId
  ) {
    issues.push({
      path: "trigger.productId",
      code: WORKFLOW_CODES.PRODUCT_SCOPE_VIOLATION,
      message: `trigger.productId "${rule.trigger.productId}" conflicts with rule.productId "${rule.productId}"`,
    });
  }
  if (
    rule.deviceId !== undefined &&
    rule.trigger.deviceId !== undefined &&
    rule.deviceId !== rule.trigger.deviceId
  ) {
    issues.push({
      path: "trigger.deviceId",
      code: "DEVICE_SCOPE_CONFLICT",
      message: `trigger.deviceId "${rule.trigger.deviceId}" conflicts with rule.deviceId "${rule.deviceId}"`,
    });
  }

  // Agent 工具白名单：规则级 + 每个 Agent 节点，禁用工具一个都不能出现
  issues.push(...deniedToolIssues(rule.allowedTools, "allowedTools"));
  if (rule.flow) {
    rule.flow.steps.forEach((step, index) => {
      if (step.type !== "agent") return;
      issues.push(
        ...deniedToolIssues(step.agent.allowedTools, `flow.steps[${index}].agent.allowedTools`),
      );
      // Agent 步骤的指令支持模板，根字段同样白名单化
      issues.push(
        ...templateIssues(step.agent.instruction, `flow.steps[${index}].agent.instruction`),
      );
      if (step.agent.allowedActions && step.agent.allowedActions.length === 0) {
        issues.push({
          path: `flow.steps[${index}].agent.allowedActions`,
          code: "EMPTY_AGENT_ACTIONS",
          message: "allowedActions must not be an empty array when provided",
          nodeId: step.id,
        });
      }
    });
    rule.flow.steps.forEach((step, index) => {
      if (step.type !== "decision") return;
      issues.push(
        ...templateIssues(step.decision.question, `flow.steps[${index}].decision.question`),
      );
    });
  }

  // 动作里的模板字段 + 跨产品动作
  for (const { action, path } of collectActions(rule)) {
    issues.push(...templateIssues(action, path));
    if (
      action.type === "use_command" &&
      rule.productId !== undefined &&
      action.productId !== undefined &&
      action.productId !== rule.productId
    ) {
      issues.push({
        path: `${path}.productId`,
        code: WORKFLOW_CODES.PRODUCT_SCOPE_VIOLATION,
        message: `action.productId "${action.productId}" is outside rule product scope "${rule.productId}"`,
      });
    }
  }

  return issues;
}

function collectActions(rule: WorkflowRuleDraft): Array<{ action: WorkflowAction; path: string }> {
  if (rule.actions) {
    return rule.actions.map((action, index) => ({ action, path: `actions[${index}]` }));
  }
  const collected: Array<{ action: WorkflowAction; path: string }> = [];
  if (rule.flow) {
    rule.flow.steps.forEach((step, index) => {
      if (step.type === "action") {
        collected.push({ action: step.action, path: `flow.steps[${index}].action` });
      }
    });
  }
  return collected;
}

function deniedToolIssues(
  toolNames: readonly string[] | undefined,
  path: string,
): WorkflowValidationIssue[] {
  if (!toolNames) return [];
  const issues: WorkflowValidationIssue[] = [];
  toolNames.forEach((name, index) => {
    if (!DENIED_TOOLS.has(name)) return;
    issues.push({
      path: `${path}[${index}]`,
      code: "AGENT_TOOL_DENIED",
      message: `tool "${name}" is not available to workflow agent steps`,
    });
  });
  return issues;
}

function templateIssues(value: unknown, path: string): WorkflowValidationIssue[] {
  return collectTemplateIssues(value, path).map((issue: TemplateIssue) => ({
    path: issue.path,
    code: issue.code,
    message: issue.message,
  }));
}

/** 供 REST/工具使用的便捷判定。 */
export function isWorkflowRuleValid(input: unknown): boolean {
  return validateWorkflowRule(input).ok;
}

/** 运行器防御：存储层读出来的 rule 可能是旧格式，至少确认 graph 是对象。 */
export function isStoredGraphRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}
