import { DeviceServiceError } from "@device-agent/persistence/device-service";
import { getAgentToolDescriptor } from "@device-agent/shared/agent-tool-descriptor";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { z } from "zod";
import { guardTool, ToolError, type ToolScope } from "../agent/capability-policy";
import { type AgentToolsDeps, createAgentTools } from "../agent/tools";
import { byMethod, prefixHttpRoutes } from "../http/routing";
import { toolkitBundle } from "../sdk-toolkit/bundle";

import type { ApiDeps } from "./api-context";
import { ApiError } from "./errors";
import { simulationGuards } from "./products-api";

const obj = z.record(z.string(), z.unknown());
const identifier = z.string().regex(/^[A-Za-z0-9_-]+$/);
const productFields = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    metadata: obj.optional(),
    deviceSpec: obj.optional(),
  })
  .strict();
async function body(req: Request) {
  try {
    return obj.parse(await req.json());
  } catch {
    throw new ToolError("INVALID_JSON", "Expected a JSON object.");
  }
}
function checkedSpec(spec: unknown) {
  if (spec === undefined) return;
  const validated = validateDeviceSpec(spec);
  if (!validated.data)
    throw new ToolError(
      "INVALID_DEVICE_SPEC",
      validated.issues.map((i) => i.path + " " + i.message).join(", "),
    );
  return validated.data;
}

export function createResourceHandler(deps: AgentToolsDeps & Pick<ApiDeps, "powerCatalog">) {
  const { checkSimulation, guardConnected } = simulationGuards(deps);
  const service = deps.service;
  const product = (id: string) => {
    const row = service.getProduct(id);
    if (!row) throw new ToolError("PRODUCT_NOT_FOUND", "Product does not exist.", 404);
    return row;
  };
  const catalog = (scope: ToolScope) => createAgentTools({ ...deps, scope });
  const describe = (tool: ReturnType<typeof catalog>[number]) => {
    const descriptor = getAgentToolDescriptor(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      schema: tool.parameters,
      execution: descriptor?.execution ?? "read",
      approval:
        descriptor?.approval === "once" || descriptor?.approval === "always" ? "required" : "none",
    };
  };
  const invoke = async (
    name: string,
    scope: ToolScope,
    args: Record<string, unknown>,
    req: Request,
  ) => {
    guardTool(
      service,
      scope,
      name,
      {
        productId: typeof args.productId === "string" ? args.productId : undefined,
        deviceId: typeof args.deviceId === "string" ? args.deviceId : undefined,
      },
      deps.allowedTools,
    );
    const tool = catalog(scope).find((t) => t.name === name);
    if (!tool) throw new ToolError("TOOL_UNAVAILABLE", "Tool unavailable in this scope.", 404);
    if (!Value.Check(tool.parameters as TSchema, args))
      throw new ToolError("INVALID_ARGUMENT", "Invalid tool arguments.");
    return Response.json((await tool.execute(crypto.randomUUID(), args, req.signal)).details);
  };
  const scopeOf = (req: Request) => {
    const query = new URL(req.url).searchParams;
    const productId = query.get("productId") ?? undefined;
    const deviceId = query.get("deviceId") ?? undefined;
    if (deviceId && !productId)
      throw new ToolError("INVALID_SCOPE", "Select a product for this device.");
    if (productId) product(productId);
    if (productId && deviceId && !service.getDeviceInProduct(productId, deviceId))
      throw new ToolError("DEVICE_NOT_FOUND", "Device does not exist in this product.", 404);
    return { productId, deviceId };
  };
  const routes = prefixHttpRoutes("/api", {
    "/sdk-bundles/toolkit": byMethod({ GET: toolkitBundle }),
    "/tools": byMethod({
      GET: (req) => Response.json({ tools: catalog(scopeOf(req)).map(describe) }),
    }),
    "/tools/:name": byMethod({
      GET: (req, { name }) => {
        const tool = catalog(scopeOf(req)).find((t) => t.name === name);
        if (!tool) throw new ToolError("TOOL_UNAVAILABLE", "Tool unavailable in this scope.", 404);
        return Response.json(describe(tool));
      },
      POST: async (req, { name }) => invoke(name, scopeOf(req), await body(req), req),
    }),
    "/products": byMethod({
      GET: () => Response.json({ products: service.listProducts() }),
      POST: async (req) => {
        const p = productFields.extend({ id: identifier }).parse(await body(req));
        if (service.getProduct(p.id))
          throw new ToolError("PRODUCT_EXISTS", "Product already exists.", 409);
        checkSimulation(p.id, p.name, p.metadata);
        return Response.json(
          service.upsertProduct({
            ...p,
            name: p.name,
            id: p.id,
            deviceSpec: checkedSpec(p.deviceSpec),
          }),
          { status: 201 },
        );
      },
    }),
    "/products/:productId": byMethod({
      GET: (_, { productId }) => Response.json(product(productId)),
      PATCH: async (req, { productId }) => {
        const changes = productFields.partial().parse(await body(req));
        const current = product(productId);
        if (changes.metadata !== undefined) guardConnected(productId, current.metadata);
        checkSimulation(
          productId,
          changes.name ?? current.name,
          changes.metadata ?? current.metadata,
          true,
        );
        return Response.json(
          service.upsertProduct({
            id: productId,
            ...changes,
            name: changes.name ?? current.name,
            deviceSpec: checkedSpec(changes.deviceSpec),
          }),
        );
      },
      DELETE: (_, { productId }) => {
        guardConnected(productId, product(productId).metadata);
        return Response.json(service.deleteProduct(productId));
      },
    }),
    "/products/:productId/publish": byMethod({
      POST: (_, { productId }) => Response.json(service.publishProduct(productId)),
    }),
    "/products/:productId/devices": byMethod({
      GET: (_, { productId }) => {
        product(productId);
        return Response.json({ devices: service.listDevices(productId) });
      },
      POST: async (req, { productId }) => {
        const input = z
          .object({ deviceId: identifier, metadata: obj.optional() })
          .strict()
          .parse(await body(req));
        const r = service.registerDevice(input.deviceId, productId, input.metadata);
        return Response.json(r.device, { status: r.created ? 201 : 200 });
      },
    }),
    "/products/:productId/devices/:deviceId": byMethod({
      GET: (_, { productId, deviceId }) => {
        const row = service.getDeviceInProduct(productId, deviceId);
        if (!row) throw new ToolError("DEVICE_NOT_FOUND", "Device does not exist.", 404);
        return Response.json(row);
      },
    }),
    "/products/:productId/devices/:deviceId/inspect": byMethod({
      GET: (req, p) => invoke("inspect_device", p, p, req),
    }),
    "/products/:productId/devices/:deviceId/events": byMethod({
      GET: (req, p) => {
        const q = new URL(req.url).searchParams;
        const args: Record<string, unknown> = { ...p };
        for (const key of ["limit", "beforeId"]) if (q.has(key)) args[key] = Number(q.get(key));
        return invoke("query_event_page", p, args, req);
      },
    }),
    "/products/:productId/devices/:deviceId/metrics": byMethod({
      GET: (req, p) => {
        const q = new URL(req.url).searchParams;
        const args: Record<string, unknown> = { ...p };
        for (const key of ["limit", "beforeId"]) if (q.has(key)) args[key] = Number(q.get(key));
        return invoke("query_metric_page", p, args, req);
      },
    }),
    "/products/:productId/devices/:deviceId/commands/:requestId": byMethod({
      GET: (_, { productId, deviceId, requestId }) => {
        const row = service.getCommand(requestId);
        if (!row || row.productId !== productId || row.deviceId !== deviceId)
          throw new ToolError("COMMAND_NOT_FOUND", "Command does not exist for this device.", 404);
        return Response.json(row);
      },
    }),
    "/products/:productId/devices/:deviceId/state/desired": byMethod({
      PUT: async (req, p) =>
        invoke("update_device_state", p, { ...p, state: await body(req) }, req),
    }),
    "/products/:productId/devices/:deviceId/commands": byMethod({
      POST: async (req, p) => invoke("use_command", p, { ...p, ...(await body(req)) }, req),
    }),
  });
  return async (req: Request) => {
    try {
      return await routes(req);
    } catch (e) {
      if (e instanceof ToolError || e instanceof ApiError)
        return Response.json({ code: e.code, message: e.message }, { status: e.status });
      if (e instanceof DeviceServiceError)
        return Response.json(
          { code: e.code, message: e.message },
          {
            status: e.code === "INVALID_ARGUMENT" ? 400 : e.code.endsWith("NOT_FOUND") ? 404 : 409,
          },
        );
      if (e instanceof z.ZodError)
        return Response.json({ code: "INVALID_ARGUMENT", issues: e.issues }, { status: 400 });
      throw e;
    }
  };
}
