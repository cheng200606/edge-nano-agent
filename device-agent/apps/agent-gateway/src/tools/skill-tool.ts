/**
 * `use_skill` 工具（指南 9.7）：加载技能全文，并给出 `base: "skill:<name>"` 约定。
 *
 * 三条硬要求：
 *   1. **返回全文**（模型需要步骤细节），但 `details` 里带 `skillBase`，
 *      否则模型读 `references/xxx.md` 时会按工作区根目录去找，永远找不到。
 *   2. **未知技能必须报错并列出可用项**：静默返回空字符串会让模型编造步骤。
 *   3. **产品白名单优先**：白名单外的技能对模型不可见，也不可加载（指南 9.6.3）。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import {
  SKILL_BASE_PREFIX,
  SKILL_ERRORS,
  type SkillCatalog,
  SkillError,
  skillBaseFor,
} from "../agent/skills/index";
import type { Logger } from "../utils/logger";
import { defineTool, jsonResult } from "./tool-provider";

export const USE_SKILL_TOOL = "use_skill";

export interface SkillToolOptions {
  skills: SkillCatalog;
  /** 产品/场景白名单；undefined = 不限制，数组（含空数组）= 严格白名单 */
  allowedSkillNames?: readonly string[];
  logger?: Logger;
}

export interface UseSkillDetails {
  skill: string;
  skillBase: string;
  description: string;
  byteLength: number;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

export function createSkillTool(options: SkillToolOptions): AgentTool {
  const { skills, allowedSkillNames } = options;

  return defineTool({
    name: USE_SKILL_TOOL,
    label: "Use skill",
    description:
      "Load the full instructions of one available skill (SKILL.md). Call it before domain-specific tools when a request matches a skill. The result includes a `base` of the form `skill:<name>` that must be passed to read_file for relative resource paths. Read-only, no side effects.",
    parameters: Type.Object(
      {
        name: Type.String({
          minLength: 1,
          maxLength: 64,
          description: "Exact skill name from the Available Skills list, e.g. device-control.",
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const name = params.name.trim();
      if (name.length === 0) {
        throw new Error("[SKILL_NAME_MISSING] skill name must not be empty");
      }

      const available = skills.list(allowedSkillNames);
      const allowed = available.some((summary) => summary.name === name);
      if (!allowed) {
        const availableNames = available.map((summary) => summary.name);
        const listed = availableNames.length > 0 ? availableNames.join(", ") : "(none)";
        const globallyKnown = skills.get(name) !== undefined;
        if (globallyKnown) {
          // 技能加载了但被白名单/能力裁掉：说清是"不可用"而不是"不存在"
          throw new SkillError(
            SKILL_ERRORS.SKILL_NOT_WHITELISTED,
            `Skill "${name}" is not available in this session (${SKILL_ERRORS.SKILL_NOT_WHITELISTED}). Available: ${listed}`,
          );
        }
        throw new SkillError(
          SKILL_ERRORS.SKILL_UNKNOWN,
          `Unknown skill "${name}" (${SKILL_ERRORS.SKILL_UNKNOWN}). Available: ${listed}`,
        );
      }

      const skill = skills.get(name);
      if (!skill) {
        throw new SkillError(
          SKILL_ERRORS.SKILL_UNKNOWN,
          `Unknown skill "${name}" (${SKILL_ERRORS.SKILL_UNKNOWN}). Available: ${available.map((summary) => summary.name).join(", ")}`,
        );
      }

      const skillBase = skillBaseFor(name);
      const baseHint = `Skill base: ${skillBase}. When this skill references a relative resource path (for example references/example.md), pass base "${SKILL_BASE_PREFIX}${encodeURIComponent(name)}" to read_file so it resolves inside the skill directory.`;

      options.logger?.info("skill loaded by model", { skill: name, bytes: skill.byteLength });

      const details: UseSkillDetails = {
        skill: name,
        skillBase,
        description: skill.description,
        byteLength: skill.byteLength,
      };
      const result = jsonResult(details);
      return {
        ...result,
        // content 才是模型可见部分：base 提示 + 技能全文
        content: [{ type: "text", text: `${baseHint}\n\n${skill.content}` }],
      };
    },
  });
}

/** 只要工具数组时的便捷入口（与其它工具组工厂保持一致）。 */
export function createSkillTools(options: SkillToolOptions): AgentTool[] {
  return [createSkillTool(options)];
}
