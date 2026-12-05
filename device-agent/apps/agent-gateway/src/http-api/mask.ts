/**
 * 配置脱敏：`GET /api/config` 绝不能把 API Key / 密码原文发给前端。
 *
 * 三个必须做对的点：
 *   1. **递归**打到任意深度：密钥可能藏在 `models.agent.apiKey`、`mqtt.password`，
 *      也可能藏在 `iotPlatform.config` 这种自由 record 里。
 *   2. **空值保持空**：`""` 说明「没配」，打码成 `***` 会让用户以为已经配过了。
 *   3. **不修改入参**：配置对象是网关运行期的唯一事实，脱敏必须返回新树。
 *
 * 同时返回 `redactedPaths`，让前端知道「哪些字段是被打码的」而不是「真的叫 ***」。
 */
export const MASKED_VALUE = "***";

/** 小写后匹配的敏感字段名集合（覆盖 apiKey / api_key / clientSecret 等写法）。 */
const SECRET_KEY_PATTERN =
  /^(api[-_]?key|apikey|password|passwd|secret|client[-_]?secret|secret[-_]?key|token|access[-_]?token|refresh[-_]?token|authorization|auth[-_]?token|private[-_]?key|access[-_]?key)$/i;

export interface MaskResult {
  value: unknown;
  /** 被打码字段的路径（点号分隔，数组用 `[i]`），按遍历顺序 */
  redactedPaths: string[];
}

export function maskSecrets(input: unknown): MaskResult {
  const redactedPaths: string[] = [];
  const value = walk(input, "", redactedPaths);
  return { value, redactedPaths };
}

function walk(value: unknown, path: string, redactedPaths: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => walk(item, `${path}[${index}]`, redactedPaths));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      if (SECRET_KEY_PATTERN.test(key)) {
        out[key] = maskSecretValue(entry, childPath, redactedPaths);
        continue;
      }
      out[key] = walk(entry, childPath, redactedPaths);
    }
    return out;
  }
  return value;
}

function maskSecretValue(entry: unknown, path: string, redactedPaths: string[]): unknown {
  // null / undefined / 空串都表示「没配」，原样返回，避免误导用户
  if (entry === null || entry === undefined) return entry;
  if (typeof entry === "string" && entry.length === 0) return "";
  redactedPaths.push(path);
  return MASKED_VALUE;
}
