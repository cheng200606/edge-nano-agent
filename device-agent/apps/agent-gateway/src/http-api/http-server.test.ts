/**
 * HTTP 服务层测试（真端口、0 号端口自动分配）。
 *
 * 这里守两件事：
 *   1. **M0~M4 的 5 条路由行为不变**（/livez /readyz /health /api/version /api/chat）
 *      —— 包括「方法校验由 /api/chat 的 handler 自己做」这条既有分工。
 *   2. **优雅关闭的第一、二步**：drain 期间新业务请求 503、/livez 仍 200、
 *      `waitForIdle` 真的会等 SSE 流写完，并且有上限。
 *
 * 用真实的 Bun.serve + fetch，而不是直接调 dispatch：
 * `pendingRequests`、SSE 流式语义、Allow 头这些只有过一遍网络栈才能证明。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { createHealthRegistry } from "../standalone/health";
import {
  type ChatRouteHandler,
  createHttpServer,
  type HttpServerHandle,
} from "../standalone/http-server";
import { jsonResponse } from "./responses";

const encoder = new TextEncoder();
const sseResolvers: Array<() => void> = [];
let readyFlag = true;
let dir = "";
let srvA: HttpServerHandle;
let srvB: HttpServerHandle;

/** 假 chat：POST 返回一段需要手动 release 的 SSE；其它方法自己回 405（模拟 chat.ts 的既有分工）。 */
const fakeChat: ChatRouteHandler = async (req) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ code: "METHOD_NOT_ALLOWED", message: "use POST" }), {
      status: 405,
      headers: { "content-type": "application/json", allow: "POST" },
    });
  }
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('event: delta\ndata: {"kind":"delta"}\n\n'));
      await new Promise<void>((resolve) => {
        sseResolvers.push(resolve);
      });
      controller.enqueue(encoder.encode('event: done\ndata: {"kind":"done"}\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
};

function makeServer(): HttpServerHandle {
  const health = createHealthRegistry();
  health.register("probe", () => ({ ready: readyFlag }), { critical: true });
  return createHttpServer({
    port: 0,
    health,
    home: dir,
    config: loadDefaultDeviceAgentConfig(),
    version: "0.5.1",
    chat: fakeChat,
    api: {
      handle: async (req) =>
        jsonResponse({ via: "api", path: new URL(req.url).pathname, method: req.method }),
    },
  });
}

function releaseAllSse(): void {
  while (sseResolvers.length > 0) sseResolvers.shift()?.();
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const beganAt = Date.now();
  while (!predicate()) {
    if (Date.now() - beganAt > timeoutMs) throw new Error("waitUntil timed out");
    await Bun.sleep(10);
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "da-http-"));
  srvA = makeServer();
  srvB = makeServer();
});

afterAll(async () => {
  releaseAllSse();
  await srvA.close();
  await srvB.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 忽略
  }
});

describe("既有 5 条路由（零回归）", () => {
  test("/livez 200，不碰任何依赖", async () => {
    const res = await fetch(`${srvA.url}/livez`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; uptimeMs: number; version: string };
    expect(body.status).toBe("ok");
    expect(body.version).toBe("0.5.1");
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  test("/readyz 依赖就绪 → 200 + checks", async () => {
    readyFlag = true;
    const res = await fetch(`${srvA.url}/readyz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ready: boolean; checks: Record<string, unknown> };
    expect(body.ready).toBe(true);
    expect(body.checks.probe).toBeDefined();
  });

  test("/readyz 依赖未就绪 → 503", async () => {
    readyFlag = false;
    const res = await fetch(`${srvA.url}/readyz`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { ready: boolean }).ready).toBe(false);
  });

  test("/health 是 liveness：依赖挂了也 200，只是 status=degraded", async () => {
    readyFlag = false;
    const res = await fetch(`${srvA.url}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; version: string; uptimeMs: number };
    expect(body.status).toBe("degraded");
    expect(body.version).toBe("0.5.1");
    readyFlag = true;
  });

  test("/api/version 字段不变", async () => {
    const res = await fetch(`${srvA.url}/api/version`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.name).toBe("device-agent");
    expect(body.version).toBe("0.5.1");
    expect(body.home).toBe(dir);
    expect(body.cloud).toBe("standalone");
    expect(body.iotPlatform).toBe("default");
  });

  test("/api/chat POST 原样透传 SSE 流", async () => {
    const res = await fetch(`${srvA.url}/api/chat`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await waitUntil(() => sseResolvers.length > 0);
    releaseAllSse();
    const text = await res.text();
    expect(text).toContain("event: delta");
    expect(text).toContain("event: done");
  });

  test("/api/chat 的 405 仍由 handler 自己给（服务层不抢）", async () => {
    const res = await fetch(`${srvA.url}/api/chat`);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(((await res.json()) as { code: string }).code).toBe("METHOD_NOT_ALLOWED");
  });

  test("其它 /api 路径交给路由表（api dispatcher）", async () => {
    const res = await fetch(`${srvA.url}/api/products`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { via: string }).via).toBe("api");
  });

  test("完全没匹配的路径 → 404 + code（文案保持 M0 的格式）", async () => {
    const res = await fetch(`${srvA.url}/other`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("NOT_FOUND");
    expect(body.message).toBe("no route for GET /other");
  });
});

describe("优雅关闭：drain 与 waitForIdle", () => {
  test("drain 后业务请求 503，但 /livez /health /api/version 仍可用", async () => {
    readyFlag = true;
    srvA.beginDrain();
    expect(srvA.isDraining()).toBe(true);

    const blocked = await fetch(`${srvA.url}/api/products`);
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("retry-after")).toBe("1");
    const blockedBody = (await blocked.json()) as { code: string };
    expect(blockedBody.code).toBe("SHUTTING_DOWN");

    expect((await fetch(`${srvA.url}/livez`)).status).toBe(200);
    expect((await fetch(`${srvA.url}/health`)).status).toBe(200);
    expect((await fetch(`${srvA.url}/api/version`)).status).toBe(200);
    // readiness 在 drain 期间必须为 false，否则负载均衡还会继续发新连接
    const readyz = await fetch(`${srvA.url}/readyz`);
    expect(readyz.status).toBe(503);
    expect(((await readyz.json()) as { draining: boolean }).draining).toBe(true);
  });

  test("waitForIdle 会等 SSE 流写完（不是看 handler 是否返回）", async () => {
    const res = await fetch(`${srvB.url}/api/chat`, { method: "POST" });
    await waitUntil(() => sseResolvers.length > 0);
    expect(srvB.pendingRequests()).toBeGreaterThan(0);

    let settled = false;
    const waiting = srvB.waitForIdle(2_000).then((result) => {
      settled = true;
      return result;
    });
    await Bun.sleep(60);
    // 流还开着，必须还没等到
    expect(settled).toBe(false);

    releaseAllSse();
    const idle = await waiting;
    expect(idle.idle).toBe(true);
    expect(idle.pending).toBe(0);
    expect(idle.waitedMs).toBeGreaterThanOrEqual(40);
    await res.text();
  });

  test("waitForIdle 有上限：流卡死时超时返回 idle:false", async () => {
    const res = await fetch(`${srvB.url}/api/chat`, { method: "POST" });
    await waitUntil(() => sseResolvers.length > 0);
    const result = await srvB.waitForIdle(80);
    expect(result.idle).toBe(false);
    expect(result.pending).toBeGreaterThan(0);
    expect(result.waitedMs).toBeGreaterThanOrEqual(70);
    releaseAllSse();
    await res.text();
  });

  test("没有在飞请求时 waitForIdle 立即返回", async () => {
    const result = await srvB.waitForIdle(1_000);
    expect(result.idle).toBe(true);
    expect(result.waitedMs).toBeLessThan(100);
  });

  test("close() 可重复调用（共享同一个 Promise，不会二次 stop）", async () => {
    const results = await Promise.all([srvA.close(), srvA.close(), srvA.close()]);
    expect(results.length).toBe(3);
    await srvA.close();
  });
});
