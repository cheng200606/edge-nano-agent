# Device Agent 从零实现指南

> 依据 `device-agent 0.5.1` 发布物还原出的工程（`C:\教改论文\da_analysis\device-agent-src`）编写。
> 目标：让一个具备 TypeScript / Node 基础的学生，按本指南分阶段把整套系统重新实现出来，而不是"复制一份代码"。

---

## 三种阅读方式

| 形式 | 文件 | 适合 |
| --- | --- | --- |
| 网页版（带侧栏导航） | `Device-Agent-开发指南.html` | 学生边做边查，浏览器直接打开 |
| 合订本 | `Device-Agent-开发指南-合订本.md` | 打印、导入 Word/Typora、发给学生 |
| 分章 | `README.md` + `01…11` + 附录 | 按周布置任务、逐章批改 |
| 实验单元 | `00-实验单元手册.md` | **教师排课 / 学生自查**：把 296 条需求切成 17 个一周量单元 |

> HTML 由 `build_html.py` 从分章 Markdown 生成；改完 Markdown 重跑一次即可。

---

## 0. 先弄清楚你要造什么

Device Agent 不是"一个聊天机器人 + 一堆 API"，它是一个**以设备为中心、可被多种入口触发的 Agent 运行时**。一句话概括：

> 给一个产品建模（设备有哪些属性、能执行哪些命令、上报哪些遥测），把模型放进"当前产品/设备作用域"里，让它通过工具去查设备、下命令、写工作流、设定时任务，并通过 HTTP / MQTT / IM / 语音等多种通道对外服务。

它的能力边界可以用一张表说清：

| 能力 | 表现 | 对应模块 |
| --- | --- | --- |
| 设备建模 | 产品 → DeviceSpec → 命令/属性/事件 schema → 模型可见的工具参数 | `packages/iot-platform`、`packages/shared/device-spec*` |
| 设备控制 | `use_command` 下发 → 等响应 → 台账落库 → 回填给模型 | `devices/`、`tools/device-tools.ts` |
| 对话 | 按 product/device 分作用域的会话，历史落 jsonl，可续聊 | `agent/`、`standalone/sessions.ts` |
| 多入口 | HTTP SSE、MQTT、A2A、飞书/钉钉/Discord…、语音 WebSocket | `channels/` |
| 自动化 | 事件触发工作流（条件、分支、Agent 步骤、决策模型） | `workflows/`、`packages/shared/workflow-core.ts` |
| 定时 | cron / interval / once，独立会话执行，可回传结果 | `timers/` |
| 可扩展 | `.agents/skills/*/SKILL.md` 技能包 + 动态工具扩展 | `skills/`、`tools/extensions/` |
| 控制台 | 产品/设备/工作流/定时/日志/A2A/设置 九个页面 | `web/` |

### 0.1 真实工程量（用于心理预期）

| 包 | 文件数 | 行数 | 职责 |
| --- | --- | --- | --- |
| `apps/agent-gateway` | 326 | 51,697 | 网关：Agent 运行时、工具、通道、API、工作流、定时 |
| `packages/persistence` | 77 | 20,754 | Drizzle + SQLite/PG，22 张表，设备服务聚合 |
| `packages/iot-platform` | 77 | 9,176 | 3 个平台 provider + 设备协议 + 运行时模型 |
| `packages/shared` | 50 | 4,480 | 契约层：配置、DeviceSpec、MQTT 主题、工作流、会话 |
| `packages/skitter` | 13 | 1,944 | 面向 App/Agent 目录的轻量编排 |
| `packages/prompts` | 9 | 370 | 8 个提示词模板与拼装逻辑 |

总计约 **8.8 万行**。这不是一周能"抄完"的量，所以本指南把它切成 **9 个里程碑**，每个里程碑都能独立运行、独立验收。

---

## 1. 架构：五层 + 一条消息主线

```
┌──────────────────────────────────────────────────────────────┐
│ 入口层  HTTP(SSE)  MQTT  A2A  IM(feishu/dingtalk/…)  Voice   │
│         channels/*  ← 统一 Channel 基类 + MessageBus          │
├──────────────────────────────────────────────────────────────┤
│ 编排层  AgentRouter（准入、排队、会话、技能热加载）           │
│         standalone/{router,dispatch,sessions,turn}.ts         │
├──────────────────────────────────────────────────────────────┤
│ 智能层  Agent turn（pi-agent-core） + 工具集 + 系统提示词      │
│         agent/*  tools/*  skills/*  prompts/*                 │
├──────────────────────────────────────────────────────────────┤
│ 领域层  设备操作 / 工作流 / 定时 / 记忆 / A2A / Webhook        │
│         devices/*  workflows/*  timers/*  a2a/*  webhooks/*    │
├──────────────────────────────────────────────────────────────┤
│ 基础层  契约(shared) · 持久化(persistence) · IoT(persistence)  │
│         config schema · Drizzle · provider 抽象                │
└──────────────────────────────────────────────────────────────┘
```

一条消息的完整路径（务必先记住这条线，后面每章都在补它的某一段）：

```
设备/用户
  → Channel.receive(message)                        // 归一化：channel、sessionId、namespace、deviceIds
  → MessageBus.publishInbound
  → AgentRouter.processLoop                        // 取消息、算 key、排队/准入
  → createStandaloneAgentTurnDispatcher            // 组装 DeviceOperations + 工具 + 技能 + 系统提示
  → runAgentTurn(pi session.prompt)                // 模型流式输出 → 工具调用 → 工具结果回灌 → 再输出
  → 工具副作用（use_command 走设备台账、save_workflow 写库…）
  → AgentReplyEventHub / Channel.send               // 回 SSE、MQTT、IM 或语音
```

---

## 2. 里程碑路线图

每个里程碑都遵循同一节奏：**先跑通最小闭环 → 再对齐契约 → 最后补边界**。不要试图一次写完一层。

| # | 里程碑 | 你能看到什么 | 新增代码量（约） | 验收方式 |
| --- | --- | --- | --- | --- |
| M0 | 工程骨架 | `bun run start` 打印配置摘要，`/health` 返回 JSON | 300 行 | curl 200 |
| M1 | 契约层 | 配置校验、DeviceSpec→工具 schema、MQTT 主题渲染有单测 | 1,200 行 | `bun test` 全绿 |
| M2 | 持久化 | 22 张表自动建好，能增删产品/设备/事件 | 1,500 行 | sqlite 查询 |
| M3 | 设备闭环 | MQTT 模拟器上线 → 遥测入库 → 命令下发 → 响应回填 | 2,000 行 | 一条命令闭环 |
| M4 | Agent 单轮 | CLI/HTTP 一句话触发模型，能调用 1 个假工具 | 1,000 行 | SSE 输出 |
| M5 | 工具系统 | `use_command` 等 10 个工具可用，权限可裁剪 | 1,500 行 | 工具目录接口 |
| M6 | 通道与 API | HTTP/MQTT 双通道、产品/设备/定时 REST 全通 | 1,800 行 | 30 条 curl |
| M7 | 工作流 | 事件触发 → 条件 → 动作/分支 → 运行记录 | 1,200 行 | 三条示例规则 |
| M8 | 定时 + 技能 | cron 到点执行并回传；`use_skill` 能读技能包 | 800 行 | 1 分钟定时 |
| M9 | 控制台 + 发布 | 九个页面可用；`bun build --compile` 出单文件 | 前端另计 | 端到端 8 场景 |

> 里程碑是"能力台阶"，不是"周次"。**按周排课请看 [00-实验单元手册.md](00-实验单元手册.md)**：它把 9 个里程碑进一步切成 17 个实验单元（LU-00…LU-16），并逐条对齐《需求说明书》的 35 组 / 259 条功能需求与 37 条非功能需求。

**建议排期（16 周课程 / 每周 6–8 小时）**

| 周 | 内容 | 周 | 内容 |
| --- | --- | --- | --- |
| 1 | M0 骨架 + 读架构 | 9 | M6 HTTP API 全量 |
| 2–3 | M1 契约层 | 10 | M6 MQTT/IM 通道 |
| 4–5 | M2 持久化 | 11–12 | M7 工作流引擎 |
| 6–7 | M3 设备闭环 | 13 | M8 定时 + 技能 |
| 8 | M4 Agent 单轮 | 14–15 | M9 控制台 |
| 9 | M5 工具系统 | 16 | 打包、压测、答辩 |

---

## 3. 三种"还原度"，先选一个

同一份需求可以有三种交付标准，评分时不要混用：

| 级别 | 含义 | 判定 |
| --- | --- | --- |
| **L1 契约一致** | 数据结构、接口路径、工具名、配置项与原系统相同，内部实现可以完全不同 | 用原版前端/脚本能打通 |
| **L2 行为一致** | 同样的输入产生同样的可观察行为（日志、事件、状态迁移），允许实现差异 | 通过本指南每章验收清单 |
| **L3 逐字一致** | 代码结构与原工程一一对应 | 仅在需要继续维护原系统时要求 |

课程建议：**M0–M8 按 L2 验收，L3 只对 3 个核心文件（`use_command`、`workflow-runner`、`timer-runner`）做代码走查**。

---

## 4. 本指南的使用方法

每章结构固定：

1. **本章产出**：完成后你手上多了什么可运行的东西。
2. **前置**：依赖前面哪一章的哪个接口。
3. **Step 1…N**：每步给出"为什么这样做 → 建哪个文件 → 代码骨架 → 自检方法"。
4. **验收清单**：可执行的命令或断言，全部通过才进入下一章。
5. **常见坑**：这一层真实踩过的坑（多数来自原工程的实现细节）。

代码骨架是**教学用的最小实现**，不是原工程逐字代码。原工程里那些文件是 Bun 转译后的 JS（类型已剥离、变量带 `2/3` 后缀），照抄反而不可维护。每章开头会给出对应的原始文件路径，供你对照真实实现。

---

## 5. 环境前置

| 项 | 要求 | 检查命令 |
| --- | --- | --- |
| Bun | ≥ 1.3.0（原制品用 1.3.14 编译） | `bun --version` |
| Node | ≥ 22（仅用于跑 tsc、部分脚本） | `node --version` |
| TypeScript | 5.6.x | `npx tsc --version` |
| SQLite | 由 `bun:sqlite` 内置，无需安装 | — |
| MQTT Broker | EMQX 5.x 或 Mosquitto（M3 起需要） | `mosquitto -h` |
| 操作系统 | Windows / macOS / Linux 均可；本文命令以 Windows Git Bash 为准 | — |

可选但强烈建议：

- 一个 LLM API Key（OpenAI 兼容或火山方舟），M4 起需要真实模型；没有也能用假模型跑通。
- `sqlite3` CLI 或 DB Browser，方便验收 M2。
- MQTTX / `mosquitto_pub` / `mosquitto_sub`，方便验收 M3。

### 5.1 编辑器与代码规范

原工程的规范不写在编辑器里，而写在 `biome.json` 里（Biome 2.4.5 一份配置同时做**格式化 + lint + import 排序**，替代 ESLint + Prettier）。CLI 与编辑器读的是同一份配置，所以：

| 工具 | 是否可用 | 说明 |
| --- | --- | --- |
| VS Code | ✅ 推荐 | 装 `biomejs.biome` + `oven.bun-vscode`，工程已带 `.vscode/` 四个配置文件 |
| Cursor | ✅ | 同上，兼容 VS Code 配置 |
| WebStorm / IDEA | ✅ | 插件市场装 Biome，勾选 Run on save |
| 任意编辑器 + 终端 | ✅ | `bun run format` + `bun run typecheck` 就是全部规范 |

工程根应包含这几个文件（第 1.3 节给出完整内容与逐条理由）：

```
biome.json                  # 格式化/lint/import 排序的唯一真源
.vscode/settings.json       # 保存即格式化、关闭 Prettier/ESLint
.vscode/extensions.json     # 推荐与劝退扩展
.vscode/launch.json         # F5 断点调试（bun 类型，不需要先编译）
.vscode/tasks.json          # Ctrl+Shift+B 起 dev / typecheck / build
```

> 提醒：**不要**对还原出来的 88,000 行源码跑一次全量 `bun run format`。800 多个文件的格式差异会产生几十万行 diff，并且让本指南引用的行号全部漂移。先 `git commit` 存基线，之后只格式化自己正在改的文件。

---

## 6. 目录约定（全程不变）

```
device-agent/
├─ apps/
│  └─ agent-gateway/            # 唯一可执行应用
│     ├─ src/
│     │  ├─ main.ts             # 入口：CLI → 配置 → 角色分派
│     │  ├─ gateway.ts          # 生命周期聚合（channels + router + timers）
│     │  ├─ agent/              # Agent 运行时（会话、turn、能力、提示词扩展）
│     │  ├─ tools/              # 工具实现（一个文件一组）
│     │  ├─ channels/           # HTTP / MQTT / A2A / IM / Voice
│     │  ├─ http-api/           # REST 路由（按资源分文件）
│     │  ├─ devices/            # 设备操作、命令台账、MQTT 入口分发
│     │  ├─ workflows/          # 工作流运行器与动作执行器
│     │  ├─ timers/             # 调度与执行
│     │  ├─ skills/             # SKILL.md 加载与校验
│     │  ├─ a2a/                # Agent 间协作
│     │  ├─ webhooks/           # 出站回调与凭据保险箱
│     │  ├─ observability/      # 指标、用量、资源
│     │  └─ utils/              # logger、队列、缓存等
│     └─ package.json
├─ packages/
│  ├─ shared/                   # 契约（无业务副作用）
│  ├─ persistence/              # Drizzle schema + DeviceService
│  ├─ iot-platform/             # 设备平台 provider
│  ├─ prompts/                  # 提示词模板
│  └─ skitter/                  # App/Agent 目录编排
├─ scripts/build-agent-gateway.ts
├─ config/config.schema.json
├─ .agents/skills/<name>/SKILL.md
└─ web/                         # 控制台构建产物（源码另仓）
```

运行态目录（启动后自动生成，不要提交）：

```
.device_agent/
├─ config.json          # 10 个域的运行配置（含密钥，注意脱敏）
├─ device_agent.sqlite  # 主库（WAL 模式，含 -wal/-shm）
├─ logs/*.log           # JSONL 结构化日志，按天切分
├─ pi-sessions/         # 每个作用域一个 .jsonl 会话文件
└─ tools/extensions/    # 动态工具（可选）
```

---

## 7. 每一章对应的真实源码入口

| 章 | 先读这些真实文件（按顺序） |
| --- | --- |
| 00 | 不必读源码：先跑原版、画流程图、抄一份 `config.json` |
| 01 | `apps/agent-gateway/src/main.ts`、`utils/logger.ts`、`packages/shared/src/runtime-paths.ts` |
| 02 | `packages/shared/src/device-agent-config-schema.ts`、`device-spec-schema.ts`、`mqtt-topics.ts`、`workflow-core.ts` |
| 03 | `packages/persistence/src/db/schema.sqlite.ts`、`db/schema-lifecycle.ts`、`device-service.ts` |
| 04 | `packages/iot-platform/src/providers/{default,fleets,thingsneural}/*`、`runtime-model/*` |
| 05 | `agent/pi/session.ts`、`agent/turn.ts`、`agent/capabilities.ts`、`packages/prompts/src/device-agent-context.ts` |
| 06 | `tools/tool-provider.ts`、`tools/device-tools.ts`、`agent/capability-policy.ts` |
| 07 | `channels/base.ts`、`channels/http/channel.ts`、`http-api/*`、`http/routing.ts` |
| 08 | `packages/shared/src/workflow-core.ts`、`workflows/workflow-runner.ts`、`decision/decision-model-service.ts` |
| 09 | `timers/timer-runner.ts`、`timers/timer-execution.ts`、`skills/index.ts` |
| 10 | `web/index.html`、`web/assets/index-*.js`（路由与页面名可从中提取） |
| 11 | `scripts/build-agent-gateway.ts`、`packages/shared/src/release-manifest.ts` |

---

## 8. 总验收（课程结束时应当全部成立）

按顺序执行，任何一条失败都说明对应章节没做完：

```bash
# 1. 冷启动
rm -rf .device_agent && bun run start
#    期望日志：Loading configuration → Starting gateway → MQTT connected → Gateway ready
#    期望生成：.device_agent/{config.json, device_agent.sqlite, logs/}

# 2. 健康检查
curl -s localhost:3000/health | jq
#    期望：{"status":"ok","checks":{"database":{"ready":true},"mqtt":{...}}}

# 3. 数据库
sqlite3 .device_agent/device_agent.sqlite ".tables" | wc -w
#    期望：≥ 22

# 4. 产品与设备
curl -s localhost:3000/api/products | jq '.products | length'
curl -s localhost:3000/api/products/<pid>/devices | jq '.devices | length'

# 5. Agent 单轮（SSE）
curl -N -X POST localhost:3000/api/chat \
  -H 'content-type: application/json' \
  -d '{"sessionId":"s1","message":"列出当前产品的设备"}'
#    期望：event: delta… → event: done

# 6. 工具调用可见
#    期望日志中出现 tool_start=use_command / inspect_device，并有 execution 记录

# 7. 工作流
curl -s localhost:3000/api/workflows | jq '.workflows | length'
curl -s localhost:3000/api/workflow-runs | jq '.runs[0].status'
#    期望：completed 或 partial_failed

# 8. 定时任务
curl -s -X POST localhost:3000/api/timers -d '{"instruction":"self check","scheduleKind":"once","scheduleExpr":"...","timezone":"Asia/Shanghai"}'
#    期望：1 分钟后 agent_timer_runs 出现 completed 记录

# 9. 打包
bun run build && ls -lh dist/device-agent.js
bun build apps/agent-gateway/src/main.ts --compile --outfile dist/device-agent.exe
./dist/device-agent.exe --version    # 期望 0.5.1
```

---

## 9. 三个必须先接受的事实

1. **Agent 循环不要自己写。** 原系统用 `@earendil-works/pi-agent-core@1.1.0` 的 `agent-loop`，终止条件只有"模型不再产生 toolCall / 外部中止 / 显式结束"。自己实现一个 while 循环会很快在工具并行、流式增量、上下文压缩上翻车。
2. **配置项存在 ≠ 行为生效。** 原工程的 `maxIterations` 只被解析和打印，全库没有任何计数器消费它。做指南时我们把它标注为"装饰性配置"，并给出一条可选实现（见 5.6）。
3. **工具数量是动态的。** 启动日志里的 `tools=22` 是"无设备作用域"的基线；带上 DeviceSpec 后是 25，再叠加 A2A、Vision、MQTT、定时、动态扩展。任何写死数字的断言都会失败。

---

## 10. 章节索引

| 文件 | 内容 |
| --- | --- |
| [00-实验单元手册.md](00-实验单元手册.md) | **17 个实验单元、需求覆盖矩阵、评分 rubric、裁剪方案** |
| [01-从零搭骨架.md](01-从零搭骨架.md) | Bun workspace、日志、配置、入口分派、健康检查 |
| [02-契约层.md](02-契约层.md) | 配置 schema、DeviceSpec、MQTT 主题、会话与事件契约 |
| [03-持久化层.md](03-持久化层.md) | 22 张表、建表生命周期、DeviceService 聚合 |
| [04-设备接入层.md](04-设备接入层.md) | Provider 抽象、命令闭环、模拟器、MQTT ingress |
| [05-Agent运行时.md](05-Agent运行时.md) | pi 会话、turn 事件流、提示词、上下文压缩 |
| [06-工具系统.md](06-工具系统.md) | 工具契约、装配、权限裁剪、use_command 全链路 |
| [07-通道与API.md](07-通道与API.md) | Channel/MessageBus、HTTP+SSE、IM、A2A、语音、REST |
| [08-工作流引擎.md](08-工作流引擎.md) | 触发器、条件、动作、流程图、决策模型、运行记录 |
| [09-定时与技能.md](09-定时与技能.md) | cron 调度、执行会话、SKILL.md 规范与加载 |
| [10-Web控制台.md](10-Web控制台.md) | 九个页面、SSE 客户端、构建与静态托管 |
| [11-打包发布与验收.md](11-打包发布与验收.md) | 单文件编译、sidecar、启动自检、8 个端到端场景 |
| [附录A-模块地图.md](附录A-模块地图.md) | 逐目录职责与阅读顺序 |
| [附录B-排错与术语.md](附录B-排错与术语.md) | 30 条故障对照表、术语表、评分 rubric |

---

## 11. 一句话建议

先做 M0–M3（骨架、契约、存储、设备闭环），这四步决定了系统"是不是一个设备系统"；M4–M6 决定它"是不是一个 Agent 系统"；M7–M9 是产品化。**任何阶段都不要跳过验收清单**，因为这套系统 90% 的 bug 都出在"看起来跑通了但状态没落库"。
