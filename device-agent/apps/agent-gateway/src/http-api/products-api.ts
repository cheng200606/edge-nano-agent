/**
 * 产品 REST（指南 7.5「产品与设备」组的第一块）。
 *
 *   GET    /api/products                列表（可按 lifecycleStatus 过滤、limit 截断）
 *   POST   /api/products                创建（409 = 已存在）
 *   POST   /api/products/validate       只校验 DeviceSpec，不落库（200 + ok/issues）
 *   GET    /api/products/:productId     详情（带 deviceCount）
 *   PATCH  /api/products/:productId     局部更新
 *   DELETE /api/products/:productId     删除（事务级联，由持久化层保证）
 *   POST   /api/products/:productId/publish   发布：version + 1 并落版本快照
 *   GET    /api/products/:productId/versions  版本历史（version DESC，最多 200 条）
 *
 * 产品 ID 同时是 MQTT 主题段，必须与 DB 的 check 约束一致
 * （`NOT GLOB '*[^A-Za-z0-9_-]*'`）：先在 HTTP 层 400，才不会把 SQLITE_CONSTRAINT 变成 500。
 */
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";

import { onboardingModelId, simulationProfile } from "../devices/device-onboarding";
import { DORM_PRODUCT } from "../devices/dorm-power";
import { POWER_KNOWLEDGE } from "../devices/power-knowledge";
import type { ApiDeps } from "./api-context";
import { API_CODES, badRequest, conflict, notFound, withErrorHandling } from "./errors";
import { requireProduct, toProductVersionView, toProductView } from "./resource-lookup";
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

/** 校验端点只接受 deviceSpec：这是「校验结果」，其余字段一律视为请求错误。 */
const VALIDATE_FIELDS = ["deviceSpec"] as const;

export function simulationGuards(deps: Pick<ApiDeps, "service" | "powerCatalog">) {
  const { service } = deps;
  function checkSimulation(id: string, name: string, metadata: unknown, existing = false) {
    if (!metadata || typeof metadata !== "object" || !("powerSimulation" in metadata)) return;
    if (
      !simulationProfile.safeParse(metadata.powerSimulation).success ||
      !onboardingModelId.safeParse(id).success ||
      !name.trim() ||
      name.length > 48
    )
      throw badRequest(
        API_CODES.VALIDATION_FAILED,
        "Invalid simulation rating, priority, consent, label or identifier",
      );
    const catalog = deps.powerCatalog?.() ?? POWER_KNOWLEDGE;
    if (
      id === DORM_PRODUCT ||
      catalog.appliances.some(
        (m) =>
          !(existing && m.id === id && m.source === "console.simulation") &&
          (m.id === id || m.label === name),
      )
    )
      throw conflict(
        API_CODES.PRODUCT_ALREADY_EXISTS,
        "Simulation identifier or label already used",
      );
  }
  function guardConnected(id: string, metadata: unknown) {
    if (!metadata || typeof metadata !== "object" || !("powerSimulation" in metadata)) return;
    for (const device of service.listDevices(DORM_PRODUCT)) {
      const state = device.reportedState as {
        inventory?: { units?: { modelId: string }[] };
      } | null;
      const units = state?.inventory?.units;
      if (Array.isArray(units) && units.some((unit) => unit?.modelId === id))
        throw conflict("SIMULATION_IN_USE", "Unplug all simulated instances first");
    }
  }

  return { checkSimulation, guardConnected };
}

export function createProductRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("products");
  const { service } = deps;

  const { checkSimulation, guardConnected } = simulationGuards(deps);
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
        checkSimulation(id, name, body.metadata);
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

    // ------------------------------------------- 字面量段：必须优先于 :productId
    byMethod("/products/validate", {
      POST: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        assertKnownFields(body, VALIDATE_FIELDS);
        // 缺字段是「请求非法」(400)；字段内容不合法是「校验结果」(200 + ok:false)。
        if (body.deviceSpec === undefined) {
          throw badRequest(API_CODES.VALIDATION_FAILED, 'field "deviceSpec" is required', {
            field: "deviceSpec",
          });
        }
        const result = validateDeviceSpec(body.deviceSpec);
        if (result.data === null || result.issues.length > 0) {
          return jsonResponse({ ok: false, issues: result.issues });
        }
        return jsonResponse({ ok: true, issues: [], deviceSpec: result.data });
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
        if (body.metadata !== undefined) guardConnected(productId, existing.metadata);
        checkSimulation(
          productId,
          typeof body.name === "string" ? body.name : existing.name,
          body.metadata ?? existing.metadata,
          true,
        );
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
        guardConnected(productId, requireProduct(service, productId).metadata);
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
      GET: withErrorHandling(async (req, params) => {
        const productId = readPathParam(params, "productId");
        const url = new URL(req.url);
        const limit = readLimitQuery(url, { fallback: 50, max: 200 });
        const rows = service.listProductVersions(productId, limit);
        // undefined 只为「产品不存在」返回；产品存在但未发布过是空数组。
        if (rows === undefined) {
          throw notFound(API_CODES.PRODUCT_NOT_FOUND, `product not found: ${productId}`, {
            productId,
          });
        }
        return jsonResponse({
          productId,
          count: rows.length,
          versions: rows.map((row) => toProductVersionView(row)),
        });
      }, log),
    }),
  ];
}
