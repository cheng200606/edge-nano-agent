/**
 * 验证 `provider = "openai"` 这条**从未真正发过请求**的路径确实能跑通。
 *
 *   bun scripts/verify-real-model.ts
 *
 * 做法：本机起一个假的 OpenAI 兼容服务（`Bun.serve`），只实现
 * `POST /v1/chat/completions` 的 SSE 流式响应；把 `config.models.agent`
 * 指到它，然后用 `createAgentStreamFn()` 产出的 StreamFn 跑完整回合。
 *
 * 证明的是：config → model.ts 分派 → pi-ai openai-completions → 真实 HTTP 请求
 * → SSE 解析 → pi 事件协议 → `Agent` 循环 → 应用层 delta/done 事件，这一整条链路。
 *
 * **不证明**真实 OpenAI 的鉴权、限流、真实错误码、真实模型输出质量——本地假服务
 * 只说 OpenAI 协议，不等于 OpenAI 服务本身。
 *
 * 约束：只在本地回环地址监听；不写仓库文件；日志走 process.stdout.write。
 */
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
import { createAgentStreamFn, resolveAgentModel } from "../apps/agent-gateway/src/agent/model";
import { TURN_ERRORS, TurnService } from "../apps/agent-gateway/src/agent/turn";
import { configureLogging, createLogger } from "../apps/agent-gateway/src/utils/logger";

const MODEL_ID = "gpt-4o-mini";
const API_KEY = "sk-verify-real-model-0123456789abcdef";
const USER_MESSAGE = "请用一句话介绍你自己。";
const REPLY = "我是本地假 OpenAI 服务返回的回答，用来验证 openai-completions 流式链路。";
const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "drizzle");

let failures = 0;
let checks = 0;

function check(label: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 把 OpenAI 消息的 content（字符串或 text part 数组）压成纯文本。 */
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
 * 起假服务。
 *
 * 路径必须是 `POST /v1/chat/completions`：pi-ai 用 OpenAI SDK，`baseURL` 是
 * `model.baseUrl`，SDK 自己拼 `/chat/completions`。因此 baseUrl 带 `/v1` 时
 * 请求路径就是 `/v1/chat/completions`。鉴权走标准 `Authorization: Bearer <key>`。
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

interface TurnHarness {
  service: DeviceService;
  dir: string;
  turns: TurnService[];
  dispose(): void;
}

function buildTurnHarness(): TurnHarness {
  const dir = mkdtempSync(join(tmpdir(), "da-real-model-"));
  const handle: DatabaseHandle = openDatabase({ path: ":memory:" });
  ensureSchema(handle, MIGRATIONS_FOLDER);
  const service = new DeviceService(handle);
  const turns: TurnService[] = [];
  return {
    service,
    dir,
    turns,
    dispose() {
      for (const turn of turns) turn.dispose();
      service.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function startTurn(
  harness: TurnHarness,
  cfg: ModelConfig,
  streamFn: ReturnType<typeof createAgentStreamFn>,
): TurnService {
  const turn = new TurnService({
    config: buildConfig(cfg),
    home: harness.dir,
    service: harness.service,
    logger: createLogger("VerifyRealModel"),
    streamFn,
    now: () => new Date("2026-12-06T04:00:00.000Z"),
    timeZone: "Asia/Shanghai",
  });
  harness.turns.push(turn);
  return turn;
}

function eventsOfKind(events: AgentReplyEvent[], kind: AgentReplyEvent["kind"]): AgentReplyEvent[] {
  return events.filter((event) => event.kind === kind);
}

// ---------------------------------------------------------------- 主流程

async function main(): Promise<void> {
  configureLogging({ level: "error", console: false, file: false });

  const okServer = startFakeOpenAI("stream");
  const failServer = startFakeOpenAI("unauthorized");
  const harness = buildTurnHarness();

  try {
    const okConfig = buildModelConfig(okServer.baseUrl);
    const failConfig = buildModelConfig(failServer.baseUrl);

    // 1) 先证明分派结果：openai 配置必须解析成 openai-completions + 指定 baseUrl。
    const model = resolveAgentModel(okConfig);
    check("provider=openai 解析为 api=openai-completions", model.api === "openai-completions");
    check("模型描述保留 baseUrl", model.baseUrl === okServer.baseUrl, model.baseUrl);
    check("模型描述使用配置的 model id", model.id === MODEL_ID);

    const streamFn = createAgentStreamFn(okConfig);
    check("createAgentStreamFn(openai) 返回函数", typeof streamFn === "function");

    const turn = startTurn(harness, okConfig, streamFn);
    const result = await turn.runTurn({
      sessionId: "verify-real-model-ok",
      message: USER_MESSAGE,
    });

    // 2) 应用层事件：delta 拼起来 == 假服务的回复，终止帧是 done 且带全文。
    const deltas = eventsOfKind(result.events, "delta");
    const done = result.events.at(-1);
    check("回合成功完成", result.status === "completed", `status=${result.status}`);
    check("收到多个 delta 事件", deltas.length > 1, `deltas=${deltas.length}`);
    check(
      "每个 delta 都是非空增量",
      deltas.every((event) => typeof event.text === "string" && event.text.length > 0),
    );
    check(
      "delta 拼接文本与假服务返回一致",
      deltas.map((event) => event.text ?? "").join("") === REPLY,
    );
    check("最后一帧是 done", done?.kind === "done", `last=${done?.kind ?? "<none>"}`);
    check("done 事件带完整文本", done?.text === REPLY, `text=${JSON.stringify(done?.text)}`);
    check("回合结果文本与假服务返回一致", result.text === REPLY);
    check(
      "usage 来自假服务的 usage chunk",
      result.usage?.promptTokens === 20 &&
        result.usage?.completionTokens === 10 &&
        result.usage?.totalTokens === 30,
      JSON.stringify(result.usage),
    );

    // 3) 假服务确实收到了请求，且请求体是合法的 OpenAI Chat Completions 请求。
    check(
      "假服务收到 1 次请求",
      okServer.requests.length === 1,
      `count=${okServer.requests.length}`,
    );
    const request = okServer.requests[0];
    check(
      "请求方法与路径正确",
      request?.method === "POST" && request?.path === "/v1/chat/completions",
      `${request?.method ?? "?"} ${request?.path ?? "?"}`,
    );
    check(
      "请求头带 Authorization: Bearer <apiKey>",
      request?.authorization === `Bearer ${API_KEY}`,
    );
    check("请求体含 model 字段", request?.body.model === MODEL_ID, String(request?.body.model));
    check("请求体 stream === true", request?.body.stream === true);
    const streamOptions = request?.body.stream_options;
    check(
      "请求体要求流式 usage（stream_options.include_usage）",
      isRecord(streamOptions) && streamOptions.include_usage === true,
    );
    const maxTokens = request?.body.max_completion_tokens ?? request?.body.max_tokens;
    check("请求体带上配置的 maxTokens", maxTokens === 2048, String(maxTokens));

    const rawMessages = request?.body.messages;
    const messages = Array.isArray(rawMessages) ? rawMessages.filter(isRecord) : [];
    check("请求体 messages 是数组且至少 2 条", messages.length >= 2, `messages=${messages.length}`);
    check("messages[0].role 是 system", messages[0]?.role === "system");
    check("system 提示词非空", messageText(messages[0]?.content).length > 0);
    check("最后一条 messages.role 是 user", messages.at(-1)?.role === "user");
    check(
      "最后一条 user 消息文本包含用户输入",
      messageText(messages.at(-1)?.content).includes(USER_MESSAGE),
    );
    check(
      "messages 的 role 只有 system/user",
      messages.every((message) => message.role === "system" || message.role === "user"),
      messages.map((message) => String(message.role)).join(","),
    );

    // 4) 401：回合以错误收尾，错误信息里不得出现 apiKey 明文。
    const failStreamFn = createAgentStreamFn(failConfig);
    const failTurn = startTurn(harness, failConfig, failStreamFn);
    const failed = await failTurn.runTurn({
      sessionId: "verify-real-model-401",
      message: USER_MESSAGE,
    });

    const errorEvents = eventsOfKind(failed.events, "error");
    const errorText = errorEvents.map((event) => event.text ?? "").join("\n");
    check("401 回合以失败收尾", failed.status === "failed", `status=${failed.status}`);
    check(
      "401 回合错误码是 AGENT_MODEL_ERROR",
      failed.errorCode === TURN_ERRORS.AGENT_MODEL_ERROR,
      String(failed.errorCode),
    );
    check("401 回合有 error 事件", errorEvents.length > 0, `errors=${errorEvents.length}`);
    check("错误信息非空", errorText.trim().length > 0);
    check("错误信息保留了 HTTP 401", errorText.includes("401"), errorText.slice(0, 120));
    check("错误信息不含 apiKey 明文", !errorText.includes(API_KEY));
    check("整个错误回合的事件流不含 apiKey 明文", !JSON.stringify(failed.events).includes(API_KEY));
    check("失败回合仍以 done 收尾", failed.events.at(-1)?.kind === "done");
    check("失败回合的 done 文本为空", (failed.events.at(-1)?.text ?? "") === "");
    check(
      "401 请求确实带了 apiKey（证明「没泄露」不是因为没发）",
      failServer.requests[0]?.authorization === `Bearer ${API_KEY}`,
    );
  } finally {
    harness.dispose();
    okServer.stop();
    failServer.stop();
  }

  process.stdout.write(
    `\n${failures === 0 ? "ALL PASS" : "FAILED"}  ${checks - failures}/${checks} checks passed\n`,
  );
  process.exitCode = failures === 0 ? 0 : 1;
}

await main();
