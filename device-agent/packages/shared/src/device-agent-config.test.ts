import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyModelEnvOverrides,
  loadDefaultDeviceAgentConfig,
  loadDeviceAgentConfig,
  resolveDeviceAgentConfigPath,
} from "./device-agent-config";

interface WrittenConfig {
  models: { agent: { apiKey: string; provider: string } };
}

function withTempHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "device-agent-config-"));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("applyModelEnvOverrides", () => {
  test("DEVICE_AGENT_MODEL_* 覆盖 provider / baseUrl / apiKey / model，其余字段保持", () => {
    const base = loadDefaultDeviceAgentConfig();
    const config = applyModelEnvOverrides(base, {
      DEVICE_AGENT_MODEL_PROVIDER: "openai",
      DEVICE_AGENT_MODEL_BASE_URL: "https://api.example.com/v1",
      DEVICE_AGENT_MODEL_ID: "gpt-4o-mini",
      DEVICE_AGENT_MODEL_API_KEY: "sk-test",
    });

    expect(config.models.agent.provider).toBe("openai");
    expect(config.models.agent.baseUrl).toBe("https://api.example.com/v1");
    expect(config.models.agent.model).toBe("gpt-4o-mini");
    expect(config.models.agent.apiKey).toBe("sk-test");
    // 未覆盖的字段保持默认
    expect(config.models.agent.temperature).toBe(base.models.agent.temperature);
    expect(config.models.agent.maxTokens).toBe(base.models.agent.maxTokens);
    expect(config.models.vision).toEqual(base.models.vision);
  });

  test("DEVICE_AGENT_MODEL_TEMPERATURE / MAX_TOKENS 生效", () => {
    const config = applyModelEnvOverrides(loadDefaultDeviceAgentConfig(), {
      DEVICE_AGENT_MODEL_TEMPERATURE: "1.5",
      DEVICE_AGENT_MODEL_MAX_TOKENS: "4096",
    });

    expect(config.models.agent.temperature).toBe(1.5);
    expect(config.models.agent.maxTokens).toBe(4096);
  });

  test("OPENAI_* 别名在 provider=openai 时生效", () => {
    const config = applyModelEnvOverrides(loadDefaultDeviceAgentConfig(), {
      DEVICE_AGENT_MODEL_PROVIDER: "openai",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      OPENAI_MODEL: "gpt-4o",
      OPENAI_API_KEY: "sk-openai",
    });

    expect(config.models.agent.baseUrl).toBe("https://api.openai.com/v1");
    expect(config.models.agent.model).toBe("gpt-4o");
    expect(config.models.agent.apiKey).toBe("sk-openai");
  });

  test("配置本身是 openai 时也认 OPENAI_* 别名", () => {
    const base = loadDefaultDeviceAgentConfig();
    base.models.agent.provider = "openai";

    const config = applyModelEnvOverrides(base, { OPENAI_API_KEY: "sk-openai" });

    expect(config.models.agent.apiKey).toBe("sk-openai");
  });

  test("DEVICE_AGENT_MODEL_* 优先于 OPENAI_*", () => {
    const config = applyModelEnvOverrides(loadDefaultDeviceAgentConfig(), {
      DEVICE_AGENT_MODEL_PROVIDER: "openai",
      DEVICE_AGENT_MODEL_BASE_URL: "https://device.example.com/v1",
      DEVICE_AGENT_MODEL_ID: "device-model",
      DEVICE_AGENT_MODEL_API_KEY: "sk-device",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      OPENAI_MODEL: "openai-model",
      OPENAI_API_KEY: "sk-openai",
    });

    expect(config.models.agent.baseUrl).toBe("https://device.example.com/v1");
    expect(config.models.agent.model).toBe("device-model");
    expect(config.models.agent.apiKey).toBe("sk-device");
  });

  test("provider 不是 openai 时忽略 OPENAI_* 别名", () => {
    const config = applyModelEnvOverrides(loadDefaultDeviceAgentConfig(), {
      OPENAI_API_KEY: "sk-openai",
    });

    expect(config.models.agent.provider).toBe("mock");
    expect(config.models.agent.apiKey).toBe("");
  });

  test("非法 provider / temperature / maxTokens 被忽略", () => {
    const base = loadDefaultDeviceAgentConfig();
    const config = applyModelEnvOverrides(base, {
      DEVICE_AGENT_MODEL_PROVIDER: "anthropic",
      DEVICE_AGENT_MODEL_TEMPERATURE: "9",
      DEVICE_AGENT_MODEL_MAX_TOKENS: "-5",
    });

    expect(config.models.agent.provider).toBe("mock");
    expect(config.models.agent.temperature).toBe(base.models.agent.temperature);
    expect(config.models.agent.maxTokens).toBe(base.models.agent.maxTokens);
  });

  test("temperature / maxTokens 非数字或非整数也忽略", () => {
    const base = loadDefaultDeviceAgentConfig();
    const config = applyModelEnvOverrides(base, {
      DEVICE_AGENT_MODEL_TEMPERATURE: "hot",
      DEVICE_AGENT_MODEL_MAX_TOKENS: "1.5",
    });

    expect(config.models.agent.temperature).toBe(base.models.agent.temperature);
    expect(config.models.agent.maxTokens).toBe(base.models.agent.maxTokens);
  });

  test("没有环境变量时等于默认值（且不修改入参）", () => {
    const base = loadDefaultDeviceAgentConfig();
    const config = applyModelEnvOverrides(base, {});

    expect(config).toEqual(loadDefaultDeviceAgentConfig());
    expect(config.models.agent).toEqual(base.models.agent);
  });

  test("覆盖时返回新对象，不修改入参", () => {
    const base = loadDefaultDeviceAgentConfig();
    const config = applyModelEnvOverrides(base, { DEVICE_AGENT_MODEL_API_KEY: "sk-test" });

    expect(config).not.toBe(base);
    expect(base.models.agent.apiKey).toBe("");
  });
});

describe("loadDeviceAgentConfig", () => {
  test("环境变量覆盖生效，且 apiKey 不写进 config.json", () => {
    withTempHome((home) => {
      const loaded = loadDeviceAgentConfig(home, {
        env: {
          DEVICE_AGENT_MODEL_PROVIDER: "openai",
          DEVICE_AGENT_MODEL_BASE_URL: "https://api.example.com/v1",
          DEVICE_AGENT_MODEL_ID: "gpt-4o-mini",
          DEVICE_AGENT_MODEL_API_KEY: "sk-test",
        },
      });

      expect(loaded.seeded).toBe(true);
      expect(loaded.issues).toEqual([]);
      expect(loaded.config.models.agent.provider).toBe("openai");
      expect(loaded.config.models.agent.model).toBe("gpt-4o-mini");
      expect(loaded.config.models.agent.apiKey).toBe("sk-test");

      const written = readFileSync(resolveDeviceAgentConfigPath(home), "utf8");
      expect(written).not.toContain("sk-test");
      expect((JSON.parse(written) as WrittenConfig).models.agent.provider).toBe("mock");
    });
  });

  test("config.json 损坏回退默认值时仍应用环境变量覆盖", () => {
    withTempHome((home) => {
      writeFileSync(resolveDeviceAgentConfigPath(home), "{ not json", "utf8");

      const loaded = loadDeviceAgentConfig(home, {
        env: {
          DEVICE_AGENT_MODEL_PROVIDER: "openai",
          DEVICE_AGENT_MODEL_API_KEY: "sk-test",
          DEVICE_AGENT_MODEL_ID: "gpt-4o-mini",
        },
      });

      expect(loaded.issues.length).toBe(1);
      expect(loaded.config.models.agent.provider).toBe("openai");
      expect(loaded.config.models.agent.apiKey).toBe("sk-test");
      expect(loaded.config.models.agent.model).toBe("gpt-4o-mini");
    });
  });

  test("applyEnvOverrides=false 时不读环境变量（写盘路径用）", () => {
    withTempHome((home) => {
      const loaded = loadDeviceAgentConfig(home, {
        applyEnvOverrides: false,
        env: { DEVICE_AGENT_MODEL_PROVIDER: "openai", DEVICE_AGENT_MODEL_API_KEY: "sk-test" },
      });

      expect(loaded.config.models.agent.provider).toBe("mock");
      expect(loaded.config.models.agent.apiKey).toBe("");
    });
  });
});
