/**
 * 能力策略（capability-policy）：工具可见性的四道闸门里与「策略」有关的三道，
 * 以及工作区工具的审批判定。
 *
 * 对应真实源码：apps/agent-gateway/src/agent/capability-policy.ts
 *
 * 纪律：
 *   - 产品 metadata 里**没有** `agentCapabilities` 字段 = 全部允许（开发态方便）；
 *     一旦有 = 严格白名单（指南 6.5.1）。
 *   - 语音 / 定时快照不是"再写一套过滤逻辑"，而是把白名单**求交集**。
 *     否则「先按产品允许 20 个，再按语音允许 3 个」很容易写成并集，越权而不自知。
 *   - 动态工具与内置工具重名必须抛错，不能后者覆盖（指南 6.3.2）。
 *   - 审批是策略判定，不依赖弹窗实现：没有审批通道时默认拒绝，消息可读。
 */

export interface AgentCapabilityPolicy {
  /** undefined = 不限制；数组（含空数组）= 严格白名单 */
  toolNames?: string[];
  skillNames?: string[];
}

export interface ExecutionPolicySnapshot {
  toolNames: string[];
  skillNames?: string[];
}

export interface ApprovalRequest {
  sessionId: string;
  toolName: string;
  input: unknown;
}

export type ApprovalDecision = "allow" | "deny" | "timeout";
export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;

/** 有副作用、默认需要用户确认的工具（指南 6.5.4）。 */
const APPROVAL_REQUIRED_TOOLS = new Set(["write_file", "execute_command", "use_device_job"]);

/** 动态扩展不能占用的内置名（指南 6.6）。 */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "use_skill",
  "use_command",
  "inspect_device",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** 读产品 metadata 里的能力白名单；字段缺失或结构不合法都视为"不限制"。 */
export function readAgentCapabilityPolicy(metadata: unknown): AgentCapabilityPolicy {
  if (!isRecord(metadata)) return {};
  const capabilities = metadata.agentCapabilities;
  if (!isRecord(capabilities)) return {};
  return {
    toolNames: readStringArray(capabilities.toolNames),
    skillNames: readStringArray(capabilities.skillNames),
  };
}

/** 读 `metadata.voiceToolNames`；未声明表示语音场景不做额外裁剪。 */
export function readProductVoiceToolNames(metadata: unknown): string[] | undefined {
  if (!isRecord(metadata)) return undefined;
  return readStringArray(metadata.voiceToolNames);
}

/**
 * 叠加一层能力白名单：已有白名单取交集，没有则直接采用本层名单。
 * 返回新对象，不修改传入的 metadata（它来自数据库行，改它等于污染缓存）。
 */
export function restrictAgentCapabilities(
  metadata: unknown,
  toolNames: readonly string[],
  skillNames?: readonly string[],
): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(metadata) ? { ...metadata } : {};
  const current = readAgentCapabilityPolicy(metadata);

  const nextTools = current.toolNames
    ? current.toolNames.filter((name) => toolNames.includes(name))
    : [...new Set(toolNames)];

  const capabilities: Record<string, unknown> = isRecord(base.agentCapabilities)
    ? { ...base.agentCapabilities }
    : {};
  capabilities.toolNames = nextTools;

  if (skillNames !== undefined) {
    const nextSkills = current.skillNames
      ? current.skillNames.filter((name) => skillNames.includes(name))
      : [...new Set(skillNames)];
    capabilities.skillNames = nextSkills;
  }

  base.agentCapabilities = capabilities;
  return base;
}

/** 语音场景裁剪：只有真的是语音回合且产品声明了 voiceToolNames 才生效。 */
export function applyVoiceToolPolicy(metadata: unknown, isVoiceTurn: boolean): unknown {
  if (!isVoiceTurn) return metadata;
  const voiceToolNames = readProductVoiceToolNames(metadata);
  if (voiceToolNames === undefined) return metadata;
  return restrictAgentCapabilities(metadata, voiceToolNames);
}

/**
 * 定时任务按创建时的策略快照裁剪（指南 6.5.3）。
 * 快照存在即严格生效：空数组代表"这个任务没有可用工具"，而不是"不限制"。
 */
export function applyScheduledTaskPolicy(
  metadata: unknown,
  snapshot: ExecutionPolicySnapshot | undefined,
): unknown {
  if (!snapshot) return metadata;
  return restrictAgentCapabilities(metadata, snapshot.toolNames, snapshot.skillNames);
}

/** 当前元数据是否允许某个工具（供 HTTP 层映射 403 使用）。 */
export function isToolAllowedByPolicy(metadata: unknown, toolName: string): boolean {
  const { toolNames } = readAgentCapabilityPolicy(metadata);
  return toolNames === undefined || toolNames.includes(toolName);
}

/** 越权调用时抛给上层的可读错误；HTTP 层应把它映射成 403。 */
export function assertToolAllowed(metadata: unknown, toolName: string): void {
  if (!isToolAllowedByPolicy(metadata, toolName)) {
    throw new Error(`Tool "${toolName}" is not allowed for this product.`);
  }
}

/** 按最终元数据过滤工具；白名单里的名字不存在时不会"补"回来。 */
export function filterToolsByRuntimeCapabilities<T extends { name: string }>(
  tools: readonly T[],
  metadata: unknown,
): T[] {
  const { toolNames } = readAgentCapabilityPolicy(metadata);
  if (toolNames === undefined) return [...tools];
  const allowed = new Set(toolNames);
  return tools.filter((tool) => allowed.has(tool.name));
}

/** 静态工具集里允许的技能名单（skill 工具/控制台用；工具装配本身不消费）。 */
export function readAllowedSkillNames(metadata: unknown): string[] | undefined {
  return readAgentCapabilityPolicy(metadata).skillNames;
}

export function needsApproval(toolName: string): boolean {
  return APPROVAL_REQUIRED_TOOLS.has(toolName);
}

export interface ApprovalCheckOptions {
  sessionId: string;
  /** 用户本回合已预授权的工具名（例如控制台勾选"本次会话允许写文件"） */
  preauthorizedTools?: readonly string[];
  /** 审批通道；未实现弹窗时可以不传，此时写操作默认拒绝 */
  requestApproval?: ApprovalHandler;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function abortError(): Error {
  return new Error("Operation aborted");
}

function withApprovalTimeout(
  handler: ApprovalHandler,
  request: ApprovalRequest,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ApprovalDecision> {
  return new Promise<ApprovalDecision>((resolve, reject) => {
    let settled = false;
    const finish = (decision: ApprovalDecision): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(decision);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = (): void => fail(abortError());

    // 审批必须带超时：没人看的弹窗不能把会话永久挂起（指南 6.5.4）
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    if (signal?.aborted) {
      fail(abortError());
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    void Promise.resolve()
      .then(() => handler(request))
      .then(finish, (error: unknown) =>
        fail(error instanceof Error ? error : new Error(String(error))),
      );
  });
}

/**
 * 副作用工具的统一审批闸门：
 *   - 不需要审批 / 已预授权 → 直接放行
 *   - 没有审批通道 → 拒绝（**默认拒绝**，不是默认允许）
 *   - 用户拒绝 / 审批超时 → 抛出可读错误
 */
export async function assertToolApproved(
  toolName: string,
  input: unknown,
  options: ApprovalCheckOptions,
): Promise<void> {
  if (!needsApproval(toolName)) return;
  if (options.preauthorizedTools?.includes(toolName)) return;

  if (!options.requestApproval) {
    throw new Error(
      `Tool "${toolName}" requires user approval, but no approval channel is available; nothing was changed.`,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const decision = await withApprovalTimeout(
    options.requestApproval,
    { sessionId: options.sessionId, toolName, input },
    timeoutMs,
    options.signal,
  );

  if (decision === "timeout") {
    throw new Error(
      `Tool "${toolName}" approval timed out after ${timeoutMs}ms; nothing was changed.`,
    );
  }
  if (decision !== "allow") {
    throw new Error(`Tool "${toolName}" was denied by the user; nothing was changed.`);
  }
}

/**
 * 动态工具与内置工具的重名校验：冲突必须抛错，不能静默覆盖。
 * 返回的 Set 也用于后续同名去重。
 */
export function assertNoDynamicToolNameConflicts(
  staticTools: readonly { name: string }[],
  dynamicTools: readonly { name: string }[],
): void {
  const seen = new Set(staticTools.map((tool) => tool.name));
  for (const tool of dynamicTools) {
    if (RESERVED_TOOL_NAMES.has(tool.name)) {
      throw new Error(`Dynamic tool "${tool.name}" uses a reserved tool name.`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`Dynamic tool "${tool.name}" conflicts with a built-in tool.`);
    }
    seen.add(tool.name);
  }
}

/** 静态组 + 动态组 + 场景裁剪合并后的最终唯一性校验。 */
export function assertUniqueToolNames(tools: readonly { name: string }[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name))
      throw new Error(`Duplicate tool name "${tool.name}" in the active tool set.`);
    seen.add(tool.name);
  }
}
