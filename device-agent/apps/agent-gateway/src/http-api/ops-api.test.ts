/**
 * 运维接口单测：/api/health（= readyz 语义）与 /api/config（脱敏）。
 *
 * 脱敏是安全红线：断言的是**响应文本里不出现密钥原文**，而不只是某个字段等于 ***。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { DeviceAgentConfigSchema } from "@device-agent/shared/device-agent-config";

import type { ErrorBody } from "./test-support";
import { type ApiFixture, callApi, createApiFixture } from "./test-support";

const secretConfig = DeviceAgentConfigSchema.parse({
  mqtt: { password: "mqtt-top-secret" },
  models: { agent: { apiKey: "sk-live-agent" } },
});

let readyFx: ApiFixture;
let notReadyFx: ApiFixture;

beforeAll(() => {
  readyFx = createApiFixture({ config: secretConfig });
  notReadyFx = createApiFixture({ ready: false });
});

afterAll(() => {
  readyFx.dispose();
  notReadyFx.dispose();
});

interface HealthBody {
  status: string;
  ready: boolean;
  checks: Record<string, { ready: boolean }>;
  uptimeMs: number;
  version: string;
}

interface ConfigBody {
  config: {
    mqtt: { password: string; brokerUrl: string };
    models: { agent: { apiKey: string } };
  };
  redactedPaths: string[];
  version: string;
  home: string;
}

describe("GET /api/health", () => {
  test("依赖就绪 → 200 + status ok + ready true", async () => {
    const { status, json } = await callApi<HealthBody>(readyFx.router, "GET", "/api/health");
    expect(status).toBe(200);
    expect(json.ready).toBe(true);
    expect(json.status).toBe("ok");
    expect(json.checks.database?.ready).toBe(true);
    expect(json.version).toBe("0.5.1");
    expect(json.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  test("依赖未就绪 → 503 + status degraded（与 /readyz 同语义）", async () => {
    const { status, json } = await callApi<HealthBody>(notReadyFx.router, "GET", "/api/health");
    expect(status).toBe(503);
    expect(json.ready).toBe(false);
    expect(json.status).toBe("degraded");
  });

  test("方法不对 → 405 + Allow: GET", async () => {
    const { status, headers, json } = await callApi<ErrorBody>(
      readyFx.router,
      "POST",
      "/api/health",
    );
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET");
    expect(json.code).toBe("METHOD_NOT_ALLOWED");
  });
});

describe("GET /api/config（必须脱敏）", () => {
  test("apiKey / password 打码，非敏感字段保留", async () => {
    const { status, json, text } = await callApi<ConfigBody>(readyFx.router, "GET", "/api/config");
    expect(status).toBe(200);
    expect(json.config.mqtt.password).toBe("***");
    expect(json.config.models.agent.apiKey).toBe("***");
    expect(json.config.mqtt.brokerUrl).toBe("mqtt://127.0.0.1:1884");
    // 整段响应里不得出现密钥原文
    expect(text.includes("mqtt-top-secret")).toBe(false);
    expect(text.includes("sk-live-agent")).toBe(false);
  });

  test("redactedPaths 明确指出哪些字段被打码", async () => {
    const { json } = await callApi<ConfigBody>(readyFx.router, "GET", "/api/config");
    expect(json.redactedPaths).toContain("mqtt.password");
    expect(json.redactedPaths).toContain("models.agent.apiKey");
    expect(json.redactedPaths).not.toContain("mqtt.brokerUrl");
  });

  test("没配的密钥保持空字符串（可区分「没配」与「配了打码」）", async () => {
    const { json } = await callApi<ConfigBody>(readyFx.router, "GET", "/api/config");
    const masked = json.config as unknown as { models: { vision: { apiKey: string } } };
    expect(masked.models.vision.apiKey).toBe("");
  });

  test("PUT 未实现 → 501 CONFIG_UPDATE_UNSUPPORTED（不假装写成功）", async () => {
    const { status, json } = await callApi<ErrorBody>(readyFx.router, "PUT", "/api/config", {});
    expect(status).toBe(501);
    expect(json.code).toBe("CONFIG_UPDATE_UNSUPPORTED");
  });

  test("DELETE → 405 + Allow: GET, PUT", async () => {
    const { status, headers } = await callApi<ErrorBody>(readyFx.router, "DELETE", "/api/config");
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET, PUT");
  });
});
