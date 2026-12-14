/**
 * 配置加载：播种 → 读取 → 校验 → 非 strict 回退。
 *
 * 对应真实源码：packages/shared/src/device-agent-config.ts
 * 三个必须保持的行为：
 *   1. 首次启动没有 config.json 是正常状态，写入默认值而不是报错
 *   2. 配置坏掉时回退默认值并返回 issues（否则用户进不了控制台修）
 *   3. 环境变量优先于文件（DEVICE_AGENT_HOME 决定目录）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type DeviceAgentConfig,
  DeviceAgentConfigSchema,
  formatIssues,
  loadDefaultDeviceAgentConfig,
  MODEL_PROVIDERS,
  type ModelProvider,
} from "./device-agent-config-schema";

export type {
  CloudRole,
  DeviceAgentConfig,
  DeviceAgentConfigPatch,
  LogLevel,
  ModelConfig,
  ModelProvider,
} from "./device-agent-config-schema";
export {
  CLOUD_ROLES,
  CONFIG_DOMAINS,
  CONFIG_VERSION,
  DeviceAgentConfigPatchSchema,
  DeviceAgentConfigSchema,
  LOG_LEVELS,
  loadDefaultDeviceAgentConfig,
} from "./device-agent-config-schema";

export function resolveDeviceAgentConfigPath(home: string): string {
  return join(home, "config.json");
}

/** 空串与纯空白视为未设置，避免 `$env:X = ""` 把默认值清掉。 */
function readEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isModelProvider(value: string): value is ModelProvider {
  return (MODEL_PROVIDERS as readonly string[]).includes(value);
}

/**
 * 用环境变量覆盖 `models.agent`，让真模型可以直接启动而不用手工改 config.json。
 *
 * 优先级（高 → 低）：
 *   DEVICE_AGENT_MODEL_PROVIDER      只接受 mock / openai / volcengine，非法值忽略
 *   DEVICE_AGENT_MODEL_BASE_URL      > OPENAI_BASE_URL（仅 provider=openai 时读别名）
 *   DEVICE_AGENT_MODEL_API_KEY       > OPENAI_API_KEY（同上）
 *   DEVICE_AGENT_MODEL_ID            > DEVICE_AGENT_MODEL > OPENAI_MODEL（同上）
 *   DEVICE_AGENT_MODEL_TEMPERATURE   0..2 的数字，非法值忽略
 *   DEVICE_AGENT_MODEL_MAX_TOKENS    正整数（≤ 200000，与 schema 一致），非法值忽略
 *
 * 返回新对象且不修改入参；没有任何覆盖时原样返回入参（便于调用方做引用比较）。
 * apiKey 只留在内存的返回对象里，绝不写入 config.json 或日志。
 */
export function applyModelEnvOverrides(
  config: DeviceAgentConfig,
  env: Record<string, string | undefined> = process.env,
): DeviceAgentConfig {
  const agent = { ...config.models.agent };

  const provider = readEnv(env, "DEVICE_AGENT_MODEL_PROVIDER");
  if (provider !== undefined && isModelProvider(provider)) agent.provider = provider;

  // OPENAI_* 是常见习惯用法，只在最终 provider 为 openai 时才认，避免影响 mock / 火山。
  const openaiAliases = agent.provider === "openai";

  const baseUrl =
    readEnv(env, "DEVICE_AGENT_MODEL_BASE_URL") ??
    (openaiAliases ? readEnv(env, "OPENAI_BASE_URL") : undefined);
  if (baseUrl !== undefined) agent.baseUrl = baseUrl;

  const apiKey =
    readEnv(env, "DEVICE_AGENT_MODEL_API_KEY") ??
    (openaiAliases ? readEnv(env, "OPENAI_API_KEY") : undefined);
  if (apiKey !== undefined) agent.apiKey = apiKey;

  const model =
    readEnv(env, "DEVICE_AGENT_MODEL_ID") ??
    readEnv(env, "DEVICE_AGENT_MODEL") ??
    (openaiAliases ? readEnv(env, "OPENAI_MODEL") : undefined);
  if (model !== undefined) agent.model = model;

  const temperatureRaw = readEnv(env, "DEVICE_AGENT_MODEL_TEMPERATURE");
  if (temperatureRaw !== undefined) {
    const temperature = Number(temperatureRaw);
    if (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2) {
      agent.temperature = temperature;
    }
  }

  const maxTokensRaw = readEnv(env, "DEVICE_AGENT_MODEL_MAX_TOKENS");
  if (maxTokensRaw !== undefined) {
    const maxTokens = Number(maxTokensRaw);
    if (Number.isInteger(maxTokens) && maxTokens > 0 && maxTokens <= 200_000) {
      agent.maxTokens = maxTokens;
    }
  }

  const changed = (Object.keys(agent) as Array<keyof typeof agent>).some(
    (key) => agent[key] !== config.models.agent[key],
  );
  if (!changed) return config;
  return { ...config, models: { ...config.models, agent } };
}

/** 首次启动把默认配置落盘，返回是否真的写入了。 */
export function ensureDeviceAgentConfigSeeded(
  home: string,
  seed: DeviceAgentConfig = loadDefaultDeviceAgentConfig(),
): boolean {
  const p = resolveDeviceAgentConfigPath(home);
  if (existsSync(p)) return false;
  mkdirSync(home, { recursive: true });
  writeFileSync(p, `${JSON.stringify(seed, null, 2)}\n`, "utf8");
  return true;
}

export interface LoadConfigResult {
  config: DeviceAgentConfig;
  issues: string[];
  seeded: boolean;
  path: string;
}

/**
 * 加载配置。
 * @param strict true 时校验失败直接抛错（测试与 CI 用），默认 false 回退默认值
 * @param applyEnvOverrides 是否应用模型环境变量覆盖，默认 true；写 config.json 的
 *   路径必须传 false，否则环境变量里的 apiKey 会被当成文件内容落盘
 * @param env 环境变量来源，默认 process.env（测试可注入）
 */
export function loadDeviceAgentConfig(
  home: string,
  opts: {
    strict?: boolean;
    applyEnvOverrides?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): LoadConfigResult {
  const seeded = ensureDeviceAgentConfigSeeded(home);
  const path = resolveDeviceAgentConfigPath(home);
  const env = opts.env ?? process.env;
  const withEnv = (config: DeviceAgentConfig): DeviceAgentConfig =>
    opts.applyEnvOverrides === false ? config : applyModelEnvOverrides(config, env);

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const message = `failed to parse config.json: ${(err as Error).message}`;
    if (opts.strict) throw new Error(message);
    return { config: withEnv(loadDefaultDeviceAgentConfig()), issues: [message], seeded, path };
  }

  const parsed = DeviceAgentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const message = formatIssues(parsed.error);
    if (opts.strict) throw new Error(`config validation failed: ${message}`);
    return { config: withEnv(loadDefaultDeviceAgentConfig()), issues: [message], seeded, path };
  }
  return { config: withEnv(parsed.data), issues: [], seeded, path };
}

/** 启动摘要：只打印非敏感字段。 */
export function summarizeConfig(cfg: DeviceAgentConfig): string[] {
  return [
    `version      = ${cfg.version}`,
    `cloud.worker = ${cfg.cloud.worker} (instance=${cfg.cloud.instanceId})`,
    `mqtt.broker  = ${cfg.mqtt.brokerUrl} clientId=${cfg.mqtt.clientId}`,
    `models.agent = provider=${cfg.models.agent.provider} model=${cfg.models.agent.model || "<unset>"}`,
    `iotPlatform  = ${cfg.iotPlatform.providerId}`,
    `voice        = enabled=${cfg.voice.enabled} provider=${cfg.voice.provider}`,
    `logging      = level=${cfg.logging.level} console=${cfg.logging.console} file=${cfg.logging.file}`,
    `aiCredits    = enabled=${cfg.aiCredits.enabled} currency=${cfg.aiCredits.currency}`,
    `permissions  = tools=${cfg.permissions.tools.length === 0 ? "all" : cfg.permissions.tools.join(",")}`,
  ];
}
