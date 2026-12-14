/**
 * 运维类 REST：健康检查与配置读写。
 *
 *   GET /api/health   等价 /readyz：依赖未就绪返回 503，body 里既有 `ready` 也有 `status`
 *   GET /api/config   完整配置，**必须脱敏**（apiKey / password / token 打码成 ***）
 *   PUT /api/config   写 config.json（部分 patch）；返回 restartRequired=true
 *
 * 为什么 PUT 返回 restartRequired 而不是假装热加载：
 *   MQTT 连接、模型客户端、工具白名单都是在 startGateway 时构造的。这里只做
 *   「校验 → 合并 → 原子写文件」，不谎称运行期已生效；控制台明确提示重启。
 *
 * 为什么 GET /api/config 要返回 `redactedPaths`：
 *   前端表单要区分「真的没配」和「配了但被打码」。只有 `***` 无法区分，
 *   用户会以为某个 key 已配置而跳过填写。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import {
  type DeviceAgentConfig,
  type DeviceAgentConfigPatch,
  DeviceAgentConfigPatchSchema,
  DeviceAgentConfigSchema,
  loadDeviceAgentConfig,
  resolveDeviceAgentConfigPath,
} from "@device-agent/shared/device-agent-config";

import { cloudKey, DEFAULT_BASE_URLS } from "../agent/model";
import type { ApiDeps } from "./api-context";
import { API_CODES, ApiError, badRequest, withErrorHandling } from "./errors";
import { MASKED_VALUE, maskSecrets } from "./mask";
import { jsonResponse } from "./responses";
import { byMethod, type Route } from "./route-table";
import { readJsonBody } from "./validation";

function secretValue(value: string | null | undefined, path: string): string {
  if (value === null) return "";
  if (value === undefined) return "";
  if (value === MASKED_VALUE) {
    throw badRequest(
      "CONFIG_SECRET_MASKED",
      `${path} is masked; send a real value, null to clear, or omit it to keep it unchanged`,
      { field: path },
    );
  }
  return value;
}

function customEndpoint(provider: string, base: unknown, model: unknown) {
  if (typeof model !== "string" || !model.trim() || model.length > 200)
    throw badRequest("MODEL_INVALID", "Enter a model ID");
  const url = typeof base === "string" ? URL.parse(base.trim()) : null;
  const local = provider === "custom-local";
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (local
      ? !loopback || !["http:", "https:"].includes(url.protocol)
      : loopback || url.protocol !== "https:")
  )
    throw badRequest("MODEL_ENDPOINT_INVALID", "Enter an HTTPS cloud URL or loopback local URL");
  return url.href.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
}

/**
 * 把 patch 合并进当前配置。只碰白名单字段；密钥区分
 * 「省略 = 保持」「null = 清除」「字符串 = 覆盖」。
 */
function mergeConfigPatch(
  base: DeviceAgentConfig,
  patch: DeviceAgentConfigPatch,
): DeviceAgentConfig {
  const next = JSON.parse(JSON.stringify(base)) as DeviceAgentConfig;

  const agent = patch.models?.agent;
  if (agent) {
    const { apiKey, ...rest } = agent;
    const previous = next.models.agent;
    const target = { ...previous, ...rest };
    if (target.provider === "custom-local" || target.provider === "custom-cloud") {
      target.baseUrl = customEndpoint(target.provider, target.baseUrl, target.model);
      target.model = target.model.trim();
      if (previous.baseUrl !== target.baseUrl || previous.provider !== target.provider)
        target.apiKey = "";
    }
    if (target.provider === "deepseek") {
      target.baseUrl = "https://api.deepseek.com";
      if (!target.model.trim() || (previous.provider !== "deepseek" && !rest.model))
        target.model = "deepseek-flash";
    }
    if (previous.provider !== target.provider) {
      target.apiKey = "";
      if (
        !target.provider.startsWith("custom-") &&
        target.provider !== "deepseek" &&
        (!rest.baseUrl || rest.baseUrl === previous.baseUrl)
      )
        target.baseUrl = "";
    }
    if (target.provider === "zhipu") {
      target.baseUrl = DEFAULT_BASE_URLS.zhipu;
      target.model = "glm-4.7-flash";
    }
    if (target.provider === "ollama") {
      target.baseUrl = "http://127.0.0.1:11434/v1";
      target.apiKey = "";
      if (!target.model.trim() || (previous.provider !== "ollama" && !rest.model))
        target.model = "qwen3:4b-instruct";
      if (!/^[a-zA-Z0-9._-]+(:[a-zA-Z0-9._-]+)?$/.test(target.model) || /cloud/i.test(target.model))
        throw badRequest("LOCAL_MODEL_INVALID", "Select a local Ollama model");
    }
    next.models.agent = target;
    if (apiKey !== undefined && target.provider !== "ollama") {
      next.models.agent.apiKey = secretValue(apiKey, "models.agent.apiKey");
    }
  }

  if (patch.mqtt) {
    const { password, ...rest } = patch.mqtt;
    Object.assign(next.mqtt, rest);
    if (password !== undefined) {
      next.mqtt.password = secretValue(password, "mqtt.password");
    }
  }

  if (patch.voice) Object.assign(next.voice, patch.voice);
  if (patch.permissions) Object.assign(next.permissions, patch.permissions);
  return next;
}

function validationIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join(".") || "<root>",
    message: issue.message,
  }));
}

export function createOpsRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("ops");

  return [
    byMethod("/config/test-model", {
      POST: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        const provider = body.provider;
        if (
          provider !== "deepseek" &&
          provider !== "zhipu" &&
          provider !== "custom-cloud" &&
          provider !== "custom-local"
        )
          throw badRequest("MODEL_PROVIDER_INVALID", "Unknown provider");
        const custom = provider === "custom-cloud" || provider === "custom-local";
        const endpoint = custom
          ? customEndpoint(provider, body.baseUrl, body.model)
          : DEFAULT_BASE_URLS[provider];
        if (
          !custom &&
          (provider === "zhipu"
            ? body.model !== "glm-4.7-flash"
            : body.model !== "deepseek-flash" && body.model !== "deepseek-v4-pro")
        )
          throw badRequest("MODEL_INVALID", "Select a supported model");
        const agent = deps.config.models.agent;
        const key =
          (typeof body.apiKey === "string" ? body.apiKey.trim() : "") ||
          (agent.provider === provider && (!custom || agent.baseUrl === endpoint)
            ? agent.apiKey.trim()
            : "") ||
          cloudKey(provider) ||
          (provider === "custom-local" ? "local" : "");
        if (!key) throw badRequest("MODEL_API_KEY_REQUIRED", "Missing credential");
        try {
          const result = await fetch(endpoint + "/chat/completions", {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(15000),
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
            body: JSON.stringify({
              model: body.model,
              messages: [{ role: "user", content: "Reply only OK." }],
              ...(!custom ? { thinking: { type: "disabled" } } : {}),
              max_tokens: 8,
            }),
          });
          if (!result.ok) {
            await result.body?.cancel();
            return jsonResponse({ ok: false, status: result.status });
          }
          const output = (await result.json()) as {
            choices?: { message?: { content?: string } }[];
          };
          return jsonResponse({
            ok: Boolean(output.choices?.[0]?.message?.content?.trim()),
            status: result.status,
          });
        } catch {
          return jsonResponse({ ok: false, status: 0 });
        }
      }, log),
    }),
    byMethod("/health", {
      GET: withErrorHandling(async () => {
        const readiness = deps.health.readiness();
        return jsonResponse(
          {
            status: readiness.ready ? "ok" : "degraded",
            ready: readiness.ready,
            checks: readiness.checks,
            uptimeMs: Date.now() - deps.startedAt,
            version: deps.version,
          },
          { status: readiness.ready ? 200 : 503 },
        );
      }, log),
    }),

    byMethod("/config", {
      GET: withErrorHandling(async () => {
        const masked = maskSecrets(deps.config);
        return jsonResponse({
          config: masked.value,
          managedDemoMqtt: deps.managedDemoMqtt === true,
          modelCredentialReady: Boolean(
            deps.config.models.agent.apiKey.trim() || cloudKey(deps.config.models.agent.provider),
          ),
          redactedPaths: masked.redactedPaths,
          version: deps.version,
          home: deps.home,
        });
      }, log),

      PUT: withErrorHandling(async (req) => {
        const body = await readJsonBody(req);
        if (Object.keys(body).length === 0) {
          throw badRequest(API_CODES.NO_FIELDS_TO_UPDATE, "config patch is empty");
        }
        const patchResult = DeviceAgentConfigPatchSchema.safeParse(body);
        if (!patchResult.success) {
          throw badRequest(API_CODES.VALIDATION_FAILED, "config patch is invalid", {
            issues: validationIssues(patchResult.error),
          });
        }

        const path = resolveDeviceAgentConfigPath(deps.home);
        let base = deps.config;
        if (existsSync(path)) {
          try {
            // 关掉环境变量覆盖：写盘时只能持久化 config.json 自己的值，
            // 绝不能把 DEVICE_AGENT_MODEL_* / OPENAI_* 里的密钥写进文件。
            base = loadDeviceAgentConfig(deps.home, {
              strict: true,
              applyEnvOverrides: false,
            }).config;
          } catch (error) {
            throw new ApiError(
              500,
              "CONFIG_INVALID",
              `existing config.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        if (deps.managedDemoMqtt && patchResult.data.mqtt) {
          throw badRequest("DEMO_MQTT_MANAGED", "The demo launcher manages MQTT settings");
        }
        const merged = mergeConfigPatch(base, patchResult.data);
        const validated = DeviceAgentConfigSchema.safeParse(merged);
        if (!validated.success) {
          throw badRequest(API_CODES.VALIDATION_FAILED, "config validation failed", {
            issues: validationIssues(validated.error),
          });
        }

        try {
          mkdirSync(deps.home, { recursive: true });
          writeFileSync(path, `${JSON.stringify(validated.data, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
        } catch (error) {
          throw new ApiError(
            500,
            "CONFIG_WRITE_FAILED",
            `failed to write config.json: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        const masked = maskSecrets(validated.data);
        log.info("config written via api", {
          path,
          domains: Object.keys(patchResult.data),
          restartRequired: true,
        });
        return jsonResponse({
          ok: true,
          restartRequired: true,
          config: masked.value,
          redactedPaths: masked.redactedPaths,
        });
      }, log),
    }),
  ];
}
