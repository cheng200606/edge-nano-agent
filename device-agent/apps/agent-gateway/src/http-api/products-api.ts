/**
 * 产品 REST（指南 7.5「产品与设备」组的第一块）。
 *
 *   GET    /api/products                列表（可按 lifecycleStatus 过滤、limit 截断）
 *   POST   /api/products                创建（409 = 已存在）
 *   GET    /api/products/:productId     详情（带 deviceCount）
 *   PATCH  /api/products/:productId     局部更新
 *   DELETE /api/products/:productId     删除（事务级联，由持久化层保证）
 *   POST   /api/products/:productId/publish   发布：version + 1 并落版本快照
 *   GET    /api/products/:productId/versions  501（product_versions 表有，读服务的门面还没有）
 *
 * 产品 ID 同时是 MQTT 主题段，必须与 DB 的 check 约束一致
 * （`NOT GLOB '*[^A-Za-z0-9_-]*'`）：先在 HTTP 层 400，才不会把 SQLITE_CONSTRAINT 变成 500。
 */
import type { ApiDeps } from "./api-context";
import { API_CODES, ApiError, conflict, withErrorHandling } from "./errors";
import { requireProduct, toProductView } from "./resource-lookup";
import { jsonResponse, pageResponse } from "./responses";
import { byMethod, type Route } from "./route-table";
import {
  assertHasUpdates,
  assertKnownFields,
  optionalDeviceSpecField,
  optionalEnumField,
  optionalObjectField,
  optionalStringField,
  readEnumQuery,
  readJsonBody,
  readLimitQuery,
  readPathParam,
  requireStringField,
} from "./validation";

export const LIFECYCLE_STATUSES = ["developing", "published", "archived"] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

/** 与 DB check 约束一致：产品 ID 会进 MQTT 主题与文件路径。 */
export const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const CREATE_FIELDS = [
  "id",
  "name",
  "description",
  "deviceSpec",
  "metadata",
  "iotPlatformProviderId",
  "lifecycleStatus",
] as const;

const UPDATE_FIELDS = [
  "name",
  "description",
  "deviceSpec",
  "metadata",
  "iotPlatformProviderId",
  "lifecycleStatus",
] as const;

export function createProductRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("products");
  const { service } = deps;

  return [
    byMethod("/products", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 100, max: 500 });
        const lifecycle = readEnumQuery(url, "lifecycleStatus", LIFECYCLE_STATUSES);
        const all = service.listProducts();
        const filtered = lifecycle
          ? all.filter((product) => product.lifecycleStatus === lifecycle)
          : all;
        return pageResponse(
          filtered.slice(0, limit).map((row) => toProductView(row)),
          filtered.length,
        );
      }, log),

      POST: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        assertKnownFields(body, CREATE_FIELDS);
        const id = requireStringField(body, "id", {
          maxLength: 64,
          pattern: PRODUCT_ID_PATTERN,
          patternHint: "must match ^[A-Za-z0-9_-]{1,64}$",
        });
        const name = requireStringField(body, "name", { maxLength: 200 });
        if (service.getProduct(id)) {
          throw conflict(API_CODES.PRODUCT_ALREADY_EXISTS, `product already exists: ${id}`, {
            productId: id,
          });
        }
        const row = service.upsertProduct({
          id,
          name,
          description: optionalStringField(body, "description", { maxLength: 2000 }),
          deviceSpec: optionalDeviceSpecField(body),
          metadata: optionalObjectField(body, "metadata"),
          iotPlatformProviderId: optionalStringField(body, "iotPlatformProviderId", {
            maxLength: 64,
            pattern: PRODUCT_ID_PATTERN,
          }),
          lifecycleStatus: optionalEnumField(body, "lifecycleStatus", LIFECYCLE_STATUSES),
        });
        return jsonResponse(toProductView(row, 0), {
          status: 201,
          headers: { location: `/api/products/${row.id}` },
        });
      }, log),
    }),

    byMethod("/products/:productId", {
      GET: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        const row = requireProduct(service, productId);
        return jsonResponse(toProductView(row, service.listDevices(productId).length));
      }, log),

      PATCH: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const existing = requireProduct(service, productId);
        const body = await readJsonBody(req);
        assertKnownFields(body, UPDATE_FIELDS);
        assertHasUpdates(body, UPDATE_FIELDS);
        const row = service.upsertProduct({
          id: productId,
          name:
            body.name === undefined
              ? existing.name
              : requireStringField(body, "name", { maxLength: 200 }),
          description: optionalStringField(body, "description", { maxLength: 2000 }),
          deviceSpec: optionalDeviceSpecField(body),
          metadata: optionalObjectField(body, "metadata"),
          iotPlatformProviderId: optionalStringField(body, "iotPlatformProviderId", {
            maxLength: 64,
            pattern: PRODUCT_ID_PATTERN,
          }),
          lifecycleStatus: optionalEnumField(body, "lifecycleStatus", LIFECYCLE_STATUSES),
        });
        return jsonResponse(toProductView(row, service.listDevices(productId).length));
      }, log),

      DELETE: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        service.deleteProduct(productId);
        return jsonResponse({ deleted: true, productId });
      }, log),
    }),

    byMethod("/products/:productId/publish", {
      POST: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        const body = await readJsonBody(req, { optional: true });
        assertKnownFields(body, ["note"]);
        const note = optionalStringField(body, "note", { maxLength: 500 }) ?? "";
        const published = service.publishProduct(productId, note);
        return jsonResponse({ productId, version: published.version, publishedAt: Date.now() });
      }, log),
    }),

    byMethod("/products/:productId/versions", {
      GET: withErrorHandling(async (_req, params) => {
        const productId = readPathParam(params, "productId");
        requireProduct(service, productId);
        // product_versions 表已存在（publish 时写入），但持久化层还没有 listProductVersions 门面。
        // 不返回假数据，显式 501 + code。
        throw new ApiError(
          501,
          API_CODES.PRODUCT_VERSIONS_NOT_IMPLEMENTED,
          "reading product version history is not implemented yet (DeviceService has no listProductVersions facade)",
        );
      }, log),
    }),
  ];
}
