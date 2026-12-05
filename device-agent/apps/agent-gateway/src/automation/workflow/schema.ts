/**
 * 工作流规则契约（LU-09 / 指南第 8 章）。
 *
 * 只做“结构正确”，跨字段语义（图校验、端口、模板根字段、Agent 工具白名单）
 * 在 `validation.ts` 里统一裁决——这样 HTTP / 工具 / 运行器拿到的是同一份错误清单。
 *
 * 三个 schema 层强制的坑（指南 8.1 / 8.2 / 8.5）：
 *   1. `actions` 与 `flow` 必须二选一，同时出现直接报错，绝不“取其中一个”。
 *   2. `eventName` / `eventType` 只对 `device_event` 生效，其它触发器写了就报错。
 *   3. 条件路径禁止 `__proto__`，且必须以事件对象的白名单根字段开头。
 */
import type { WorkflowRuleRecord } from "@device-agent/persistence/workflow-service";
import { z } from "zod";

/** 5 种事件触发器（manual 是运行入口，不是触发器类型）。 */
export const WORKFLOW_TRIGGER_KINDS = [
  "telemetry",
  "device_event",
  "device_online",
  "device_offline",
  "command_result",
] as const;
export type WorkflowTriggerKind = (typeof WORKFLOW_TRIGGER_KINDS)[number];

/** 设备事件严重级别（device_event 的 eventType）。 */
export const WORKFLOW_EVENT_TYPES = ["info", "alert", "warn", "error"] as const;
export type WorkflowEventType = (typeof WORKFLOW_EVENT_TYPES)[number];

/** 8 个条件操作符（指南 8.3）。 */
export const WORKFLOW_CONDITION_OPS = [
  "exists",
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
] as const;
export type WorkflowConditionOp = (typeof WORKFLOW_CONDITION_OPS)[number];

/** 7 种动作（指南 8.4）。 */
export const WORKFLOW_ACTION_TYPES = [
  "use_command",
  "mqtt_publish",
  "webhook",
  "send_im_message",
  "log_event",
  "update_device_state",
  "use_device_job",
] as const;
export type WorkflowActionType = (typeof WORKFLOW_ACTION_TYPES)[number];

/** 6 种图节点（指南 8.5）。 */
export const WORKFLOW_NODE_TYPES = [
  "action",
  "switch",
  "join",
  "agent",
  "decision",
  "end",
] as const;
export type WorkflowNodeType = (typeof WORKFLOW_NODE_TYPES)[number];

/** 会写 workflow_run_steps 的节点类型（end 不写步骤）。 */
export const WORKFLOW_STEP_TYPES = ["action", "switch", "join", "agent", "decision"] as const;
export type WorkflowStepType = (typeof WORKFLOW_STEP_TYPES)[number];

/** 决策节点低置信度时自动追加的端口（指南 8.6）。 */
export const WORKFLOW_DECISION_ABSTAIN_PORT = "insufficient_evidence";

/**
 * 模板允许的根字段（指南 8.4：白名单化，避免任意内部字段泄露）。
 * 合计 15 个，和原工程保持一致量级。
 */
export const WORKFLOW_TEMPLATE_ROOTS = [
  "deviceId",
  "productId",
  "eventName",
  "eventType",
  "occurredAt",
  "payload",
  "metadata",
  "reportedState",
  "source",
  "eventId",
  "workflowId",
  "runId",
  "commandId",
  "commandOk",
  "summary",
] as const;

/** 条件路径允许的根字段：比模板多一个 eventType，语义上都是事件快照字段。 */
export const WORKFLOW_CONDITION_ROOTS = [
  "deviceId",
  "productId",
  "eventName",
  "eventType",
  "occurredAt",
  "payload",
  "metadata",
  "reportedState",
  "source",
  "eventId",
  "commandId",
  "commandOk",
] as const;

/**
 * 工作流 Agent 步骤的禁用工具（指南 8.7.4 / 8.8）。
 * “工作流是自动化，不是给模型一个 shell”：写文件、执行命令、改配置、A2A 全部禁掉。
 */
export const WORKFLOW_DENIED_AGENT_TOOLS = [
  "write_file",
  "execute_command",
  "run_command",
  "shell",
  "bash",
  "powershell",
  "spawn_process",
  "delete_file",
  "move_file",
  "copy_file",
  "edit_file",
  "write_workspace_file",
  "delete_workspace_file",
  "update_config",
  "set_config",
  "reset_config",
  "install_plugin",
  "uninstall_plugin",
  "use_a2a",
  "a2a_chat",
  "a2a_send",
  "a2a_delegate",
  "a2a_task",
  "restart_service",
  "shutdown_service",
] as const;

export type WorkflowDeniedAgentTool = (typeof WORKFLOW_DENIED_AGENT_TOOLS)[number];

/**
 * Agent 步骤未显式声明 allowedTools 时的安全默认值：
 * 只有只读工具。写文件 / 执行命令 / 改配置永远不在默认集合里。
 */
export const WORKFLOW_AGENT_DEFAULT_TOOLS = [
  "inspect_device",
  "query_metric_page",
  "query_event_page",
  "aggregate_device_history",
  "list_devices",
  "search_memory",
  "list_memories",
] as const;

/** 运行期硬上限（防“存得进去、跑飞了”）。 */
export const WORKFLOW_LIMITS = {
  maxConditionPathLength: 256,
  maxConditions: 50,
  maxCases: 16,
  maxActions: 50,
  maxFlowSteps: 100,
  maxFlowEdges: 200,
  maxDecisionChoices: 20,
  minDecisionChoices: 2,
  maxDecisionQuestionLength: 2000,
  maxDecisionChoiceLength: 500,
  maxDecisionStateBytes: 32 * 1024,
  maxAgentInstructionLength: 8000,
  maxAgentTools: 50,
  maxAgentSkills: 20,
  maxTemplateLength: 8000,
  maxRuleNameLength: 200,
  maxDescriptionLength: 2000,
  minTriggerIntervalMs: 0,
  maxTriggerIntervalMs: 3_600_000,
  defaultMinTriggerIntervalMs: 10_000,
  defaultAgentTimeoutMs: 120_000,
  maxAgentTimeoutMs: 600_000,
  defaultDecisionTimeoutMs: 30_000,
  defaultActionTimeoutMs: 30_000,
  defaultRunTimeoutMs: 60_000,
  dedupeTtlMs: 24 * 60 * 60 * 1000,
} as const;

/** 错误码统一出口：所有对外文案都带英文 code。 */
export const WORKFLOW_CODES = {
  VALIDATION_FAILED: "WORKFLOW_VALIDATION_FAILED",
  RULE_INVALID: "WORKFLOW_RULE_INVALID",
  RUN_CRASHED: "WORKFLOW_RUN_CRASHED",
  RUN_TIMEOUT: "RUN_TIMEOUT",
  RUN_INTERRUPTED: "WORKFLOW_RUN_INTERRUPTED",
  RUN_NOT_FOUND: "WORKFLOW_RUN_NOT_FOUND",
  RULE_NOT_FOUND: "WORKFLOW_NOT_FOUND",
  SELF_TRIGGER: "SELF_TRIGGER",
  WORKFLOW_EVENT_IGNORED: "WORKFLOW_EVENT_IGNORED",
  DUPLICATE_EVENT: "DUPLICATE_EVENT",
  MIN_TRIGGER_INTERVAL: "MIN_TRIGGER_INTERVAL",
  CONDITIONS_NOT_MATCHED: "CONDITIONS_NOT_MATCHED",
  WORKFLOW_DISABLED: "WORKFLOW_DISABLED",
  FLOW_STEP_LIMIT: "FLOW_STEP_LIMIT_EXCEEDED",
  FLOW_UNKNOWN_NODE: "FLOW_UNKNOWN_NODE",
  ACTION_PORT_UNAVAILABLE: "ACTION_PORT_UNAVAILABLE",
  ACTION_TARGET_MISSING: "ACTION_TARGET_MISSING",
  ACTION_TIMEOUT: "ACTION_TIMEOUT",
  ACTION_FAILED: "ACTION_FAILED",
  PRODUCT_SCOPE_VIOLATION: "PRODUCT_SCOPE_VIOLATION",
  AGENT_RUNNER_UNAVAILABLE: "AGENT_RUNNER_UNAVAILABLE",
  AGENT_STEP_FAILED: "AGENT_STEP_FAILED",
  AGENT_STEP_TIMEOUT: "AGENT_STEP_TIMEOUT",
  DECISION_PROVIDER_UNAVAILABLE: "DECISION_PROVIDER_UNAVAILABLE",
  DECISION_STATE_TOO_LARGE: "DECISION_STATE_TOO_LARGE",
  DECISION_TIMEOUT: "DECISION_TIMEOUT",
  DECISION_INVALID_CHOICE: "DECISION_INVALID_CHOICE",
  DECISION_LOW_CONFIDENCE: "DECISION_LOW_CONFIDENCE",
  DECISION_ERROR: "DECISION_ERROR",
} as const;

export type WorkflowCode = (typeof WORKFLOW_CODES)[keyof typeof WORKFLOW_CODES];

const RULE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PORT_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const COMMAND_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export const WORKFLOW_CONDITION_PATH_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

const DANGEROUS_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

const conditionValue = z.unknown();

export const workflowConditionSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(WORKFLOW_LIMITS.maxConditionPathLength)
      .regex(WORKFLOW_CONDITION_PATH_PATTERN, {
        message: "path must be dot-separated segments: [A-Za-z0-9_-]+(.[A-Za-z0-9_-]+)*",
      }),
    op: z.enum(WORKFLOW_CONDITION_OPS),
    value: conditionValue.optional(),
  })
  .strict()
  .superRefine((condition, ctx) => {
    const segments = condition.path.split(".");
    if (!(WORKFLOW_CONDITION_ROOTS as readonly string[]).includes(segments[0])) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: `path root "${segments[0]}" is not allowed; allowed roots: ${WORKFLOW_CONDITION_ROOTS.join(", ")}`,
      });
    }
    const dangerous = segments.find((segment) => DANGEROUS_PATH_SEGMENTS.has(segment));
    if (dangerous) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: `path segment "${dangerous}" is not allowed`,
      });
    }
    if (condition.op === "exists" && condition.value !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: 'op "exists" must not carry a value',
      });
    }
    if (condition.op !== "exists" && condition.value === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `op "${condition.op}" requires a value`,
      });
    }
  });

export type WorkflowCondition = z.infer<typeof workflowConditionSchema>;

export const workflowTriggerSchema = z
  .object({
    kind: z.enum(WORKFLOW_TRIGGER_KINDS),
    productId: z.string().regex(PRODUCT_ID_PATTERN).optional(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN).optional(),
    /** 仅 device_event 生效 */
    eventName: z.string().min(1).max(128).optional(),
    /** 仅 device_event 生效 */
    eventType: z.enum(WORKFLOW_EVENT_TYPES).optional(),
  })
  .strict()
  .superRefine((trigger, ctx) => {
    if (trigger.kind === "device_event") return;
    if (trigger.eventName !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["eventName"],
        message: `eventName is only valid for device_event triggers (got "${trigger.kind}")`,
      });
    }
    if (trigger.eventType !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["eventType"],
        message: `eventType is only valid for device_event triggers (got "${trigger.kind}")`,
      });
    }
  });

export type WorkflowTrigger = z.infer<typeof workflowTriggerSchema>;

const useCommandActionSchema = z
  .object({
    type: z.literal("use_command"),
    productId: z.string().regex(PRODUCT_ID_PATTERN).optional(),
    deviceId: z.string().regex(DEVICE_ID_PATTERN).optional(),
    id: z
      .string()
      .regex(COMMAND_ID_PATTERN, { message: "command id must match ^[A-Za-z0-9_.:-]{1,128}$" }),
    input: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().int().min(100).max(120_000).optional(),
  })
  .strict();

const mqttPublishActionSchema = z
  .object({
    type: z.literal("mqtt_publish"),
    topic: z
      .string()
      .min(1)
      .max(512)
      .refine((topic) => !topic.includes("+") && !topic.includes("#"), {
        message: "topic must not contain MQTT wildcards (+ / #)",
      }),
    payload: z.unknown().optional(),
    qos: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    retain: z.boolean().optional(),
  })
  .strict();

const webhookActionSchema = z
  .object({
    type: z.literal("webhook"),
    endpointId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    body: z.unknown().optional(),
  })
  .strict();

const sendImMessageActionSchema = z
  .object({
    type: z.literal("send_im_message"),
    channel: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
    target: z.string().min(1).max(256),
    message: z.string().min(1).max(4000),
  })
  .strict();

const logEventActionSchema = z
  .object({
    type: z.literal("log_event"),
    eventType: z.enum(WORKFLOW_EVENT_TYPES),
    message: z.string().min(1).max(2000),
  })
  .strict();

const updateDeviceStateActionSchema = z
  .object({
    type: z.literal("update_device_state"),
    deviceId: z.string().regex(DEVICE_ID_PATTERN).optional(),
    state: z.record(z.string(), z.unknown()),
  })
  .strict();

const useDeviceJobActionSchema = z
  .object({
    type: z.literal("use_device_job"),
    deviceId: z.string().regex(DEVICE_ID_PATTERN).optional(),
    jobId: z
      .string()
      .regex(COMMAND_ID_PATTERN, { message: "job id must match ^[A-Za-z0-9_.:-]{1,128}$" }),
    input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const workflowActionSchema = z.discriminatedUnion("type", [
  useCommandActionSchema,
  mqttPublishActionSchema,
  webhookActionSchema,
  sendImMessageActionSchema,
  logEventActionSchema,
  updateDeviceStateActionSchema,
  useDeviceJobActionSchema,
]);

export type WorkflowAction = z.infer<typeof workflowActionSchema>;
export type UseCommandAction = z.infer<typeof useCommandActionSchema>;
export type MqttPublishAction = z.infer<typeof mqttPublishActionSchema>;
export type WebhookAction = z.infer<typeof webhookActionSchema>;
export type SendImMessageAction = z.infer<typeof sendImMessageActionSchema>;
export type LogEventAction = z.infer<typeof logEventActionSchema>;
export type UpdateDeviceStateAction = z.infer<typeof updateDeviceStateActionSchema>;
export type UseDeviceJobAction = z.infer<typeof useDeviceJobActionSchema>;

const stepIdSchema = z.string().regex(STEP_ID_PATTERN, {
  message: "step id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
});
const portSchema = z.string().regex(PORT_PATTERN, {
  message: "port must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$",
});

const actionNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("action"),
    action: workflowActionSchema,
  })
  .strict();

const switchNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("switch"),
    mode: z.enum(["firstMatch", "allMatches"]).optional(),
    cases: z
      .array(
        z
          .object({
            port: portSchema,
            conditions: z.array(workflowConditionSchema).min(1).max(20),
          })
          .strict(),
      )
      .min(1)
      .max(WORKFLOW_LIMITS.maxCases),
    defaultPort: portSchema.optional(),
  })
  .strict();

const joinNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("join"),
    mode: z.enum(["all", "any"]).optional(),
  })
  .strict();

const agentNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("agent"),
    agent: z
      .object({
        instruction: z.string().min(1).max(WORKFLOW_LIMITS.maxAgentInstructionLength),
        allowedActions: z.array(z.enum(WORKFLOW_ACTION_TYPES)).max(7).optional(),
        allowedTools: z
          .array(
            z.string().regex(TOOL_NAME_PATTERN, {
              message: "tool name must match ^[A-Za-z0-9_.:-]{1,64}$",
            }),
          )
          .max(WORKFLOW_LIMITS.maxAgentTools)
          .optional(),
        allowedSkills: z
          .array(
            z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, {
              message: "skill name must match ^[A-Za-z0-9_.:-]{1,64}$",
            }),
          )
          .max(WORKFLOW_LIMITS.maxAgentSkills)
          .optional(),
        timeoutMs: z.number().int().min(1000).max(WORKFLOW_LIMITS.maxAgentTimeoutMs).optional(),
      })
      .strict(),
  })
  .strict();

const decisionNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("decision"),
    decision: z
      .object({
        question: z.string().min(1).max(WORKFLOW_LIMITS.maxDecisionQuestionLength),
        choices: z.record(z.string(), z.string()).superRefine((choices, ctx) => {
          const ids = Object.keys(choices);
          if (
            ids.length < WORKFLOW_LIMITS.minDecisionChoices ||
            ids.length > WORKFLOW_LIMITS.maxDecisionChoices
          ) {
            ctx.addIssue({
              code: "custom",
              message: `choices must contain ${WORKFLOW_LIMITS.minDecisionChoices}..${WORKFLOW_LIMITS.maxDecisionChoices} entries (got ${ids.length})`,
            });
          }
          for (const id of ids) {
            if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) {
              ctx.addIssue({
                code: "custom",
                path: [id],
                message: `choice id "${id}" must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$`,
              });
            }
            if (id === WORKFLOW_DECISION_ABSTAIN_PORT) {
              ctx.addIssue({
                code: "custom",
                path: [id],
                message: `choice id "${id}" is reserved for the abstain port`,
              });
            }
            const description = choices[id];
            if (
              description.length === 0 ||
              description.length > WORKFLOW_LIMITS.maxDecisionChoiceLength
            ) {
              ctx.addIssue({
                code: "custom",
                path: [id],
                message: `choice description must be 1..${WORKFLOW_LIMITS.maxDecisionChoiceLength} characters`,
              });
            }
          }
        }),
        /** 低置信度阈值；省略时用运行器的默认值 0.6 */
        minConfidence: z.number().min(0).max(1).optional(),
      })
      .strict(),
  })
  .strict();

const endNodeSchema = z
  .object({
    id: stepIdSchema,
    type: z.literal("end"),
  })
  .strict();

export const workflowFlowNodeSchema = z.discriminatedUnion("type", [
  actionNodeSchema,
  switchNodeSchema,
  joinNodeSchema,
  agentNodeSchema,
  decisionNodeSchema,
  endNodeSchema,
]);

export const workflowFlowEdgeSchema = z
  .object({
    from: z.string().regex(STEP_ID_PATTERN, {
      message: 'edge "from" must be a step id or "trigger"',
    }),
    to: stepIdSchema,
    sourcePort: portSchema.optional(),
  })
  .strict();

export const workflowFlowSchema = z
  .object({
    steps: z.array(workflowFlowNodeSchema).min(1).max(WORKFLOW_LIMITS.maxFlowSteps),
    edges: z.array(workflowFlowEdgeSchema).max(WORKFLOW_LIMITS.maxFlowEdges),
  })
  .strict();

export type WorkflowFlow = z.infer<typeof workflowFlowSchema>;
export type WorkflowFlowNode = z.infer<typeof workflowFlowNodeSchema>;
export type WorkflowFlowEdge = z.infer<typeof workflowFlowEdgeSchema>;
export type WorkflowActionNode = z.infer<typeof actionNodeSchema>;
export type WorkflowSwitchNode = z.infer<typeof switchNodeSchema>;
export type WorkflowJoinNode = z.infer<typeof joinNodeSchema>;
export type WorkflowAgentNode = z.infer<typeof agentNodeSchema>;
export type WorkflowDecisionNode = z.infer<typeof decisionNodeSchema>;
export type WorkflowEndNode = z.infer<typeof endNodeSchema>;

export const workflowRuleSchema = z
  .object({
    id: z.string().regex(RULE_ID_PATTERN, {
      message: "id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
    }),
    name: z.string().min(1).max(WORKFLOW_LIMITS.maxRuleNameLength),
    description: z.string().max(WORKFLOW_LIMITS.maxDescriptionLength).default(""),
    enabled: z.boolean().default(true),
    /** 规则级产品作用域：省略 = 所有产品 */
    productId: z.string().regex(PRODUCT_ID_PATTERN).optional(),
    /** 规则级设备作用域：省略 = 该产品下所有设备 */
    deviceId: z.string().regex(DEVICE_ID_PATTERN).optional(),
    trigger: workflowTriggerSchema,
    conditions: z.array(workflowConditionSchema).max(WORKFLOW_LIMITS.maxConditions).default([]),
    actions: z.array(workflowActionSchema).min(1).max(WORKFLOW_LIMITS.maxActions).optional(),
    flow: workflowFlowSchema.optional(),
    /** 规则级 Agent 工具白名单（Agent 节点的兜底） */
    allowedTools: z
      .array(
        z.string().regex(TOOL_NAME_PATTERN, {
          message: "tool name must match ^[A-Za-z0-9_.:-]{1,64}$",
        }),
      )
      .max(WORKFLOW_LIMITS.maxAgentTools)
      .optional(),
    allowedSkills: z
      .array(
        z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, {
          message: "skill name must match ^[A-Za-z0-9_.:-]{1,64}$",
        }),
      )
      .max(WORKFLOW_LIMITS.maxAgentSkills)
      .optional(),
    /**
     * 防自激第 1 道防线（指南 8.8）：默认忽略 source=workflow 的事件。
     * 同一个规则自己产生的事件永远忽略，不受此开关影响。
     */
    ignoreWorkflowEvents: z.boolean().default(true),
    /** 防自激第 2 道防线：同一规则 + 同一设备的最小触发间隔（毫秒）。 */
    minTriggerIntervalMs: z
      .number()
      .int()
      .min(WORKFLOW_LIMITS.minTriggerIntervalMs)
      .max(WORKFLOW_LIMITS.maxTriggerIntervalMs)
      .optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    const hasActions = rule.actions !== undefined;
    const hasFlow = rule.flow !== undefined;
    if (hasActions && hasFlow) {
      ctx.addIssue({
        code: "custom",
        path: ["actions"],
        message: 'exactly one of "actions" and "flow" is allowed; both were provided',
      });
    }
    if (!hasActions && !hasFlow) {
      ctx.addIssue({
        code: "custom",
        path: ["actions"],
        message: 'one of "actions" or "flow" is required',
      });
    }
  });

export type WorkflowRuleDraft = z.infer<typeof workflowRuleSchema>;

export interface StoredWorkflowRule {
  trigger: unknown;
  graph: Record<string, unknown>;
  scope: Record<string, unknown>;
}

/** 领域规则 → 三列 JSON（trigger / graph / scope）。 */
export function ruleDraftToStored(draft: WorkflowRuleDraft): StoredWorkflowRule {
  const graph: Record<string, unknown> = { conditions: draft.conditions };
  if (draft.actions !== undefined) graph.actions = draft.actions;
  if (draft.flow !== undefined) graph.flow = draft.flow;
  if (draft.allowedTools !== undefined) graph.allowedTools = draft.allowedTools;
  if (draft.allowedSkills !== undefined) graph.allowedSkills = draft.allowedSkills;
  graph.ignoreWorkflowEvents = draft.ignoreWorkflowEvents;
  if (draft.minTriggerIntervalMs !== undefined) {
    graph.minTriggerIntervalMs = draft.minTriggerIntervalMs;
  }
  const scope: Record<string, unknown> = {};
  if (draft.productId !== undefined) scope.productId = draft.productId;
  if (draft.deviceId !== undefined) scope.deviceId = draft.deviceId;
  return { trigger: draft.trigger, graph, scope };
}

/**
 * 三列 JSON → 未校验的规则对象。
 * 不在这里 parse：历史数据可能已经坏了，调用方（validateStoredWorkflow）要拿到完整 issue 清单。
 */
export function storedRecordToRuleDraft(record: WorkflowRuleRecord): Record<string, unknown> {
  const graph = isRecord(record.graph) ? record.graph : {};
  const scope = isRecord(record.scope) ? record.scope : {};
  const draft: Record<string, unknown> = {
    id: record.id,
    name: record.name,
    description: record.description,
    enabled: record.enabled,
    trigger: record.trigger,
  };
  if (typeof scope.productId === "string") draft.productId = scope.productId;
  if (typeof scope.deviceId === "string") draft.deviceId = scope.deviceId;
  for (const key of [
    "conditions",
    "actions",
    "flow",
    "allowedTools",
    "allowedSkills",
    "ignoreWorkflowEvents",
    "minTriggerIntervalMs",
  ] as const) {
    if (graph[key] !== undefined) draft[key] = graph[key];
  }
  return draft;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
