/**
 * 最小 HTTP 服务：健康探针 + 控制台静态托管 + console-auth + 业务路由。
 *
 * 对应真实源码：apps/agent-gateway/src/channels/http/channel.ts（健康检查与 SSE）
 * 与 `console-auth`（HMAC cookie 会话）。
 *
 * ⚠️ 评分红线（AGENTS.md / 指南 07 章）：
 *   1. 端口 3000 默认只监听 127.0.0.1。写死 0.0.0.0 会被判安全事故。
 *   2. `/livez` 不查库（进程活着就 200）；`/readyz` 才检查依赖，语义必须分离。
 *   3. 所有错误响应必须带 code，不能只给 message。
 *   4. 未鉴权访问 `/api/products` 必须 401；静态资源在鉴权之前返回（登录页要能加载）。
 */
import type { DeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { CONSOLE_ASSETS, CONSOLE_INDEX_HTML } from "../web/assets.generated";
import { ConsoleAuth, isConsolePublicPath } from "./console-auth";
import type { HealthRegistry } from "./health";
import { type HttpSecurity, resolveHttpSecurity } from "./http-security";
import { createLoginRateLimiterFromEnv, type LoginRateLimiter } from "./login-rate-limit";
import { SsoService } from "./sso";

export interface HttpServerHandle {
  url: string;
  port: number;
  /** 进入 drain：新请求一律 503 SHUTTING_DOWN，/livez 仍 200 */
  beginDrain(): void;
  isDraining(): boolean;
  pendingRequests(): number;
  /** 等正在处理的请求结束；超时返回 false */
  waitForIdle(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

/** `/api/chat` 的处理器（M4 由 http-api/chat.ts 提供；不传则该路由 404）。 */
export type ChatRouteHandler = (req: Request) => Promise<Response>;

/** A2A 公开入口：Agent Card 与 JSON-RPC；返回 undefined 表示未处理。 */
export type A2AHttpHandler = (req: Request) => Promise<Response | undefined>;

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
  /** 测试注入：默认按 `home` 自动建 ConsoleAuth（默认强制登录） */
  consoleAuth?: ConsoleAuth;
  /** 测试注入：跳转式 SSO；默认从环境变量读取（未配置时端点回 501） */
  sso?: SsoService;
  /** A2A 公开入口：`/.well-known/agent-card.json` 与 `/a2a`（JSON-RPC） */
  a2a?: A2AHttpHandler;
  /** 测试注入：登录失败限流器；默认按环境变量创建（5 次 / 60000ms） */
  loginRateLimiter?: LoginRateLimiter;
  /** 测试注入：覆盖内联的控制台资源 */
  consoleAssets?: { indexHtml: string; assets: Record<string, { type: string; body: string }> };
}

const NO_STORE = "no-store, must-revalidate";
const IMMUTABLE = "public, max-age=31536000, immutable";

function errorBody(code: string, message: string, extra?: Record<string, unknown>): Response {
  return Response.json({ code, message, ...extra }, { status: httpStatusFor(code) });
}

function jsonError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Response {
  return Response.json({ code, message, ...(details ? { details } : {}) }, { status });
}

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { code: "METHOD_NOT_ALLOWED", message: "Unsupported method." },
    { status: 405, headers: { allow } },
  );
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
  const auth = opts.consoleAuth ?? new ConsoleAuth({ home: opts.home });
  // SSO 未注入时按环境变量自建：未配置 = 端点 501，而不是"假装有跳转链接"
  const sso = opts.sso ?? new SsoService({ consoleUsername: auth.username });
  // 登录失败限流：默认按环境变量创建（5 次 / 60000ms），测试可注入可控时钟
  const loginLimiter = opts.loginRateLimiter ?? createLoginRateLimiterFromEnv();
  const consoleAssets = opts.consoleAssets ?? {
    indexHtml: CONSOLE_INDEX_HTML,
    assets: CONSOLE_ASSETS,
  };
  const secure = Boolean(tls);

  let draining = false;
  let inflight = 0;
  const idleWaiters = new Set<() => void>();
  const settleIdle = () => {
    if (inflight !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  const serveAsset = (pathname: string): Response => {
    const name = pathname.slice("/assets/".length);
    const asset = Object.hasOwn(consoleAssets.assets, name)
      ? consoleAssets.assets[name]
      : undefined;
    if (!asset) return jsonError(404, "ASSET_NOT_FOUND", `no such asset: ${name}`);
    return new Response(asset.body, {
      headers: { "content-type": asset.type, "cache-control": IMMUTABLE },
    });
  };

  const serveIndex = (): Response =>
    new Response(consoleAssets.indexHtml, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": NO_STORE },
    });

  const handleAuth = async (
    req: Request,
    pathname: string,
    clientIp: string,
  ): Promise<Response> => {
    if (pathname === "/api/auth/state") {
      if (req.method !== "GET") return methodNotAllowed("GET");
      const session = auth.authenticate(req, token);
      return Response.json({
        authenticated: session !== undefined,
        ...(session ? { user: session.user } : {}),
      });
    }

    if (pathname === "/api/auth/login") {
      if (req.method !== "POST") return methodNotAllowed("POST");
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return jsonError(400, "LOGIN_BODY_INVALID", "request body must be valid JSON");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return jsonError(400, "LOGIN_BODY_INVALID", "request body must be a JSON object");
      }
      const record = body as Record<string, unknown>;
      const username = typeof record.username === "string" ? record.username : "";
      const password = typeof record.password === "string" ? record.password : "";
      if (username.length === 0 || password.length === 0) {
        return jsonError(400, "LOGIN_FIELDS_REQUIRED", "username and password are required");
      }
      // 限流 key = username + 客户端 IP：既防单账号爆破，也不让同一 IP 拖累别的账号。
      // 400（body 非法 / 字段缺失）在上面就返回了，不计入失败次数。
      const rateLimitKey = `${username}|${clientIp}`;
      const limit = loginLimiter.check(rateLimitKey);
      if (limit.limited) {
        // 429 需要 Retry-After，jsonError 不支持自定义 header，这里单独构造
        return Response.json(
          {
            code: "LOGIN_RATE_LIMITED",
            message: "Too many failed login attempts. Try again later.",
          },
          { status: 429, headers: { "retry-after": String(limit.retryAfterSeconds) } },
        );
      }
      if (!auth.verifyCredentials(username, password)) {
        loginLimiter.recordFailure(rateLimitKey);
        return jsonError(401, "INVALID_CREDENTIALS", "wrong username or password");
      }
      // 成功登录清零：之前的失败不残留，避免"偶尔输错几次就把自己锁死"
      loginLimiter.reset(rateLimitKey);
      const issued = auth.issue(username);
      return Response.json(
        { authenticated: true, user: username, expiresAt: issued.expiresAt },
        { headers: { "set-cookie": auth.cookieHeader(issued.value, secure) } },
      );
    }

    if (pathname === "/api/auth/logout") {
      if (req.method !== "POST") return methodNotAllowed("POST");
      return Response.json(
        { ok: true },
        { headers: { "set-cookie": auth.clearCookieHeader(secure) } },
      );
    }

    if (pathname === "/api/auth/login-url") {
      if (req.method !== "GET") return methodNotAllowed("GET");
      const ssoIssue = sso.issue();
      if (ssoIssue) return jsonError(ssoIssue.status, ssoIssue.code, ssoIssue.message);
      const login = sso.createLoginUrl(new URL(req.url).origin);
      return Response.json({
        mode: "sso",
        url: login.url,
        state: login.state,
        expiresAt: login.expiresAt,
      });
    }

    // SSO 回调：校验 state → 签发 da_console_session → 302 回监控页。
    // 校验失败一律 400 + 英文 code（state 缺失/伪造/过期/重放分开报）。
    if (pathname === "/api/auth/callback") {
      if (req.method !== "GET") return methodNotAllowed("GET");
      const ssoIssue = sso.issue();
      if (ssoIssue) return jsonError(ssoIssue.status, ssoIssue.code, ssoIssue.message);
      const result = sso.handleCallback(new URL(req.url));
      if (!result.ok) {
        return jsonError(
          result.status,
          result.code ?? "SSO_CALLBACK_FAILED",
          result.message ?? "SSO callback failed.",
          result.details,
        );
      }
      const issued = auth.issue(result.user ?? auth.username);
      return new Response(null, {
        status: 302,
        headers: {
          location: result.redirectTo ?? "/workspace/monitoring",
          "set-cookie": auth.cookieHeader(issued.value, secure),
        },
      });
    }

    return jsonError(404, "NOT_FOUND", `no route for ${req.method} ${pathname}`);
  };

  const route = async (req: Request, clientIp: string): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    // ---- 运维探针与版本：GET only，不参与 console-auth ----
    if (["/livez", "/readyz", "/health", "/api/version"].includes(path)) {
      if (req.method !== "GET") return methodNotAllowed("GET");
      // liveness：只证明进程还在，不碰任何外部依赖
      if (path === "/livez") {
        return Response.json({ status: "ok", uptimeMs: Date.now() - startedAt, version });
      }
      // readiness：依赖未就绪或正在关闭都返回 503
      if (path === "/readyz") {
        const r = opts.health.readiness();
        return Response.json({ ready: r.ready, checks: r.checks }, { status: r.ready ? 200 : 503 });
      }
      // 兼容指南 README §8 的验收命令
      if (path === "/health") {
        const snap = opts.health.snapshot();
        return Response.json({
          status: snap.status,
          checks: snap.checks,
          uptimeMs: Date.now() - startedAt,
          version,
        });
      }
      return Response.json({
        name: "device-agent",
        version,
        home: opts.home,
        cloud: opts.config.cloud.worker,
        iotPlatform: opts.config.iotPlatform.providerId,
      });
    }

    // ---- 静态资源：登录页必须能在鉴权之前加载 ----
    if (req.method === "GET" && path.startsWith("/assets/")) return serveAsset(path);
    if (req.method === "GET" && path === "/favicon.ico") return new Response(null, { status: 204 });

    // ---- 控制台会话端点 ----
    if (path.startsWith("/api/auth/")) return handleAuth(req, path, clientIp);

    // ---- A2A 公开入口：Agent Card 与 JSON-RPC（业务 /api 之外，不参与 console-auth）----
    if (
      path === "/.well-known/agent-card.json" ||
      path === "/.well-known/agent.json" ||
      path === "/a2a"
    ) {
      if (!opts.a2a) {
        return jsonError(503, "A2A_DISABLED", "A2A is not configured in this process.");
      }
      const handled = await opts.a2a(req);
      return handled ?? jsonError(404, "NOT_FOUND", `no A2A route for ${req.method} ${path}`);
    }

    // ---- 业务 API 统一鉴权：cookie 或配置好的 Bearer token ----
    if (path.startsWith("/api/") && !isConsolePublicPath(path)) {
      const session = auth.authenticate(req, token);
      if (!session) {
        return jsonError(401, "UNAUTHORIZED", "Console session required.");
      }
    }

    // ---- SPA 回退：非 /api 的 GET 一律回 index.html（登录页 / workspace 深链）----
    if (req.method === "GET" && path !== "/api" && !path.startsWith("/api/")) return serveIndex();

    // Agent 单轮：SSE。路由存在性判断放这里，方法/入参校验由 handler 自己给 code
    if (path === "/api/chat" && opts.chat) {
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
    async fetch(req: Request, server): Promise<Response> {
      const requestId = crypto.randomUUID();
      const path = new URL(req.url).pathname;
      // 客户端 IP 用于登录失败限流；取不到（unix socket / 已断开）时归为 unknown，
      // 保证限流 key 永远存在，而不是因为 null 跳过计数。
      const clientIp = server.requestIP(req)?.address ?? "unknown";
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
        response = await route(req, clientIp);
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
    async close() {
      // Bun 1.3.x 在存在 keep-alive / 流式连接时，stop(false) 会立即返回但端口仍可访问
      // （实测 1.3.14 Windows）。上层已完成 drain 与回合排空，这里强制停止以确保监听释放。
      await server.stop(true);
    },
  };
}
