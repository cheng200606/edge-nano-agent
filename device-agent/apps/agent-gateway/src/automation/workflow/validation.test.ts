/**
 * 规则校验测试：指南 8.5.1 六条图校验逐条覆盖 + schema 层的触发器/动作/Agent 约束。
 * 断言的是「错误指到哪个字段」，不是笼统的 400。
 */
import { describe, expect, test } from "bun:test";

import type { WorkflowValidationIssue } from "./validation";
import { assertValidWorkflowRule, validateWorkflowRule } from "./validation";

const logAction = {
  type: "log_event",
  eventType: "info",
  message: "temperature {{payload.temperature}}",
};
const actionStep = (id: string) => ({ id, type: "action", action: logAction });
const endStep = (id: string) => ({ id, type: "end" });

function rule(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "wf-flow",
    name: "Flow workflow",
    enabled: true,
    trigger: { kind: "telemetry" },
    conditions: [],
    flow: {
      steps: [actionStep("a1"), endStep("e1")],
      edges: [
        { from: "trigger", to: "a1" },
        { from: "a1", to: "e1" },
      ],
    },
    ...overrides,
  };
}

function issuesOf(input: unknown): WorkflowValidationIssue[] {
  return validateWorkflowRule(input).issues;
}

function codesOf(input: unknown): string[] {
  return issuesOf(input).map((issue) => issue.code);
}

describe("模式二选一", () => {
  test("合法线性规则通过", () => {
    const result = validateWorkflowRule({
      id: "wf-linear",
      name: "Linear",
      trigger: { kind: "telemetry" },
      actions: [logAction],
    });
    expect(result.ok).toBe(true);
    expect(result.rule?.actions).toHaveLength(1);
    // 默认值也在这里落地
    expect(result.rule?.enabled).toBe(true);
    expect(result.rule?.conditions).toEqual([]);
    expect(result.rule?.ignoreWorkflowEvents).toBe(true);
  });

  test("actions 与 flow 同时存在 → 报错且指向 actions", () => {
    const issues = issuesOf(rule({ actions: [logAction] }));
    expect(issues[0]?.path).toBe("actions");
    expect(issues[0]?.message).toContain("exactly one");
  });

  test("两者都不给 → 报错", () => {
    const issues = issuesOf({
      id: "wf-empty",
      name: "Empty",
      trigger: { kind: "telemetry" },
    });
    expect(issues.some((issue) => issue.message.includes("one of"))).toBe(true);
  });
});

describe("触发器约束", () => {
  test("eventName / eventType 只对 device_event 生效", () => {
    const telemetry = issuesOf({
      id: "wf-t",
      name: "T",
      trigger: { kind: "telemetry", eventName: "report" },
      actions: [logAction],
    });
    expect(telemetry.some((issue) => issue.path === "trigger.eventName")).toBe(true);

    const online = issuesOf({
      id: "wf-o",
      name: "O",
      trigger: { kind: "device_online", eventType: "alert" },
      actions: [logAction],
    });
    expect(online.some((issue) => issue.path === "trigger.eventType")).toBe(true);
  });

  test("device_event 可以带 eventName / eventType", () => {
    const result = validateWorkflowRule({
      id: "wf-e",
      name: "E",
      trigger: { kind: "device_event", eventName: "overheat", eventType: "alert" },
      actions: [logAction],
    });
    expect(result.ok).toBe(true);
  });

  test("非法触发器类型被拒绝", () => {
    const codes = codesOf({
      id: "wf-bad",
      name: "Bad",
      trigger: { kind: "cron" },
      actions: [logAction],
    });
    expect(codes).toContain("SCHEMA_VALIDATION_FAILED");
  });
});

describe("六条图校验", () => {
  test("1) step id 不能是 trigger", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [{ id: "trigger", type: "end" }],
          edges: [{ from: "trigger", to: "trigger" }],
        },
      }),
    );
    expect(issues.some((issue) => issue.code === "RESERVED_STEP_ID")).toBe(true);
  });

  test("2) step id 全局唯一", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [actionStep("a1"), actionStep("a1"), endStep("e1")],
          edges: [
            { from: "trigger", to: "a1" },
            { from: "a1", to: "e1" },
          ],
        },
      }),
    );
    const duplicate = issues.find((issue) => issue.code === "DUPLICATE_STEP_ID");
    expect(duplicate?.path).toBe("flow.steps[1].id");
  });

  test("3) 至少一条从 trigger 出发的边", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [actionStep("a1"), endStep("e1")],
          edges: [{ from: "a1", to: "e1" }],
        },
      }),
    );
    expect(issues.some((issue) => issue.code === "NO_TRIGGER_EDGE")).toBe(true);
  });

  test("4) from / to 必须存在", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [actionStep("a1"), endStep("e1")],
          edges: [
            { from: "trigger", to: "ghost" },
            { from: "nobody", to: "a1" },
          ],
        },
      }),
    );
    expect(
      issues.some((issue) => issue.code === "UNKNOWN_EDGE_TARGET" && issue.nodeId === "ghost"),
    ).toBe(true);
    expect(
      issues.some((issue) => issue.code === "UNKNOWN_EDGE_SOURCE" && issue.nodeId === "nobody"),
    ).toBe(true);
  });

  test("5) switch 的 sourcePort 必须属于端口集合", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [
            {
              id: "s1",
              type: "switch",
              cases: [
                { port: "hot", conditions: [{ path: "payload.temperature", op: "gt", value: 30 }] },
              ],
              defaultPort: "cold",
            },
            actionStep("a1"),
            endStep("e1"),
          ],
          edges: [
            { from: "trigger", to: "s1" },
            { from: "s1", to: "a1", sourcePort: "lukewarm" },
            { from: "a1", to: "e1" },
          ],
        },
      }),
    );
    const invalid = issues.find((issue) => issue.code === "UNKNOWN_SOURCE_PORT");
    expect(invalid?.path).toBe("flow.edges[1].sourcePort");
    expect(invalid?.message).toContain("allowed: hot, cold");
  });

  test("5) switch 的边缺 sourcePort 也要报错", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [
            {
              id: "s1",
              type: "switch",
              cases: [
                { port: "hot", conditions: [{ path: "payload.temperature", op: "gt", value: 30 }] },
              ],
            },
            endStep("e1"),
          ],
          edges: [
            { from: "trigger", to: "s1" },
            { from: "s1", to: "e1" },
          ],
        },
      }),
    );
    expect(issues.some((issue) => issue.code === "MISSING_SOURCE_PORT")).toBe(true);
  });

  test("5) decision 的 abstain 端口合法，未知端口报错", () => {
    const decisionStep = {
      id: "dec",
      type: "decision",
      decision: {
        question: "Is it too hot?",
        choices: { cool_down: "cool the room", ignore: "do nothing" },
      },
    };
    const valid = issuesOf(
      rule({
        flow: {
          steps: [decisionStep, actionStep("a1"), endStep("e1"), endStep("e2")],
          edges: [
            { from: "trigger", to: "dec" },
            { from: "dec", to: "a1", sourcePort: "insufficient_evidence" },
            { from: "dec", to: "e2", sourcePort: "cool_down" },
            { from: "a1", to: "e1" },
          ],
        },
      }),
    );
    expect(valid.some((issue) => issue.code.includes("SOURCE_PORT"))).toBe(false);

    const invalid = issuesOf(
      rule({
        flow: {
          steps: [decisionStep, endStep("e1")],
          edges: [
            { from: "trigger", to: "dec" },
            { from: "dec", to: "e1", sourcePort: "unknown_choice" },
          ],
        },
      }),
    );
    expect(invalid.some((issue) => issue.code === "UNKNOWN_SOURCE_PORT")).toBe(true);
  });

  test("5) 普通节点不允许 sourcePort", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [actionStep("a1"), endStep("e1")],
          edges: [
            { from: "trigger", to: "a1" },
            { from: "a1", to: "e1", sourcePort: "next" },
          ],
        },
      }),
    );
    expect(issues.some((issue) => issue.code === "UNEXPECTED_SOURCE_PORT")).toBe(true);
  });

  test("6) 有环必须报错并给出环路径", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [actionStep("a1"), actionStep("a2"), endStep("e1")],
          edges: [
            { from: "trigger", to: "a1" },
            { from: "a1", to: "a2" },
            { from: "a2", to: "a1" },
            { from: "a2", to: "e1" },
          ],
        },
      }),
    );
    const cycle = issues.find((issue) => issue.code === "FLOW_CYCLE");
    expect(cycle?.message).toContain("a1");
    expect(cycle?.message).toContain("a2");
  });
});

describe("决策节点约束", () => {
  const decisionRule = (choices: Record<string, string>) =>
    rule({
      flow: {
        steps: [
          { id: "dec", type: "decision", decision: { question: "q", choices } },
          endStep("e1"),
        ],
        edges: [
          { from: "trigger", to: "dec" },
          { from: "dec", to: "e1", sourcePort: "insufficient_evidence" },
        ],
      },
    });

  test("选项少于 2 个被拒绝", () => {
    expect(codesOf(decisionRule({ only: "one" }))).toContain("SCHEMA_VALIDATION_FAILED");
  });

  test("保留 id insufficient_evidence 不能作为选项", () => {
    const issues = issuesOf(decisionRule({ insufficient_evidence: "x", ignore: "y" }));
    expect(issues.some((issue) => issue.message.includes("reserved"))).toBe(true);
  });

  test("选项 id 必须 ASCII", () => {
    const issues = issuesOf(decisionRule({ 冷却: "cool", ignore: "y" }));
    expect(issues.some((issue) => issue.message.includes("must match"))).toBe(true);
  });
});

describe("Agent 步骤与模板", () => {
  test("禁用工具出现在 Agent 白名单 → 报错（write_file / execute_command）", () => {
    const issues = issuesOf(
      rule({
        flow: {
          steps: [
            {
              id: "agent1",
              type: "agent",
              agent: {
                instruction: "do it",
                allowedTools: ["read_file", "write_file", "execute_command"],
              },
            },
            endStep("e1"),
          ],
          edges: [
            { from: "trigger", to: "agent1" },
            { from: "agent1", to: "e1" },
          ],
        },
      }),
    );
    const denied = issues.filter((issue) => issue.code === "AGENT_TOOL_DENIED");
    expect(denied).toHaveLength(2);
    expect(denied.map((issue) => issue.path)).toEqual([
      "flow.steps[0].agent.allowedTools[1]",
      "flow.steps[0].agent.allowedTools[2]",
    ]);
  });

  test("规则级 allowedTools 同样过滤禁用工具", () => {
    const issues = issuesOf({
      id: "wf-agent",
      name: "Agent",
      trigger: { kind: "telemetry" },
      allowedTools: ["execute_command"],
      actions: [logAction],
    });
    expect(issues.some((issue) => issue.code === "AGENT_TOOL_DENIED")).toBe(true);
  });

  test("模板非法根字段 → 指向具体动作字段", () => {
    const issues = issuesOf({
      id: "wf-template",
      name: "Template",
      trigger: { kind: "telemetry" },
      actions: [{ type: "log_event", eventType: "info", message: "secret={{internal.secret}}" }],
    });
    const issue = issues.find((item) => item.code === "TEMPLATE_ROOT_NOT_ALLOWED");
    expect(issue?.path).toBe("actions[0].message");
  });

  test("动作的 productId 越出规则作用域 → 报错", () => {
    const issues = issuesOf({
      id: "wf-scope",
      name: "Scope",
      productId: "p1",
      trigger: { kind: "telemetry" },
      actions: [{ type: "use_command", productId: "p2", deviceId: "d1", id: "set_mode" }],
    });
    expect(issues.some((issue) => issue.code === "PRODUCT_SCOPE_VIOLATION")).toBe(true);
  });
});

describe("assertValidWorkflowRule", () => {
  test("非法规则抛出带 issue 清单的 WorkflowValidationError", () => {
    expect(() => assertValidWorkflowRule({ id: "bad id!", name: "x" })).toThrow(
      /WORKFLOW_VALIDATION_FAILED/,
    );
    try {
      assertValidWorkflowRule({
        id: "wf-bad",
        name: "Bad",
        trigger: { kind: "telemetry" },
        actions: [],
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("WORKFLOW_VALIDATION_FAILED");
      expect((error as { issues?: unknown[] }).issues?.length).toBeGreaterThan(0);
    }
  });

  test("合法规则返回解析后的对象", () => {
    const parsed = assertValidWorkflowRule({
      id: "wf-ok",
      name: "OK",
      trigger: { kind: "device_online" },
      actions: [{ type: "log_event", eventType: "info", message: "online" }],
    });
    expect(parsed.id).toBe("wf-ok");
    expect(parsed.trigger.kind).toBe("device_online");
  });
});
