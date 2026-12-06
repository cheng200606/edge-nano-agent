/**
 * 资源查找与视图投影：所有 REST 模块共用。
 *
 * 两件事：
 *   1. **查不到就抛带 code 的 ApiError**，不让 handler 各自拼错误体。
 *   2. **显式投影**（不直接 `...row`）：DB 列改名/加列不会无声改变 HTTP 契约，
 *      也让「哪些字段对外可见」变成可审查的代码。
 *
 * 403 vs 404 的判定（指南 7.7：403 = 设备未绑定）：
 *   设备在别的产品下存在 → 403 `DEVICE_FORBIDDEN`（确实存在，但你不能通过本产品操作它）
 *   设备全局都不存在   → 404 `DEVICE_NOT_FOUND`
 */
import type {
  DeviceCommandRow,
  DeviceEventRow,
  DeviceRow,
  DeviceService,
  ProductRow,
  ProductVersionRow,
} from "@device-agent/persistence/device-service";

import { API_CODES, ApiError, notFound } from "./errors";

export function requireProduct(service: DeviceService, productId: string): ProductRow {
  const product = service.getProduct(productId);
  if (!product) {
    throw notFound(API_CODES.PRODUCT_NOT_FOUND, `product not found: ${productId}`, { productId });
  }
  return product;
}

export function requireDevice(
  service: DeviceService,
  productId: string,
  deviceId: string,
): DeviceRow {
  const bound = service.getDeviceInProduct(productId, deviceId);
  if (bound) return bound;
  const elsewhere = service.findDeviceById(deviceId);
  if (elsewhere) {
    throw new ApiError(
      403,
      API_CODES.DEVICE_FORBIDDEN,
      `device ${deviceId} is not bound to product ${productId}`,
      { deviceId, productId, boundProductId: elsewhere.productId },
    );
  }
  throw notFound(API_CODES.DEVICE_NOT_FOUND, `device not found: ${deviceId}`, { deviceId });
}

export interface ProductView {
  id: string;
  name: string;
  description: string;
  deviceSpec: unknown;
  metadata: unknown;
  iotPlatformProviderId: string;
  lifecycleStatus: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  deviceCount?: number;
}

export function toProductView(row: ProductRow, deviceCount?: number): ProductView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    deviceSpec: row.deviceSpec,
    metadata: row.metadata,
    iotPlatformProviderId: row.iotPlatformProviderId,
    lifecycleStatus: row.lifecycleStatus,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(deviceCount === undefined ? {} : { deviceCount }),
  };
}

export interface ProductVersionView {
  version: number;
  note: string;
  deviceSpec: unknown;
  createdAt: number;
}

export function toProductVersionView(row: ProductVersionRow): ProductVersionView {
  return {
    version: row.version,
    note: row.note,
    deviceSpec: row.deviceSpec,
    createdAt: row.createdAt,
  };
}

export interface DeviceView {
  id: string;
  productId: string;
  name: string;
  status: string;
  reportedState: unknown;
  desiredState: unknown;
  lastSeenAt: number;
  metadata: unknown;
  createdAt: number;
  updatedAt: number;
  /**
   * 标签标识。持久化层的 `DeviceService.getDeviceTagsInProduct` 返回的是 `tag_id`，
   * HTTP 层**原样透出**，不把 `tag-<name>` 反解成名字——那是依赖 service 的 id 生成约定，
   * 一旦 service 换成 UUID 就会无声错乱。
   */
  tagIds?: string[];
}

export function toDeviceView(row: DeviceRow, tagIds?: string[]): DeviceView {
  return {
    id: row.id,
    productId: row.productId,
    name: row.name,
    status: row.status,
    reportedState: row.reportedState,
    desiredState: row.desiredState,
    lastSeenAt: row.lastSeenAt,
    metadata: row.metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(tagIds === undefined ? {} : { tagIds }),
  };
}

export interface DeviceEventView {
  id: number;
  productId: string;
  deviceId: string;
  namespace: string;
  type: string;
  summary: string;
  detail: unknown;
  source: string;
  occurredAt: number;
  createdAt: number;
}

export function toEventView(row: DeviceEventRow): DeviceEventView {
  return {
    id: row.id,
    productId: row.productId,
    deviceId: row.deviceId,
    namespace: row.namespace,
    type: row.type,
    summary: row.summary,
    detail: row.detail,
    source: row.source,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

export interface CommandView {
  id: string;
  productId: string;
  deviceId: string;
  command: string;
  input: unknown;
  status: string;
  response: unknown;
  errorCode: string | null;
  errorMessage: string | null;
  requestedBy: string;
  sentAt: number;
  deadlineAt: number;
  completedAt: number | null;
  createdAt: number;
}

export function toCommandView(row: DeviceCommandRow): CommandView {
  return {
    id: row.id,
    productId: row.productId,
    deviceId: row.deviceId,
    command: row.command,
    input: row.input,
    status: row.status,
    response: row.response,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    requestedBy: row.requestedBy,
    sentAt: row.sentAt,
    deadlineAt: row.deadlineAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
  };
}
