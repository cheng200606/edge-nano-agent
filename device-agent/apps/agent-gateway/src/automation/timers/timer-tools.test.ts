/**
 * 定时任务工具的测试（指南 9.5 四个工具）。
 *
 * 直接调 `tool.execute`，不经过模型：这样能精确断言 schema（additionalProperties=false）、
 * 快照内容与错误文案，而不是"让模型自己碰运气"。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

import { createTimerTools } from "../../tools/timer-tools";
import type { TimerFixture } from "./timer-test-support";
import { createTimerFixture } from "./timer-test-support";

let fx: TimerFixture;
let tools: AgentTool[];

const TOOL_NAMES = ["inspect_device", "read_file", "schedule_task", "use_command"];

function toolNamed(name: string): AgentTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  return tool;
}

interface ExecutableTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<AgentToolResult<unknown>>;
}

async function exec(
  name: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await (toolNamed(name) as unknown as ExecutableTool).execute("call-1", params);
  expect(result.content[0]?.type).toBe("text");
  const details = result.details;
  expect(typeof details).toBe("object");
  return details as Record<string, unknown>;
}

async function execExpectError(
  name: string,
  params: Record<string, unknown>,
  code: string,
): Promise<void> {
  try {
    await exec(name, params);
    throw new Error(`expected ${name} to fail with ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(code);
  }
}

beforeEach(() => {
  fx = createTimerFixture();
  tools = createTimerTools({
    manager: fx.manager,
    sessionId: "session-1",
    productId: "p1",
    deviceId: "d1",
    toolNames: () => TOOL_NAMES,
    skillNames: () => ["device-control"],
    principalId: "user-1",
  });
});

afterEach(() => {
  fx.dispose();
});

describe("工具契约", () => {
  test("四个工具名与 additionalProperties=false", () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      "schedule_task",
      "list_scheduled_tasks",
      "update_scheduled_task",
      "cancel_scheduled_task",
    ]);
    for (const tool of tools) {
      const schema = tool.parameters as unknown as Record<string, unknown>;
      expect(schema.type).toBe("object");
      expect(schema.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(20);
      // 工具描述必须是英文（服务端文案禁硬编码中文）
      expect(/[\u4e00-\u9fa5]/.test(tool.description)).toBe(false);
    }
  });
});

describe("schedule_task", () => {
  test("创建 cron 任务：返回 timerId + nextRunAt，并冻结工具/技能快照", async () => {
    const details = await exec("schedule_task", {
      instruction: "Report online devices",
      scheduleKind: "cron",
      scheduleExpr: "0 8 * * *",
      timezone: "Asia/Shanghai",
    });
    expect(String(details.timerId).startsWith("tmr-")).toBe(true);
    expect(details.nextRunAt).toBe("2026-12-06T00:00:00.000Z");
    expect(details.nextRunAtMs).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
    expect(details.status).toBe("active");

    const row = fx.manager.get(String(details.timerId));
    expect(row.originSessionId).toBe("session-1");
    expect(row.productId).toBe("p1");
    expect(row.deviceId).toBe("d1");
    // 快照排除"管理定时任务"自身，避免定时任务再创建定时任务
    expect(row.executionPolicy.toolNames).toEqual(["inspect_device", "read_file", "use_command"]);
    expect(row.executionPolicy.skillNames).toEqual(["device-control"]);
    expect(row.executionPolicy.principalId).toBe("user-1");
  });

  test("interval 被夹紧后返回改写过的表达式", async () => {
    const details = await exec("schedule_task", {
      instruction: "Poll",
      scheduleKind: "interval",
      scheduleExpr: "15s",
    });
    expect(details.scheduleExpr).toBe("60s");
  });

  test("非法表达式：工具返回带 code 的错误消息", async () => {
    await execExpectError(
      "schedule_task",
      { instruction: "bad", scheduleKind: "cron", scheduleExpr: "0 25 * * *" },
      "CRON_VALUE_OUT_OF_RANGE",
    );
    await execExpectError(
      "schedule_task",
      { instruction: "past", scheduleKind: "once", scheduleExpr: "2026-01-01 00:00" },
      "ONCE_IN_PAST",
    );
  });
});

describe("list / update / cancel", () => {
  test("完整闭环：创建 → 列表 → 改说明+暂停 → 取消", async () => {
    const created = await exec("schedule_task", {
      instruction: "lifecycle",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const timerId = String(created.timerId);

    const listed = await exec("list_scheduled_tasks", { status: "active", limit: 10 });
    expect(listed.count).toBe(1);
    expect(listed.total).toBe(1);
    const items = listed.items as Array<Record<string, unknown>>;
    expect(items[0].timerId).toBe(timerId);

    const updated = await exec("update_scheduled_task", {
      timerId,
      instruction: "renamed",
      status: "paused",
    });
    expect(updated.instruction).toBe("renamed");
    expect(updated.status).toBe("paused");

    const cancelled = await exec("cancel_scheduled_task", { timerId });
    expect(cancelled.deleted).toBe(true);
    expect(cancelled.status).toBe("deleted");

    // 取消后默认列表看不到，但历史仍在
    const after = await exec("list_scheduled_tasks", {});
    expect(after.count).toBe(0);
    const deletedList = await exec("list_scheduled_tasks", { status: "deleted" });
    expect(deletedList.count).toBe(1);
  });

  test("空更新、未知任务、非法状态都返回带 code 的错误", async () => {
    const created = await exec("schedule_task", {
      instruction: "guards",
      scheduleKind: "interval",
      scheduleExpr: "60s",
    });
    const timerId = String(created.timerId);

    await execExpectError("update_scheduled_task", { timerId }, "TIMER_NO_FIELDS_TO_UPDATE");
    await execExpectError(
      "update_scheduled_task",
      { timerId, status: "completed" },
      "TIMER_STATUS_TRANSITION_INVALID",
    );
    await execExpectError("cancel_scheduled_task", { timerId: "tmr-missing" }, "TIMER_NOT_FOUND");
  });
});
