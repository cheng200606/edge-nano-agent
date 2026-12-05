/**
 * 工具审批闸门（指南 6.5.4）。
 *
 * 为什么不并进 `capability-policy.ts`：
 *   那个文件是既有实现（ToolError / ToolScope / guardTool），本模块来自另一条实现线，
 *   两者职责不同——capability-policy 管"这个工具有没有被允许",
 *   这里管"这个工具有副作用、用户确认了没有"。分开可以各自演进而互不覆盖。
 *
 * 三条纪律：
 *   1. 不需要审批 / 已预授权 → 直接放行
 *   2. **没有审批通道 → 拒绝**（默认拒绝，不是默认允许）
 *   3. 审批必须带超时，否则一个没人看的弹窗会把会话永久挂起
 */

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

    // 审批必须带超时：没人看的弹窗不能把会话永久挂起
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
