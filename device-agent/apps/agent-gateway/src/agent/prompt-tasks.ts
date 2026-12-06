/**
 * FR-27 提示词任务（prompt tasks）。
 *
 * 五个 kind 的共同点（指南 00-实验单元手册 LU-12）：
 *   - `tools = "none"`：任务只需要模型生成文本/JSON，不允许调工具；
 *   - 会话是临时的：不读历史、不落盘；
 *   - 云端模式下只接受 `tools: "none"`，其它值直接 400。
 *
 * 这里只放定义与拼装；校验在 `http-api/chat.ts`，执行在 `agent/turn.ts`。
 */
export const PROMPT_TASK_KINDS = [
  "device.modeling",
  "device.simulator.behavior",
  "device.icon.select",
  "device.event.payload.generate",
  "sdk.bundle.enhance",
] as const;

export type PromptTaskKind = (typeof PROMPT_TASK_KINDS)[number];

export interface PromptTaskDefinition {
  kind: PromptTaskKind;
  label: string;
  instruction: string;
}

const DEFINITIONS: Record<PromptTaskKind, PromptTaskDefinition> = {
  "device.modeling": {
    kind: "device.modeling",
    label: "设备建模",
    instruction:
      'You are generating a DeviceSpec for the device described below. Reply with a single JSON object only: {"name":string,"commands":object,"properties"?:object}. Do not call tools.',
  },
  "device.simulator.behavior": {
    kind: "device.simulator.behavior",
    label: "模拟器行为",
    instruction:
      "Describe how the simulator should behave for the device below: telemetry fields, value ranges, update interval and failure modes. Reply with a short structured description in plain text. Do not call tools.",
  },
  "device.icon.select": {
    kind: "device.icon.select",
    label: "图标选择",
    instruction:
      "Pick one icon keyword that best represents the device below (for example: plug, thermometer, fan, sensor, camera, robot). Reply with the keyword only. Do not call tools.",
  },
  "device.event.payload.generate": {
    kind: "device.event.payload.generate",
    label: "事件载荷生成",
    instruction:
      "Generate one realistic device event payload for the device below. Reply with a single JSON object only, including type, deviceId and detail. Do not call tools.",
  },
  "sdk.bundle.enhance": {
    kind: "sdk.bundle.enhance",
    label: "SDK 增强建议",
    instruction:
      "Review the SDK bundle request below and suggest concrete enhancements (API surface, examples, error handling). Reply in plain text. Do not call tools.",
  },
};

export function isPromptTaskKind(value: unknown): value is PromptTaskKind {
  return typeof value === "string" && (PROMPT_TASK_KINDS as readonly string[]).includes(value);
}

export function promptTaskDefinition(kind: PromptTaskKind): PromptTaskDefinition {
  return DEFINITIONS[kind];
}

/** 任务说明 + 用户附言；用户没写附言时只发任务说明。 */
export function buildPromptTaskMessage(kind: PromptTaskKind, userMessage?: string): string {
  const definition = promptTaskDefinition(kind);
  const extra = userMessage?.trim() ?? "";
  return extra.length === 0
    ? definition.instruction
    : `${definition.instruction}\n\nUser request:\n${extra}`;
}
