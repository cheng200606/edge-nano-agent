/**
 * A2A 协作契约（最小实现，兼容 A2A 的 Agent Card + JSON-RPC 形状）。
 *
 * 我们只实现课程演示需要的子集：
 *   - `GET /.well-known/agent-card.json`：能力卡片
 *   - `POST /a2a`：JSON-RPC 2.0，支持 `message/send` 与 `tasks/get`
 *
 * 不实现 streaming / push notification；卡片里显式声明 `streaming: false`。
 */

export interface A2AAgentView {
  id: string;
  name: string;
  url: string;
  description: string;
  enabled: boolean;
  /** 是否配置了出站 token；token 本身永不回显 */
  hasToken: boolean;
  lastStatus: number | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface A2AAgentInput {
  id?: string;
  name: string;
  url: string;
  description?: string;
  /** 省略 = 更新时保持原 token；空字符串 = 清除 */
  token?: string;
  enabled?: boolean;
}

export interface A2ATaskView {
  id: string;
  direction: "inbound" | "outbound";
  agentId: string;
  contextId: string;
  state: "submitted" | "working" | "completed" | "failed";
  requestText: string;
  responseText: string;
  errorCode?: string;
  errorText?: string;
  createdAt: number;
  updatedAt: number;
}

export interface A2AAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: Array<{
    id: string;
    name: string;
    description: string;
    tags: string[];
  }>;
}

export interface A2AJsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: unknown;
}

export interface A2AJsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number;
  result: unknown;
}

export interface A2AJsonRpcFailure {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export const A2A_ERROR_CODES = {
  A2A_DISABLED: "A2A_DISABLED",
  A2A_UNAUTHORIZED: "A2A_UNAUTHORIZED",
  A2A_AGENT_INVALID: "A2A_AGENT_INVALID",
  A2A_AGENT_NOT_FOUND: "A2A_AGENT_NOT_FOUND",
  A2A_AGENT_DISABLED: "A2A_AGENT_DISABLED",
  A2A_SEND_FAILED: "A2A_SEND_FAILED",
  A2A_TASK_NOT_FOUND: "A2A_TASK_NOT_FOUND",
  A2A_MESSAGE_REQUIRED: "A2A_MESSAGE_REQUIRED",
  A2A_INBOUND_UNAVAILABLE: "A2A_INBOUND_UNAVAILABLE",
  A2A_METHOD_NOT_FOUND: "A2A_METHOD_NOT_FOUND",
  A2A_PARAMS_INVALID: "A2A_PARAMS_INVALID",
} as const;

export type A2AErrorCode = (typeof A2A_ERROR_CODES)[keyof typeof A2A_ERROR_CODES];

export class A2AError extends Error {
  readonly code: A2AErrorCode;
  readonly status: number;

  constructor(code: A2AErrorCode, message: string, status = 400) {
    super(message);
    this.name = "A2AError";
    this.code = code;
    this.status = status;
  }
}
