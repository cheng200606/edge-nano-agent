/**
 * 技能系统导出（`agent/skills`）。
 *
 * 接线位置（不改 turn.ts / capabilities.ts 也能先跑，但要用起来必须接）：
 *   1. 启动时 `createSkillRegistry({ dirs: defaultSkillDirs(), toolNames, config, logger })`
 *      —— 抛错就让启动失败（指南 9.6.2 验收）。
 *   2. 系统提示词追加 `registry.promptSection(allowedSkillNames)`（只有目录，没有全文）。
 *   3. 工具装配里加入 `createSkillTool({ skills: registry, allowedSkillNames })`
 *      （见 `tools/skill-tool.ts`）。
 */
export {
  type FrontmatterParseResult,
  parseFrontmatter,
  parseSkillMetadata,
} from "./frontmatter";
export {
  type LoadedSkills,
  loadSkills,
  type SkillLoadOptions,
} from "./loader";
export {
  createRuntimeSkills,
  createSkillRegistry,
  defaultSkillDirs,
  type RuntimeSkillsOptions,
  SKILL_BASE_PREFIX,
  SKILLS_DIR_ENV,
  type SkillCatalog,
  SkillRegistry,
  type SkillRegistryOptions,
  skillBaseFor,
} from "./registry";
export {
  type DisabledSkill,
  isSkillError,
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_ERRORS,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  type Skill,
  SkillError,
  type SkillErrorCode,
  SkillLoadError,
  type SkillRequirements,
  type SkillSummary,
  type SkillWarning,
} from "./types";
