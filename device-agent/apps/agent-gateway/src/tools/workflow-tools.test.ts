/**
 * 工作流 Agent 工具测试：schema 严格、作用域强制、错误带字段路径。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createWorkflowFixture,
  makeRule,
  type WorkflowFixture,
} from "../automation/workflow/test-support";
import { configureLogging, createLogger } from "../utils/logger";
import { createWorkflowTools, WORKFLOW_TOOL_NAMES } from "./workflow-tools";

let fx: WorkflowFixture;
let tools: AgentTool[];

beforeEach(() => {
  configureLogging({ level: "error", console: false, file: false });
  fx = createWorkflowFixture();
  tools = createWorkflowTools({
    service: fx.service,
    workflows: fx.workflows,
    logger: createLogger("TestTools"),
    scope: { productId: "p1" },
  });
});

afterEach(() => {
  fx.dispose();
});

function toolOf(name: string): AgentTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  return tool;
}

async function runTool(
  name: string,
  params: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text?: string }>; details: unknown }> {
  return toolOf(name).execute("call-1", params as never);
}

function detailsOf(result: { details: unknown }): Record<string, unknown> {
  return result.details as Record<string, unknown>;
}

describe("工具清单", () => {
  test("导出 4 个工具且 name/description 为英文，顶层 schema 关闭额外属性", () => {
    expect(tools.map((tool) => tool.name).sort()).toEqual([...WORKFLOW_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect((tool.parameters as { additionalProperties?: boolean }).additionalProperties).toBe(
        false,
      );
      expect(tool.description.length).toBeGreaterThan(20);
      // 粗判英文：不应含 CJK 字符
      expect(/[\u4e00-\u9fff]/.test(tool.description)).toBe(false);
    }
  });
});

describe("save_workflow", () => {
  test("保存合法规则，自动补当前产品作用域", async () => {
    const input = makeRule({
      id: "wf-tool-save",
      actions: [{ type: "log_event", eventType: "info", message: "hi" }],
    });
    const result = await runTool("save_workflow", { workflow: input });
    const details = detailsOf(result);
    expect(details.ok).toBe(true);
    const workflow = details.workflow as Record<string, unknown>;
    expect(workflow.id).toBe("wf-tool-save");
    expect(workflow.productId).toBe("p1");
    expect(workflow.enabled).toBe(true);
    expect(fx.workflows.getRule("wf-tool-save")?.id).toBe("wf-tool-save");
  });

  test("非法规则抛出带字段路径的错误", async () => {
    const input = {
      ...makeRule({ id: "wf-tool-bad" }),
      flow: { steps: [{ id: "e1", type: "end" }], edges: [{ from: "trigger", to: "e1" }] },
    };
    await expect(runTool("save_workflow", { workflow: input })).rejects.toThrow(
      /Workflow rule is invalid/,
    );
    await expect(runTool("save_workflow", { workflow: input })).rejects.toThrow(/actions/);
    expect(fx.workflows.getRule("wf-tool-bad")).toBeUndefined();
  });

  test("跨产品保存被作用域拒绝", async () => {
    const input = makeRule({ id: "wf-tool-scope", productId: "p2" });
    await expect(runTool("save_workflow", { workflow: input })).rejects.toThrow(
      /outside the current product scope/,
    );
  });

  test("缺字段的错误信息包含具体路径", async () => {
    await expect(
      runTool("save_workflow", {
        workflow: { id: "wf-empty", name: "x", trigger: { kind: "telemetry" } },
      }),
    ).rejects.toThrow(/actions/);
  });
});

describe("list_workflows / set_workflow_enabled / delete_workflow", () => {
  test("列表返回已保存规则，enabled 过滤生效", async () => {
    fx.workflows.upsertRule({
      id: "wf-list-tool",
      name: "List tool",
      enabled: true,
      trigger: { kind: "telemetry" },
      graph: { conditions: [], actions: [{ type: "log_event", eventType: "info", message: "x" }] },
      scope: { productId: "p1" },
    });
    const all = detailsOf(await runTool("list_workflows", {}));
    expect(all.count).toBe(1);
    expect((all.items as Array<Record<string, unknown>>)[0]?.id).toBe("wf-list-tool");

    const none = detailsOf(await runTool("list_workflows", { enabled: false }));
    expect(none.count).toBe(0);
  });

  test("启停规则并回读", async () => {
    fx.workflows.upsertRule({
      id: "wf-enable-tool",
      name: "Enable tool",
      enabled: true,
      trigger: { kind: "telemetry" },
      graph: { conditions: [], actions: [{ type: "log_event", eventType: "info", message: "x" }] },
      scope: {},
    });
    const result = await runTool("set_workflow_enabled", {
      workflowId: "wf-enable-tool",
      enabled: false,
    });
    expect(detailsOf(result).ok).toBe(true);
    expect(fx.workflows.getRule("wf-enable-tool")?.enabled).toBe(false);
  });

  test("操作不存在的规则给出可读错误", async () => {
    await expect(
      runTool("set_workflow_enabled", { workflowId: "ghost", enabled: true }),
    ).rejects.toThrow(/was not found/);
    await expect(runTool("delete_workflow", { workflowId: "ghost" })).rejects.toThrow(
      /was not found/,
    );
  });

  test("删除后列表为空", async () => {
    fx.workflows.upsertRule({
      id: "wf-delete-tool",
      name: "Delete tool",
      enabled: true,
      trigger: { kind: "telemetry" },
      graph: { conditions: [], actions: [{ type: "log_event", eventType: "info", message: "x" }] },
      scope: {},
    });
    const result = await runTool("delete_workflow", { workflowId: "wf-delete-tool" });
    expect(detailsOf(result).deleted).toBe(true);
    expect(fx.workflows.getRule("wf-delete-tool")).toBeUndefined();
  });
});
