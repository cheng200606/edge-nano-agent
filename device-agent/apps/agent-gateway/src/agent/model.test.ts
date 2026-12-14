/**
 * openai provider 的**真实 HTTP 路径**单测（此前只做过类型检查，从未发过请求）。
 *
 * 做法：测试进程里起一个假的 OpenAI 兼容服务（`Bun.serve`），实现
 * `POST /v1/chat/completions` 的 SSE 流；把 `models.agent` 指到它，
 * 再用 `createAgentStreamFn()` 产出的 StreamFn 跑完整 `Agent` 回合。
 *
 * 覆盖：
 *   1. 成功流：delta 拼接 == 假服务回复，done 带全文；假服务确实收到请求，
 *      且请求体是合法的 OpenAI Chat Completions 请求（model / messages / stream）。
 *   2. 401：回合以 failed + AGENT_MODEL_ERROR 收尾，错误信息不含 apiKey 明文。
 *
 * 边界：假服务只说 OpenAI 协议，不验证真实 OpenAI 的鉴权、限流与错误码。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type DatabaseHandle, openDatabase } from "@device-agent/persistence/db/client";
import { ensureSchema } from "@device-agent/persistence/db/schema-lifecycle";
import { DeviceService } from "@device-agent/persistence/device-service";
import {
  type DeviceAgentConfig,
  loadDefaultDeviceAgentConfig,
  type ModelConfig,
} from "@device-agent/shared/device-agent-config";
import type { AgentReplyEvent } from "@device-agent/shared/session-contract";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { configureLogging, createLogger } from "../utils/logger";
import { createAgentStreamFn, resolveAgentModel } from "./model";
import { TURN_ERRORS, TurnService } from "./turn";

const MODEL_ID = "gpt-4o-mini";
const API_KEY = "sk-model-test-0123456789abcdef";
const USER_MESSAGE = "请用一句话介绍你自己。";
const REPLY = "我是本地假 OpenAI 服务返回的回答，用来验证 openai-completions 流式链路。";
const migrationsFolder = join(import.meta.dir, "..", "..", "..", "..", "drizzle");

// ---------------------------------------------------------------- 假 OpenAI 服务

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | null;
  contentType: string | null;
  body: Record<string, unknown>;
}

type FakeMode = "stream" | "unauthorized";

interface FakeOpenAIServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  stop(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 把 OpenAI 消息 content（字符串或 text part 数组）压成纯文本。 */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return "";
      return part.text;
    })
    .join("");
}

const encoder = new TextEncoder();

function sse(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function splitReply(reply: string, parts: number): string[] {
  const chars = Array.from(reply);
  const size = Math.max(1, Math.ceil(chars.length / parts));
  const chunks: string[] = [];
  for (let i = 0; i < chars.length; i += size) chunks.push(chars.slice(i, i + size).join(""));
  return chunks;
}

/**
 * 起一个假 OpenAI 服务。
 *
 * pi-ai 走 OpenAI SDK，`baseURL = model.baseUrl`，SDK 自己拼 `/chat/completions`；
 * 所以 baseUrl 带 `/v1` 时真实请求路径是 `POST /v1/chat/completions`，
 * 鉴权是标准 `Authorization: Bearer <apiKey>`。
 */
function startFakeOpenAI(mode: FakeMode): FakeOpenAIServer {
  const requests: RecordedRequest[] = [];
  const chunks = splitReply(REPLY, 3);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      const rawBody = await request.text();
      let parsedBody: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (isRecord(parsed)) parsedBody = parsed;
      } catch {
        // 非 JSON 请求体也照实记录，交给断言判断
      }
      requests.push({
        method: request.method,
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        contentType: request.headers.get("content-type"),
        body: parsedBody,
      });

      if (url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response("method not allowed", { status: 405 });
      }
      if (mode === "unauthorized") {
        return Response.json(
          {
            error: {
              message: "Incorrect API key provided.",
              type: "invalid_request_error",
              param: null,
              code: "invalid_api_key",
            },
          },
          { status: 401 },
        );
      }

      const base = {
        id: "chatcmpl-fake-local",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            sse({
              ...base,
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            }),
          );
          for (const text of chunks) {
            controller.enqueue(
              sse({
                ...base,
                choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
              }),
            );
          }
          controller.enqueue(
            sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          );
          controller.enqueue(
            sse({
              ...base,
              choices: [],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            }),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    stop: () => {
      server.stop(true);
    },
  };
}

// ---------------------------------------------------------------- 回合装配

function buildModelConfig(baseUrl: string): ModelConfig {
  return {
    ...loadDefaultDeviceAgentConfig().models.agent,
    provider: "openai",
    baseUrl,
    apiKey: API_KEY,
    model: MODEL_ID,
    maxTokens: 2048,
  };
}

function buildConfig(agent: ModelConfig): DeviceAgentConfig {
  const defaults = loadDefaultDeviceAgentConfig();
  return { ...defaults, models: { ...defaults.models, agent } };
}

let dir = "";
let handle: DatabaseHandle;
let service: DeviceService;
let okServer: FakeOpenAIServer;
let failServer: FakeOpenAIServer;
const turns: TurnService[] = [];

function makeTurn(cfg: ModelConfig, streamFn: StreamFn): TurnService {
  const turn = new TurnService({
    config: buildConfig(cfg),
    home: dir,
    service,
    logger: createLogger("ModelTest"),
    streamFn,
    now: () => new Date("2026-12-06T04:00:00.000Z"),
    timeZone: "Asia/Shanghai",
  });
  turns.push(turn);
  return turn;
}

function eventsOfKind(events: AgentReplyEvent[], kind: AgentReplyEvent["kind"]): AgentReplyEvent[] {
  return events.filter((event) => event.kind === kind);
}

beforeAll(() => {
  configureLogging({ level: "error", console: false, file: false });
  dir = mkdtempSync(join(tmpdir(), "da-model-"));
  handle = openDatabase({ path: ":memory:" });
  ensureSchema(handle, migrationsFolder);
  service = new DeviceService(handle);
  okServer = startFakeOpenAI("stream");
  failServer = startFakeOpenAI("unauthorized");
});

afterAll(() => {
  for (const turn of turns) turn.dispose();
  try {
    service.dispose();
  } catch {
    // 已关闭时忽略
  }
  okServer.stop();
  failServer.stop();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响结果
  }
});

// ---------------------------------------------------------------- 用例

describe("provider=openai 的真实 HTTP 路径", () => {
  test("分派到 openai-completions（不是 mock）", () => {
    const cfg = buildModelConfig(okServer.baseUrl);
    const model = resolveAgentModel(cfg);
    expect(model.api).toBe("openai-completions");
    expect(model.provider).toBe("openai");
    expect(model.baseUrl).toBe(okServer.baseUrl);
    expect(model.id).toBe(MODEL_ID);
    expect(typeof createAgentStreamFn(cfg)).toBe("function");
  });

  test("完整回合：delta 拼接与 done 全文一致，假服务收到合法请求", async () => {
    const cfg = buildModelConfig(okServer.baseUrl);
    const streamFn = createAgentStreamFn(cfg);
    const turn = makeTurn(cfg, streamFn);

    const result = await turn.runTurn({ sessionId: "model-ok", message: USER_MESSAGE });

    // 事件侧：delta 拼起来 == 假服务回复；done 是最后一帧且带全文
    expect(result.status).toBe("completed");
    const deltas = eventsOfKind(result.events, "delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((event) => (event.text ?? "").length > 0)).toBe(true);
    expect(deltas.map((event) => event.text ?? "").join("")).toBe(REPLY);
    const done = result.events.at(-1);
    expect(done?.kind).toBe("done");
    expect(done?.text).toBe(REPLY);
    expect(result.text).toBe(REPLY);
    expect(result.usage?.totalTokens).toBe(30);

    // 服务侧：请求确实到达，且是合法的 OpenAI Chat Completions 流式请求
    expect(okServer.requests.length).toBe(1);
    const request = okServer.requests[0];
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request?.body.model).toBe(MODEL_ID);
    expect(request?.body.stream).toBe(true);
    expect(request?.body.stream_options).toEqual({ include_usage: true });
    expect(request?.body.max_completion_tokens ?? request?.body.max_tokens).toBe(2048);

    const rawMessages = request?.body.messages;
    const messages = Array.isArray(rawMessages) ? rawMessages.filter(isRecord) : [];
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[0]?.role).toBe("system");
    expect(messageText(messages[0]?.content).length).toBeGreaterThan(0);
    const last = messages.at(-1);
    expect(last?.role).toBe("user");
    expect(messageText(last?.content)).toContain(USER_MESSAGE);
    expect(messages.every((message) => message.role === "system" || message.role === "user")).toBe(
      true,
    );
  });

  test("401：回合以错误收尾，错误信息不含 apiKey 明文", async () => {
    const cfg = buildModelConfig(failServer.baseUrl);
    const turn = makeTurn(cfg, createAgentStreamFn(cfg));

    const result = await turn.runTurn({ sessionId: "model-401", message: USER_MESSAGE });

    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe(TURN_ERRORS.AGENT_MODEL_ERROR);
    const errors = eventsOfKind(result.events, "error");
    expect(errors.length).toBe(1);
    const errorText = errors.map((event) => event.text ?? "").join("\n");
    expect(errorText.length).toBeGreaterThan(0);
    expect(errorText).toContain("401");
    expect(errorText).not.toContain(API_KEY);
    expect(JSON.stringify(result.events)).not.toContain(API_KEY);
    // 失败回合也必须有终止帧
    expect(result.events.at(-1)?.kind).toBe("done");

    // 关键对照：key 确实发出去了（401 请求头里有），但没出现在错误信息里
    expect(failServer.requests.length).toBe(1);
    expect(failServer.requests[0]?.authorization).toBe(`Bearer ${API_KEY}`);
  });
});

test("DeepSeek uses official host and an explicit non-thinking streaming tool request", async () => {
  const fake = startFakeOpenAI("stream");
  try {
    const cfg: ModelConfig = {
      ...buildModelConfig("https://invalid.example"),
      provider: "deepseek",
      model: "",
    };
    const model = resolveAgentModel(cfg);
    expect(model.baseUrl).toBe("https://api.deepseek.com");
    expect(model.id).toBe("deepseek-flash");
    const send = createAgentStreamFn(cfg);
    const turn = makeTurn(cfg, (descriptor, context, options) =>
      send({ ...descriptor, baseUrl: fake.baseUrl }, context, options),
    );
    const result = await turn.runTurn({ sessionId: "deepseek-test", message: USER_MESSAGE });
    expect(result.status).toBe("completed");
    expect(result.text).toBe(REPLY);
    const req = fake.requests[0];
    expect(req.authorization).toBe("Bearer " + API_KEY);
    expect(req.body).toMatchObject({
      model: "deepseek-flash",
      stream: true,
      thinking: { type: "disabled" },
    });
    expect(req.body).not.toHaveProperty("store");
  } finally {
    fake.stop();
  }
});

test("free GLM preset pins the Flash model, sends streamed tools and never uses an override host", async () => {
  const fake = startFakeOpenAI("stream");
  try {
    const cfg: ModelConfig = {
      ...buildModelConfig("https://invalid.example"),
      provider: "zhipu",
      model: "glm-4.7",
    };
    const model = resolveAgentModel(cfg);
    expect(model.baseUrl).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(model.id).toBe("glm-4.7-flash");
    const send = createAgentStreamFn(cfg);
    const turn = makeTurn(cfg, (descriptor, context, options) =>
      send({ ...descriptor, baseUrl: fake.baseUrl }, context, options),
    );
    const result = await turn.runTurn({ sessionId: "glm-test", message: USER_MESSAGE });
    expect(result.text).toBe(REPLY);
    expect(fake.requests[0].body).toMatchObject({
      model: "glm-4.7-flash",
      stream: true,
      thinking: { type: "disabled" },
    });
    expect(fake.requests[0].authorization).toBe("Bearer " + API_KEY);
  } finally {
    fake.stop();
  }
});

test("custom local and cloud stream using independent OpenAI-compatible settings", async () => {
  for (const provider of ["custom-local", "custom-cloud"] as const) {
    const fake = startFakeOpenAI("stream");
    try {
      const cfg: ModelConfig = {
        ...buildModelConfig(provider === "custom-local" ? fake.baseUrl : "https://one.example/v1"),
        provider,
        apiKey: provider === "custom-local" ? "" : API_KEY,
      };
      expect(resolveAgentModel(cfg).baseUrl).toBe(cfg.baseUrl);
      const send = createAgentStreamFn(cfg);
      const turn = makeTurn(cfg, (descriptor, context, options) =>
        send({ ...descriptor, baseUrl: fake.baseUrl }, context, options),
      );
      const result = await turn.runTurn({ sessionId: provider + "-test", message: USER_MESSAGE });
      expect(result.text).toBe(REPLY);
      expect(fake.requests[0].authorization).toBe("Bearer " + (cfg.apiKey || "local"));
      expect(fake.requests[0].body).not.toHaveProperty("store");
    } finally {
      fake.stop();
    }
  }
});
