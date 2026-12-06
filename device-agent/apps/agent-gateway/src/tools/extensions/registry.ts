/**
 * 动态工具扩展的接口位。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/extensions/{registry,watcher}.ts
 *
 * 现状：注册表**已接入** `createAgentTools()`（静态组 → 动态工具 → 白名单 → 冲突校验），
 * 但还没有磁盘加载器——不扫描 `.device_agent/tools/extensions/*.js`，
 * 因此默认注册表为空，线上工具数量仍由静态组决定。补 loader 时只需向本注册表登记，
 * 不必再改装配器。
 *
 * 同名重复注册直接抛错（不静默覆盖）；装配阶段还会校验与内置/保留名冲突。
 *
 * 默认启用：`enabled !== false` 即启用（指南 6.3.1 的产品取舍），
 * 避免用户装了扩展却因为缺省关闭而以为不支持。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";

interface RegisteredTool {
  tool: AgentTool;
  enabled: boolean;
}

const registry = new Map<string, RegisteredTool>();

/** 注册一个动态工具；同名重复注册直接抛错，不静默覆盖。 */
export function registerDynamicTool(tool: AgentTool, enabled = true): void {
  if (registry.has(tool.name)) {
    throw new Error(`Dynamic tool "${tool.name}" is already registered.`);
  }
  registry.set(tool.name, { tool, enabled });
}

/** 启停单个动态工具；未注册时返回 false。 */
export function setDynamicToolEnabled(name: string, enabled: boolean): boolean {
  const entry = registry.get(name);
  if (!entry) return false;
  entry.enabled = enabled;
  return true;
}

/** 当前启用的动态工具（名称顺序按注册顺序，便于日志复现）。 */
export function getDynamicTools(): AgentTool[] {
  const out: AgentTool[] = [];
  for (const entry of registry.values()) {
    if (entry.enabled !== false) out.push(entry.tool);
  }
  return out;
}

/** 全部动态工具（含被禁用的），给控制台工具开关页用。 */
export function listDynamicTools(): Array<{ name: string; enabled: boolean }> {
  return [...registry.values()].map((entry) => ({
    name: entry.tool.name,
    enabled: entry.enabled,
  }));
}

/** 测试隔离用：清空注册表。 */
export function clearDynamicTools(): void {
  registry.clear();
}
