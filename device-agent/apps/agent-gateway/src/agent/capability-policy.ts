import type { DeviceService } from "@device-agent/persistence/device-service";

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface ToolScope {
  productId?: string;
  deviceId?: string;
}

export function toolAllowed(service: DeviceService, productId: string, name: string) {
  const product = service.getProduct(productId);
  if (!product) return false;
  const metadata = product.metadata as { agentCapabilities?: { toolNames?: unknown } } | null;
  const names = metadata?.agentCapabilities?.toolNames;
  return names === undefined || (Array.isArray(names) && names.includes(name));
}

export function gatewayAllows(names: readonly string[] | undefined, name: string) {
  return !names?.length || names.includes(name);
}

export function guardTool(
  service: DeviceService,
  scope: ToolScope,
  name: string,
  target: ToolScope,
  names?: readonly string[],
) {
  if (!gatewayAllows(names, name))
    throw new ToolError("TOOL_FORBIDDEN", "Tool disabled by gateway permissions.", 403);
  if (
    (scope.productId && target.productId && target.productId !== scope.productId) ||
    (scope.deviceId && target.deviceId && target.deviceId !== scope.deviceId)
  ) {
    throw new ToolError("SCOPE_FORBIDDEN", "Target is outside the selected scope.", 403);
  }
  const productId = scope.productId ?? target.productId;
  if (productId && !service.getProduct(productId))
    throw new ToolError("PRODUCT_NOT_FOUND", `product not found: ${productId}`, 404);
  if (productId && !toolAllowed(service, productId, name)) {
    throw new ToolError("TOOL_FORBIDDEN", "Tool is unavailable for this product.", 403);
  }
}
