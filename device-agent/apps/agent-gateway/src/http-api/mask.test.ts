/**
 * 配置脱敏单测。
 *
 * 验收口径：`GET /api/config` 的 body 里**不能出现任何密钥原文**，
 * 且要能区分「配了但打码」与「没配」。
 */
import { describe, expect, test } from "bun:test";

import { DeviceAgentConfigSchema } from "@device-agent/shared/device-agent-config";

import { MASKED_VALUE, maskSecrets } from "./mask";

const config = DeviceAgentConfigSchema.parse({
  mqtt: { password: "mqtt-secret" },
  models: {
    agent: { apiKey: "sk-agent-secret" },
    vision: { apiKey: "sk-vision-secret" },
    decision: { apiKey: "" },
  },
  iotPlatform: { config: { apiKey: "platform-secret", region: "cn-north" } },
});

describe("maskSecrets", () => {
  test("把任意深度的 apiKey / password 打码", () => {
    const { value } = maskSecrets(config);
    const masked = value as {
      mqtt: { password: string };
      models: { agent: { apiKey: string }; vision: { apiKey: string } };
      iotPlatform: { config: { apiKey: string; region: string } };
    };
    expect(masked.mqtt.password).toBe(MASKED_VALUE);
    expect(masked.models.agent.apiKey).toBe(MASKED_VALUE);
    expect(masked.models.vision.apiKey).toBe(MASKED_VALUE);
    // 自由 record 里的密钥也要打码
    expect(masked.iotPlatform.config.apiKey).toBe(MASKED_VALUE);
    // 非密钥字段原样保留
    expect(masked.iotPlatform.config.region).toBe("cn-north");
  });

  test("空字符串保持空（没配 ≠ 配了），且不进 redactedPaths", () => {
    const { value, redactedPaths } = maskSecrets(config);
    const masked = value as { models: { decision: { apiKey: string } } };
    expect(masked.models.decision.apiKey).toBe("");
    expect(redactedPaths).not.toContain("models.decision.apiKey");
  });

  test("redactedPaths 精确列出被打码的路径", () => {
    const { redactedPaths } = maskSecrets(config);
    expect(redactedPaths).toContain("mqtt.password");
    expect(redactedPaths).toContain("models.agent.apiKey");
    expect(redactedPaths).toContain("models.vision.apiKey");
    expect(redactedPaths).toContain("iotPlatform.config.apiKey");
    expect(redactedPaths.length).toBe(4);
  });

  test("不修改入参（配置是运行期唯一事实，脱敏只产新树）", () => {
    const before = JSON.stringify(config);
    maskSecrets(config);
    expect(JSON.stringify(config)).toBe(before);
    expect(config.mqtt.password).toBe("mqtt-secret");
  });

  test("数组里的对象也会被打码，且路径带下标", () => {
    const { value, redactedPaths } = maskSecrets({
      providers: [
        { name: "a", token: "t-1" },
        { name: "b", token: "t-2" },
      ],
    });
    expect(value).toEqual({
      providers: [
        { name: "a", token: MASKED_VALUE },
        { name: "b", token: MASKED_VALUE },
      ],
    });
    expect(redactedPaths).toEqual(["providers[0].token", "providers[1].token"]);
  });

  test("序列化后的文本里不含任何密钥原文", () => {
    const text = JSON.stringify(maskSecrets(config).value);
    for (const secret of [
      "mqtt-secret",
      "sk-agent-secret",
      "sk-vision-secret",
      "platform-secret",
    ]) {
      expect(text.includes(secret)).toBe(false);
    }
  });
});
