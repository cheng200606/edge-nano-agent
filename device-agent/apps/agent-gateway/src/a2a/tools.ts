/**
 * A2A 委派工具：把任务发给本地登记的协作 Agent，并把它的一句话回答带回模型上下文。
 *
 * 只在**存在启用中的协作 Agent** 时装配（缺依赖不造空壳）；
 * 工具描述里直接列出可用 id，模型不需要额外一次“列 Agent”的调用。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import { ToolError } from "../agent/capability-policy";
import type { A2AToolService } from "./service";
import { A2AError, type A2ATaskView } from "./types";

export const A2A_DELEGATE_TOOL = "a2a_delegate";

const DelegationParameters = Type.Object(
  {
    agentId: Type.String({
      minLength: 1,
      description: "Id of a registered collaboration agent.",
    }),
    message: Type.String({
      minLength: 1,
      maxLength: 8_000,
      description: "Task or question to send to the remote agent.",
    }),
  },
  { additionalProperties: false },
);

export interface A2ADelegateDetails {
  task: A2ATaskView;
  agentId: string;
}

export function createA2ADelegateTool(
  service: A2AToolService,
): AgentTool<typeof DelegationParameters, A2ADelegateDetails> {
  const enabled = service.listAgents().filter((agent) => agent.enabled);
  const known = enabled.map((agent) => `${agent.id} (${agent.name})`).join(", ");
  return {
    name: A2A_DELEGATE_TOOL,
    label: "Delegate to agent",
    description:
      "Delegate a task to a registered collaboration agent and return its answer. " +
      `Known agents: ${known}.`,
    parameters: DelegationParameters,
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) {
        throw new ToolError("TOOL_ABORTED", "Tool invocation was cancelled.", 409);
      }
      try {
        const task = await service.sendMessage(params.agentId, params.message);
        const text =
          task.responseText.trim() || `A2A task ${task.id} finished with state ${task.state}`;
        const details: A2ADelegateDetails = { task, agentId: params.agentId };
        return {
          content: [{ type: "text", text }],
          details,
        };
      } catch (error) {
        if (error instanceof A2AError) {
          throw new ToolError(error.code, error.message, error.status);
        }
        throw error;
      }
    },
  };
}
