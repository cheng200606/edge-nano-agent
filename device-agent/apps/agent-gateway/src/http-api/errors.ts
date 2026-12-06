/**
 * HTTP API 的错误模型：一处定义 code、状态码映射与兜底。
 *
 * 三层来源：
 *   1. 路由层自己抛 `ApiError`（校验失败、404、403、409、501）
 *   2. `DeviceService` 抛 `DeviceServiceError`（持久化层的事实，带 code）
 *   3. 任何未预期异常 → 500 `INTERNAL_ERROR`，只回 "internal server error"，
 *      真实原因进日志。**绝不把堆栈或 SQL 错误透给前端**（指南 7.7）。
 *
 * 为什么错误一定要有 code：前端靠 `code` 做分支，靠 message 做提示。
 * 若只有 message，改一次文案就可能让前端逻辑失效。
 */
import {
  DEVICE_SERVICE_ERRORS,
  DeviceServiceError,
} from "@device-agent/persistence/device-service";

import type { Logger } from "../utils/logger";
import { errorResponse } from "./responses";

export const API_CODES = {
  // ---- 400 参数
  INVALID_REQUEST: "INVALID_REQUEST",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  INVALID_JSON: "INVALID_JSON",
  INVALID_PATH_PARAM: "INVALID_PATH_PARAM",
  INVALID_QUERY_PARAM: "INVALID_QUERY_PARAM",
  NO_FIELDS_TO_UPDATE: "NO_FIELDS_TO_UPDATE",
  // ---- 403 越权 / 状态不允许
  DEVICE_FORBIDDEN: "DEVICE_FORBIDDEN",
  PRODUCT_ARCHIVED: "PRODUCT_ARCHIVED",
  // ---- 404 不存在
  NOT_FOUND: "NOT_FOUND",
  PRODUCT_NOT_FOUND: "PRODUCT_NOT_FOUND",
  DEVICE_NOT_FOUND: "DEVICE_NOT_FOUND",
  COMMAND_NOT_FOUND: "COMMAND_NOT_FOUND",
  LOG_FILE_NOT_FOUND: "LOG_FILE_NOT_FOUND",
  // ---- 405 方法不对
  METHOD_NOT_ALLOWED: "METHOD_NOT_ALLOWED",
  // ---- 409 冲突
  PRODUCT_ALREADY_EXISTS: "PRODUCT_ALREADY_EXISTS",
  DEVICE_ALREADY_BOUND: "DEVICE_ALREADY_BOUND",
  // ---- 500 / 501 / 503
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NOT_IMPLEMENTED: "NOT_IMPLEMENTED",
  WORKFLOWS_NOT_IMPLEMENTED: "WORKFLOWS_NOT_IMPLEMENTED",
  TIMERS_NOT_IMPLEMENTED: "TIMERS_NOT_IMPLEMENTED",
  PRODUCT_VERSIONS_NOT_IMPLEMENTED: "PRODUCT_VERSIONS_NOT_IMPLEMENTED",
  CONFIG_UPDATE_UNSUPPORTED: "CONFIG_UPDATE_UNSUPPORTED",
  NOT_READY: "NOT_READY",
  SHUTTING_DOWN: "SHUTTING_DOWN",
} as const;

export type ApiCode = (typeof API_CODES)[keyof typeof API_CODES];

/** 带 HTTP 状态码的显式错误。路由层只需要抛它。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(code: string, message: string, details?: unknown): ApiError {
  return new ApiError(400, code, message, details);
}

export function notFound(code: string, message: string, details?: unknown): ApiError {
  return new ApiError(404, code, message, details);
}

export function conflict(code: string, message: string, details?: unknown): ApiError {
  return new ApiError(409, code, message, details);
}

/** 持久化层的 code → HTTP 状态码。没列出的按 400 处理（绝不当 500 吞掉）。 */
const DEVICE_SERVICE_STATUS: Record<string, number> = {
  [DEVICE_SERVICE_ERRORS.PRODUCT_NOT_FOUND]: 404,
  [DEVICE_SERVICE_ERRORS.DEVICE_NOT_FOUND]: 404,
  [DEVICE_SERVICE_ERRORS.COMMAND_NOT_FOUND]: 404,
  [DEVICE_SERVICE_ERRORS.DEVICE_ALREADY_BOUND]: 409,
  [DEVICE_SERVICE_ERRORS.INVALID_ARGUMENT]: 400,
};

/**
 * 把任意异常收敛成 HTTP 响应。
 * `logger.error` 只在 500 时打，避免用户输入错误把日志刷满。
 */
export function toErrorResponse(error: unknown, log: Logger): Response {
  if (error instanceof ApiError) {
    return errorResponse(error.status, error.code, error.message, error.details);
  }
  if (error instanceof DeviceServiceError) {
    const status = DEVICE_SERVICE_STATUS[error.code] ?? 400;
    return errorResponse(status, error.code, error.message);
  }
  log.error("unhandled api error", {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack?.split("\n")[1]?.trim() : undefined,
  });
  return errorResponse(500, API_CODES.INTERNAL_ERROR, "internal server error");
}

/** 路由处理器包装：所有 handler 必须过这一层，异常才有统一出口。 */
export function withErrorHandling(
  handler: (req: Request, params: Record<string, string>) => Promise<Response>,
  log: Logger,
): (req: Request, params: Record<string, string>) => Promise<Response> {
  return async (req, params) => {
    try {
      return await handler(req, params);
    } catch (error) {
      return toErrorResponse(error, log);
    }
  };
}

/**
 * 501 处理器工厂：表已存在但还没有 service 的功能一律走这里。
 * 显式 501 + 明确 code，绝不返回 `{ items: [] }` 这种「看起来能用」的假数据。
 */
export function notImplemented(code: string, message: string): () => Promise<Response> {
  return async () => errorResponse(501, code, message);
}
