/**
 * 运维接口单测：/api/health（= readyz 语义）与 /api/config（脱敏）。
 *
 * 脱敏是安全红线：断言的是**响应文本里不出现密钥原文**，而不只是某个字段等于 ***。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

  test("PUT 写入 config.json，但明确要求重启", async () => {
    const fx = createApiFixture({ config: secretConfig });
    try {
      const { status, json } = await callApi<{
        ok: boolean;
        restartRequired: boolean;
        config: ConfigBody["config"];
      }>(fx.router, "PUT", "/api/config", {
        mqtt: { brokerUrl: "mqtt://127.0.0.1:1999" },
      });
      expect(status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.restartRequired).toBe(true);
      // 响应永远脱敏
      expect(json.config.models.agent.apiKey).toBe("***");
      const written = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
      expect(written.mqtt.brokerUrl).toBe("mqtt://127.0.0.1:1999");
      // 没提交的密钥必须保留原值，不能被 patch 覆盖
      expect(written.mqtt.password).toBe("mqtt-top-secret");
      expect(written.models.agent.apiKey).toBe("sk-live-agent");
    } finally {
      fx.dispose();
    }
  });

  test("PUT 可以更新密钥；null 表示清除，*** 必须拒绝", async () => {
    const fx = createApiFixture({ config: secretConfig });
    try {
      const ok = await callApi<{ ok: boolean }>(fx.router, "PUT", "/api/config", {
        models: { agent: { apiKey: "sk-new" } },
      });
      expect(ok.status).toBe(200);
      let written = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
      expect(written.models.agent.apiKey).toBe("sk-new");

      const clear = await callApi<{ ok: boolean }>(fx.router, "PUT", "/api/config", {
        mqtt: { password: null },
      });
      expect(clear.status).toBe(200);
      written = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
      expect(written.mqtt.password).toBe("");

      const masked = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {
        models: { agent: { apiKey: "***" } },
      });
      expect(masked.status).toBe(400);
      expect(masked.json.code).toBe("CONFIG_SECRET_MASKED");
      written = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
      expect(written.models.agent.apiKey).toBe("sk-new");
    } finally {
      fx.dispose();
    }
  });

  test("PUT 拒绝未知域 / 未知字段 / 越界值 / 空 patch", async () => {
    const fx = createApiFixture({ config: secretConfig });
    try {
      const unknownDomain = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {
        cloud: { worker: "cloud-api" },
      });
      expect(unknownDomain.status).toBe(400);
      expect(unknownDomain.json.code).toBe("VALIDATION_FAILED");

      const unknownField = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {
        mqtt: { mqqt: true },
      });
      expect(unknownField.status).toBe(400);

      const badValue = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {
        mqtt: { keepAliveSeconds: 1 },
      });
      expect(badValue.status).toBe(400);

      const empty = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {});
      expect(empty.status).toBe(400);
      expect(empty.json.code).toBe("NO_FIELDS_TO_UPDATE");
    } finally {
      fx.dispose();
    }
  });

  test("PUT permissions.tools 是工具开关的持久化入口", async () => {
    const fx = createApiFixture({ config: secretConfig });
    try {
      const { status } = await callApi(fx.router, "PUT", "/api/config", {
        permissions: { tools: ["list_devices", "use_command"] },
      });
      expect(status).toBe(200);
      const written = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
      expect(written.permissions.tools).toEqual(["list_devices", "use_command"]);
    } finally {
      fx.dispose();
    }
  });

  test("DELETE → 405 + Allow: GET, PUT", async () => {
    const { status, headers } = await callApi<ErrorBody>(readyFx.router, "DELETE", "/api/config");
    expect(status).toBe(405);
    expect(headers.get("allow")).toBe("GET, PUT");
  });
});

test("DeepSeek settings pin the host, mask the secret and isolate credentials across providers", async () => {
  const fx = createApiFixture({ config: secretConfig });
  try {
    const put = (agent: Record<string, unknown>) =>
      callApi<ConfigBody>(fx.router, "PUT", "/api/config", { models: { agent } });
    const first = await put({ provider: "deepseek", baseUrl: "https://example.org" });
    expect(first.json.config.models.agent).toMatchObject({
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-flash",
      apiKey: "",
    });
    const saved = await put({ apiKey: "test-only-ds-token" });
    expect(saved.json.config.models.agent.apiKey).toBe("***");
    expect(saved.text).not.toContain("test-only-ds-token");
    expect((await put({ provider: "openai" })).json.config.models.agent.apiKey).toBe("");
    expect(
      (
        await callApi(fx.router, "POST", "/api/config/test-model", {
          provider: "deepseek",
          model: "other",
        })
      ).status,
    ).toBe(400);
  } finally {
    fx.dispose();
  }
});

test("custom endpoints isolate credentials and support keyless local chat", async () => {
  const fx = createApiFixture({ config: secretConfig });
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { model?: string; thinking?: unknown };
      if (
        new URL(req.url).pathname !== "/v1/chat/completions" ||
        req.headers.get("authorization") !== "Bearer local" ||
        body.model !== "demo" ||
        body.thinking
      )
        return new Response(null, { status: 400 });
      return Response.json({ choices: [{ message: { content: "OK" } }] });
    },
  });
  try {
    const put = (agent: Record<string, unknown>) =>
      callApi<ConfigBody>(fx.router, "PUT", "/api/config", { models: { agent } });
    const cloud = {
      provider: "custom-cloud",
      model: "acme/chat",
      baseUrl: "https://one.example/v1/",
    };
    const one = await put({ ...cloud, apiKey: "test-only-cloud" });
    expect(one.status).toBe(200);
    expect(one.json.config.models.agent.apiKey).toBe("***");
    expect(
      (await put({ ...cloud, baseUrl: "https://two.example/v1" })).json.config.models.agent.apiKey,
    ).toBe("");
    expect((await put({ ...cloud, baseUrl: "http://two.example/v1" })).status).toBe(400);
    expect((await put({ ...cloud, provider: "custom-local" })).status).toBe(400);
    const local = {
      provider: "custom-local",
      model: "demo",
      baseUrl: fake.url.href + "v1/chat/completions",
    };
    const saved = await put(local);
    expect(saved.json.config.models.agent).toMatchObject({
      apiKey: "",
      baseUrl: fake.url.href + "v1",
      model: "demo",
    });
    const probe = await callApi<{ ok: boolean }>(
      fx.router,
      "POST",
      "/api/config/test-model",
      local,
    );
    expect(probe.json.ok).toBe(true);
  } finally {
    fake.stop(true);
    fx.dispose();
  }
});

test("private demo MQTT cannot be overwritten by model settings or browser autofill", async () => {
  const fx = createApiFixture({ managedDemoMqtt: true });
  try {
    const config = await callApi<{ managedDemoMqtt: boolean }>(fx.router, "GET", "/api/config");
    expect(config.json.managedDemoMqtt).toBe(true);
    const invalid = await callApi<ErrorBody>(fx.router, "PUT", "/api/config", {
      mqtt: { password: "test-autofill" },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json.code).toBe("DEMO_MQTT_MANAGED");
    const saved = await callApi(fx.router, "PUT", "/api/config", {
      models: { agent: { provider: "deepseek", apiKey: "test-only" } },
    });
    expect(saved.status).toBe(200);
    const file = JSON.parse(readFileSync(join(fx.dir, "config.json"), "utf8"));
    expect(file.models.agent.provider).toBe("deepseek");
    expect(file.mqtt.password).toBe("");
  } finally {
    fx.dispose();
  }
});
