# Device Agent —— 课程实现

按老师《Device-Agent 开发指南》分里程碑重建的、**以设备为中心**的 Agent 运行时。

> 本目录是独立 **Bun workspace**。
> 验收口径：**M0–M8 按 L2 行为一致**（同样的输入产生同样的可观察行为，允许实现差异），
> L3 逐字一致只对 `use_command` / `workflow-runner` / `timer-runner` 三个文件做走查。
> 契约（接口路径、工具名、配置项、表结构）以原版 0.5.1 为目标；现有实测范围与裁剪项见[答辩与验收](docs/答辩与验收.md)及[课程覆盖矩阵](docs/课程覆盖矩阵.md)。

---

## 0. 环境

| 组件 | 版本 | 说明 |
| --- | --- | --- |
| Bun | **1.4.5** | 运行时；`bun:sqlite`、`Bun.serve`、`bun test` 都在标准库里 |
| TypeScript | 5.6.3 | 锁定版本，`bun run typecheck` 用 |
| Biome | 2.x | 格式化 + lint + import 排序的唯一真源 |
| zod | 4.6.7 | 注意是 **v4**，与指南示例的 v3 有行为差异，见 §7 |
| drizzle-orm / drizzle-kit | 0.45.4 / 0.31.11 | 29 张表与迁移 |
| mqtt | 5.16.1 | 真实 MQTT 客户端（不走内存假总线） |
| @earendil-works/pi-agent-core | 1.1.0 | **原系统的 Agent 循环**，禁止手写 while |
| @earendil-works/pi-ai | 1.7.0 | mock 流与真模型都依赖它的消息/流类型 |
| Mosquitto | **2.1.4** | 真实 broker，装在 `D:\dsh\bianyuan\mosquitto`，项目托管在 **1884** |

`.npmrc` 已固定 `registry=https://registry.npmmirror.com`（本机官方源不可达）。

---

## 1. 快速开始

```bash
cd device-agent
bun install

# 方式 A：一条命令拉起全套（推荐用于演示）
bun run demo

# 方式 B：分步
bun run mqtt:start        # 起真实 mosquitto（1884）
bun run start             # 起网关（127.0.0.1:3000；需演示设备时用 bun run demo）
```

另开终端：

```bash
curl -s localhost:3000/readyz      # readiness：database + mqtt 都 ready 才 200
curl -s localhost:3000/api/version

# 控制台默认强制登录：先换 12h 会话 cookie，再访问业务 API
curl -c cookies.txt -X POST localhost:3000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"demo-console"}'
curl -b cookies.txt -s localhost:3000/api/products

# Agent 单轮（SSE 流式）
curl -b cookies.txt -N -X POST localhost:3000/api/chat \
  -H 'content-type: application/json' \
  -d '{"sessionId":"s1","message":"列出当前产品的设备"}'
```

### 控制台（M9 / LU-12）

`bun run demo` 或 `bun run start` 后打开 `http://127.0.0.1:3000/login`：

- 账号 `admin`；口令取 `DEVICE_AGENT_CONSOLE_PASSWORD`。`bun run demo` 默认用 `demo-console`；`bun run start` 未设置时会生成 `<home>/secrets/console-password`
- 十个 workspace 路由（九页 + 设备页）：监控 / 设备 / 创建产品 / 工具 / 工作流 / 定时 / 日志 / 设置 / A2A / 关于；对话页支持 SSE 流式与 5 种提示词任务；工作流页含 SVG 画布（节点拖拽/连线/节点 JSON），创建产品页支持 `device.modeling` 生成与校验，监控页有设备选择器、事件 SSE 与图表字段/时间窗，设置页可写配置（重启生效），工具页有白名单开关
- 未登录访问 `/api/*` 返回 401；豁免只有 `/livez` `/readyz` `/health` `/api/version` `/api/auth/*` `/assets/*` `/login`
- 静态资源带内容 hash + `immutable`，`index.html` 用 `no-store`，深链回退到 SPA
- 改完 `web/` 跑 `bun run web:embed`（`bun run build` 会自动跑），把 HTML/JS/CSS 内联成 TypeScript 常量，单文件 exe 才能自带控制台

### A2A 协作

- 本网关暴露 `GET /.well-known/agent-card.json` 与 `POST /a2a`（JSON-RPC `message/send` / `tasks/get`）；入站需设置 `DEVICE_AGENT_A2A_TOKEN`（Bearer），未设置时端点 503。
- 控制台「A2A」页可登记远端 Agent（URL + token）、发消息、查看任务历史；登记并启用后，Agent 工具集多出 `a2a_delegate`（`/api/tool-catalog` 19 → 20）。
- 演示：终端 A `bun run demo:power`（3107），终端 B `bun run a2a:peer`（3200，打印 token）；把 `http://127.0.0.1:3200` + token 填进 A 的 A2A 页即可。


首次启动会自动：

1. 创建 `.device_agent/config.json`（10 个域的默认配置）
2. 创建 / 迁移 `.device_agent/device_agent.sqlite`（29 张表，WAL 模式）
3. 创建 `.device_agent/logs/<date>.log`（JSONL，单行 ≤ 8 KB）
4. 打印配置摘要与 `Gateway ready`

### 常用脚本

| 命令 | 用途 |
| --- | --- |
| `bun run demo` | 一条命令拉起 broker + 网关 + 模拟器，打印 curl，Ctrl+C 按序关闭 |
| `bun run demo:power` | 多场景用电安全与限电自治控制台（3107） |
| `bun run a2a:peer` | 第二个本地 Agent 对端（3200，A2A 演示） |
| `bun run verify:power` / `verify:power-cloud` | 设备级 / 云边协同验收 |
| `bun run start` / `dev` | 启动 / 热重载 |
| `bun run typecheck` / `lint` / `format` | 质量门 |
| `bun test` | 全量单元回归 |
| `bun run db:check` | 起临时库跑迁移，核对表数 / WAL / FK（不依赖 spawn） |
| `bun run db:migrate` | 对**真实运行库**执行迁移（`<home>/device_agent.sqlite`），用于手动修复 / 升级既有环境 |
| `bun run db:generate` | 改 schema 后生成增量迁移 |
| `bun run config:schema` | 从 zod schema 生成 `config/config.schema.json`（随包分发的配置 JSON Schema） |
| `bun run build` | 编译单文件可执行：`dist/device-agent.exe`（先自动 `web:embed`，含 drizzle 副本） |
| `bun run web:embed` | 把 `web/{index.html,app.js,app.css}` 内联成 `src/web/assets.generated.ts` |
| `bun run e2e:m3` | 真实 broker 上的设备、工具和回执闭环（broker 没起会自启） |
| `bun run verify:m4` | SSE、会话与优雅关闭验收（不依赖 broker） |
| `bun run verify:merge` | 合并探活：既有路由与新增路由共存（18 项断言） |
| `bun run verify:transport` | HTTP/TLS、防误降级、请求 ID 与超时强制关闭 |
| `bun run verify:package` | 独立目录运行打包产物与迁移 |
| `bun run verify:sdk` | 用打出的网关实际运行 SDK 客户端 |
| `bash tests/e2e.sh` | 六个运行场景的统一入口（工作流 / 定时由 177 条自动化测试覆盖） |
| `bun run mqtt:start` / `stop` / `status` | 项目托管 mosquitto |

---

## 2. 已完成：M0 / LU-01 工程骨架

| 交付项 | 实现 | 验证 |
| --- | --- | --- |
| 配置三层结构 | 代码内置 zod schema + `.device_agent/config.json` + 环境变量覆盖 | 首启播种、坏配置回退默认值并记 issues |
| 10 个配置域 | `version / cloud / mqtt / models / iotPlatform / voice / im / logging / aiCredits / permissions` | `/api/version` 可见 |
| **未知域被拒** | 顶层 schema 加 `.strict()` | `mqqt:` 这类拼写错误直接报错，不再被静默忽略 |
| 结构化日志 | JSONL、按天切分、单行 ≤ 8 KB、写失败降级不抛异常 | `.device_agent/logs/*.log` |
| 运行时路径 | 区分源码运行与 `--compile` 产物；仓库根用 `bun.lock` 判定 | `.device_agent` 落在 workspace 根 |
| 健康检查语义分离 | `/livez` 不查库；`/readyz` 检查依赖；`/health` 保留做兼容 | `/readyz` 依赖未就绪返回 503 |
| 监听地址 | **默认 127.0.0.1**（可用 `HOST` 覆盖） | 写死 `0.0.0.0` 是安全红线 |
| 入口分派 | `--version` / `--help` / `--print-config`；角色 `standalone` | — |

---

## 3. 已完成：M1 / LU-02 契约层

`packages/shared/src/` 下的契约与约束：

| 文件 | 契约内容 | 关键约束 |
| --- | --- | --- |
| `device-spec.ts` | 7 种类型、3 种事件类型 | 故意不提供 object/嵌套，结构化数据走 `json` |
| `device-spec-schema.ts` | 结构校验 + 三条跨字段约束 | enum 只能用在 string/int/float/enum；元素类型须一致；defaultValue 须兼容且在枚举内；`telemetry → properties` 旧字段兼容 |
| `device-spec-tools.ts` | DeviceSpec → TypeBox 工具参数 | 命令名是字面量枚举（**模型无法编造命令**）；`additionalProperties: false` |
| `mqtt-topics.ts` | 10 个主题模板 + 渲染 / 反解 / 通配 | 占位符含 `/` 抛错；空产品 ID 兜底为 `_`；`v1/` 与 `device-agent/` 双前缀是**历史兼容，不可统一** |
| `agent-tool-descriptor.ts` | 工具描述符注册表 | 10 个内置工具 / 10 个分组；写文件类 `approval: always` |
| `session-contract.ts` | 会话 ID 与流式事件 `AgentReplyEvent` | 拒绝控制字符、路径分隔符、`..`；长度 ≤ 128 |

> 这些约束都是"看起来能跑、但会静默出错"的地方：拼错的配置域被忽略、含 `/` 的产品 ID 订阅到别人的主题、
> 模型往工具参数里塞多余字段。所以每条都配了断言。

---

## 4. 已完成：M2 / LU-03 持久化

**29 张表** = 核心 25 张（指南 22 + `product_versions` + `device_commands` + `ai_usage_records`）+ 用电场景 2 张 + A2A 2 张
（前两张是 `AGENTS.md` 点名的核心表，指南清单未单列；`ai_usage_records` 是 LU-13 计量新增，取并集；总数仍满足 `≥ 22` 的硬指标）。

| 分组 | 表 |
| --- | --- |
| 产品与设备 | `products` / `product_versions` / `devices` / `tags` / `device_tags` |
| 设备数据 | `device_events`（13 种事件类型，只增不改，按天清理） |
| 命令台账 | `device_commands`（pending / completed / failed / timeout 四态） |
| 自动化 | `workflow_rules` / `workflow_runs` / `workflow_run_steps` / `workflow_dedupe_keys` |
| 定时 | `agent_timers` / `agent_timer_runs` |
| 计量 | `ai_usage_records`（LU-13；按 provider+model 记账，成本落库） |
| 记忆与身份 | `memory_items` / `memory_events` / `principals` |
| 对外集成 | `webhook_endpoints` / `webhook_credentials` / `webhook_credential_key_check` / `marketplace_cards` / `marketplace_apps` / `app_sessions` |
| 语音 | `voice_keyword_terms` / `voice_question_cache` |

**约束写在 schema 里**（绕过 service 直接写 SQL 也造不出非法行）：
状态列全部 `check`；产品 ID 用 `NOT GLOB '*[^A-Za-z0-9_-]*'`
（注意不能写 `GLOB '[A-Za-z0-9_-]*'`——那只约束首字符，`bad/id` 照样能过）。

**`DeviceService` 门面**（方法对齐指南 3.4.2）落地四个易错点：

1. **注册幂等** —— MQTT 每次重连都会"首见"，不幂等会让设备表指数增长
2. **事件游标分页** —— 用 `id < beforeId`，不用 `offset`（持续写入的表会漏行且越翻越慢）
3. **状态更新带 `last_seen_at`** —— 只改 status 会出现"在线但 3 小时前上报"
4. **删除产品事务级联** —— 显式删 6 张表，不依赖 SQLite 的 `ON DELETE CASCADE`

**命令台账三态 + 超时**：`pending → completed | failed | timeout`，超时由 `expireCommands()` **轮询**判定，
**不用 `setTimeout`**（进程重启后定时器会丢，台账才是唯一事实来源）。
幂等由调用方显式 `idempotencyKey` 驱动（可空，唯一索引建在它上面；SQLite 把 NULL 视为互不相同）。

---

## 5. 已完成：M3 / LU-04 设备闭环

真实 broker 上的完整链路，无内存假总线：

```
设备模拟器 ──publish──► v1/{p}/{d}/telemetry ──► MQTT ingress ──► 设备幂等注册 ──► 影子更新 ──► 事件落库
           ◄─subscribe── device-agent/{p}/device/{d}/commands ◄── CommandDispatcher（台账 pending）
           ──publish──► device-agent/{p}/device/{d}/responses ──► 台账回填 completed/failed
```

| 模块 | 要点 |
| --- | --- |
| `iot-platform/providers/default` | 主题反解、三类上行报文解析、下行命令构造 |
| `devices/mqtt-link.ts` | mqtt@5 封装；**重连交给库的 `reconnectPeriod`**，不自己写 while 重试 |
| `devices/mqtt-ingress.ts` | 坏报文记 `validation_error` 后返回，**不让链路挂掉**；**不自动创建产品**（仅凭主题建产品是安全漏洞） |
| `devices/command-dispatcher.ts` | 建台账 → 发布下行 → 回执回填 → 轮询收敛 timeout；**下发成功 ≠ completed** |
| `devices/simulator.ts` | 独立 MQTT 连接（独立 clientId），发遥测 + 响应命令，可注入响应延迟 |

**降级不阻塞**：broker 连不上时网关照常启动，`/readyz` 报 `mqtt.ready=false`；
`publish` 失败时台账保持 `pending`，由 timeout 收敛。

验收：`bun run e2e:m3` —— 连 broker / readyz / 遥测落库 / 影子 online / 命令发布 / 台账 pending /
回执后 completed / 事件留痕 / 收发计数，并覆盖工具作用域和 REST 台账。

---

## 6. 已完成：M4 / LU-05 Agent 单轮

`POST /api/chat`，SSE 流式：`tool_start → tool_result → delta* → usage → done`。

### 循环是库的，不是我们的

`agent/turn.ts` 里没有任何 `while` 循环，只有：

```ts
const agent = new Agent({ initialState, streamFn, ... });
agent.subscribe((event) => { /* 转成 AgentReplyEvent */ });
await agent.prompt(message);
```

工具执行、多轮衔接、`stopReason: "length"` 时的半截工具调用判定，全部由
`@earendil-works/pi-agent-core@1.1.0` 负责。**这是评分红线**，也最容易"看起来对但实际自己写了一遍"。

### mock 模型 → 真模型只改配置

`agent/model.ts` 的 `createAgentStreamFn()` 按 `config.models.agent.provider` 分派：

```json
"models": { "agent": { "provider": "openai",
                        "baseUrl": "https://api.openai.com/v1",
                        "apiKey": "sk-...",
                        "model": "gpt-4o-mini" } }
```

`provider !== "mock"` 时走 pi-ai 的 `openai-completions`（**动态 import**，mock 模式下进程完全不加载该 SDK）。
OpenAI 兼容端点（豆包 / ollama / vLLM）只换 `baseUrl`。**工具、事件流、SSE、会话落盘一行不改。**

### 用环境变量接真实模型（不改 config.json）

`loadDeviceAgentConfig()` 成功解析后会用 `applyModelEnvOverrides()` 覆盖 `models.agent`，
所以 Key 可以只存在于当前 shell 里，不必写进 `config.json`：

```powershell
$env:DEVICE_AGENT_MODEL_PROVIDER = "openai"
$env:DEVICE_AGENT_MODEL_BASE_URL = "https://api.openai.com/v1"
$env:DEVICE_AGENT_MODEL_ID = "gpt-4o-mini"
$env:DEVICE_AGENT_MODEL_API_KEY = "<你的 key>"
bun run demo:power
```

- 也认常见别名：`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`（仅当 provider 为 `openai` 时生效）；
  `DEVICE_AGENT_MODEL_*` 优先级高于 `OPENAI_*`。
- 可选 `DEVICE_AGENT_MODEL_TEMPERATURE`（0..2）、`DEVICE_AGENT_MODEL_MAX_TOKENS`（正整数），非法值静默忽略；
  `DEVICE_AGENT_MODEL_ID` 兼容旧名 `DEVICE_AGENT_MODEL`。
- **Bun 会自动加载当前目录的 `.env`**，把上面几行写进 `device-agent/.env` 也能生效（该文件已被 gitignore 排除）。
- 环境变量只覆盖内存中的配置：`config.json` / `PUT /api/config` 写盘时**不会**把 Key 落盘，日志与错误信息也只露 provider/model。
- `bun run verify:real-model` 可用本地假 OpenAI 服务验证 `openai-completions` 流式链路（**不证明**真实第三方鉴权）。

### 工具回灌是真的

mock 从 system prompt 读产品作用域 → 发起 `list_devices` → 工具用 `DeviceService` **真查库** →
结果以 `toolResult` 回灌 → mock 把 JSON 说成人话。SSE 里能逐帧看到这条链。

### 会话

- `<home>/pi-sessions/<sessionId>.jsonl`：首行 `{"type":"session",...}`，之后每行一条消息
- **system 不落盘**（时间 / 工具清单每回合重建，避免冻结过期上下文）
- 坏行跳过并计数；header 损坏时追加前重写修复
- `sessionId` 先过 `validateSessionId`，`pathFor()` 再做一次目录包含性检查（纵深防御）
- 同 sessionId 串行、不同 session 并行（避免并发写同一 jsonl 交错）

### HTTP 契约

- `content-type: text/event-stream`、`cache-control: no-cache, no-transform`、`x-accel-buffering: no`
- 帧 = `event: <kind>` + `data: <AgentReplyEvent JSON>`（含 `sessionId` / `seq`）
- **`done` 永远是最后一帧**；中途失败先 `error` 再补 `done`
- 客户端断开 → `req.signal` → `agent.abort()` → 透传到工具
- 错误体全部英文 `code` + 英文 message；`GET /api/chat` 返回 405 + `Allow`

验收：`bun run verify:m4` —— 帧序、会话落盘、错误响应、探针与在途 SSE 优雅关闭。

---

## 7. 已完成：M5–M8（在对方基线之上补齐）

> 本节四个里程碑是**移植到另一条开发线（`e35b8ec`）之上**的成果。设备工具沿用对方的 scoped 实现
> （`deviceId` 收窄为 `Type.Literal`），我们只补它没有的模块。

### M5 / LU-06 工具系统

| 组 | 工具 | 装配条件 |
| --- | --- | --- |
| 设备 | `device-tools.ts`（对方实现） | 需要产品作用域 |
| 记忆 | `remember_memory` / `search_memory` / `list_memories` / `forget_memory` | 始终 |
| 工作区 | `read_file` / `write_file` / `list_directory` / `execute_command` | 始终；写/执行需审批 |
| 工作流 | `save_workflow` / `list_workflows` / `set_workflow_enabled` / `delete_workflow` | 工作流运行时存在 |
| 定时 | `schedule_task` / `list_scheduled_tasks` / `update_scheduled_task` / `cancel_scheduled_task` | 定时器存在 |
| 技能 | `use_skill` | `.agents/skills` 加载成功 |

**装配是五层叠加**：静态组 → 动态扩展（接口位）→ 能力白名单（`metadata.agentCapabilities.toolNames`）→
场景裁剪（语音 / 定时策略快照）→ 冲突校验（重名抛错，不静默覆盖）。
**工具数量动态**：`/api/tool-catalog` 实测 **18** 个；无作用域时更少，取决于产品声明的 commands。
目录按"真实装配结果"枚举，刻意不等于描述符表全量——目录必须与实际可用性一致。

### M6 / LU-07 REST

- 产品 / 版本 / 设备 / 事件（`beforeId` 游标）/ 标签 / 命令 / 运维 + 工作流 / 定时端点
- **405 + `Allow` 头**：路径匹配但方法不对时返回 405，`Allow` 列出已注册方法
- **`/api/config` 递归脱敏**：键名匹配 `api|password|secret|token|...` 的值替换为 `***`，空串保持空串（区分"没配"与"配了打码"）
- **`PUT /api/config`**：只接受 models.agent / mqtt / voice / permissions 的 patch；密钥省略=保持、`null`=清除、`***` 拒绝；写 config.json 后返回 `restartRequired:true`（运行期不热加载）
- **优雅关闭**：停止接收新请求 → 等在飞回合（有上限）→ 关事件桥 → 关定时 → 关 HTTP → 关 MQTT → 关 DB

### M7 / LU-09 工作流

5 种触发器（`telemetry` / `device_event` / `device_online|offline` / `command_result`）+ 手动触发；
8 个条件操作符（类型不匹配一律 false）；7 种动作；6 种图节点（`switch` 支持 `firstMatch`/`allMatches`，`join` 支持 `all`/`any`）。

- **六条图校验**：保留 id、重复 id、触发器出边、边端点存在、`sourcePort` 合法性、无环（错误带 JSON 路径与 nodeId）
- **去重**：`sha256(ruleId|eventId)` + 唯一索引抢占，TTL 24h
- **防自激三道防线**：`source=workflow` 且 `workflowId===rule.id` 永远跳过；其它工作流事件默认忽略；同规则同设备最小间隔
- **进程重启**：启动时把陈旧 `running` 收敛为 `failed`（`WORKFLOW_RUN_INTERRUPTED`），不留永远 running 的记录

### M8 / LU-10 定时与技能

- **自写 5 字段 cron**（不引第三方库）：`*` / `n` / `a-b` / `*/n` / `a-b/n` / 逗号列表；日与周的 OR 语义；时区墙钟数学；DST 回拨取首个候选、跳过则顺延；永不匹配的表达式创建期报错而不是死循环
- **调度器**：单轮最多唤醒 20 个、并发 8、5s 重查；条件更新抢占用 `status='active' AND next_run_at<=now`；misfire 支持 `skip` / `run_once` / `catch_up`（上限 3）
- **执行**：独立会话 `cron:<timerId>:<runId>` + 创建时冻结的**策略快照**（防止"创建时只能查设备、执行时却能下命令"）；指数退避重试上限 3 次；`once` 成功后转 `completed`
- **技能**：`SKILL.md` 的 front matter 校验（name 与目录一致、重名、缺字段直接启动失败并指出文件）；系统提示词只注入 `name + description`，全文按需 `use_skill`；`base: skill:<name>` 的相对路径逃逸被拒

### 合并带来的 3 处行为取舍（如实记录）

1. **重叠路径以既有实现为准**：`/api/products/.../commands`、`.../tags` 走对方更严格的逻辑（等 MQTT 回执、跨设备 403）
2. **非法路径参数返回 404 而不是 400**：对方的 `prefixHttpRoutes` 用 `^[A-Za-z0-9_-]+$` 白名单过滤，`%2F`、`..` 根本进不到 handler
3. **405 响应体用对方的形状** `{code, message}` + `Allow` 头，不再带 `details.allow`

测试基线因此从移植前的 513 降到 **429**：部分用例被对方的等价（且更严格）用例替代，功能未减少。此后补 `query_service_logs` 与 HTTP drain 用例（433），M9 又加 13 条，随后补工具描述符覆盖断言 +1；LU-13 计量/usage API/SSO/真实模型路径再 +34，控制台补齐（画布/SSE/validate/versions）再 +26，设置写入与工具开关再 +3；登录失败限流与动态扩展装配 +20；用电场景 +24；A2A 与真实模型环境变量再 +23，当前为 **567**。

---

## 8. 与指南的已知偏差（答辩要能解释）

1. **zod v4 而非 v3**
   v4 的 `.default(value)` **不会**把默认值再送进 schema 解析，导致嵌套默认值失效
   （实测 `models.agent.provider === undefined`）。本实现统一改为 `.default(() => SubSchema.parse({}))`。

2. **`Bun.serve` 没有 `.listen()`**
   指南 1.8 的示例隐含了一个 `listen` 步骤；实际 `Bun.serve()` 返回时已监听。

3. **仓库根判定**
   指南用 `package.json` 定位仓库根；workspace 布局下会误命中 `apps/agent-gateway/package.json`，
   导致 `.device_agent` 建到子包目录。改用 `bun.lock` / `bunfig.toml` 等 monorepo 根标记。

4. **日志写 stderr 而非 stdout**，避免与 CLI 的 `--print-config` 输出混淆污染管道。

5. **`strict: false` 下布尔字面量判别式不窄化**
   tsconfig 沿用 `strict: false`（避免上万条隐式 any），此时 `{ok:true}|{ok:false}` 的联合
   用 `if (!r.ok)` **收不窄**。解析结果一律用「带可选字段的单一结构」而非 discriminated union。

6. **workspace 包必须在各自 `package.json` 声明 `"workspace:*"`**
   Bun 不会为未声明的 workspace 包建链接，表现为 `Cannot find module '@device-agent/shared/xxx'`
   （tsconfig paths 只在部分场景兜住）。

7. **显式声明 `@earendil-works/pi-ai`**
   它只是 pi-agent-core 的传递依赖，Bun 不会提升到顶层。mock 必须用它的
   `createAssistantMessageEventStream()`（`AssistantMessageEventStream` 带私有字段，结构伪造过不了类型）。

8. **命令幂等由显式 `idempotencyKey` 驱动**
   初版唯一键是 `(product, device, command, sentAt)`，`sentAt` 只有毫秒精度——
   同毫秒内两条同名命令会被 `INSERT OR IGNORE` 静默吞掉，表现为"用户连点两次，第二次凭空消失"。
   已改为可空幂等键 + 唯一索引（NULL 不参与唯一性）。

---

## 9. 目录结构

```
device-agent/
├─ apps/agent-gateway/src/
│  ├─ main.ts                    入口：env → 日志 → CLI → 角色分派 → 优雅关闭
│  ├─ gateway.ts                 生命周期聚合：配置 → DB → MQTT → 健康检查 → 超时轮询 → 模拟器 → HTTP
│  ├─ cli/index.ts               commander：--version / --help / --print-config
│  ├─ standalone/
│  │  ├─ health.ts               健康检查注册表（critical 语义）
│  │  └─ http-server.ts          Bun.serve：/livez /readyz /health /api/version /api/chat
│  ├─ devices/
│  │  ├─ mqtt-link.ts            MQTT 封装（重连交给库，降级不阻塞）
│  │  ├─ mqtt-ingress.ts         三类上行 → 注册 / 入库
│  │  ├─ command-dispatcher.ts   命令台账 + 回执回填 + timeout 收敛
│  │  └─ simulator.ts            本地设备模拟器
│  ├─ agent/
│  │  ├─ model.ts                mock ↔ 真模型的唯一开关点
│  │  ├─ model-mock.ts           mock StreamFn（事件协议：text / toolcall）
│  │  ├─ session-store.ts        pi-sessions/*.jsonl 读写
│  │  ├─ system-prompt.ts        提示词拼装（时间 / 作用域 / 设备 / 工具清单 / 技能目录）
│  │  ├─ tools.ts                工具装配入口（转发到 tools/ 与五层裁剪）
│  │  ├─ capabilities.ts         五层装配
│  │  ├─ capability-policy.ts    白名单 / 语音 / 定时快照裁剪 + 审批闸门
│  │  ├─ skills/                 SKILL.md 解析、校验、路径安全、提示词注入
│  │  └─ turn.ts                 用 Agent 类跑回合，事件 → AgentReplyEvent
│  ├─ tools/
│  │  ├─ device-tools.ts         设备工具（scoped deviceId Literal）
│  │  ├─ memory-tools.ts         记忆 4 个
│  │  ├─ workspace-tools.ts      工作区 4 个（路径白名单 + 审批）
│  │  ├─ workflow-tools.ts       工作流 4 个
│  │  ├─ timer-tools.ts          定时 4 个
│  │  └─ skill-tool.ts           use_skill
│  ├─ automation/
│  │  ├─ workflow/               规则 schema、六条图校验、条件、动作、flow 执行器、runner、事件桥
│  │  └─ timers/                 cron 解析、调度器、执行器、timer-manager、SSE 事件
│  ├─ http-api/
│  │  ├─ routes.ts               路由装配（复用既有 prefixHttpRoutes）
│  │  ├─ route-table.ts          本线路由表
│  │  ├─ products-api.ts / devices-api.ts / ops-api.ts
│  │  ├─ workflows-api.ts / timers-api.ts
│  │  └─ errors.ts / responses.ts / validation.ts / mask.ts / resource-lookup.ts
│  └─ utils/logger.ts            JSONL 结构化日志
├─ packages/
│  ├─ shared/src/                契约（配置 / DeviceSpec / 主题 / 工具描述符 / 会话）
│  ├─ persistence/src/           Drizzle schema + 迁移 + DeviceService + workflow-service + timer-service
│  └─ iot-platform/src/          default provider（主题与报文翻译）
├─ drizzle/                      drizzle-kit 生成的迁移（0000 建表、0001 幂等键）
├─ config/
│  ├─ mosquitto.conf             项目托管 broker 配置（1884）
│  └─ config.schema.json         由 zod schema 生成，随包分发（勿手改）
├─ .agents/skills/               技能包（device-control / device-dashboard + README）
├─ docs/                         答辩与验收、课程覆盖矩阵（对方线产出）
├─ scripts/                      demo / e2e / verify / merge-probe / build / broker / db 自检 / 生成 schema
├─ tests/e2e.sh                  六场景 + 两走查统一入口（对方线产出）
├─ dist/                         打包产物（gitignore）
└─ .device_agent/                运行态（config.json 含密钥、sqlite、logs、pi-sessions）— 不要提交
```

---

## 10. 里程碑进度

| 里程碑 | 对应单元 | 状态 |
| --- | --- | --- |
| M0 工程骨架 | LU-00 / LU-01 | ✅ |
| M1 契约层 | LU-02 | ✅ |
| M2 持久化（25 表） | LU-03 | ✅ |
| M3 设备闭环 | LU-04 | ✅ |
| M4 Agent 单轮 | LU-05 | ✅ |
| M5 工具系统 | LU-06 | ✅ 设备（scoped）+ 记忆 4 + 工作区 4 + 工作流 4 + 定时 4 + 技能 1 + 服务日志 1；`/api/tool-catalog` 无协作 Agent 时 19、登记后 20（含 `a2a_delegate`） |
| M6 通道与 API | LU-07 | ✅ HTTP/SSE + REST + TLS + 优雅关闭 + A2A Agent Card / JSON-RPC；IM / 语音通道未接（设计走查） |
| M7 工作流 | LU-09 | ✅ 5 触发器 / 8 操作符 / 7 动作 / 6 节点 + 去重 + 防自激 |
| M8 定时 + 技能 | LU-10 | ✅ 3 种调度 + 自写 cron + 策略快照 + `SKILL.md` 校验 |
| M9 控制台 + 发布 | LU-12 / LU-13 | ✅ LU-12：十路由控制台（九页 + 设备页）+ `console-auth`（HMAC cookie / 12h / 默认强制）+ 登录失败限流（5 次/60s，可配）+ A2A 页（Agent 登记/发消息/任务历史）+ FR-27 五类提示词任务 + 静态托管与 embed + 工作流 SVG 画布 + 设备事件 SSE + 产品建模/校验 + 设备选择器 + 设置页写入 + 工具白名单开关；LU-13：`ai_usage_records` / usage API / release manifest 签名；SSO 端点骨架（未做 IdP code exchange） |

### 交付状态（2026-12-08 实测，A2A 后）

- 课程交付物已产出：`docs/多场景用电安全与限电自治-边缘计算课程报告.pdf`（已更新到 567 测试）、`docs/多场景用电安全与限电自治-八分钟答辩.pptx`（8 页）、`docs/演示话术脚本.md` 等；当前代码为 567 测试 / 29 表 / 6 迁移
- 质量门：`bun test` **567 pass / 0 fail**（45 文件 / 2098 expect）；`bun run lint` **exit 0**（212 文件，0 warnings / 24 infos，均非阻断）；`db:check` 29 表 / 6 迁移；`verify:power` 7 组、`verify:power-cloud` 4 项全 PASS；`verify:m4` 16 项、`verify:merge` 18 项、`verify:transport` 全 PASS；`verify:real-model` 35/35 PASS；`verify:package` PASS；`verify:release` 需带 `DEVICE_AGENT_RELEASE_KEY` 才能复验签名

---

## 11. 课程验收

- 控制台：`curl -s -o /dev/null -w '%{http_code}' localhost:3000/api/products` → **401**；`POST /api/auth/login` 拿 cookie 后同一请求 → **200**；`/login` → 200。
- 提示词任务：`POST /api/chat -d '{"promptTask":"device.modeling","tools":"none"}'` → 200 SSE；`tools:"all"` → 400 `PROMPT_TASK_REQUIRES_NO_TOOLS`。
- `bun run verify:transport`：HTTP/TLS、cookie 与 Bearer 两条鉴权通道、请求 ID 与超时强制关闭。
- `bun run build && bun run verify:package`：独立目录运行可执行文件和迁移（控制台已 embed，不依赖外部 `web/`）。
- `bun run verify:sdk`：用上一步打出的网关下载并实际运行四种客户端（需要 python 与 C 工具链）。
- `bash tests/e2e.sh`：六个运行场景的统一入口；工作流与定时执行由 177 条自动化测试覆盖。工具链和实测边界见[答辩与验收](docs/答辩与验收.md)。

外部监听要求 API token 与 TLS；配置方式见答辩文档。SDK 包不含令牌，客户端运行时读取环境变量。
