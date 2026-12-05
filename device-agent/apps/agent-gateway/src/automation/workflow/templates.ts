/**
 * 模板渲染（指南 8.4）。
 *
 * 契约：`{{payload.temperature}}`、`{{deviceId}}`、`{{eventType}}`。
 * 两条纪律：
 *   1. **缺失字段回退空串**，绝不渲染出 `undefined`（否则消息变成“当前温度 undefined℃”）。
 *   2. 根字段白名单化：模板只能读事件快照里的 15 个公开字段，避免变成信息泄露通道。
 */
import { readPath } from "./conditions";
import { WORKFLOW_TEMPLATE_ROOTS } from "./schema";

const TEMPLATE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const TEMPLATE_PATH_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const DANGEROUS_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

export interface TemplateIssue {
  path: string;
  code: "TEMPLATE_PATH_INVALID" | "TEMPLATE_ROOT_NOT_ALLOWED";
  message: string;
}

/** 模板路径是否允许：语法合法 + 根字段白名单 + 无危险段。 */
export function validateTemplatePath(path: string): TemplateIssue | null {
  if (!TEMPLATE_PATH_PATTERN.test(path)) {
    return {
      path,
      code: "TEMPLATE_PATH_INVALID",
      message: `template path "${path}" must be dot-separated segments`,
    };
  }
  const segments = path.split(".");
  if (segments.some((segment) => DANGEROUS_PATH_SEGMENTS.has(segment))) {
    return {
      path,
      code: "TEMPLATE_PATH_INVALID",
      message: `template path "${path}" contains a forbidden segment`,
    };
  }
  if (!(WORKFLOW_TEMPLATE_ROOTS as readonly string[]).includes(segments[0])) {
    return {
      path,
      code: "TEMPLATE_ROOT_NOT_ALLOWED",
      message: `template root "${segments[0]}" is not allowed; allowed roots: ${WORKFLOW_TEMPLATE_ROOTS.join(", ")}`,
    };
  }
  return null;
}

function stringifyTemplateValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** 渲染单个模板字符串；未知根字段 / 缺失字段都回退空串。 */
export function renderTemplate(template: string, scope: Record<string, unknown>): string {
  return template.replace(TEMPLATE_PATTERN, (_match, rawPath: string) => {
    const issue = validateTemplatePath(rawPath);
    if (issue) return "";
    return stringifyTemplateValue(readPath(scope, rawPath));
  });
}

/** 递归渲染对象/数组里的全部字符串（动作的 input/body/state/payload 用）。 */
export function renderDeep(value: unknown, scope: Record<string, unknown>): unknown {
  if (typeof value === "string") return renderTemplate(value, scope);
  if (Array.isArray(value)) return value.map((item) => renderDeep(item, scope));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_PATH_SEGMENTS.has(key)) continue;
      out[key] = renderDeep(item, scope);
    }
    return out;
  }
  return value;
}

/**
 * 收集一段结构里所有非法模板引用。
 * `path` 是 JSON 风格路径（如 `actions[0].message`），错误要能指到具体字段。
 */
export function collectTemplateIssues(value: unknown, path: string): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  walkTemplates(value, path, issues);
  return issues;
}

function walkTemplates(value: unknown, path: string, issues: TemplateIssue[]): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(TEMPLATE_PATTERN)) {
      const rawPath = match[1];
      const issue = validateTemplatePath(rawPath);
      if (issue) issues.push({ path, code: issue.code, message: issue.message });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walkTemplates(item, `${path}[${index}]`, issues);
    });
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_PATH_SEGMENTS.has(key)) continue;
      walkTemplates(item, `${path}.${key}`, issues);
    }
  }
}
