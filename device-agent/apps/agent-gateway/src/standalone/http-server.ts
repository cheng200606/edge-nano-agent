/**
 * 最小 HTTP 服务：/livez、/readyz、/health、/api/version、/api/chat。
 *
 * 对应真实源码：apps/agent-gateway/src/channels/http/channel.ts（M0 只取健康检查骨架，
 * M4 挂上 POST /api/chat 的 SSE 处理器）
 *
 * ⚠️ 评分红线（AGENTS.md）：
 *   1. 端口 3000 默认只监听 127.0.0.1。写死 0.0.0.0 会被判安全事故。
 *   2. /livez 不查库（进程活着就 200）；/readyz 才检查依赖，语义必须分离。
 *   3. 所有错误响应必须带 code，不能只给 message。
 */
import type { DeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import type { HealthRegistry } from "./health";
import { type HttpSecurity, resolveHttpSecurity } from "./http-security";

export interface HttpServerHandle {
  url: string;
  port: number;
  /** 进入 drain：新请求一律 503 SHUTTING_DOWN，/livez 仍 200 */
  beginDrain(): void;
  isDraining(): boolean;
  pendingRequests(): number;
  /** 等正在处理的请求结束；超时返回 false */
  waitForIdle(timeoutMs?: number): Promise<boolean>;
  close(force?: boolean): Promise<void>;
}

/** `/api/chat` 的处理器（M4 由 http-api/chat.ts 提供；不传则该路由 404）。 */
export type ChatRouteHandler = (req: Request) => Promise<Response>;

export interface HttpServerOptions {
  port: number;
  health: HealthRegistry;
  home: string;
  config: DeviceAgentConfig;
  version?: string;
  /** 默认 127.0.0.1；只有显式传 0.0.0.0 才会对外监听 */
  hostname?: string;
  /** POST /api/chat：SSE 流式对话 */
  chat?: ChatRouteHandler;
  resources?: (req: Request) => Promise<Response | undefined>;
  apiToken?: string;
  security?: HttpSecurity;
}

function errorBody(code: string, message: string, extra?: Record<string, unknown>): Response {
  return Response.json({ code, message, ...extra }, { status: httpStatusFor(code) });
}

function httpStatusFor(code: string): number {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "METHOD_NOT_ALLOWED":
      return 405;
    default:
      return 500;
  }
}

export function createHttpServer(opts: HttpServerOptions): HttpServerHandle {
  const startedAt = Date.now();
  const version = opts.version ?? "0.5.1";
  const { hostname, token, tls } = opts.security ?? resolveHttpSecurity(opts);
  let draining = false;
  let inflight = 0;
  const idleWaiters = new Set<() => void>();
  const settleIdle = () => {
    if (inflight !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };
  const route = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (
      url.pathname.startsWith("/api/") &&
      (token || req.headers.has("authorization")) &&
      (!token || req.headers.get("authorization") !== "Bearer " + token)
    )
      return Response.json(
        { code: "UNAUTHORIZED", message: "Valid API credentials required." },
        { status: 401 },
      );
    if (
      ["/livez", "/readyz", "/health", "/api/version"].includes(url.pathname) &&
      req.method !== "GET"
    )
      return Response.json(
        { code: "METHOD_NOT_ALLOWED" },
        { status: 405, headers: { allow: "GET" } },
      );
    // liveness：只证明进程还在，不碰任何外部依赖
    if (url.pathname === "/livez") {
      return Response.json({ status: "ok", uptimeMs: Date.now() - startedAt, version });
    }

    // readiness：依赖未就绪或正在关闭都返回 503
    if (url.pathname === "/readyz") {
      if (draining)
        return Response.json(
          {
            ready: false,
            draining: true,
            checks: { gateway: { ready: false, status: "draining" } },
          },
          { status: 503 },
        );
      const r = opts.health.readiness();
      return Response.json({ ready: r.ready, checks: r.checks }, { status: r.ready ? 200 : 503 });
    }

    // 兼容指南 README §8 的验收命令
    if (url.pathname === "/health") {
      const snap = opts.health.snapshot();
      return Response.json({
        status: snap.status,
        checks: snap.checks,
        uptimeMs: Date.now() - startedAt,
        version,
      });
    }

    if (url.pathname === "/api/version") {
      return Response.json({
        name: "device-agent",
        version,
        home: opts.home,
        cloud: opts.config.cloud.worker,
        iotPlatform: opts.config.iotPlatform.providerId,
      });
    }

    // Agent 单轮：SSE。路由存在性判断放这里，方法/入参校验由 handler 自己给 code
    if (url.pathname === "/api/chat" && opts.chat) {
      return opts.chat(req);
    }

    const response = await opts.resources?.(req);
    if (response) return response;
    return errorBody("NOT_FOUND", `no route for ${req.method} ${url.pathname}`);
  };

  const server = Bun.serve({
    port: opts.port,
    hostname,
    tls,
    async fetch(req: Request): Promise<Response> {
      const requestId = crypto.randomUUID();
      const path = new URL(req.url).pathname;
      // drain 期间只保留 liveness：其余一律 503，带 Retry-After 让客户端稍后重试
      if (draining && path !== "/livez")
        return new Response(
          JSON.stringify({ code: "SHUTTING_DOWN", message: "Gateway is shutting down." }),
          {
            status: 503,
            headers: {
              "content-type": "application/json",
              "retry-after": "1",
              "x-request-id": requestId,
            },
          },
        );
      inflight++;
      let response: Response;
      try {
        response = await route(req);
      } catch {
        response = errorBody("INTERNAL_ERROR", "Request could not be completed.");
      } finally {
        inflight--;
        settleIdle();
      }
      const headers = new Headers(response.headers);
      headers.set("x-request-id", requestId);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  });

  return {
    url: `${tls ? "https" : "http"}://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`,
    port: server.port,
    beginDrain() {
      draining = true;
    },
    isDraining() {
      return draining;
    },
    pendingRequests() {
      return inflight;
    },
    waitForIdle(timeoutMs = 5000) {
      if (inflight === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (idle: boolean) => {
          idleWaiters.delete(onIdle);
          if (timer) clearTimeout(timer);
          resolve(idle);
        };
        const onIdle = () => done(true);
        idleWaiters.add(onIdle);
        timer = setTimeout(() => done(false), timeoutMs);
      });
    },
    async close(force = false) {
      await server.stop(force);
    },
  };
}
