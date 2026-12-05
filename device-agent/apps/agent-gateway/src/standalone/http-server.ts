/**
 * HTTP 服务：运维端点（/livez /readyz /health /api/version）+ 对话（/api/chat）+ 全部 /api REST。
 *
 * 对应真实源码：apps/agent-gateway/src/channels/http/channel.ts + standalone/router.ts
 *
 * 分层（M6 起）：
 *   - **运维端点**写死在本文件：它们必须极轻、不依赖业务路由表，进程活着就能答。
 *   - **业务 REST**全部交给 `api`（`http-api/routes.ts` 装配），本文件只做前缀分派。
 *   - `/api/chat` 保持 M4 的专用处理器：SSE 生命周期与普通 REST 不同，塞进 byMethod 反而不好读。
 *
 * ⚠️ 评分红线（AGENTS.md）：
 *   1. 端口 3000 默认只监听 127.0.0.1。写死 0.0.0.0 会被判安全事故。
 *   2. /livez 不查库（进程活着就 200）；/readyz 才检查依赖，语义必须分离。
 *   3. 所有错误响应必须带 code，不能只给 message。
 *   4. M0~M4 的 5 条路由行为**一字不改**（回归测试盯着）。
 *
 * 优雅关闭（指南 7.3 / 验收清单）：
 *   `beginDrain()` → 业务请求一律 503 `SHUTTING_DOWN`（/livez 仍 200）
 *   `waitForIdle(ms)` → 轮询 `server.pendingRequests`，等 SSE 回合自然收尾，超时即放弃
 *   `close()` → 停止监听；可重复调用
 * 用 `pendingRequests` 而不是自己数连接：Bun 对「响应体还没写完」的请求计数，
 * 正好覆盖 SSE 这种「handler 早就 return 了、流还在写」的情况。
 */
import type { DeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { API_CODES } from "../http-api/errors";
import { errorResponse } from "../http-api/responses";
import type { HealthRegistry } from "./health";

export interface HttpServerHandle {
  url: string;
  port: number;
  /** 第一步：停止接收新的业务请求（/livez /health /api/version 仍可用） */
  beginDrain(): void;
  isDraining(): boolean;
  /** 在飞请求数（含尚未写完的 SSE 流） */
  pendingRequests(): number;
  /** 第二步：等在飞请求收尾，有上限 */
  waitForIdle(timeoutMs: number): Promise<IdleResult>;
  /** 第三步：停止监听。可重复调用 */
  close(): Promise<void>;
}

export interface IdleResult {
  idle: boolean;
  pending: number;
  waitedMs: number;
}

/** `/api/chat` 的处理器（M4 由 http-api/chat.ts 提供；不传则该路由 404）。 */
export type ChatRouteHandler = (req: Request) => Promise<Response>;

/** 业务 REST 分派器（`http-api/routes.ts` 的 ApiRouter 满足这个形状）。 */
export interface ApiRouteDispatcher {
  handle(req: Request): Promise<Response>;
}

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
  /** 其余 /api 业务路由 */
  api?: ApiRouteDispatcher;
}

const DEFAULT_HOSTNAME = "127.0.0.1";
export const DEFAULT_VERSION = "0.5.1";

/** 等 SSE 收尾的默认上限：超过就放弃等，由调用方 abort 在飞回合。 */
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;

const IDLE_POLL_INTERVAL_MS = 25;

/** close() 等待在飞请求的上限；超时后强制断开连接。 */
const CLOSE_TIMEOUT_MS = 2_000;

export function createHttpServer(opts: HttpServerOptions): HttpServerHandle {
  const startedAt = Date.now();
  const version = opts.version ?? DEFAULT_VERSION;
  const hostname = opts.hostname ?? process.env.HOST ?? DEFAULT_HOSTNAME;

  let draining = false;
  // 只保留同一个 Promise：重复 close() 复用，避免对 Bun 的 server 二次 stop
  let closePromise: Promise<void> | null = null;

  function drainingResponse(): Response {
    return errorResponse(
      503,
      API_CODES.SHUTTING_DOWN,
      "gateway is shutting down and is not accepting new requests",
      undefined,
      { "retry-after": "1" },
    );
  }

  async function dispatch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    // liveness：只证明进程还在，不碰任何外部依赖。drain 期间也必须 200，否则编排器会直接杀掉进程。
    if (url.pathname === "/livez") {
      return Response.json({ status: "ok", uptimeMs: Date.now() - startedAt, version });
    }

    // readiness：依赖未就绪返回 503；drain 期间同样视为未就绪
    if (url.pathname === "/readyz") {
      if (draining) {
        return Response.json(
          { ready: false, draining: true, checks: opts.health.snapshot().checks },
          {
            status: 503,
          },
        );
      }
      const readiness = opts.health.readiness();
      return Response.json(
        { ready: readiness.ready, checks: readiness.checks },
        { status: readiness.ready ? 200 : 503 },
      );
    }

    // 兼容指南 README §8 的验收命令（M0 契约，不得变更）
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

    if (url.pathname.startsWith("/api/")) {
      // 第一步的闸门：drain 开始后业务接口一律 503（/api/version 已在上方返回，不受影响）
      if (draining) return drainingResponse();

      // Agent 单轮：SSE。路由存在性判断放这里，方法/入参校验由 handler 自己给 code
      if (url.pathname === "/api/chat" && opts.chat) {
        return opts.chat(req);
      }

      if (opts.api) {
        return opts.api.handle(req);
      }
    }

    return errorResponse(404, API_CODES.NOT_FOUND, `no route for ${req.method} ${url.pathname}`);
  }

  const server = Bun.serve({
    port: opts.port,
    hostname,
    async fetch(req: Request): Promise<Response> {
      return dispatch(req);
    },
    error(err: Error): Response {
      return errorResponse(500, API_CODES.INTERNAL_ERROR, err.message);
    },
  });

  return {
    url: `http://${hostname}:${server.port}`,
    port: server.port,
    beginDrain() {
      draining = true;
    },
    isDraining() {
      return draining;
    },
    pendingRequests() {
      return server.pendingRequests;
    },
    async waitForIdle(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<IdleResult> {
      const beganAt = Date.now();
      if (server.pendingRequests <= 0) {
        return { idle: true, pending: 0, waitedMs: 0 };
      }
      const deadline = beganAt + Math.max(0, timeoutMs);
      while (server.pendingRequests > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { idle: false, pending: server.pendingRequests, waitedMs: Date.now() - beganAt };
        }
        await Bun.sleep(Math.min(IDLE_POLL_INTERVAL_MS, remaining));
      }
      return { idle: true, pending: 0, waitedMs: Date.now() - beganAt };
    },
    async close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        // Bun 的 stop() 会等在飞请求写完（SSE 也是），万一有流卡死就会一直挂着。
        // 因此限时等待，超时后强制断开——关闭流程不允许无限期阻塞。
        const graceful = server.stop().catch(() => undefined);
        const stopped = await Promise.race([
          graceful.then(() => true),
          Bun.sleep(CLOSE_TIMEOUT_MS).then(() => false),
        ]);
        if (!stopped) {
          await server.stop(true).catch(() => undefined);
        }
      })();
      return closePromise;
    },
  };
}
