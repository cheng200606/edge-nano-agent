/**
 * 设备 REST（指南 7.5「产品与设备」组的第二块）。
 *
 *   GET    /api/products/:productId/devices[/:deviceId]
 *   POST   /api/products/:productId/devices                         注册设备（幂等）
 *   PATCH  /api/products/:productId/devices/:deviceId               影子 / 元数据更新
 *   GET    /api/products/:productId/devices/:deviceId/events        事件分页（beforeId + limit）
 *   GET    /api/products/:productId/devices/:deviceId/tags          标签列表
 *   POST   /api/products/:productId/devices/:deviceId/tags          打标签
 *   POST   /api/products/:productId/devices/batch-tags              批量打标（多设备）
 *   POST   /api/products/:productId/devices/:deviceId/commands      下发命令（走 CommandDispatcher）
 *   GET    /api/products/:productId/devices/:deviceId/commands/:commandId  查询命令台账
 *
 * 三条纪律：
 *   1. **命令下发 ≠ 完成**：POST commands 返回 `status: "pending"`，`published` 只表示
 *      「已交给 MQTT」，成败由台账（completed / failed / timeout）表达。
 *   2. **游标分页**：事件用 `beforeId`（id 严格小于），设备列表用 `cursor`（id 严格大于）。
 *      绝不用 offset —— 边删边翻会漏项。
 *   3. **设备必须绑定在本产品下**：跨产品的 deviceId 返回 403（不是 404，见 resources.ts）。
 */
import type { ApiDeps } from "./api-context";
import { API_CODES, ApiError, badRequest, notFound, withErrorHandling } from "./errors";
import {
  requireDevice,
  requireProduct,
  toCommandView,
  toDeviceView,
  toEventView,
} from "./resource-lookup";
import { jsonResponse, pageResponse } from "./responses";
import { byMethod, type Route } from "./route-table";
import {
  assertHasUpdates,
  assertKnownFields,
  isSafePathParam,
  isValidTagName,
  optionalIntField,
  optionalObjectField,
  optionalStringArrayField,
  optionalStringField,
  paginateByCursor,
  readEnumQuery,
  readJsonBody,
  readLimitQuery,
  readPathParam,
  readPositiveIntQuery,
  readStringQuery,
  requireStringField,
} from "./validation";

export const DEVICE_STATUSES = ["online", "offline", "error"] as const;
export type DeviceStatus = (typeof DEVICE_STATUSES)[number];

/** 设备 ID 会进 MQTT 主题与 URL 路径，字符集与路径参数校验保持一致。 */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** 命令 ID 来自 DeviceSpec.commands 的键，同样只允许安全字符。 */
export const COMMAND_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** 设备可 PATCH 的字段。`name` 不在其中：持久化层没有 updateDeviceName 门面（M6 不改 packages）。 */
const DEVICE_UPDATE_FIELDS = ["status", "reportedState", "desiredState", "metadata"] as const;

const COMMAND_FIELDS = ["command", "input", "timeoutMs", "requestedBy"] as const;

const COMMAND_TIMEOUT_MS_MIN = 100;
const COMMAND_TIMEOUT_MS_MAX = 120_000;

function isDeviceStatus(value: string): value is DeviceStatus {
  return (DEVICE_STATUSES as readonly string[]).includes(value);
}

export function createDeviceRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("devices");
  const { service } = deps;

  return [
    // ------------------------------------------------------------ 设备列表 / 注册
    byMethod("/products/:productId/devices", {
      GET: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 200 });
        const status = readEnumQuery(url, "status", DEVICE_STATUSES);
        // 标签过滤用 tagId（持久化层就按 tag_id 存），不是标签名
        const tagId = readStringQuery(url, "tagId", 128);
        const cursor = readStringQuery(url, "cursor", 128);
        if (cursor !== undefined && !isSafePathParam(cursor)) {
          throw badRequest(API_CODES.INVALID_QUERY_PARAM, 'query parameter "cursor" is invalid', {
            field: "cursor",
            value: cursor,
          });
        }

        let rows = service.listDevices(productId);
        if (status) rows = rows.filter((row) => row.status === status);
        if (tagId) {
          rows = rows.filter((row) =>
            service.getDeviceTagsInProduct(productId, row.id).includes(tagId),
          );
        }
        const page = paginateByCursor(rows, { limit, cursor });
        return pageResponse(
          page.items.map((row) => toDeviceView(row)),
          page.total,
          page.nextCursor,
        );
      }, log),

      POST: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        const body = await readJsonBody(req);
        assertKnownFields(body, ["deviceId", "metadata"]);
        const deviceId = requireStringField(body, "deviceId", {
          maxLength: 128,
          pattern: DEVICE_ID_PATTERN,
          patternHint: "must match ^[A-Za-z0-9_.:-]{1,128}$",
        });
        const metadata = optionalObjectField(body, "metadata");
        const result = service.registerDevice(deviceId, productId, metadata);
        const tags = service.getDeviceTagsInProduct(productId, deviceId);
        return jsonResponse(toDeviceView(result.device, tags), {
          status: result.created ? 201 : 200,
          headers: { location: `/api/products/${productId}/devices/${deviceId}` },
        });
      }, log),
    }),

    // ------------------------------------- 批量打标（字面段，必须优先于 :deviceId 匹配）
    byMethod("/products/:productId/devices/batch-tags", {
      POST: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        const body = await readJsonBody(req);
        assertKnownFields(body, ["deviceIds", "tags"]);
        const deviceIds = optionalStringArrayField(body, "deviceIds", {
          maxItems: 100,
          maxItemLength: 128,
        });
        const tags = optionalStringArrayField(body, "tags", { maxItems: 20, maxItemLength: 64 });
        if (!deviceIds || deviceIds.length === 0) {
          throw badRequest(
            API_CODES.VALIDATION_FAILED,
            'field "deviceIds" must be a non-empty array',
            { field: "deviceIds" },
          );
        }
        if (!tags || tags.length === 0) {
          throw badRequest(API_CODES.VALIDATION_FAILED, 'field "tags" must be a non-empty array', {
            field: "tags",
          });
        }
        // 先全部校验再写入：避免部分打标后才发现某个设备不存在
        for (const deviceId of deviceIds) requireDevice(service, productId, deviceId);
        let added = 0;
        for (const tag of tags) {
          added += service.batchAddDeviceTagInProduct(productId, deviceIds, tag);
        }
        return jsonResponse({ added, deviceIds, tags });
      }, log),
    }),

    // ------------------------------------------------------------ 设备详情 / 更新
    byMethod("/products/:productId/devices/:deviceId", {
      GET: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        const row = requireDevice(service, productId, deviceId);
        return jsonResponse(toDeviceView(row, service.getDeviceTagsInProduct(productId, deviceId)));
      }, log),

      PATCH: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        const existing = requireDevice(service, productId, deviceId);
        const body = await readJsonBody(req);
        assertKnownFields(body, DEVICE_UPDATE_FIELDS);
        assertHasUpdates(body, DEVICE_UPDATE_FIELDS);

        const status = readDeviceStatusField(body);
        const reportedState = optionalObjectField(body, "reportedState");
        const desiredState = optionalObjectField(body, "desiredState");
        const metadata = optionalObjectField(body, "metadata");

        if (status !== undefined || reportedState !== undefined || metadata !== undefined) {
          const nextStatus: DeviceStatus =
            status ?? (isDeviceStatus(existing.status) ? existing.status : "offline");
          service.updateStatus(productId, deviceId, nextStatus, reportedState, metadata);
        }
        if (desiredState !== undefined) {
          service.updateDesiredState(productId, deviceId, desiredState);
        }
        const updated = requireDevice(service, productId, deviceId);
        return jsonResponse(
          toDeviceView(updated, service.getDeviceTagsInProduct(productId, deviceId)),
        );
      }, log),
    }),

    // ------------------------------------------------------------ 事件分页
    byMethod("/products/:productId/devices/:deviceId/events", {
      GET: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        requireDevice(service, productId, deviceId);
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 200 });
        const beforeId = readPositiveIntQuery(url, "beforeId");
        const rows = service.listDeviceEventsInProduct(productId, deviceId, limit, beforeId);
        // 事件是只增表：翻页靠 id 递减，下一页游标就是本页最后一条的 id
        const nextCursor = rows.length === limit ? (rows.at(-1)?.id ?? null) : null;
        // total 需要 COUNT 查询，持久化层没有这个门面，因此给 null 而不是编一个数
        return pageResponse(
          rows.map((row) => toEventView(row)),
          null,
          nextCursor,
        );
      }, log),
    }),

    // ------------------------------------------------------------ 标签
    byMethod("/products/:productId/devices/:deviceId/tags", {
      GET: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        requireDevice(service, productId, deviceId);
        const tagIds = service.getDeviceTagsInProduct(productId, deviceId);
        return jsonResponse({ deviceId, tagIds, count: tagIds.length });
      }, log),

      POST: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        requireDevice(service, productId, deviceId);
        const body = await readJsonBody(req);
        assertKnownFields(body, ["tags", "tag"]);
        const tags = collectTags(body);
        let added = 0;
        for (const tag of tags) {
          added += service.batchAddDeviceTagInProduct(productId, [deviceId], tag);
        }
        const tagIds = service.getDeviceTagsInProduct(productId, deviceId);
        return jsonResponse({ deviceId, added, tagIds, count: tagIds.length }, { status: 201 });
      }, log),
    }),

    // ------------------------------------------------------------ 命令
    byMethod("/products/:productId/devices/:deviceId/commands", {
      POST: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        const product = requireProduct(service, productId);
        requireDevice(service, productId, deviceId);
        const body = await readJsonBody(req);
        assertKnownFields(body, COMMAND_FIELDS);
        const command = requireStringField(body, "command", {
          maxLength: 128,
          pattern: COMMAND_ID_PATTERN,
          patternHint: "must match ^[A-Za-z0-9_.:-]{1,128}$",
        });
        const input = optionalObjectField(body, "input");
        const timeoutMs = optionalIntField(body, "timeoutMs", {
          min: COMMAND_TIMEOUT_MS_MIN,
          max: COMMAND_TIMEOUT_MS_MAX,
        });
        const requestedBy = optionalStringField(body, "requestedBy", { maxLength: 128 });

        // 归档产品只读：允许下发会让「已发布的事实」被静默改写
        if (product.lifecycleStatus === "archived") {
          throw new ApiError(
            403,
            API_CODES.PRODUCT_ARCHIVED,
            `product ${productId} is archived and cannot send commands`,
            { productId },
          );
        }

        const sent = deps.dispatcher.send({
          productId,
          deviceId,
          command,
          input,
          requestedBy: requestedBy ?? "",
          timeoutMs,
        });
        return jsonResponse(
          {
            commandId: sent.commandId,
            productId,
            deviceId,
            command,
            // 台账刚建好，永远是 pending；published 只表示 MQTT 发布有没有成功
            status: "pending",
            published: sent.published,
            deadlineAt: sent.deadlineAt,
          },
          {
            status: 201,
            headers: {
              location: `/api/products/${productId}/devices/${deviceId}/commands/${sent.commandId}`,
            },
          },
        );
      }, log),
    }),

    byMethod("/products/:productId/devices/:deviceId/commands/:commandId", {
      GET: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        const deviceId = readPathParam(params, "deviceId");
        const commandId = readPathParam(params, "commandId");
        const row = service.getCommand(commandId);
        // 跨产品/设备查命令一律 404：不确认「这条命令存在但不属于你」
        if (!row || row.productId !== productId || row.deviceId !== deviceId) {
          throw notFound(API_CODES.COMMAND_NOT_FOUND, `command not found: ${commandId}`, {
            commandId,
          });
        }
        return jsonResponse(toCommandView(row));
      }, log),
    }),
  ];
}

/** PATCH body 里的 `status` 校验（错误码是 VALIDATION_FAILED，不是 INVALID_QUERY_PARAM）。 */
function readDeviceStatusField(body: Record<string, unknown>): DeviceStatus | undefined {
  const raw = body.status;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !isDeviceStatus(raw)) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      `field "status" must be one of: ${DEVICE_STATUSES.join(", ")}`,
      { field: "status", allowed: [...DEVICE_STATUSES] },
    );
  }
  return raw;
}

/** `{ tags: [...] }` 与 `{ tag: "..." }` 两种写法都接受，合并去重。 */
function collectTags(body: Record<string, unknown>): string[] {
  const list = optionalStringArrayField(body, "tags", { maxItems: 20, maxItemLength: 64 }) ?? [];
  const single = optionalStringField(body, "tag", { maxLength: 64, trim: true });
  const merged = new Set(list.map((tag) => tag.trim()));
  if (single !== undefined) merged.add(single);
  const tags = [...merged];
  if (tags.length === 0) {
    throw badRequest(
      API_CODES.VALIDATION_FAILED,
      'request body must contain "tags" (array) or "tag" (string)',
      { allowedFields: ["tags", "tag"] },
    );
  }
  for (const tag of tags) {
    if (!isValidTagName(tag)) {
      throw badRequest(API_CODES.VALIDATION_FAILED, `invalid tag name: ${tag}`, { tag });
    }
  }
  return tags;
}
