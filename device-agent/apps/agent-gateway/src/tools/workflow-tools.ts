/**
 * 工作流组工具：save_workflow / list_workflows / set_workflow_enabled / delete_workflow。
 *
 * 对应指南 6.4 的工具表与第 8 章 LU-09。
 *
 * 与 REST 共用同一份校验（`assertValidWorkflowRule`），所以模型保存非法规则时
 * 得到的是和 curl 一模一样的 issue 路径，而不是“保存成功但永远不触发”。
 * 工具参数顶层一律 `additionalProperties: false`，未知字段直接拒绝。
 */

import type { DeviceService } from "@device-agent/persistence/device-service";
import {
  WORKFLOW_SERVICE_ERRORS,
  WorkflowService,
  WorkflowServiceError,
} from "@device-agent/persistence/workflow-service";

import {
  getAgentToolDescriptor,
  registerAgentToolDescriptor,
} from "@device-agent/shared/agent-tool-descriptor";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { ruleDraftToStored } from "../automation/workflow/schema";
import {
  assertValidWorkflowRule,
  WorkflowValidationError,
} from "../automation/workflow/validation";
import { toWorkflowRuleView } from "../automation/workflow/views";
import type { Logger } from "../utils/logger";
import type { AgentScope } from "./tool-provider";
import { defineTool, isRecord, jsonResult, readBoundedInt } from "./tool-provider";

export interface WorkflowToolsDeps {
  service: DeviceService;
  logger: Logger;
  /** 已装配的 WorkflowService；省略时从 DeviceService 的底层连接派生 */
  workflows?: WorkflowService;
  scope?: AgentScope;
}

export const WORKFLOW_TOOL_NAMES = [
  "save_workflow",
  "list_workflows",
  "set_workflow_enabled",
  "delete_workflow",
] as const;

const WORKFLOW_TOOL_DESCRIPTORS = [
  {
    name: "save_workflow",
    title: "Save workflow",
    description:
      "Create or replace one event-triggered automation rule. The rule must contain exactly one of actions or flow; validation errors name the failing field.",
    approval: "once" as const,
    group: "workflow" as const,
  },
  {
    name: "list_workflows",
    title: "List workflows",
    description: "List saved automation rules with their triggers and enabled state.",
    approval: "never" as const,
    group: "workflow" as const,
  },
  {
    name: "set_workflow_enabled",
    title: "Enable or disable workflow",
    description: "Turn one saved automation rule on or off without changing its definition.",
    approval: "once" as const,
    group: "workflow" as const,
  },
  {
    name: "delete_workflow",
    title: "Delete workflow",
    description: "Delete one automation rule and its run history. This cannot be undone.",
    approval: "always" as const,
    group: "workflow" as const,
  },
];

function resolveWorkflows(deps: WorkflowToolsDeps): WorkflowService {
  return deps.workflows ?? WorkflowService.fromDeviceService(deps.service);
}

function validationDetail(error: WorkflowValidationError): string {
  return error.issues
    .slice(0, 10)
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join("; ");
}

/** 工具错误也带英文 code：模型/日志都能分支，不只是给人读的 message。 */
function toolError(code: string, message: string): Error {
  const error = new Error(`${code}: ${message}`);
  error.name = "WorkflowToolError";
  return Object.assign(error, { code });
}

function readWorkflowId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw toolError(
      "INVALID_ARGUMENT",
      'workflowId must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ (e.g. "wf-cool-down").',
    );
  }
  return id;
}

/**
 * 作用域强制：Agent 在某个产品会话里保存规则时，规则不能越界到其它产品。
 * 未显式写 productId 时自动补上当前作用域，避免“规则监听了所有产品”。
 */
function applyScope(
  input: Record<string, unknown>,
  scope: AgentScope | undefined,
): Record<string, unknown> {
  if (!scope?.productId && !scope?.deviceId) return input;
  const next = { ...input };
  if (scope.productId) {
    if (typeof next.productId === "string" && next.productId !== scope.productId) {
      throw toolError(
        "PRODUCT_SCOPE_VIOLATION",
        `workflow productId "${next.productId}" is outside the current product scope "${scope.productId}".`,
      );
    }
    next.productId = scope.productId;
  }
  if (scope.deviceId) {
    if (typeof next.deviceId === "string" && next.deviceId !== scope.deviceId) {
      throw toolError(
        "DEVICE_SCOPE_VIOLATION",
        `workflow deviceId "${next.deviceId}" is outside the current device scope "${scope.deviceId}".`,
      );
    }
    next.deviceId = scope.deviceId;
  }
  return next;
}

export function createWorkflowTools(deps: WorkflowToolsDeps): AgentTool[] {
  const workflows = resolveWorkflows(deps);
  // 既有注册表（packages/shared）已经登记过这 4 个名字，且描述以它为准。
  // 这里只补登"还没人登记"的名字：重复注册会抛 TOOL_NAME_CONFLICT，
  // 而"每回合装配一次工具"必然重复调用本函数。
  for (const descriptor of WORKFLOW_TOOL_DESCRIPTORS) {
    if (!getAgentToolDescriptor(descriptor.name)) registerAgentToolDescriptor(descriptor);
  }

  const saveWorkflowTool = defineTool({
    name: "save_workflow",
    label: "Save workflow",
    description:
      'Create or replace one automation rule. Pass the full rule object under "workflow": {id,name,enabled,trigger,conditions,actions|flow,...}. Exactly one of actions and flow is required. Returns the stored rule with createdAt/updatedAt.',
    parameters: Type.Object(
      {
        workflow: Type.Record(Type.String(), Type.Unknown(), {
          description:
            "Full workflow rule object. Omit actions when using flow; omit flow when using actions.",
        }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params) => {
      if (!isRecord(params.workflow)) {
        throw toolError(
          "INVALID_ARGUMENT",
          '"workflow" must be a JSON object containing the rule definition.',
        );
      }
      const scoped = applyScope(params.workflow, deps.scope);
      let draft: ReturnType<typeof assertValidWorkflowRule>;
      try {
        draft = assertValidWorkflowRule(scoped);
      } catch (error) {
        if (error instanceof WorkflowValidationError) {
          throw toolError(error.code, `Workflow rule is invalid: ${validationDetail(error)}`);
        }
        throw error;
      }
      const stored = ruleDraftToStored(draft);
      const record = workflows.upsertRule({
        id: draft.id,
        name: draft.name,
        description: draft.description,
        enabled: draft.enabled,
        trigger: stored.trigger,
        graph: stored.graph,
        scope: stored.scope,
        createdBy: "agent",
      });
      deps.logger.info("workflow saved by agent", {
        workflowId: record.id,
        enabled: record.enabled,
      });
      return jsonResult({ ok: true, workflow: toWorkflowRuleView(record) });
    },
  });

  const listWorkflowsTool = defineTool({
    name: "list_workflows",
    label: "List workflows",
    description:
      "List saved automation rules. Optional filters: enabled (boolean), productId, limit (1-200, default 50). Returns items and count; read-only.",
    parameters: Type.Object(
      {
        enabled: Type.Optional(Type.Boolean({ description: "Filter by enabled state." })),
        productId: Type.Optional(
          Type.String({ description: "Only rules scoped to this product id." }),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: 200, description: "Default: 50." }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) => {
      const limit = readBoundedInt(params.limit, 50, 1, 200, "limit");
      const records = workflows.listRules({
        ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
        ...(params.productId ? { productId: params.productId } : {}),
        limit,
      });
      const items = records.map((record) => toWorkflowRuleView(record));
      return jsonResult({ count: items.length, items });
    },
  });

  const setWorkflowEnabledTool = defineTool({
    name: "set_workflow_enabled",
    label: "Enable or disable workflow",
    description:
      "Enable or disable one saved workflow rule without changing its definition. Returns the updated rule.",
    parameters: Type.Object(
      {
        workflowId: Type.String({
          minLength: 1,
          maxLength: 64,
          description: 'Workflow id, e.g. "wf-cool-down".',
        }),
        enabled: Type.Boolean({ description: "true to enable, false to disable." }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params) => {
      const workflowId = readWorkflowId(params.workflowId);
      const existing = workflows.getRule(workflowId);
      if (!existing) {
        throw toolError("WORKFLOW_NOT_FOUND", `workflow "${workflowId}" was not found.`);
      }
      const updated = workflows.setRuleEnabled(workflowId, params.enabled);
      if (!updated) {
        throw toolError("WORKFLOW_NOT_FOUND", `workflow "${workflowId}" could not be updated.`);
      }
      deps.logger.info("workflow enabled state changed by agent", {
        workflowId,
        enabled: params.enabled,
      });
      return jsonResult({ ok: true, workflow: toWorkflowRuleView(updated) });
    },
  });

  const deleteWorkflowTool = defineTool({
    name: "delete_workflow",
    label: "Delete workflow",
    description:
      "Delete one automation rule and its run history. This cannot be undone; confirm with the user before calling.",
    parameters: Type.Object(
      {
        workflowId: Type.String({
          minLength: 1,
          maxLength: 64,
          description: 'Workflow id, e.g. "wf-cool-down".',
        }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params) => {
      const workflowId = readWorkflowId(params.workflowId);
      const existing = workflows.getRule(workflowId);
      if (!existing) {
        throw toolError("WORKFLOW_NOT_FOUND", `workflow "${workflowId}" was not found.`);
      }
      const deleted = workflows.deleteRule(workflowId);
      if (!deleted) {
        throw new WorkflowServiceError(
          WORKFLOW_SERVICE_ERRORS.WORKFLOW_NOT_FOUND,
          `workflow not found: ${workflowId}`,
        );
      }
      deps.logger.info("workflow deleted by agent", { workflowId });
      return jsonResult({ ok: true, workflowId, deleted: true });
    },
  });

  return [saveWorkflowTool, listWorkflowsTool, setWorkflowEnabledTool, deleteWorkflowTool];
}
