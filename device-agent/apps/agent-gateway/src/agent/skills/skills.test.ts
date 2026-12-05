/**
 * 技能系统验收测试（指南 9.6 / 9.7 / 9.9）。
 *
 * 覆盖验收清单：
 *   - SKILL.md 的 name/description/metadata 解析
 *   - name 与目录不一致、重名、缺字段 → 加载失败并指出文件路径
 *   - 系统提示词只含 name + description（断言全文不在里面）
 *   - use_skill 返回全文，未知技能报错并列出可用项
 *   - 相对资源路径可通过 `base: "skill:<name>"` 解析，`../../` 被拒
 *   - 产品白名单能禁用技能；requires.tools 不存在 → 警告并禁用
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { createSkillTool } from "../../tools/skill-tool";
import { configureLogging } from "../../utils/logger";
import { parseFrontmatter } from "./frontmatter";
import { loadSkills } from "./loader";
import { createRuntimeSkills, defaultSkillDirs, SkillRegistry } from "./registry";
import { SKILL_ERRORS, SkillError, type SkillErrorCode, SkillLoadError } from "./types";

configureLogging({ level: "error", console: false, file: false });

const REPO_SKILLS_DIR = join(import.meta.dir, "..", "..", "..", "..", "..", ".agents", "skills");

/** 真实仓库里装配的工具名（与 apps/agent-gateway/src/tools/* 的 name 一致） */
const REPO_TOOL_NAMES = [
  "list_product_devices",
  "inspect_device",
  "query_metric_page",
  "query_event_page",
  "aggregate_device_history",
  "update_device_state",
  "log_event",
  "query_service_logs",
  "use_command",
  "read_file",
  "write_file",
  "list_directory",
  "execute_command",
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上偶发占用
    }
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "da-skills-"));
  tempDirs.push(dir);
  return dir;
}

interface SkillFixtureOptions {
  frontmatter: string;
  body?: string;
}

function writeSkill(root: string, dirName: string, options: SkillFixtureOptions | string): void {
  const target = join(root, dirName);
  mkdirSync(target, { recursive: true });
  const frontmatter = typeof options === "string" ? options : options.frontmatter;
  const body = typeof options === "string" ? "## Body\n" : (options.body ?? "## Body\n");
  writeFileSync(join(target, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}`, "utf8");
}

function expectLoadCode(fn: () => unknown, code: SkillErrorCode): SkillLoadError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SkillLoadError);
    const loadError = error as SkillLoadError;
    expect(loadError.code).toBe(code);
    // 启动失败必须指出文件路径
    expect(loadError.message).toContain("SKILL.md");
    expect(loadError.filePath.endsWith("SKILL.md")).toBe(true);
    return loadError;
  }
  throw new Error(`expected SkillLoadError ${code}, nothing was thrown`);
}

function registryFor(root: string, options: { toolNames?: string[] } = {}): SkillRegistry {
  writeSkill(root, "demo-skill", {
    frontmatter: "name: demo-skill\ndescription: Demo skill for tests",
    body: "## Steps\n\n1. do the thing\n",
  });
  return SkillRegistry.load({
    dirs: [root],
    toolNames: options.toolNames ?? REPO_TOOL_NAMES,
  });
}

interface ExecutableTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<AgentToolResult<unknown>>;
}

async function execSkill(
  tool: AgentTool,
  params: Record<string, unknown>,
): Promise<AgentToolResult<unknown>> {
  return (tool as unknown as ExecutableTool).execute("call-1", params);
}

function detailsOf(result: AgentToolResult<unknown>): Record<string, unknown> {
  const details = result.details;
  return typeof details === "object" && details !== null
    ? (details as Record<string, unknown>)
    : {};
}

function contentTextOf(result: AgentToolResult<unknown>): string {
  return result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
}

// ---------------------------------------------------------------- front matter

describe("front matter 解析", () => {
  test("name / description / metadata 都解析出来，正文从 --- 之后开始", () => {
    const parsed = parseFrontmatter(
      [
        "---",
        "name: device-control",
        'description: "Inspect devices: status, history"',
        'metadata: {"requires.tools":["inspect_device"]}',
        "---",
        "",
        "## Tool Map",
        "- inspect_device",
      ].join("\n"),
    );
    expect(parsed.found).toBe(true);
    expect(parsed.error).toBeUndefined();
    expect(parsed.attributes.name).toBe("device-control");
    expect(parsed.attributes.description).toBe("Inspect devices: status, history");
    expect(JSON.parse(parsed.attributes.metadata)).toEqual({
      "requires.tools": ["inspect_device"],
    });
    expect(parsed.body).toContain("## Tool Map");
    expect(parsed.bodyStartLine).toBe(6);
  });

  test("没有 front matter / 没闭合 / 键重复都是显式错误", () => {
    expect(parseFrontmatter("# title\nbody").found).toBe(false);
    expect(parseFrontmatter("---\nname: x\n").error).toContain("not closed");
    const duplicate = parseFrontmatter("---\nname: a\nname: b\n---\n");
    expect(duplicate.error).toContain("more than once");
  });
});

// ---------------------------------------------------------------- 真实仓库技能

describe("仓库内置技能（.agents/skills）", () => {
  test("两个示例技能都能加载，且无警告", () => {
    const loaded = loadSkills([REPO_SKILLS_DIR], { toolNames: REPO_TOOL_NAMES });
    expect(loaded.skills.map((skill) => skill.name)).toEqual([
      "device-control",
      "device-dashboard",
    ]);
    expect(loaded.disabled).toEqual([]);
    // README.md 在技能根下是普通文件，不会被当成技能
    expect(loaded.warnings).toEqual([]);
    const dashboard = loaded.skills.find((skill) => skill.name === "device-dashboard");
    expect(dashboard?.requirements.tools).toEqual([
      "list_product_devices",
      "inspect_device",
      "write_file",
    ]);
    expect(dashboard?.requirements.skills).toEqual(["device-control"]);
    expect(dashboard?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(dashboard?.directory).toContain(join("device-dashboard"));
    expect(dashboard?.content).toContain("name: device-dashboard");
    expect(dashboard?.body).not.toContain("name: device-dashboard");
  });

  test("系统提示词只放 name + description，不含全文", () => {
    const registry = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    const section = registry.promptSection();
    expect(section).toContain("## Available Skills");
    expect(section).toContain("- **device-control**: Inspect, query history");
    expect(section).toContain("- **device-dashboard**: Generate a self-contained HTML dashboard");
    // 全文里的段落绝不能出现在提示词里
    expect(section).not.toContain("## Tool Map");
    expect(section).not.toContain("## Steps");
    expect(section).not.toContain("Use this skill when a request is about");
    expect(section.length).toBeLessThan(2_000);
  });

  test("默认技能目录来自 <仓库根>/.agents/skills；环境变量可覆盖", () => {
    const previous = process.env.DEVICE_AGENT_SKILLS_DIR;
    try {
      delete process.env.DEVICE_AGENT_SKILLS_DIR;
      expect(defaultSkillDirs()).toEqual([REPO_SKILLS_DIR]);
      process.env.DEVICE_AGENT_SKILLS_DIR = "/tmp/a;/tmp/b";
      expect(defaultSkillDirs()).toEqual(["/tmp/a", "/tmp/b"]);
    } finally {
      if (previous === undefined) delete process.env.DEVICE_AGENT_SKILLS_DIR;
      else process.env.DEVICE_AGENT_SKILLS_DIR = previous;
    }
  });

  test("createRuntimeSkills 一行接线：默认目录 + 工具集校验", () => {
    const registry = createRuntimeSkills({ toolNames: REPO_TOOL_NAMES });
    expect(registry.availableNames()).toEqual(["device-control", "device-dashboard"]);
    expect(registry.scannedDirs).toEqual([REPO_SKILLS_DIR]);
  });
});

// ---------------------------------------------------------------- use_skill

describe("use_skill 工具", () => {
  test("返回全文 + skill base 约定", async () => {
    const registry = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    const tool = createSkillTool({ skills: registry });
    expect(tool.name).toBe("use_skill");
    expect(tool.description).toContain("skill");

    const result = await execSkill(tool, { name: "device-dashboard" });
    const text = contentTextOf(result);
    expect(text).toContain('base "skill:device-dashboard"');
    expect(text).toContain("## Data rules");
    expect(text).toContain("Never fabricate a device");

    const details = detailsOf(result);
    expect(details.skill).toBe("device-dashboard");
    expect(details.skillBase).toBe("skill:device-dashboard");
    expect(Number(details.byteLength)).toBeGreaterThan(0);
  });

  test("未知技能报错并列出可用项", async () => {
    const registry = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    const tool = createSkillTool({ skills: registry });
    try {
      await execSkill(tool, { name: "nope" });
      throw new Error("expected use_skill to reject an unknown skill");
    } catch (error) {
      expect(error).toBeInstanceOf(SkillError);
      expect((error as SkillError).code).toBe(SKILL_ERRORS.SKILL_UNKNOWN);
      expect((error as Error).message).toContain('Unknown skill "nope"');
      expect((error as Error).message).toContain("device-control");
      expect((error as Error).message).toContain("device-dashboard");
    }
  });

  test("产品白名单：白名单外不可见、不可加载", async () => {
    // 加载期白名单：直接把技能裁掉（提示词与 use_skill 都看不到）
    const registry = SkillRegistry.load({
      dirs: [REPO_SKILLS_DIR],
      toolNames: REPO_TOOL_NAMES,
      allowedSkillNames: ["device-dashboard"],
    });
    expect(registry.availableNames()).toEqual(["device-dashboard"]);
    expect(registry.promptSection()).not.toContain("device-control");

    // 查询期白名单：技能仍加载，但按调用方传入的名单过滤
    const unfiltered = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    expect(unfiltered.availableNames(["device-dashboard"])).toEqual(["device-dashboard"]);
    expect(unfiltered.promptSection(["device-dashboard"])).not.toContain("device-control");
    expect(unfiltered.promptSection(["device-control"])).toContain("device-control");

    const tool = createSkillTool({ skills: registry, allowedSkillNames: ["device-dashboard"] });
    try {
      await execSkill(tool, { name: "device-control" });
      throw new Error("expected whitelisted-out skill to be rejected");
    } catch (error) {
      // 加载期已裁掉：对本次部署来说就是"不存在"
      expect((error as SkillError).code).toBe(SKILL_ERRORS.SKILL_UNKNOWN);
      expect((error as Error).message).toContain("Available: device-dashboard");
    }

    // 查询期白名单：技能确实加载了，但本次会话不允许 → 说清是"不可用"而不是"不存在"
    const perCallTool = createSkillTool({
      skills: unfiltered,
      allowedSkillNames: ["device-dashboard"],
    });
    try {
      await execSkill(perCallTool, { name: "device-control" });
      throw new Error("expected per-call whitelist to reject the skill");
    } catch (error) {
      expect((error as SkillError).code).toBe(SKILL_ERRORS.SKILL_NOT_WHITELISTED);
      expect((error as Error).message).toContain("Available: device-dashboard");
    }
  });

  test("空数组白名单 = 严格零技能（不是不限制）", () => {
    const registry = SkillRegistry.load({
      dirs: [REPO_SKILLS_DIR],
      toolNames: REPO_TOOL_NAMES,
      allowedSkillNames: [],
    });
    expect(registry.list()).toEqual([]);
    expect(registry.promptSection()).toBe("");
  });
});

// ---------------------------------------------------------------- 路径安全

describe("技能资源路径解析（base: skill:<name>）", () => {
  test("相对路径解析到技能目录内", () => {
    const registry = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    const resolved = registry.resolveResourcePath(
      "skill:device-dashboard",
      "references/dashboard-template.md",
    );
    expect(resolved).toContain(join("device-dashboard", "references", "dashboard-template.md"));
    expect(existsSync(resolved)).toBe(true);
  });

  test("../../ 逃出技能目录被拒；绝对路径、未知 base、坏 base 都被拒", () => {
    const registry = SkillRegistry.load({ dirs: [REPO_SKILLS_DIR], toolNames: REPO_TOOL_NAMES });
    expect(() =>
      registry.resolveResourcePath("skill:device-dashboard", "../../../etc/passwd"),
    ).toThrow(SkillError);
    try {
      registry.resolveResourcePath("skill:device-dashboard", "../../device-control/SKILL.md");
    } catch (error) {
      expect((error as SkillError).code).toBe(SKILL_ERRORS.SKILL_PATH_ESCAPE);
    }
    expect(() => registry.resolveResourcePath("skill:device-dashboard", "/etc/passwd")).toThrow();
    expect(() => registry.resolveResourcePath("workspace:x", "a.md")).toThrow();
    expect(() => registry.resolveResourcePath("skill:missing", "a.md")).toThrow();
    expect(() => registry.resolveResourcePath("skill:%E0%A4%A", "a.md")).toThrow();

    // 目录内的 .. 仍然合法（归一化后还在根内）
    expect(
      registry.resolveResourcePath("skill:device-dashboard", "references/../SKILL.md"),
    ).toContain(join("device-dashboard", "SKILL.md"));
  });
});

// ---------------------------------------------------------------- 加载校验

describe("加载校验：格式错 → 启动失败并指出文件路径", () => {
  test("缺 front matter / 缺 name / 缺 description / 名字不合法 / 与目录不一致", () => {
    const root = makeRoot();
    const noFront = join(root, "no-front");
    mkdirSync(noFront, { recursive: true });
    writeFileSync(join(noFront, "SKILL.md"), "# just markdown\n", "utf8");
    expectLoadCode(() => loadSkills([root]), SKILL_ERRORS.SKILL_FRONTMATTER_MISSING);

    const root2 = makeRoot();
    writeSkill(root2, "no-name", "description: only description");
    expectLoadCode(() => loadSkills([root2]), SKILL_ERRORS.SKILL_NAME_MISSING);

    const root3 = makeRoot();
    writeSkill(root3, "no-desc", "name: no-desc");
    expectLoadCode(() => loadSkills([root3]), SKILL_ERRORS.SKILL_DESCRIPTION_MISSING);

    const root4 = makeRoot();
    writeSkill(root4, "Bad_Name", "name: Bad_Name\ndescription: upper case");
    expectLoadCode(() => loadSkills([root4]), SKILL_ERRORS.SKILL_NAME_INVALID);

    const root5 = makeRoot();
    writeSkill(root5, "dir-name", "name: other-name\ndescription: mismatch");
    const mismatch = expectLoadCode(() => loadSkills([root5]), SKILL_ERRORS.SKILL_NAME_MISMATCH);
    expect(mismatch.message).toContain("does not match its directory");
  });

  test("metadata 必须是单行 JSON 对象（YAML 嵌套会报错）", () => {
    const root = makeRoot();
    writeSkill(root, "bad-metadata", {
      frontmatter: "name: bad-metadata\ndescription: bad metadata\nmetadata: {not json}",
    });
    expectLoadCode(() => loadSkills([root]), SKILL_ERRORS.SKILL_METADATA_INVALID);

    const root2 = makeRoot();
    writeSkill(root2, "bad-requirements", {
      frontmatter:
        'name: bad-requirements\ndescription: bad requirements\nmetadata: {"requires.tools":"inspect_device"}',
    });
    expectLoadCode(() => loadSkills([root2]), SKILL_ERRORS.SKILL_REQUIREMENT_INVALID);
  });

  test("重名技能（两个目录同 name）→ 报错而不是静默覆盖", () => {
    const rootA = makeRoot();
    const rootB = makeRoot();
    writeSkill(rootA, "dup", "name: dup\ndescription: first");
    writeSkill(rootB, "dup", "name: dup\ndescription: second");
    const error = expectLoadCode(
      () => loadSkills([rootA, rootB]),
      SKILL_ERRORS.SKILL_NAME_DUPLICATE,
    );
    expect(error.message).toContain("duplicate skill name");
  });

  test("SKILL.md 超过 64KB 被拒（全文会进上下文）", () => {
    const root = makeRoot();
    writeSkill(root, "huge", {
      frontmatter: "name: huge\ndescription: huge skill",
      body: "x".repeat(65 * 1024),
    });
    expectLoadCode(() => loadSkills([root]), SKILL_ERRORS.SKILL_CONTENT_TOO_LONG);
  });

  test("没有 SKILL.md 的子目录只警告不致命", () => {
    const root = makeRoot();
    mkdirSync(join(root, "not-a-skill"), { recursive: true });
    const loaded = loadSkills([root], { toolNames: REPO_TOOL_NAMES });
    expect(loaded.skills).toEqual([]);
    expect(loaded.warnings.map((warning) => warning.code)).toContain("SKILL_DIRECTORY_SKIPPED");
  });
});

// ---------------------------------------------------------------- 运行能力裁剪

describe("运行能力裁剪（9.6.3）", () => {
  test("requires.tools 不存在 → 警告并禁用", () => {
    const root = makeRoot();
    writeSkill(root, "needs-vision", {
      frontmatter:
        'name: needs-vision\ndescription: needs a tool\nmetadata: {"requires.tools":["inspect_device","ghost_tool"]}',
    });
    const loaded = loadSkills([root], { toolNames: ["inspect_device"] });
    expect(loaded.skills).toEqual([]);
    expect(loaded.disabled).toHaveLength(1);
    expect(loaded.disabled[0].name).toBe("needs-vision");
    expect(loaded.disabled[0].reasonCode).toBe(SKILL_ERRORS.SKILL_TOOL_MISSING);
    expect(loaded.disabled[0].reason).toContain("ghost_tool");
    expect(
      loaded.warnings.some((warning) => warning.code === SKILL_ERRORS.SKILL_TOOL_MISSING),
    ).toBe(true);
  });

  test("工具集未知（未装配）时不误杀，但留一条警告", () => {
    const root = makeRoot();
    writeSkill(root, "needs-tool", {
      frontmatter:
        'name: needs-tool\ndescription: needs a tool\nmetadata: {"requires.tools":["ghost_tool"]}',
    });
    const loaded = loadSkills([root]);
    expect(loaded.skills.map((skill) => skill.name)).toEqual(["needs-tool"]);
    expect(loaded.warnings.map((warning) => warning.code)).toContain(
      SKILL_ERRORS.SKILL_TOOL_MISSING,
    );
  });

  test("requires.features / roles / config / skills 缺失都会被禁用", () => {
    const root = makeRoot();
    writeSkill(root, "needs-feature", {
      frontmatter:
        'name: needs-feature\ndescription: needs vision\nmetadata: {"requires.features":["vision"]}',
    });
    writeSkill(root, "needs-role", {
      frontmatter:
        'name: needs-role\ndescription: needs admin\nmetadata: {"requires.roles":["admin"]}',
    });
    writeSkill(root, "needs-config", {
      frontmatter:
        'name: needs-config\ndescription: needs config\nmetadata: {"requires.config":{"mode":"strict"}}',
    });
    writeSkill(root, "needs-skill", {
      frontmatter:
        'name: needs-skill\ndescription: needs another skill\nmetadata: {"requires.skills":["absent-skill"]}',
    });

    const loaded = loadSkills([root], { toolNames: REPO_TOOL_NAMES });
    expect(loaded.skills).toEqual([]);
    const codes = loaded.disabled.map((skill) => skill.reasonCode).sort();
    expect(codes).toEqual([
      SKILL_ERRORS.SKILL_CONFIG_MISSING,
      SKILL_ERRORS.SKILL_DEPENDENCY_MISSING,
      SKILL_ERRORS.SKILL_FEATURE_MISSING,
      SKILL_ERRORS.SKILL_ROLE_MISSING,
    ]);

    // 打开能力后：vision/role/config 满足，只剩不存在依赖的那个技能被禁用
    const enabled = loadSkills([root], {
      toolNames: REPO_TOOL_NAMES,
      features: ["vision"],
      roles: ["admin"],
      config: { mode: "strict" },
    });
    expect(enabled.disabled.map((skill) => skill.name)).toEqual(["needs-skill"]);
    expect(enabled.skills.map((skill) => skill.name).sort()).toEqual([
      "needs-config",
      "needs-feature",
      "needs-role",
    ]);
  });

  test("依赖技能被禁用 → 依赖它的技能也禁用（传递裁剪）", () => {
    const root = makeRoot();
    writeSkill(root, "base-skill", {
      frontmatter:
        'name: base-skill\ndescription: base\nmetadata: {"requires.tools":["ghost_tool"]}',
    });
    writeSkill(root, "dep-skill", {
      frontmatter:
        'name: dep-skill\ndescription: depends on base\nmetadata: {"requires.skills":["base-skill"]}',
    });
    const loaded = loadSkills([root], { toolNames: [] });
    expect(loaded.skills).toEqual([]);
    expect(loaded.disabled.map((skill) => skill.name).sort()).toEqual(["base-skill", "dep-skill"]);
  });

  test("白名单未知名字只警告，不影响其它技能", () => {
    const registry = registryFor(makeRoot());
    const withUnknown = new SkillRegistry(
      loadSkills([registry.scannedDirs[0]], {
        toolNames: REPO_TOOL_NAMES,
        allowedSkillNames: ["demo-skill", "ghost-skill"],
      }),
    );
    expect(withUnknown.availableNames()).toEqual(["demo-skill"]);
    expect(
      withUnknown.warnings.some((warning) => warning.code === "SKILL_WHITELIST_UNKNOWN_NAME"),
    ).toBe(true);
  });
});
