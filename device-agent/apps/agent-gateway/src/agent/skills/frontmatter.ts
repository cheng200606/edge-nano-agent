/**
 * 极简 front matter 解析（指南 9.6.1：只做「按行 split + 冒号」）。
 *
 * 为什么不用 `yaml` 库：技能格式是**我们自己定的**，`metadata` 规定为单行 JSON 字符串。
 * 引入完整 YAML 会让"YAML 嵌套也能写"变成事实契约，然后两种写法混在仓库里。
 *
 * 支持的写法（仅此而已）：
 *   - 首行 `---`，直到下一个 `---` 之间的键值行
 *   - 值可带单/双引号（会去掉）
 *   - 整行注释以 `#` 开头（跳过）
 *   - 同一键重复 → 报错（静默后者覆盖前者是"技能名莫名变成别的"的根源）
 */
export interface FrontmatterParseResult {
  /** 是否找到 front matter 块 */
  found: boolean;
  attributes: Record<string, string>;
  /** front matter 之后的正文 */
  body: string;
  /** 正文第一行在原文中的行号（1-based），报错定位用 */
  bodyStartLine: number;
  /** 解析失败原因（found=false 时也给出，便于区分"没写"与"写坏"） */
  error?: string;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function parseFrontmatter(content: string): FrontmatterParseResult {
  const normalized = (content ?? "").replace(/\r\n/g, "\n").replace(/^\ufeff/, "");
  const lines = normalized.split("\n");

  // 允许文件以空行开头，但 front matter 必须从第一个非空行开始
  let startLine = 0;
  while (startLine < lines.length && lines[startLine].trim().length === 0) startLine += 1;
  if (startLine >= lines.length || lines[startLine].trim() !== "---") {
    return {
      found: false,
      attributes: {},
      body: normalized,
      bodyStartLine: 1,
      error:
        "SKILL.md must start with a YAML front matter block delimited by --- on the first line",
    };
  }

  const attributes: Record<string, string> = {};
  let endLine = -1;
  for (let index = startLine + 1; index < lines.length; index += 1) {
    const raw = lines[index];
    if (raw.trim() === "---") {
      endLine = index;
      break;
    }
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) {
      return {
        found: true,
        attributes,
        body: "",
        bodyStartLine: index + 2,
        error: `front matter line ${index + 1} is not a "key: value" pair: ${line}`,
      };
    }
    const key = line.slice(0, separator).trim();
    const value = stripQuotes(line.slice(separator + 1));
    if (key.length === 0) {
      return {
        found: true,
        attributes,
        body: "",
        bodyStartLine: index + 2,
        error: `front matter line ${index + 1} has an empty key`,
      };
    }
    if (Object.hasOwn(attributes, key)) {
      return {
        found: true,
        attributes,
        body: "",
        bodyStartLine: index + 2,
        error: `front matter key "${key}" is declared more than once`,
      };
    }
    attributes[key] = value;
  }

  if (endLine < 0) {
    return {
      found: true,
      attributes,
      body: "",
      bodyStartLine: lines.length + 1,
      error: "front matter block is not closed with a --- line",
    };
  }

  return {
    found: true,
    attributes,
    body: lines.slice(endLine + 1).join("\n"),
    bodyStartLine: endLine + 2,
  };
}

/**
 * 解析 `metadata`：只接受**单行 JSON 对象字符串**。
 * 返回 `{ metadata, error }`，error 由调用方包装成带文件路径的启动错误。
 */
export function parseSkillMetadata(raw: string | undefined): {
  metadata: Record<string, unknown>;
  error?: string;
} {
  if (raw === undefined) return { metadata: {} };
  const text = raw.trim();
  if (text.length === 0) return { metadata: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      metadata: {},
      error: `metadata must be a single-line JSON object string, e.g. {"requires.tools":["inspect_device"]}; got: ${text.slice(0, 120)}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { metadata: {}, error: "metadata must be a JSON object" };
  }
  return { metadata: parsed as Record<string, unknown> };
}
