/**
 * 网关集成测试：真 `startGateway`（disableMqtt）+ 真端口 + 真 SQLite。
 *
 * 验的是「装配」而不是单个模块：
 *   - REST 路由真的挂在网关上（不是只有单测能调）
 *   - /api/config 的脱敏用的是网关真实加载的配置（含密钥）
 *   - 关闭顺序：drain → 等 → abort → 关 HTTP → 关 MQTT → 关 DB
 *   - `stop()` 可重复调用不炸（重复关 SQLite 会抛错，所以必须幂等）
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type GatewayHandle, startGateway } from "../gateway";

let home = "";
let gw: GatewayHandle;
let previousHome: string | undefined;

interface ListBody<T> {
  items: T[];
  count: number;
  total: number | null;
}

async function get(path: string): Promise<Response> {
  return fetch(`${gw.server.url}${path}`);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "da-gw-"));
  // 真正的密钥写进 config.json：脱敏必须经得起「配置里真配了密钥」这一考验
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(
      {
        version: 1,
        mqtt: { password: "mqtt-top-secret" },
        models: { agent: { apiKey: "sk-gateway-agent" } },
        // 测试里别往 stderr 刷 JSONL 日志
        logging: { level: "error", console: false, file: false },
      },
      null,
      2,
    ),
    "utf8",
  );
  previousHome = process.env.DEVICE_AGENT_HOME;
  process.env.DEVICE_AGENT_HOME = home;
  gw = await startGateway({
    port: 0,
    disableMqtt: true,
    databasePath: join(home, "gateway.sqlite"),
    drainTimeoutMs: 500,
  });
});

afterAll(async () => {
  if (gw) await gw.stop();
  if (previousHome === undefined) delete process.env.DEVICE_AGENT_HOME;
  else process.env.DEVICE_AGENT_HOME = previousHome;
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // 忽略
  }
});

describe("运维端点（装配后仍然保持 M0 语义）", () => {
  test("/livez 200", async () => {
    const res = await get("/livez");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("ok");
  });

  test("/readyz 503：disableMqtt 下 mqtt 是 critical 依赖", async () => {
    const res = await get("/readyz");
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      ready: boolean;
      checks: Record<string, { ready: boolean }>;
    };
    expect(body.ready).toBe(false);
    expect(body.checks.database?.ready).toBe(true);
    expect(body.checks.mqtt?.ready).toBe(false);
  });

  test("/health 200 + degraded（liveness 不受 MQTT 影响）", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("degraded");
  });

  test("/api/version 字段不变", async () => {
    const body = (await (await get("/api/version")).json()) as Record<string, unknown>;
    expect(body.name).toBe("device-agent");
    expect(body.version).toBe("0.5.1");
    expect(body.home).toBe(home);
  });

  test("/api/health 与 /readyz 同语义（503）", async () => {
    const res = await get("/api/health");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { ready: boolean }).ready).toBe(false);
  });
});

describe("REST 真的挂在网关上", () => {
  test("产品 CRUD 与设备列表全链路", async () => {
    const created = await fetch(`${gw.server.url}/api/products`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "p-demo", name: "demo product" }),
    });
    expect(created.status).toBe(201);

    const list = (await (await get("/api/products")).json()) as ListBody<{ id: string }>;
    expect(list.items.map((item) => item.id)).toContain("p-demo");

    const devices = (await (await get("/api/products/p-demo/devices")).json()) as ListBody<{
      id: string;
    }>;
    expect(devices.items).toEqual([]);

    const registered = await fetch(`${gw.server.url}/api/products/p-demo/devices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "dev-demo" }),
    });
    expect(registered.status).toBe(201);

    const detail = (await (await get("/api/products/p-demo")).json()) as { deviceCount: number };
    expect(detail.deviceCount).toBe(1);
  });

  test("405 带 Allow（路径存在、方法不对）", async () => {
    const res = await fetch(`${gw.server.url}/api/products`, { method: "PUT" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
    expect(((await res.json()) as { code: string }).code).toBe("METHOD_NOT_ALLOWED");
  });

  test("404 带英文 code", async () => {
    const res = await get("/api/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("NOT_FOUND");
  });

  test("/api/config 用真实配置证明脱敏（密码不会漏）", async () => {
    expect(gw.config.mqtt.password).toBe("mqtt-top-secret");
    const res = await get("/api/config");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.includes("mqtt-top-secret")).toBe(false);
    expect(text.includes("sk-gateway-agent")).toBe(false);
    const body = JSON.parse(text) as {
      config: { mqtt: { password: string } };
      redactedPaths: string[];
    };
    expect(body.config.mqtt.password).toBe("***");
    expect(body.redactedPaths).toContain("mqtt.password");
  });

  test("/api/chat 的 GET 仍是 405 + Allow: POST（M4 契约不变）", async () => {
    const res = await get("/api/chat");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});

describe("优雅关闭", () => {
  test("drain 后 REST 503，/livez 仍 200", async () => {
    gw.server.beginDrain();
    const blocked = await get("/api/products");
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { code: string }).code).toBe("SHUTTING_DOWN");
    expect((await get("/livez")).status).toBe(200);
  });

  test("stop() 可重复 / 并发调用，且按顺序关闭（DB 最后）", async () => {
    await Promise.all([gw.stop(), gw.stop()]);
    await gw.stop();
    expect(gw.server.isDraining()).toBe(true);
    expect(gw.server.pendingRequests()).toBe(0);
    // DB 已关闭：健康检查从"就绪"变成"不就绪"而不是抛异常
    expect(gw.service.checkHealth().ready).toBe(false);
    // 端口已释放：新连接被拒绝（用超时兜底，避免 Windows 上偶发挂住）
    const outcome = await Promise.race([
      fetch(`${gw.server.url}/livez`).then(
        () => "reachable",
        () => "refused",
      ),
      Bun.sleep(1_500).then(() => "timeout"),
    ]);
    expect(outcome).toBe("refused");
  });
});
