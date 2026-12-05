/**
 * SkillRegistry：技能的内存索引 + 提示词段 + `base: "skill:<name>"` 路径解析。
 *
 * 两条设计（指南 9.7）：
 *   1. **只放目录，不放全文**：系统提示词里只有 name + description，
 *      6 个技能全文约 20KB，全塞进去每轮都要付费，模型注意力也会散。
 *   2. **懒加载要带 base**：`use_skill` 返回全文时同时给 `skill:<name>`，
 *      模型读 `references/xxx.md` 时必须带上它，否则会按工作区根目录去找。
 *
 * 路径安全（9.9）：`base` 只能是本进程加载过的技能名；解析结果必须落在该技能目录内，
 * `../../` 一律 `SKILL_PATH_ESCAPE`。这是"技能读任意文件"的唯一闸门。
 */
import { isAbsolute, resolve, sep } from "node:path";

import { resolveRuntimeBaseDir, resolveSkillsDir } from "@device-agent/shared/runtime-paths";

import type { Logger } from "../../utils/logger";
import { type LoadedSkills, loadSkills, type SkillLoadOptions } from "./loader";
import { SKILL_ERRORS, type Skill, SkillError, type SkillSummary } from "./types";

export const SKILL_BASE_PREFIX = "skill:";

/** 环境变量覆盖技能目录（多目录用路径分隔符 `;` 或 `,` 分隔），便于测试与部署。 */
export const SKILLS_DIR_ENV = "DEVICE_AGENT_SKILLS_DIR";

/** 默认技能目录：`<仓库根>/.agents/skills`（编译产物则取可执行文件旁）。 */
export function defaultSkillDirs(sourceDir: string = import.meta.dirname): string[] {
  const fromEnv = process.env[SKILLS_DIR_ENV]?.trim();
  if (fromEnv) {
    const parts = fromEnv
      .split(/[;,]/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 0) return parts;
  }
  return [resolveSkillsDir(resolveRuntimeBaseDir(sourceDir))];
}

export function skillBaseFor(name: string): string {
  return `${SKILL_BASE_PREFIX}${encodeURIComponent(name)}`;
}

/** `use_skill` 只需要这两个能力；收窄成接口后工具单测可以注入假目录。 */
export interface SkillCatalog {
  list(allowedSkillNames?: readonly string[]): SkillSummary[];
  get(name: string): Skill | undefined;
}

export interface SkillRegistryOptions extends SkillLoadOptions {
  /** 技能根目录列表（每个子目录是一个技能） */
  dirs: readonly string[];
}

function filterAllowed(
  skills: readonly Skill[],
  allowedSkillNames: readonly string[] | undefined,
): Skill[] {
  if (allowedSkillNames === undefined) return [...skills];
  const allowed = new Set(allowedSkillNames);
  return skills.filter((skill) => allowed.has(skill.name));
}

export class SkillRegistry implements SkillCatalog {
  private readonly byName = new Map<string, Skill>();
  private readonly loaded: LoadedSkills;

  constructor(loaded: LoadedSkills) {
    this.loaded = loaded;
    for (const skill of loaded.skills) this.byName.set(skill.name, skill);
  }

  /** 加载并校验；**任何格式错误都会抛出**，调用方应让进程启动失败。 */
  static load(options: SkillRegistryOptions): SkillRegistry {
    return new SkillRegistry(loadSkills(options.dirs, options));
  }

  get skills(): readonly Skill[] {
    return this.loaded.skills;
  }

  get disabled(): LoadedSkills["disabled"] {
    return this.loaded.disabled;
  }

  get warnings(): LoadedSkills["warnings"] {
    return this.loaded.warnings;
  }

  get scannedDirs(): readonly string[] {
    return this.loaded.dirs;
  }

  availableNames(allowedSkillNames?: readonly string[]): string[] {
    return filterAllowed(this.loaded.skills, allowedSkillNames).map((skill) => skill.name);
  }

  list(allowedSkillNames?: readonly string[]): SkillSummary[] {
    return filterAllowed(this.loaded.skills, allowedSkillNames).map((skill) => ({
      name: skill.name,
      description: skill.description,
    }));
  }

  get(name: string): Skill | undefined {
    return this.byName.get(name);
  }

  isAvailable(name: string, allowedSkillNames?: readonly string[]): boolean {
    if (!this.byName.has(name)) return false;
    if (allowedSkillNames === undefined) return true;
    return allowedSkillNames.includes(name);
  }

  /** `use_skill` 报错时列出可用项（产品白名单优先）。 */
  describeAvailable(allowedSkillNames?: readonly string[]): string {
    const names = this.availableNames(allowedSkillNames);
    return names.length > 0 ? names.join(", ") : "(none)";
  }

  /**
   * 系统提示词里的技能目录段（指南 9.7）。
   *
   * **只有 name + description，绝不含全文**——这条被测试断言，
   * 防止有人"顺手"把 SKILL.md 拼进来。
   */
  promptSection(allowedSkillNames?: readonly string[]): string {
    const summaries = this.list(allowedSkillNames);
    if (summaries.length === 0) return "";
    return [
      "## Available Skills",
      "",
      "When a user request matches an available skill, call `use_skill` before domain-specific tools to load its instructions. Use direct tools only for exact one-step operations that need skill guidance.",
      "",
      ...summaries.map((skill) => `- **${skill.name}**: ${skill.description}`),
    ].join("\n");
  }

  /**
   * 解析 `base: "skill:<name>"` + 相对路径。
   *
   * 三道闸门：base 形状 → 技能存在 → 解析结果在技能目录内。
   * 返回值是绝对路径，交给 `read_file` 之前不再做任何拼接。
   */
  resolveResourcePath(base: string, relativePath: string): string {
    const skill = this.requireSkillByBase(base);

    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_PATH_INVALID,
        "relative path must be a non-empty string",
      );
    }
    if (relativePath.includes("\u0000")) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_PATH_INVALID,
        "relative path must not contain NUL bytes",
      );
    }
    if (isAbsolute(relativePath)) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_PATH_INVALID,
        `path "${relativePath}" must be relative to the skill directory`,
      );
    }

    const root = resolve(skill.directory);
    const absolute = resolve(root, relativePath);
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (absolute !== root && !absolute.startsWith(rootPrefix)) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_PATH_ESCAPE,
        `path "${relativePath}" escapes the skill directory of "${skill.name}"`,
      );
    }
    return absolute;
  }

  private requireSkillByBase(base: string): Skill {
    if (typeof base !== "string" || !base.startsWith(SKILL_BASE_PREFIX)) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_BASE_INVALID,
        `base must look like "skill:<name>", got "${String(base)}"`,
      );
    }
    const encoded = base.slice(SKILL_BASE_PREFIX.length);
    let name: string;
    try {
      name = decodeURIComponent(encoded);
    } catch {
      throw new SkillError(SKILL_ERRORS.SKILL_BASE_INVALID, `base "${base}" has an invalid escape`);
    }
    const skill = this.byName.get(name);
    if (!skill) {
      throw new SkillError(
        SKILL_ERRORS.SKILL_BASE_UNKNOWN,
        `unknown skill base "${base}". Available: ${this.describeAvailable()}`,
      );
    }
    return skill;
  }
}

/** 便捷入口：加载 → 可用技能数量/禁用项写日志。 */
export function createSkillRegistry(
  options: SkillRegistryOptions & { logger?: Logger },
): SkillRegistry {
  const registry = SkillRegistry.load(options);
  options.logger?.info("skills loaded", {
    available: registry.skills.length,
    disabled: registry.disabled.length,
    dirs: registry.scannedDirs,
    names: registry.skills.map((skill) => skill.name),
  });
  return registry;
}

export interface RuntimeSkillsOptions extends Omit<SkillRegistryOptions, "dirs"> {
  /** 不传则用 defaultSkillDirs(sourceDir) */
  dirs?: readonly string[];
  sourceDir?: string;
  logger?: Logger;
}

/**
 * 网关接线用的一行入口：目录默认取 `<仓库根>/.agents/skills`（可用环境变量覆盖）。
 * **格式错会抛错**——启动流程不要 catch，直接让进程启动失败（指南 9.6.2 验收）。
 */
export function createRuntimeSkills(options: RuntimeSkillsOptions = {}): SkillRegistry {
  const { dirs, sourceDir, ...rest } = options;
  return createSkillRegistry({ ...rest, dirs: dirs ?? defaultSkillDirs(sourceDir) });
}
