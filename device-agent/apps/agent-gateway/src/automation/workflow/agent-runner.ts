/**
 * 把 M4 的 `TurnService` 适配成工作流 Agent 步骤端口（指南 8.7.4）。
 *
 * 三道闸门都在这里：
 *   1. 限时：执行器用 AbortSignal 到点取消本回合（TurnService 内部会 abort agent）。
 *   2. 工具白名单：把 allowedTools 作为 executionPolicy 传入 TurnService 的能力裁剪层，
 *      模型在结构上看不到白名单外的工具。
 *   3. 禁用工具：allowedTools 在 schema + flow 执行器已经过滤过；这里再兜一次，
 *      即使调用方绕过校验也拿不到 write_file / execute_command。
 *
 * 生产接线：`createWorkflowRuntime(deps, { agentRunner: createTurnWorkflowAgentRunner(turn) })`。
 */
import type { TurnService } from "../../agent/turn";
import type { WorkflowAgentRunner } from "./flow";
import { WORKFLOW_DENIED_AGENT_TOOLS } from "./schema";

export interface TurnWorkflowAgentRunnerOptions {
  /** 会话 id 前缀；默认 "wf" */
  sessionPrefix?: string;
}

const DENIED = new Set<string>(WORKFLOW_DENIED_AGENT_TOOLS);

/** 会话 id 会落文件名，必须 ≤128 且只含安全字符。 */
function workflowSessionId(prefix: string, workflowId: string, runId: string): string {
  const raw = `${prefix}-${workflowId}-${runId}`.replace(/[^A-Za-z0-9_.:-]/g, "-");
  return raw.slice(0, 128);
}

export function createTurnWorkflowAgentRunner(
  turn: TurnService,
  options: TurnWorkflowAgentRunnerOptions = {},
): WorkflowAgentRunner {
  const prefix = options.sessionPrefix ?? "wf";
  return async (request, signal) => {
    const allowedTools = request.allowedTools.filter((name) => !DENIED.has(name));
    const sessionId = workflowSessionId(prefix, request.workflowId, request.runId);
    const result = await turn.runTurn(
      {
        sessionId,
        message: request.instruction,
        ...(request.event.productId ? { productId: request.event.productId } : {}),
        ...(request.event.deviceId ? { deviceId: request.event.deviceId } : {}),
        // 能力裁剪层：空数组 = 一个工具都不给，谨慎优先
        executionPolicy: {
          toolNames: allowedTools,
          ...(request.allowedSkills.length > 0 ? { skillNames: [...request.allowedSkills] } : {}),
        },
      },
      { signal },
    );

    return {
      ok: result.status === "completed",
      ...(result.text ? { summary: result.text } : {}),
      ...(result.errorCode ? { error: result.errorCode } : {}),
      details: {
        status: result.status,
        sessionId,
        allowedTools,
        ...(result.usage ? { usage: result.usage } : {}),
      },
    };
  };
}
