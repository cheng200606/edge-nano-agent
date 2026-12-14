# 第 7 章 通道层与 HTTP API

> 对应真实源码：`apps/agent-gateway/src/channels/`（26 个目录/文件）、`http-api/`（18 文件、3,426 行）、`http/`（8 文件、233 行）
> 本章产出：HTTP（含 SSE 对话）、MQTT、A2A 三个通道跑通；产品/设备/工作流/定时/日志 REST 全可用。
> 前置：第 5 章 turn、第 6 章工具。

---

## 7.1 Channel 抽象：所有入口长一个样

不管消息来自 HTTP、MQTT、飞书还是语音，进入系统后都必须归一化成同一种结构：

```ts
export interface InboundMessage {
  id: string;
  channel: string;            // "http-3000" / "mqtt" / "feishu" ...
  namespace: string;
  sessionId: string;
  text: string;
  timestamp: Date;
  deviceIds?: string[];
  productId?: string;
  metadata?: Record<string, unknown>;
  internal?: { agentReply?: { replySessionId: string }; timerExecution?: { originSessionId: string } };
}
```

```ts
export abstract class Channel {
  abstract name: string;
  protected bus?: MessageBus;
  protected inboundSink?: { publishInbound(m: InboundMessage): Promise<void> };
  protected allowFrom?: string[];
  private acceptingInbound = true;

  setMessageBus(bus: MessageBus) {
    this.bus = bus;
    this.inboundSink = bus;
    this.onBusConnected();
  }

  /** 出站：总线把消息路由到本通道 */
  onBusConnected() {
    this.bus?.subscribe(this.name, (m) => void this.send(m));
  }

  /** 入站：通道收到消息后调用 */
  async receive(m: InboundMessage) {
    if (!this.acceptingInbound) throw new Error(`Channel ${this.name} is not accepting messages`);
    if (m.sessionId.startsWith("cron:")) throw new Error(`Session prefix "cron:" is reserved`);
    await this.inboundSink!.publishInbound(m);
  }

  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract send(m: OutboundMessage): Promise<void>;
}
```

三个设计点：

1. **`cron:` 前缀保留**：内部定时任务的会话 ID 用 `cron:<timerId>:<runId>`，外部通道不允许伪造，否则可以"注入"到定时会话里。
2. **`quiesceInbound()`**：优雅停机时先停止接收新消息，再等在途处理完，最后关连接。直接 `close()` 会丢消息。
3. **`allowFrom`**：按 namespace 白名单过滤。多租户部署时必须配，否则 A 租户的设备事件会进入 B 租户的会话。

---

## 7.2 MessageBus：两条队列

```ts
export class MessageBus {
  private inbound = new AsyncQueue<InboundMessage>();
  private outbound = new AsyncQueue<OutboundMessage>();
  private subscribers = new Map<string, Set<(m: OutboundMessage) => void>>();

  async publishInbound(m: InboundMessage) { await this.inbound.push(m); }
  async publishOutbound(m: OutboundMessage) { await this.outbound.push(m); }
  async *consumeInbound() { for await (const m of this.inbound) yield m; }
  subscribe(channel: string, cb: (m: OutboundMessage) => void) { /* ... */ }
}
```

为什么不用 EventEmitter：需要**背压**。设备突发上报几千条时，EventEmitter 会同步触发所有监听器，把内存打满；`AsyncQueue` 可以让消费端按自己的速度取。

总线只做路由，不做重试。重试属于通道自身（HTTP 由客户端重试，IM 由平台重试，MQTT 由 QoS 保证）。

---

## 7.3 HTTP 通道

### 7.3.1 三类端点

| 类型 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| 运维 | `/health`、`/livez`、`/readyz` | 无 | 见第 1.8 节 |
| 业务 | `/api/**` | API Token / 会话 Cookie | 见 7.5 节路由表 |
| 静态 | `/`、`/assets/**` | 无 | 控制台产物，带 gzip 与缓存头 |

### 7.3.2 对话：`POST /api/chat`

请求：

```jsonc
{
  "sessionId": "s-123",
  "message": "把会议室空调调到 24 度",
  "stream": true,
  "namespace": "default",
  "productId": "p-office",
  "deviceIds": ["ac-01"],
  "metadata": { "source": "chat:device-agent-dashboard" },
  "visionRefs": [{ "frameId": "f-1", "capturedAt": "2026-11-08T11:20:00+08:00" }]
}
```

响应（`stream: true` 时是 SSE）：

```
event: status
data: {"status":"started","sessionId":"s-123"}

event: status
data: {"status":"delta","text":"正在"}

event: status
data: {"status":"delta","text":"下发命令…"}

event: status
data: {"status":"complete","text":"已把会议室空调设为 24℃。","contextUsage":{"used":8123,"total":128000}}

```

非流式（`stream: false`）则等待终态，返回：

```json
{ "sessionId": "s-123", "text": "已把会议室空调设为 24℃。", "status": "completed" }
```

五个必须实现的细节：

1. **首字节尽快**：先发一条 `status: started`，否则前端要等模型首 token 才有反应（可能 3–5 秒）。
2. **心跳**：空闲超过 15 秒发 `: ping\n\n` 注释帧，防止反向代理断开。
3. **总量上限**：单条回复文本超过 N KB 要截断并标记 `truncated`，否则浏览器内存飙升。
4. **错误脱敏**：不要把 provider 的原始错误（含 URL、key 片段）透给前端，用 `SAFE_AGENT_ERROR`。
5. **连接关闭即取消**：客户端断开时 `abort` 当前 turn，否则模型继续跑、工具继续执行。

### 7.3.3 事件流订阅

前端还需要两类只读流：

| 端点 | 内容 |
| --- | --- |
| `GET /api/device-events/stream` | 设备实时事件（遥测/事件/状态/命令响应） |
| `GET /api/agent-replies/events` | Agent 回复事件（跨会话，用于工作流/定时结果回显） |
| `GET /api/timers/events` | 定时任务触发/完成/失败 |

它们与 `/api/chat` 的区别：**不是请求-响应，而是广播**。实现上用同一个 SSE 编码器，但订阅的是事件中心（`SynchronousEventHub`），不占用会话。

### 7.3.4 静态资源

```ts
// 教学版
if (url.pathname.startsWith("/assets/")) {
  const file = Bun.file(join(webRoot, url.pathname));
  if (await file.exists()) {
    return new Response(file, {
      headers: {
        "cache-control": "public, max-age=31536000, immutable",  // 文件名带 hash
        "content-encoding": url.pathname.endsWith(".gz") ? "gzip" : "identity",
      },
    });
  }
}
// SPA 回退
return new Response(Bun.file(join(webRoot, "index.html")), { headers: { "content-type": "text/html" } });
```

`immutable` 只能用于带 hash 的资源；`index.html` 必须 `no-cache`，否则升级后用户一直加载旧入口。

---

## 7.4 MQTT 通道

MQTT 在本系统里有双重身份：

1. **设备接入**（第 4 章）：订阅设备主题，产出设备事件。
2. **消息通道**：把 MQTT 当成"另一个聊天入口"，用户往 `device-agent/<productId>/in` 发一句话，Agent 回复到 `out`。

```ts
export class MqttChannel extends Channel {
  name = "mqtt";
  constructor(private transport: MqttTransport, private templates: MqttTopicTemplates) { super(); }

  async start() {
    this.transport.onMessage(async (topic, payload) => {
      const ids = matchTopic(this.templates.productIn, topic);
      if (!ids) return;
      const body = JSON.parse(payload.toString());
      await this.receive({
        id: randomUUID(),
        channel: this.name,
        namespace: ids.namespace ?? "default",
        sessionId: body.sessionId ?? `mqtt:${ids.productId}`,
        text: String(body.text ?? ""),
        timestamp: new Date(),
      });
    });
    await this.transport.connect();
  }

  async send(m: OutboundMessage) {
    this.transport.publish(
      renderTopic(this.templates.productOut, { productId: m.metadata?.productId as string }),
      JSON.stringify({ sessionId: m.sessionId, text: m.text }),
    );
  }
}
```

重连策略（第 1 章配置里那组参数）：

| 参数 | 建议值 | 说明 |
| --- | --- | --- |
| `keepAliveSeconds` | 60 | 小于 broker 的 1.5 倍超时 |
| `reconnectPeriodMs` | 5000 | 固定间隔即可，broker 侧有退避 |
| `cleanStart` | true | 单机版不需要持久会话 |
| `sessionExpiryInterval` | 0 | 同上 |

**断线期间的状态**：设备事件会丢（QoS 0/1 且无持久会话）。这是可接受的——设备状态有 `reported_state` 兜底，事件丢失只影响历史查询。若要严格不丢，需要 `cleanStart: false` + 持久会话，代价是 broker 侧存储增长。

---

## 7.5 REST 路由表

所有业务路由挂在 `/api` 前缀下，按资源分文件。真实路由（`pathname` 已省略 `/api`）：

### 产品与设备（`products-api.ts`，最大的一组）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/products` | 列表 / 创建 |
| GET/PATCH/DELETE | `/products/:productId` | 详情 / 更新 / 删除 |
| GET | `/products/:productId/versions` | 版本历史 |
| POST | `/products/:productId/publish` | 发布（触发 A2A 卡片刷新） |
| GET/PUT | `/products/:productId/runtime-model` | 运行时模型 |
| GET | `/products/:productId/devices` | 设备列表（分页/标签过滤） |
| POST | `/products/:productId/devices` | 注册设备 |
| GET/DELETE | `/products/:productId/devices/:deviceId` | 详情 / 删除 |
| GET | `/products/:productId/devices/:deviceId/inspect` | 聚合检查（状态+遥测+事件+命令） |
| PUT | `/products/:productId/devices/:deviceId/state/desired` | 写期望状态 |
| POST | `/products/:productId/devices/:deviceId/commands` | 下发命令（同步等结果） |
| GET | `/products/:productId/devices/:deviceId/events` | 事件分页 |
| GET/PUT/DELETE | `/products/:productId/devices/:deviceId/tags[/:tagId]` | 标签 |
| POST | `/products/:productId/devices/batch-tags` | 批量打标 |
| GET | `/products/:productId/tags` | 产品标签集合 |
| POST | `/products/:productId/a2a-card` | 手动刷新 A2A 卡片 |

### 工作流（`workflows-api.ts`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/workflows` | 列表 / 保存 |
| GET/PUT/DELETE | `/workflows/:workflowId` | 详情 / 更新 / 删除 |
| POST | `/workflows/:workflowId/enable` | 启停（也支持 PATCH） |
| GET | `/workflows/:workflowId/runs` | 该规则运行历史 |
| GET | `/workflow-runs` | 全局运行列表 |
| GET | `/workflow-runs/:runId` | 运行详情（含步骤） |
| GET | `/workflow-capabilities` | 可用动作/工具/技能清单 |
| GET | `/tool-catalog` | 工具目录（前端工具开关页） |

### 定时（`timers-api.ts`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/timers` | 列表 / 创建 |
| GET/PATCH/DELETE | `/timers/:timerId` | 详情 / 暂停恢复 / 删除 |
| GET | `/timers/:timerId/runs` | 执行记录 |
| GET | `/timers/events` | SSE 触发事件 |

### 配置与运维

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/PUT | `/config` | 完整配置 |
| GET/PUT | `/agent-config` | Agent 子集（模型、人格） |
| GET | `/agent-config/schema` | JSON Schema（前端表单） |
| GET | `/agent-config/model-catalog` | 可选模型 |
| POST | `/agent-config/mqtt/connect` / `disconnect` | 手动重连 |
| GET | `/agent-config/mqtt-status` | 连接状态 |
| GET | `/agent-config/models-status` | 模型可用性 |
| POST | `/agent-config/reset` / `sync` | 重置 / 同步 |
| GET | `/logs/files` / `/logs/tail` / `/logs/download` | 日志 |
| GET/POST/DELETE | `/webhooks` | 回调端点 |
| GET | `/a2a/agents` | 已发现的其他 Agent |
| GET/POST | `/a2a/chat` / `/a2a/scenes` / `/a2a/tasks` | Skitter 编排入口 |

### 鉴权（`console-auth`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/auth/state` | 是否已登录 |
| POST | `/auth/login` | 账号密码 |
| GET | `/auth/login-url` | 跳转式登录 |
| POST | `/auth/logout` | 登出 |

---

## 7.6 路由实现：一个 `byMethod` 就够

不要引入 Express/Fastify。Bun 的 `Bun.serve` + 手写路由表足够，且能精确控制 404/405：

```ts
// apps/agent-gateway/src/http/routing.ts
type Handler = (req: Request, params: Record<string, string>) => Promise<Response>;

export function byMethod(handlers: Partial<Record<string, Handler>>): Handler {
  const allowed = Object.keys(handlers).sort();
  return async (req, params) => {
    const h = handlers[req.method];
    if (!h) return new Response("Method Not Allowed", { status: 405, headers: { allow: allowed.join(", ") } });
    return h(req, params);
  };
}

export function prefixRoutes(base: string, maps: Record<string, Handler>[]) {
  return Object.fromEntries(
    maps.flatMap((m) => Object.entries(m).map(([p, h]) => [`${base}${p === "/" ? "" : p}`, h])),
  );
}
```

参数路由用简单的模式匹配：

```ts
function matchRoute(pattern: string, pathname: string): Record<string, string> | null {
  const p = pattern.split("/"), s = pathname.split("/");
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}
```

`decodeURIComponent` 后还要校验：产品 ID / 设备 ID 含 `/` 或 `..` 时直接 400，否则会构造出越界路径。

---

## 7.7 错误与状态码约定

统一错误体：

```json
{ "error": "Device not found", "code": "DEVICE_NOT_FOUND", "deviceId": "d1" }
```

| 状态码 | 场景 | 错误码示例 |
| --- | --- | --- |
| 400 | 参数非法 | `INVALID_REQUEST`、`VALIDATION_FAILED` |
| 401 | 未鉴权 | `UNAUTHORIZED` |
| 403 | 无权限（设备未绑定/工具被禁） | `DEVICE_FORBIDDEN`、`TOOL_NOT_ALLOWED` |
| 404 | 资源不存在 | `PRODUCT_NOT_FOUND`、`TIMER_NOT_FOUND` |
| 409 | 冲突（重复创建、状态不允许） | `DEVICE_ALREADY_BOUND` |
| 422 | 语义错误（命令参数不匹配） | `COMMAND_INPUT_INVALID` |
| 429 | 限流 | `TOO_MANY_REQUESTS` |
| 500 | 未预期 | `INTERNAL_ERROR`（不透出堆栈） |
| 503 | 依赖不可用（DB/MQTT 必需项） | `NOT_READY` |

`code` 字段是给前端做分支的，**不能只返回英文句子**——前端靠字符串匹配会随文案变化而失效。

---

## 7.8 IM 通道：插件式加载

10 个 IM 通道（feishu / dingtalk / discord / telegram / slack / email / matrix / qq / whatsapp / mochat）不需要各写一套生命周期，统一由加载器处理：

```ts
// channels/im-channel-loader.ts
export async function loadImChannels(deps: ImChannelDeps): Promise<Channel[]> {
  const out: Channel[] = [];
  for (const factory of IM_CHANNEL_FACTORIES) {
    const cfg = deps.config.im?.[factory.id];
    if (!cfg?.enabled) continue;
    try {
      out.push(await factory.create({ ...deps, config: cfg }));
    } catch (err) {
      // 单个通道失败不影响整体启动
      deps.log.error(`Failed to start IM channel ${factory.id}`, err);
    }
  }
  return out;
}
```

关键取舍：**单个 IM 失败不能阻断启动**。飞书 token 过期是常态，如果它让整个网关起不来，设备控制也会一起挂掉。

每个通道的实现只需要三件事：

1. 把平台消息转成 `InboundMessage`（`sessionId` 建议 `im:<channel>:<chatId>`）。
2. 实现 `send()` 调平台 API。
3. 处理平台的重试/去重（多数平台会重发，需按 `messageId` 去重）。

---

## 7.9 A2A 通道：Agent 之间说话

A2A（Agent-to-Agent）让一个 Agent 把请求转给另一个 Agent（可能是另一台网关、另一个产品）。

```ts
export class A2AChannel extends Channel {
  name = "a2a";
  async start() {
    // 订阅 a2a 请求主题
    this.transport.subscribe(buildA2ARequestTopic(this.orgId, this.unitId, this.instanceNamespace));
  }
  async send(m: OutboundMessage) {
    // 回复到请求方指定的 replyTo
  }
}
```

A2A 的特殊之处：

- **身份**：每个产品一个 agentId（`buildProductA2AAgentId`），发布到目录（`agent-publisher`），其他 Agent 通过 discovery 找到它。
- **策略**：`use_a2a` 是否可用、能调哪些目标，由 `A2ACollaborationPolicy` 决定（agentIds / devices / sceneIds 三个白名单）。
- **防止回声**：A2A 回合不能再触发 A2A（`options.a2a.source !== "a2a"` 才注入工具），否则两个 Agent 会无限互调。

---

## 7.10 语音通道

语音是一条独立的 WebSocket 链路，不走 HTTP：

```
客户端 --WS--> /voice
   ├─ 上行音频帧（16k/24k PCM 或 opus）
   ├─ ASR（火山/阿里/AWS）
   ├─ 文本 → Agent turn（工具被 voiceToolNames 裁剪）
   ├─ TTS（火山/阿里/AWS/ElevenLabs）
   └─ 下行音频帧 + 文本字幕
```

三个体验细节：

- **工具等待音**：工具执行超过 `toolStartMessageDelayMs`（默认 800ms）时先播一句"正在处理"，否则用户以为断线。
- **早反馈**：`voice-early-feedback.ts` 在模型还没出文本时先给出"好的"这类短句。
- **问题缓存**：`voice_question_cache` 缓存"相似问题 → 回答"，减少重复推理。

教学项目可以先只实现"文本进、文本出"的 WS 通道，音频链路留到 M9 之后。

---

## 验收清单（M6）

- [ ] `/health`、`/livez`、`/readyz` 语义正确（MQTT 断开不影响 healthy）
- [ ] `/api/chat` 流式返回 `started → delta* → complete`，断开连接会取消 turn
- [ ] 非流式模式返回完整文本与状态
- [ ] 产品/设备/工作流/定时/日志 五组 REST 全通（≥ 25 条 curl）
- [ ] 未鉴权访问 `/api/products` 返回 401
- [ ] 404/405/409 语义正确，错误体含 `code`
- [ ] MQTT 通道能收发一句话，断线 5 秒内重连
- [ ] 单个 IM 通道配置错误不影响启动
- [ ] A2A 回合不会再次注入 A2A 工具
- [ ] 静态资源：`/assets/*` 长缓存，`index.html` 不缓存

---

## 常见坑

1. **SSE 被 Nginx 缓冲**：需要 `X-Accel-Buffering: no` 与 `Content-Type: text/event-stream`。
2. **`/api/chat` 同步等结果**：模型慢时网关连接堆积。必须流式 + 超时。
3. **客户端断开后不 abort**：白白消耗 token，还会继续执行命令。
4. **路由顺序错误**：`/products/:id` 写在 `/products/:id/devices` 前面且用了前缀匹配，会吞掉后者。
5. **`decodeURIComponent` 未校验**：`%2F` 解码出 `/`，路径穿越。
6. **MQTT 订阅用具体主题**：设备一多订阅数爆炸，用 `+` 通配。
7. **IM 去重没做**：平台重发导致同一句话被回复两次。
8. **静态资源与 API 同源未隔离**：前端路由 `/products` 与 API `/api/products` 混淆，刷新页面 404。

## 7.11 决策与 JEV：让模型只做"选择题"

前面所有端点都是"让模型写点什么"。还有一类相反的端点：**把候选摆好，只让模型选一个**。源码里这条通路叫 `decision/`（客户端）与 `jev-command-api.ts`（端点），模型是 TypeSafe 的 JEV（默认 `jev-latest`）。

### 7.11.1 为什么要单开一条通路

| | 主 Agent 对话 | 决策模型（JEV） |
| --- | --- | --- |
| 动作空间 | 37 个工具 + 动态扩展 | 2–20 个候选 id |
| 输出 | 自由文本 + 工具调用 | `choice` + `confidence` + `probabilities` |
| 能查设备 | 能 | 不能 |
| 可校验性 | 靠提示词与审批 | 强（不在候选内就判非法） |
| 成本/延迟 | 多轮大模型 | 1–6 次短输出调用 |

一句话：**需要探索就走 Agent，需要在已知动作里选就走 JEV**。

### 7.11.2 客户端骨架

```ts
class DecisionModelService {
  constructor(private options: { getConfig: () => DecisionConfig }) {}

  async decide(input: { state: unknown; question: string; choices: Record<string, string> }, signal?: AbortSignal) {
    const { state, ...question } = input;
    const results = await this.decideAll(state, { decision: question }, signal);
    return results.decision;
  }

  async decideAll(state: unknown, questions: Record<string, { question: string; choices: Record<string, string> }>, signal?: AbortSignal) {
    const cfg = await this.options.getConfig();          // 每次读实时配置
    if (!cfg.enabled || cfg.provider !== "typesafe" || !cfg.apiKey.trim()) {
      throw new DecisionModelError("DECISION_MODEL_UNAVAILABLE", "Decision model is disabled or has no API key.");
    }
    const client = new TypeSafeClient({
      apiKey: cfg.apiKey,
      baseURL: "https://api.typesafe.ai",
      timeout: cfg.timeoutMs,
      retry: { maxRetries: 0 },                          // 判断类调用不重试
    });
    const response = await client.systemOne({ model: cfg.model, state: serialize(state), questions }, { signal });
    return validateAndSplit(response);                    // 校验失败抛 REQUEST_FAILED
  }
}
```

四个必须写进代码的细节：

1. **`state` 序列化后 ≤ 32 KiB**，超了直接拒绝（不要截断，截断会悄悄改变证据）。
2. **每个候选表自动追加 `insufficient_evidence`**，文案固定"证据不足/矛盾/都不合适，不要猜"。
3. **`maxRetries = 0`**：同一个问题重试可能得到不同答案，会让审计说不清。
4. **校验 `probabilities` 覆盖全部候选**（含弃权项），少一个就判失败——只有赢家没有分布，无法判断"确定"还是"勉强选"。

### 7.11.3 端点：一句话 → 最多 5 条命令

```
POST /api/products/:productId/devices/:deviceId/jev
body: { "message": "先把模式切成手动，再把阈值降到 80" }
resp: { status, steps: [{command:{id,name}, input, confidence, status, error?}], totalMs, error? }
```

主循环（这是整个端点的全部复杂度）：

```ts
const steps = [];
while (steps.length < 5) {
  const decision = await decisionModel.decide({
    state: { userRequest: message, alreadyExecuted: steps },
    question: steps.length === 0
      ? "Which device command should run first?"
      : "Which device command should run next? Choose done once every requested action has been executed.",
    choices: steps.length === 0 ? commandChoices : { ...commandChoices, done: "…" },
  });

  if (decision.choice === "done" || decision.choice === "insufficient_evidence") break;

  const command = commands[Number(decision.choice.slice("command_".length))];
  const resolved = await resolveInput(command, message, steps);   // 每个参数再问一次
  if ("missing" in resolved) { steps.push({ command, input: {}, confidence: decision.confidence, status: "failed", error: `Jev cannot fill parameter "${resolved.missing}"` }); break; }

  if (steps.some(s => s.command.id === command.id && JSON.stringify(s.input) === JSON.stringify(resolved.input))) break;

  const result = await deviceOperations.executeCommand({ product, deviceId, commandId: command.id, input: resolved.input });
  steps.push({ command: { id: command.id, name: command.name }, input: resolved.input, confidence: decision.confidence, status: result.ok ? "executed" : "failed" });
  if (!result.ok) break;
}
```

参数怎么变成候选：

| 字段类型 | 候选来源 |
| --- | --- |
| 数值 | 先从原话里抽数字，过滤范围/步长/枚举/整数约束；无命中再看枚举；再否则按 `step` 展开区间（超过 19 个就放弃） |
| 枚举 | 枚举值（带 label） |
| 布尔 | `[true, false]` |
| 其它 | 不提问；必填则整步失败 |

每个候选表再加一个 `omit`（"用户没提这个参数"）。必填 + `omit` → 失败；可选 + `omit` → 跳过。

**终止条件有六个**：`done`、弃权、5 步用尽、命令+参数重复、参数填不齐、命令执行失败。六个都要有分支，少一个就会出现"停不下来"或"该停没停"。

### 7.11.4 建议的实现顺序

1. 先写 `DecisionRequestSchema` 与单测：31 KiB / 33 KiB、1 个候选、21 个候选、占用保留 id。
2. 用**假客户端**（固定返回某个 choice）把主循环五条分支跑通，不接真模型。
3. 接真模型，只做"选命令"，参数先写死。
4. 再加 `decideAll` 批量填参数。
5. 最后接前端 "Jev" 悬浮面板（可拖拽、位置持久化、显示 thinking/executed/failed/abstained）。

### 7.11.5 验收清单

- [ ] 未配 Key 时首步即 503，`steps` 为空
- [ ] 模型弃权时 `status=abstained`，不是 `failed`
- [ ] 同一命令同一参数第二次出现时循环立即停止
- [ ] 必填参数缺失时 `error` 里带参数名
- [ ] 产品命令数为 1 或 20 时返回 400 `COMMAND_VALIDATION_FAILED`
- [ ] 响应里 `probabilities` 少一个候选 → 判失败，不落库

### 7.11.6 常见坑

1. **第一步就把 `done` 放进候选**：模型首步就"完成"，一条命令都不发。`done` 只能从第二步开始给。
2. **决策失败后"默认选第一个"**：无人值守时会误控真实设备。正确做法是弃权/报错。
3. **把整个事件历史塞进 `state`**：超过 32 KiB 直接 400。先摘要，只留与本次判断相关的事实。
4. **数值区间全量展开**：`0–100 step 0.1` 会得到 1001 个候选，超过 20 上限被拒；应直接放弃该参数而不是硬截断。
5. **用 JEV 做诊断**：它不能查询设备，问"为什么温度高"只会得到一条无关命令。诊断走 Agent 对话。

---

---

## 本章交付物

```
apps/agent-gateway/src/
├─ channels/
│  ├─ base.ts
│  ├─ http/{channel.ts,chat.ts,stream.ts,static.ts,config.ts}
│  ├─ mqtt/index.ts
│  ├─ a2a.ts
│  ├─ im-channel-loader.ts
│  ├─ im-message-sender.ts
│  ├─ ws-voice/index.ts
│  └─ {feishu,dingtalk,discord,telegram,slack,email,matrix,qq,whatsapp,mochat}/
├─ http/{routing.ts,responses.ts,errors.ts,sse.ts,api-token.ts,validation.ts}
├─ http-api/*.ts                      # 含 jev-command-api.ts（JEV 编排）
├─ bus/{events.ts,queue.ts}
├─ decision/decision-model-service.ts # 7.11
└─ standalone/{router.ts,dispatch.ts,sessions.ts,reply-events.ts}
```

下一章：把"事件 → 条件 → 动作"做成可配置的自动化，并让模型参与分支决策但不失控（决策节点与 7.11 复用同一个客户端）。
