/**
 * HTTP 入参校验：路径参数、查询参数、JSON body。
 *
 * 两条安全纪律（指南 7.6「常见坑」第 5 条 / 7.7）：
 *   1. 路径参数 `decodeURIComponent` 之后必须再校验：含 `/`、`\`、`%`、`..`
 *      或控制字符一律 400。否则 `%2F` 能解出 `/` 构造越界路径。
 *   2. 未知字段一律拒绝（`assertKnownFields`），避免「拼错字段名静默不生效」。
 *
 * 所有校验失败都抛 `ApiError(400, code)`，由 withErrorHandling 统一出口。
 */

import type { DeviceSpec } from "@device-agent/shared/device-spec";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";

import { API_CODES, badRequest } from "./errors";

/** 路径参数里绝不能出现的字符：分隔符、编码符、空白。 */
const UNSAFE_PATH_CHARS = /[/\\%\s]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 这里就是要拒绝控制字符（路径参数 / 标签名），不是笔误
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_PATH_PARAM_LENGTH = 128;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 路径参数白名单校验。
 * 返回 false 表示「不能拿它去构造 DB 查询 / 文件路径 / MQTT 主题」。
 */
export function isSafePathParam(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PATH_PARAM_LENGTH) return false;
  if (UNSAFE_PATH_CHARS.test(value)) return false;
  if (CONTROL_CHARS.test(value)) return false;
  if (value.includes("..")) return false;
  return true;
}

/** 取路径参数并断言安全。router 已统一校验过一遍，这里是 handler 层的类型收窄。 */
export function readPathParam(params: Record<string, string>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || !isSafePathParam(value)) {
    throw badRequest(API_CODES.INVALID_PATH_PARAM, `invalid path parameter "${name}"`, {
      param: name,
      value: typeof value === "string" ? value : null,
    });
  }
  return value;
}

export interface ReadJsonOptions {
  /** 允许空 body（按 `{}` 处理）。用于 note 这类可选请求体 */
  optional?: boolean;
}

/**
 * 读 JSON body。空 body 且 `optional` 时返回 `{}`。
 * 不用 `req.json()` 是因为它对空 body 直接抛 SyntaxError，无法区分「空」和「坏 JSON」。
 */
export async function readJsonBody(
  req: Request,
  options: ReadJsonOptions = {},
): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.trim().length === 0) {
    if (options.optional) return {};
    throw badRequest(API_CODES.INVALID_JSON, "request body must be valid JSON");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest(API_CODES.INVALID_JSON, "request body must be valid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw badRequest(API_CODES.VALIDATION_FAILED, "request body must be a JSON object");
  }
  return parsed;
}

/** 未知字段拒绝。`allowed` 顺序会进 details，方便前端提示。 */
export function assertKnownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unsupported = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unsupported.length > 0) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      `unsupported field(s): ${unsupported.join(", ")}`,
      { unsupportedFields: unsupported, allowedFields: [...allowed] },
    );
  }
}

export interface StringFieldOptions {
  maxLength?: number;
  pattern?: RegExp;
  patternHint?: string;
  /** 去掉首尾空白再校验（默认 true） */
  trim?: boolean;
}

function describeFieldReason(field: string, reason: string): string {
  return `field "${field}" ${reason}`;
}

export function requireStringField(
  body: Record<string, unknown>,
  field: string,
  options: StringFieldOptions = {},
): string {
  const raw = body[field];
  if (typeof raw !== "string") {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, "is required and must be a string"),
      { field, reason: "must be a string" },
    );
  }
  const value = options.trim === false ? raw : raw.trim();
  if (value.length === 0) {
    throw badRequest(API_CODES.VALIDATION_FAILED, describeFieldReason(field, "must not be empty"), {
      field,
      reason: "must not be empty",
    });
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, `must be at most ${options.maxLength} characters`),
      { field, reason: `must be at most ${options.maxLength} characters` },
    );
  }
  if (options.pattern && !options.pattern.test(value)) {
    const hint = options.patternHint ?? "has an invalid format";
    throw badRequest(API_CODES.VALIDATION_FAILED, describeFieldReason(field, hint), {
      field,
      reason: hint,
    });
  }
  return value;
}

export function optionalStringField(
  body: Record<string, unknown>,
  field: string,
  options: StringFieldOptions = {},
): string | undefined {
  if (body[field] === undefined) return undefined;
  return requireStringField(body, field, options);
}

export function optionalObjectField(
  body: Record<string, unknown>,
  field: string,
): Record<string, unknown> | undefined {
  const raw = body[field];
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, "must be a JSON object"),
      { field, reason: "must be a JSON object" },
    );
  }
  return raw;
}

export function optionalIntField(
  body: Record<string, unknown>,
  field: string,
  options: { min: number; max: number },
): number | undefined {
  const raw = body[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < options.min || raw > options.max) {
    const reason = `must be an integer between ${options.min} and ${options.max}`;
    throw badRequest(API_CODES.VALIDATION_FAILED, describeFieldReason(field, reason), {
      field,
      reason,
    });
  }
  return raw;
}

export function optionalStringArrayField(
  body: Record<string, unknown>,
  field: string,
  options: { maxItems?: number; maxItemLength?: number } = {},
): string[] | undefined {
  const raw = body[field];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, "must be an array of strings"),
      { field, reason: "must be an array of strings" },
    );
  }
  const maxItems = options.maxItems ?? 100;
  if (raw.length > maxItems) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, `must contain at most ${maxItems} items`),
      { field, reason: `must contain at most ${maxItems} items` },
    );
  }
  const maxItemLength = options.maxItemLength ?? 64;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw badRequest(
        API_CODES.VALIDATION_FAILED,
        describeFieldReason(field, "must contain only strings"),
        { field, reason: "must contain only strings" },
      );
    }
    const value = item.trim();
    if (value.length === 0 || value.length > maxItemLength) {
      throw badRequest(
        API_CODES.VALIDATION_FAILED,
        describeFieldReason(field, `items must be 1..${maxItemLength} characters`),
        { field, reason: `items must be 1..${maxItemLength} characters` },
      );
    }
    if (CONTROL_CHARS.test(value)) {
      throw badRequest(
        API_CODES.VALIDATION_FAILED,
        describeFieldReason(field, "items must not contain control characters"),
        { field, reason: "items must not contain control characters" },
      );
    }
    out.push(value);
  }
  return out;
}

export function optionalEnumField<T extends string>(
  body: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const raw = body[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !allowed.includes(raw as T)) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, `must be one of: ${allowed.join(", ")}`),
      { field, allowed },
    );
  }
  return raw as T;
}

/** PATCH 至少要改一个字段，否则是客户端 bug，不该静默 200。 */
export function assertHasUpdates(
  fields: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (!allowed.some((field) => fields[field] !== undefined)) {
    throw badRequest(
      API_CODES.NO_FIELDS_TO_UPDATE,
      `request body must contain at least one of: ${allowed.join(", ")}`,
      { allowedFields: [...allowed] },
    );
  }
}

/**
 * `deviceSpec` 校验：直接复用第 2 章的契约（含 telemetry → properties 兼容）。
 * 校验失败把 zod 的字段路径原样回给前端——「哪个字段不合法」必须精确到路径。
 */
export function optionalDeviceSpecField(
  body: Record<string, unknown>,
  field = "deviceSpec",
): DeviceSpec | undefined {
  const raw = body[field];
  if (raw === undefined) return undefined;
  const result = validateDeviceSpec(raw);
  if (result.data === null || result.issues.length > 0) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      describeFieldReason(field, "is not a valid DeviceSpec"),
      { field, issues: result.issues },
    );
  }
  return result.data;
}

// ---------------------------------------------------------------- 查询参数

export interface LimitOptions {
  fallback: number;
  min?: number;
  max: number;
}

function readQueryNumber(url: URL, field: string, options: LimitOptions): number {
  const raw = url.searchParams.get(field);
  if (raw === null || raw.trim() === "") return options.fallback;
  const min = options.min ?? 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > options.max) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      `query parameter "${field}" must be an integer between ${min} and ${options.max}`,
      { field, value: raw, min, max: options.max },
    );
  }
  return value;
}

export function readLimitQuery(url: URL, options: LimitOptions): number {
  return readQueryNumber(url, "limit", options);
}

export function readPositiveIntQuery(url: URL, field: string): number | undefined {
  const raw = url.searchParams.get(field);
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      `query parameter "${field}" must be a positive integer`,
      {
        field,
        value: raw,
      },
    );
  }
  return value;
}

/**
 * 非负整数查询参数（SSE 的 `since=0` 合法；与 `readPositiveIntQuery` 区分）。
 * 缺省或空串返回 undefined，交给调用方决定默认值。
 */
export function readNonNegativeIntQuery(url: URL, field: string): number | undefined {
  const raw = url.searchParams.get(field);
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      `query parameter "${field}" must be a non-negative integer`,
      { field, value: raw, min: 0 },
    );
  }
  return value;
}

export function readEnumQuery<T extends string>(
  url: URL,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const raw = url.searchParams.get(field);
  if (raw === null || raw.trim() === "") return undefined;
  const value = raw.trim();
  if (!allowed.includes(value as T)) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      `query parameter "${field}" must be one of: ${allowed.join(", ")}`,
      { field, value, allowed },
    );
  }
  return value as T;
}

export function readStringQuery(url: URL, field: string, maxLength = 128): string | undefined {
  const raw = url.searchParams.get(field);
  if (raw === null) return undefined;
  const value = raw.trim();
  if (value.length === 0) return undefined;
  if (value.length > maxLength) {
    throw badRequest(
      API_CODES.INVALID_QUERY_PARAM,
      `query parameter "${field}" must be at most ${maxLength} characters`,
      { field, maxLength },
    );
  }
  return value;
}

/** 标签名校验：可读字符 + 长度上限，禁控制字符。 */
export function isValidTagName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && !CONTROL_CHARS.test(trimmed);
}

// ---------------------------------------------------------------- 游标分页

export interface CursorPage<T> {
  items: T[];
  total: number;
  /** 本页满额且后面还有数据时给出：下一次请求把它当 `cursor` / `beforeId` 传回 */
  nextCursor: string | null;
}

/**
 * 内存游标分页（用于 `listDevices` 这类持久化层没有分页参数的列表）。
 *
 * `cursor` 语义是「上一页最后一项的 id」，比较用严格大于；
 * 不能换成 offset：设备被删除时 offset 会漏项/重项。
 */
export function paginateByCursor<T extends { id: string }>(
  items: T[],
  options: { limit: number; cursor?: string },
): CursorPage<T> {
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const { cursor } = options;
  const afterCursor = cursor === undefined ? sorted : sorted.filter((item) => item.id > cursor);
  const page = afterCursor.slice(0, options.limit);
  const nextCursor = afterCursor.length > page.length ? (page.at(-1)?.id ?? null) : null;
  // total 是「过滤后的全量」，不是「游标之后剩余量」：前端用它显示总数
  return { items: page, total: sorted.length, nextCursor };
}
