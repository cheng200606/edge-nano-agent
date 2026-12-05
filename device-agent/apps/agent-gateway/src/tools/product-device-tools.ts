/**
 * 产品设备列表工具：`list_product_devices`，以及 M4 遗留的 `list_devices` 别名。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/product-device-tools.ts
 *
 * 为什么保留别名：M4 的 mock 模型（agent/model-mock.ts）固定产出 `list_devices`
 * 的工具调用，而 model-mock 不在本单元改动范围内。保留别名可让 M4 的
 * 「工具结果真的回灌」验收继续成立；新代码一律使用 `list_product_devices`。
 *
 * 暴露条件：只在**没有设备作用域**时装配（指南 6.2「仅在无设备作用域时暴露」）。
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import {
  type AgentToolsDeps,
  assertNotAborted,
  defineTool,
  jsonResult,
  productIdProperties,
} from "./tool-provider";

export const LIST_PRODUCT_DEVICES_TOOL = "list_product_devices";
export const LEGACY_LIST_DEVICES_TOOL = "list_devices";

export interface ListProductDevicesDetails {
  productIds: string[];
  count: number;
  devices: Array<{
    deviceId: string;
    productId: string;
    name: string;
    status: string;
    lastSeenAt: number;
  }>;
}

function listDevices(deps: AgentToolsDeps, requestedProductId?: string): ListProductDevicesDetails {
  const productIds: string[] = [];
  const requested = requestedProductId?.trim();

  if (requested) {
    if (!deps.service.getProduct(requested)) {
      throw new Error(`Product "${requested}" was not found.`);
    }
    if (deps.scope.productId && requested !== deps.scope.productId) {
      throw new Error(
        `Product "${requested}" is outside the current product scope "${deps.scope.productId}".`,
      );
    }
    productIds.push(requested);
  } else if (deps.scope.productId) {
    if (!deps.service.getProduct(deps.scope.productId)) {
      throw new Error(`Product "${deps.scope.productId}" was not found.`);
    }
    productIds.push(deps.scope.productId);
  } else {
    for (const product of deps.service.listProducts()) productIds.push(product.id);
  }

  const devices: ListProductDevicesDetails["devices"] = [];
  for (const productId of productIds) {
    for (const row of deps.service.listDevices(productId)) {
      devices.push({
        deviceId: row.id,
        productId: row.productId,
        name: row.name,
        status: row.status,
        lastSeenAt: row.lastSeenAt,
      });
    }
  }
  return { productIds, count: devices.length, devices };
}

function deviceListParameters(deps: AgentToolsDeps) {
  return Type.Object(productIdProperties(deps), { additionalProperties: false });
}

function createListTool(deps: AgentToolsDeps, name: string, description: string): AgentTool {
  return defineTool({
    name,
    label: name === LIST_PRODUCT_DEVICES_TOOL ? "List product devices" : "List devices (alias)",
    description,
    parameters: deviceListParameters(deps),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const details = listDevices(deps, params.productId);
      deps.logger.debug(`${name} executed`, {
        productIds: details.productIds,
        count: details.count,
      });
      return jsonResult(details);
    },
  });
}

export function createProductDeviceTools(deps: AgentToolsDeps): AgentTool[] {
  // 已选中单台设备时，列表类工具没有意义，而且会诱导模型"先列再选"绕开作用域
  if (deps.scope.deviceId) return [];

  return [
    createListTool(
      deps,
      LIST_PRODUCT_DEVICES_TOOL,
      "List registered devices in the current product scope with id, product, name, status and lastSeenAt. Use when you need to discover which device IDs exist. Do not use when a single device is already selected.",
    ),
    createListTool(
      deps,
      LEGACY_LIST_DEVICES_TOOL,
      "Backward-compatible alias of list_product_devices. Prefer list_product_devices for new calls.",
    ),
  ];
}
