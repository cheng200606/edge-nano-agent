/**
 * 技能加载与校验（指南 9.6.2）。**加载期错误 = 启动失败**，并指出文件路径。
 *
 * 五个校验一个都不能少（否则会出现「技能加载了但用不了」）：
 *   1. `name` 与目录名一致（不一致则 `use_skill` 按名字找不到）
 *   2. `name` 唯一（同名技能后加载的覆盖前一个 = 静默丢技能）
 *   3. `requires.*` 必须是字符串数组、元素合法、无重复
 *   4. `requires.tools` 的工具必须在**实际装配的工具集**里（否则警告并禁用）
 *   5. `metadata` 必须是合法 JSON 对象
 *
 * 运行能力裁剪（9.6.3）：产品白名单 > requires.features/roles/config > requires.skills。
 * 被裁掉的技能不进提示词、也不进 `use_skill` 的可查列表——**不让模型加载后用不了**。
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Logger } from "../../utils/logger";
import { parseFrontmatter, parseSkillMetadata } from "./frontmatter";
import {
  type DisabledSkill,
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_ERRORS,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  type Skill,
  SkillLoadError,
  type SkillRequirements,
  type SkillWarning,
} from "./types";

export interface SkillLoadOptions {
  /**
   * 本回合真实装配的工具名。**不传 = 无法校验 requires.tools**（会打一条警告，
   * 技能保持启用）；网关接线时应传入装配结果，才能做到"缺工具就禁用"。
   */
  toolNames?: readonly string[];
  /** 已开启的部署能力（如 vision）。不传 = 没有任何能力。 */
  features?: readonly string[];
  /** 当前角色。不传 = 无角色。 */
  roles?: readonly string[];
  /** 配置快照（`requires.config` 校验用） */
  config?: Record<string, unknown>;
  /** 产品级技能白名单；undefined = 不裁剪，数组（含空数组）= 严格白名单 */
  allowedSkillNames?: readonly string[];
  logger?: Logger;
  /** 目录不存在是否算错；默认 false（没有 .agents/skills 是正常状态） */
  requireDirectory?: boolean;
}

export interface LoadedSkills {
  /** 通过校验且当前可用的技能（按名字升序） */
  skills: Skill[];
  /** 格式合法但被运行能力裁掉的技能 */
  disabled: DisabledSkill[];
  warnings: SkillWarning[];
  /** 实际扫描过的目录（绝对路径） */
  dirs: string[];
}

const MAX_REQUIREMENT_ITEMS = 50;
const REQUIREMENT_KEYS = ["tools", "features", "roles", "skills"] as const;

interface RawSkill {
  name: string;
  description: string;
  content: string;
  body: string;
  filePath: string;
  directory: string;
  metadata: Record<string, unknown>;
  requirements: SkillRequirements;
  sha256: string;
  byteLength: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequirementArray(
  metadata: Record<string, unknown>,
  key: (typeof REQUIREMENT_KEYS)[number],
): { value?: string[]; error?: string } {
  const flatKey = `requires.${key}`;
  let raw: unknown;
  if (Object.hasOwn(metadata, flatKey)) {
    raw = metadata[flatKey];
  } else if (isRecord(metadata.requires) && Object.hasOwn(metadata.requires, key)) {
    raw = metadata.requires[key];
  } else {
    return {};
  }

  if (!Array.isArray(raw)) {
    return { error: `metadata "${flatKey}" must be an array of strings` };
  }
  if (raw.length > MAX_REQUIREMENT_ITEMS) {
    return { error: `metadata "${flatKey}" must contain at most ${MAX_REQUIREMENT_ITEMS} items` };
  }
  const seen = new Set<string>();
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { error: `metadata "${flatKey}" must contain only strings` };
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 128) {
      return { error: `metadata "${flatKey}" items must be 1..128 characters` };
    }
    if (seen.has(trimmed)) {
      return { error: `metadata "${flatKey}" contains a duplicate item: ${trimmed}` };
    }
    seen.add(trimmed);
    value.push(trimmed);
  }
  return { value };
}

function parseRequirements(metadata: Record<string, unknown>): {
  requirements: SkillRequirements;
  error?: string;
} {
  const requirements: SkillRequirements = {};
  for (const key of REQUIREMENT_KEYS) {
    const parsed = readRequirementArray(metadata, key);
    if (parsed.error) return { requirements, error: parsed.error };
    if (parsed.value) requirements[key] = parsed.value;
  }

  const rawConfig = Object.hasOwn(metadata, "requires.config")
    ? metadata["requires.config"]
    : isRecord(metadata.requires)
      ? metadata.requires.config
      : undefined;
  if (rawConfig !== undefined) {
    if (!isRecord(rawConfig)) {
      return { requirements, error: 'metadata "requires.config" must be a JSON object' };
    }
    requirements.config = rawConfig;
  }

  return { requirements };
}

function readSkillDirectory(directory: string, directoryName: string): RawSkill | undefined {
  const filePath = join(directory, "SKILL.md");
  if (!existsSync(filePath)) return undefined;

  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_DIRECTORY_UNREADABLE,
      `Failed to read SKILL.md: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    );
  }

  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > SKILL_CONTENT_MAX_BYTES) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_CONTENT_TOO_LONG,
      `SKILL.md is ${byteLength} bytes, exceeding the ${SKILL_CONTENT_MAX_BYTES} byte limit`,
      filePath,
    );
  }

  const frontmatter = parseFrontmatter(content);
  if (!frontmatter.found) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_FRONTMATTER_MISSING,
      frontmatter.error ?? "SKILL.md has no front matter block",
      filePath,
    );
  }
  if (frontmatter.error) {
    throw new SkillLoadError(SKILL_ERRORS.SKILL_FRONTMATTER_INVALID, frontmatter.error, filePath);
  }

  const name = (frontmatter.attributes.name ?? "").trim();
  const description = (frontmatter.attributes.description ?? "").trim();
  if (name.length === 0) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_NAME_MISSING,
      "front matter is missing `name`",
      filePath,
    );
  }
  if (description.length === 0) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_DESCRIPTION_MISSING,
      `skill "${name}" is missing \`description\` in front matter`,
      filePath,
    );
  }
  if (!SKILL_NAME_PATTERN.test(name) || name.length > SKILL_NAME_MAX_LENGTH) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_NAME_INVALID,
      `skill name "${name}" is invalid: expected ${SKILL_NAME_PATTERN} with at most ${SKILL_NAME_MAX_LENGTH} characters`,
      filePath,
    );
  }
  if (name !== directoryName) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_NAME_MISMATCH,
      `skill name "${name}" does not match its directory "${directoryName}"`,
      filePath,
    );
  }
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_DESCRIPTION_TOO_LONG,
      `skill "${name}" description is ${description.length} characters, exceeding ${SKILL_DESCRIPTION_MAX_LENGTH}; keep it to one or two sentences`,
      filePath,
    );
  }

  const parsedMetadata = parseSkillMetadata(frontmatter.attributes.metadata);
  if (parsedMetadata.error) {
    throw new SkillLoadError(SKILL_ERRORS.SKILL_METADATA_INVALID, parsedMetadata.error, filePath);
  }

  const parsedRequirements = parseRequirements(parsedMetadata.metadata);
  if (parsedRequirements.error) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_REQUIREMENT_INVALID,
      parsedRequirements.error,
      filePath,
    );
  }

  return {
    name,
    description,
    content,
    body: frontmatter.body,
    filePath,
    directory: resolve(directory),
    metadata: parsedMetadata.metadata,
    requirements: parsedRequirements.requirements,
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    byteLength,
  };
}

interface SkillDirEntry {
  name: string;
  isDirectory(): boolean;
}

function listSkillRoot(dir: string): SkillDirEntry[] {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.map((entry) => ({
      name: String(entry.name),
      isDirectory: () => entry.isDirectory(),
    }));
  } catch (error) {
    throw new SkillLoadError(
      SKILL_ERRORS.SKILL_DIRECTORY_UNREADABLE,
      `failed to read skill directory: ${error instanceof Error ? error.message : String(error)}`,
      dir,
    );
  }
}

function collectRawSkills(
  dirs: readonly string[],
  options: SkillLoadOptions,
): {
  raw: RawSkill[];
  dirs: string[];
  warnings: SkillWarning[];
} {
  const raw: RawSkill[] = [];
  const warnings: SkillWarning[] = [];
  const scanned: string[] = [];
  const byName = new Map<string, RawSkill>();

  for (const dir of dirs) {
    const absolute = resolve(dir);
    const exists = existsSync(absolute);
    if (options.requireDirectory && !exists) {
      throw new SkillLoadError(
        SKILL_ERRORS.SKILL_DIRECTORY_UNREADABLE,
        "skill directory does not exist",
        absolute,
      );
    }
    if (!exists) continue;
    const entries = listSkillRoot(absolute);
    scanned.push(absolute);

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryPath = join(absolute, entry.name);
      const skill = readSkillDirectory(entryPath, entry.name);
      if (!skill) {
        // 技能根下的非技能目录：跳过但留痕（README 约定这里只放技能）
        warnings.push({
          code: "SKILL_DIRECTORY_SKIPPED",
          message: `directory "${entry.name}" has no SKILL.md and was skipped`,
          filePath: entryPath,
        });
        continue;
      }
      const existing = byName.get(skill.name);
      if (existing) {
        throw new SkillLoadError(
          SKILL_ERRORS.SKILL_NAME_DUPLICATE,
          `duplicate skill name "${skill.name}"; already defined at ${existing.filePath}`,
          skill.filePath,
        );
      }
      byName.set(skill.name, skill);
      raw.push(skill);
    }
  }

  raw.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { raw, dirs: scanned, warnings };
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

interface Availability {
  available: boolean;
  code?: string;
  reason?: string;
}

function initialAvailability(skill: RawSkill, options: SkillLoadOptions): Availability {
  const { requirements } = skill;

  if (requirements.tools && requirements.tools.length > 0) {
    if (options.toolNames === undefined) {
      return {
        available: true,
        code: SKILL_ERRORS.SKILL_TOOL_MISSING,
        reason: "requires.tools was not verified because the runtime tool set is unknown",
      };
    }
    const available = new Set(options.toolNames);
    const missing = requirements.tools.filter((tool) => !available.has(tool));
    if (missing.length > 0) {
      return {
        available: false,
        code: SKILL_ERRORS.SKILL_TOOL_MISSING,
        reason: `required tool(s) not available: ${missing.join(", ")}`,
      };
    }
  }

  if (requirements.features && requirements.features.length > 0) {
    const enabled = new Set(options.features ?? []);
    const missing = requirements.features.filter((feature) => !enabled.has(feature));
    if (missing.length > 0) {
      return {
        available: false,
        code: SKILL_ERRORS.SKILL_FEATURE_MISSING,
        reason: `required feature(s) not enabled: ${missing.join(", ")}`,
      };
    }
  }

  if (requirements.roles && requirements.roles.length > 0) {
    const roles = new Set(options.roles ?? []);
    const missing = requirements.roles.filter((role) => !roles.has(role));
    if (missing.length > 0) {
      return {
        available: false,
        code: SKILL_ERRORS.SKILL_ROLE_MISSING,
        reason: `required role(s) not active: ${missing.join(", ")}`,
      };
    }
  }

  if (requirements.config) {
    const config = options.config ?? {};
    const missing = Object.entries(requirements.config)
      .filter(([key, value]) => !Object.hasOwn(config, key) || !deepEqual(config[key], value))
      .map(([key]) => key);
    if (missing.length > 0) {
      return {
        available: false,
        code: SKILL_ERRORS.SKILL_CONFIG_MISSING,
        reason: `required config key(s) missing or mismatched: ${missing.join(", ")}`,
      };
    }
  }

  return { available: true };
}

/**
 * 加载一组技能目录并做完整校验 + 运行能力裁剪。
 *
 * 抛 `SkillLoadError` 时**调用方必须让进程启动失败**（指南 9.6.2 验收），
 * 而不是 catch 掉继续跑：技能格式错 = 部署配置错。
 */
export function loadSkills(dirs: readonly string[], options: SkillLoadOptions = {}): LoadedSkills {
  if (dirs.length === 0) {
    return { skills: [], disabled: [], warnings: [], dirs: [] };
  }
  const collected = collectRawSkills(dirs, options);
  const warnings: SkillWarning[] = [...collected.warnings];
  const log = options.logger;

  const availability = new Map<string, Availability>();
  for (const skill of collected.raw) {
    const state = initialAvailability(skill, options);
    availability.set(skill.name, state);
    if (state.code === SKILL_ERRORS.SKILL_TOOL_MISSING && state.available) {
      warnings.push({
        code: state.code,
        message: `skill "${skill.name}": ${state.reason}; left enabled because the tool set is unknown at load time`,
        filePath: skill.filePath,
        skillName: skill.name,
      });
    }
  }

  // 产品白名单**最后**应用：它只决定"对模型暴露哪些技能"，
  // 不参与 requires.skills 的传递裁剪（否则"只允许 dashboard、不允许其依赖"会连
  // dashboard 一起消失，而管理员的本意是"只暴露 dashboard"）。
  // requires.skills 的传递裁剪：依赖被禁用 → 自己也禁用（最多迭代到稳定）
  const allNames = new Set(collected.raw.map((skill) => skill.name));
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const skill of collected.raw) {
      const state = availability.get(skill.name);
      const deps = skill.requirements.skills;
      if (!state?.available || !deps || deps.length === 0) continue;
      const missing = deps.filter((dependency) => !allNames.has(dependency));
      if (missing.length > 0) {
        availability.set(skill.name, {
          available: false,
          code: SKILL_ERRORS.SKILL_DEPENDENCY_MISSING,
          reason: `required skill(s) not found: ${missing.join(", ")}`,
        });
        changed = true;
        continue;
      }
      const disabledDep = deps.find((dependency) => !availability.get(dependency)?.available);
      if (disabledDep) {
        availability.set(skill.name, {
          available: false,
          code: SKILL_ERRORS.SKILL_DEPENDENCY_MISSING,
          reason: `required skill "${disabledDep}" is not available`,
        });
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 产品白名单：数组（含空数组）= 严格白名单
  const whitelist = options.allowedSkillNames;
  if (whitelist !== undefined) {
    const allowed = new Set(whitelist);
    for (const skill of collected.raw) {
      if (allowed.has(skill.name)) continue;
      const current = availability.get(skill.name);
      // 已被更具体的原因禁用时保留原原因，避免"看起来只是没进白名单"
      if (current && !current.available) continue;
      availability.set(skill.name, {
        available: false,
        code: SKILL_ERRORS.SKILL_NOT_WHITELISTED,
        reason: "not included in the product skill whitelist",
      });
    }
    const known = new Set(collected.raw.map((skill) => skill.name));
    for (const name of allowed) {
      if (!known.has(name)) {
        warnings.push({
          code: "SKILL_WHITELIST_UNKNOWN_NAME",
          message: `skill whitelist references unknown skill "${name}"`,
          skillName: name,
        });
      }
    }
  }

  const skills: Skill[] = [];
  const disabled: DisabledSkill[] = [];
  for (const skill of collected.raw) {
    const state = availability.get(skill.name) ?? { available: true };
    if (state.available) {
      skills.push(skill);
      continue;
    }
    disabled.push({
      name: skill.name,
      reasonCode: state.code ?? SKILL_ERRORS.SKILL_NOT_WHITELISTED,
      reason: state.reason ?? "disabled",
      filePath: skill.filePath,
    });
    warnings.push({
      code: state.code ?? SKILL_ERRORS.SKILL_NOT_WHITELISTED,
      message: `skill "${skill.name}" is disabled: ${state.reason}`,
      filePath: skill.filePath,
      skillName: skill.name,
    });
  }

  for (const warning of warnings) {
    log?.warn("skill warning", {
      code: warning.code,
      message: warning.message,
      file: warning.filePath,
      skill: warning.skillName,
    });
  }

  return { skills, disabled, warnings, dirs: collected.dirs };
}
