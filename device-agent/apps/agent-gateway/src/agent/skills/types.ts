/**
 * 技能（Skill）的类型契约（指南 9.6）。
 *
 * 技能不是代码插件，而是一份**给模型看的操作手册**：
 * `.agents/skills/<name>/SKILL.md` + 可选资源文件。
 *
 * `SKILL.md` 首部是极简 YAML front matter：
 *
 * ```markdown
 * ---
 * name: device-control
 * description: Inspect, query history, and control devices ...
 * metadata: {"requires.tools":["inspect_device","use_command"],"requires.features":["vision"]}
 * ---
 * ```
 *
 * ⚠️ `metadata` **只支持单行 JSON 字符串**（不是 YAML 嵌套）。解析器只做
 * 「按行 split + 冒号」，写成 YAML 嵌套会被切成碎片然后报 SKILL_METADATA_INVALID。
 * 这是原工程的真实约束（指南 9.6.1），本实现沿用，不做两套混写。
 */

/** `requires.*` 的解析结果；全部可选，缺省表示无要求。 */
export interface SkillRequirements {
  /** 依赖的工具名；运行时工具集里不存在 → 警告并禁用（指南 9.6.3） */
  tools?: string[];
  /** 依赖的部署能力（如 vision）；未开启 → 禁用 */
  features?: string[];
  /** 依赖的角色；当前角色不在列表 → 禁用 */
  roles?: string[];
  /** 依赖的其它技能；不存在或已被禁用 → 禁用 */
  skills?: string[];
  /** 依赖的配置键值；不匹配 → 禁用 */
  config?: Record<string, unknown>;
}

/** 一个已加载且通过格式校验的技能。 */
export interface Skill {
  /** 与目录名一致，且全局唯一 */
  name: string;
  /** 一句话说明"什么时候用"；会进入系统提示词（全文不会） */
  description: string;
  /** SKILL.md 全文（`use_skill` 返回它） */
  content: string;
  /** SKILL.md 的绝对路径（错误信息与审计用） */
  filePath: string;
  /** 技能目录的绝对路径（`base: "skill:<name>"` 的解析根） */
  directory: string;
  requirements: SkillRequirements;
  /** front matter 里 metadata 的完整 JSON（requirements 是它的投影） */
  metadata: Record<string, unknown>;
  /** 正文（不含 front matter），用于摘录/审计 */
  body: string;
  /** 内容指纹：加载时算，便于发现"运行中被改" */
  sha256: string;
  /** 字节数：技能全文会进上下文，体积要可观测 */
  byteLength: number;
}

/** 系统提示词里只放这两个字段（指南 9.7：全文懒加载）。 */
export interface SkillSummary {
  name: string;
  description: string;
}

/** 被禁用（而不是加载失败）的技能：`use_skill` 里查不到，列表里也不出现。 */
export interface DisabledSkill {
  name: string;
  reasonCode: string;
  reason: string;
  filePath: string;
}

export interface SkillWarning {
  code: string;
  message: string;
  filePath?: string;
  skillName?: string;
}

export const SKILL_ERRORS = {
  SKILL_DIRECTORY_UNREADABLE: "SKILL_DIRECTORY_UNREADABLE",
  SKILL_FRONTMATTER_MISSING: "SKILL_FRONTMATTER_MISSING",
  SKILL_FRONTMATTER_INVALID: "SKILL_FRONTMATTER_INVALID",
  SKILL_NAME_MISSING: "SKILL_NAME_MISSING",
  SKILL_NAME_INVALID: "SKILL_NAME_INVALID",
  SKILL_NAME_MISMATCH: "SKILL_NAME_MISMATCH",
  SKILL_NAME_DUPLICATE: "SKILL_NAME_DUPLICATE",
  SKILL_DESCRIPTION_MISSING: "SKILL_DESCRIPTION_MISSING",
  SKILL_DESCRIPTION_TOO_LONG: "SKILL_DESCRIPTION_TOO_LONG",
  SKILL_METADATA_INVALID: "SKILL_METADATA_INVALID",
  SKILL_REQUIREMENT_INVALID: "SKILL_REQUIREMENT_INVALID",
  SKILL_CONTENT_TOO_LONG: "SKILL_CONTENT_TOO_LONG",
  SKILL_TOOL_MISSING: "SKILL_TOOL_MISSING",
  SKILL_FEATURE_MISSING: "SKILL_FEATURE_MISSING",
  SKILL_ROLE_MISSING: "SKILL_ROLE_MISSING",
  SKILL_DEPENDENCY_MISSING: "SKILL_DEPENDENCY_MISSING",
  SKILL_CONFIG_MISSING: "SKILL_CONFIG_MISSING",
  SKILL_NOT_WHITELISTED: "SKILL_NOT_WHITELISTED",
  SKILL_UNKNOWN: "SKILL_UNKNOWN",
  SKILL_BASE_INVALID: "SKILL_BASE_INVALID",
  SKILL_BASE_UNKNOWN: "SKILL_BASE_UNKNOWN",
  SKILL_PATH_INVALID: "SKILL_PATH_INVALID",
  SKILL_PATH_ESCAPE: "SKILL_PATH_ESCAPE",
} as const;

export type SkillErrorCode = (typeof SKILL_ERRORS)[keyof typeof SKILL_ERRORS];

/**
 * 加载期致命错误：**启动失败**并指出文件路径（指南 9.6.2 验收）。
 * 不是一个警告、不是"跳过这个技能"——技能是管理员放的，格式错就是配置错。
 */
export class SkillLoadError extends Error {
  readonly code: SkillErrorCode;
  readonly filePath: string;

  constructor(code: SkillErrorCode, message: string, filePath: string) {
    super(`${message} (file: ${filePath})`);
    this.name = "SkillLoadError";
    this.code = code;
    this.filePath = filePath;
  }
}

/** 运行期错误（`use_skill`、资源路径解析）：带 code，消息英文。 */
export class SkillError extends Error {
  readonly code: SkillErrorCode;

  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.name = "SkillError";
    this.code = code;
  }
}

export function isSkillError(value: unknown): value is SkillError {
  return value instanceof SkillError;
}

/** 技能名规范（指南 9.6.1）：小写字母/数字开头，允许 `. _ : -`。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/;

/** 技能目录名同时要能当 URL 段与文件目录名，长度也限制住。 */
export const SKILL_NAME_MAX_LENGTH = 64;

/** 描述只放 1-2 句：它会挤占系统提示词预算（指南「常见坑」第 2 条）。 */
export const SKILL_DESCRIPTION_MAX_LENGTH = 500;

/** SKILL.md 全文上限：`use_skill` 会整篇塞进上下文，超过 64KB 一定是写错了。 */
export const SKILL_CONTENT_MAX_BYTES = 64 * 1024;
