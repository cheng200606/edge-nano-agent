# edge-nano-agent

> 边缘计算课程大作业 · **按老师下发的《Device-Agent 开发指南》用 TypeScript / Bun 还原 `device-agent 0.5.1`** · 截止 2026-12-07
>
> 验收口径：M0–M8 按 **L2 行为一致**（同样的输入产生同样的可观察行为），L3 逐字一致只对
> `use_command` / `workflow-runner` / `timer-runner` 三个文件做走查。

---

## 现在能跑什么

```bash
cd device-agent
bun install

bun run demo     # 一条命令：自启真实 mosquitto + 网关 + 本地设备模拟器
```

`demo` 会打印可直接复制的 curl 命令（登录 / 健康检查 / 版本 / Agent SSE 对话 / 设备事件），
按 `Ctrl+C` 按序关闭（模拟器 → MQTT → HTTP → DB → broker）。

启动后打开 **http://127.0.0.1:3000/login**（账号 `admin` / 口令见 demo 横幅）。控制台默认强制登录：
未带 `da_console_session` 的 `/api/*` 一律 401，`/livez` `/readyz` `/health` `/api/version` `/api/auth/*` `/assets/*` `/login` 免鉴权。

不想起 MQTT 也能验 Agent 链路：

```bash
bun run verify:m4     # 16 项断言，不依赖 broker
```

接真实模型也不用手工改 `config.json`：设置 `DEVICE_AGENT_MODEL_PROVIDER=openai`、
`DEVICE_AGENT_MODEL_BASE_URL`、`DEVICE_AGENT_MODEL_ID`、`DEVICE_AGENT_MODEL_API_KEY`
（或 `OPENAI_API_KEY` 等别名）后直接 `bun run demo:power`；Bun 会自动加载 `device-agent/.env`，
Key 只留在环境变量里，不写入 `config.json`、日志或错误信息。示例见 [`device-agent/README.md`](device-agent/README.md)。

### A2A 协作（与其他 Agent 互发任务）

```powershell
# 终端 A：多场景用电控制台（3107）
$env:DEVICE_AGENT_A2A_TOKEN = "a2a-main-demo-token-0123456789"
bun run demo:power

# 终端 B：第二个本地 Agent 对端（3200，会打印 token）
$env:DEVICE_AGENT_A2A_TOKEN = "a2a-peer-demo-token-0123456789"
bun run a2a:peer
```

在 A 的控制台 **A2A** 页新增对端 `http://127.0.0.1:3200` 和 B 打印的 token，点“发消息”即可。
本网关自身也暴露 `/.well-known/agent-card.json` 与 `POST /a2a`（入站需 `DEVICE_AGENT_A2A_TOKEN`），
外部 Agent 可用同一套 JSON-RPC 调进来。

---

## 进度

| 里程碑 | 对应单元 | 状态 | 关键产出 |
| --- | --- | --- | --- |
| M0 工程骨架 | LU-00 / LU-01 | ✅ | 10 域配置（`.strict()` 拒未知域）、JSONL 日志 ≤8 KB、`/livez`+`/readyz` 语义分离 |
| M1 契约层 | LU-02 | ✅ | DeviceSpec（7 类型/3 事件类型）、spec→TypeBox、10 个 MQTT 主题模板、工具描述符、会话 ID 校验 |
| M2 持久化 | LU-03 | ✅ | **29 张表**（核心 25 + 用电 2 + A2A 2）Drizzle schema + 6 个迁移 + `DeviceService` 门面 |
| M3 设备闭环 | LU-04 | ✅ | 真实 mosquitto + MQTT 入口 + 命令台账四态 + 本地模拟器 |
| M4 Agent 单轮 | LU-05 | ✅ | `POST /api/chat` SSE、pi-agent-core 的 `Agent` 类、mock↔真模型一行配置切换 |
| M5 工具系统 | LU-06 | ✅ | 设备（scoped）+ 记忆 4 + 工作区 4 + 工作流 4 + 定时 4 + 技能 1 + 服务日志 1；按作用域装配，`/api/tool-catalog` 无协作 Agent 时 19、登记后 20（含 `a2a_delegate`） |
| M6 通道与 API | LU-07 | ✅ | 产品/设备/事件/命令 + 工作流/定时 REST；405+`Allow`；配置脱敏；优雅关闭；**A2A Agent Card + JSON-RPC（入站 Bearer / 出站 message/send）** |
| M7 工作流 | LU-09 | ✅ | 5 触发器 / 8 操作符 / 7 动作 / 6 节点；六条图校验；去重 + 防自激 |
| M8 定时 + 技能 | LU-10 | ✅ | 自写 5 字段 cron（时区/DST）+ 调度器 + 策略快照；`SKILL.md` 校验 + `use_skill` |
| M9 控制台 + 发布 | LU-12 / LU-13 | ✅ | LU-12：九路由控制台 + `console-auth`（HMAC cookie / 12h / 默认强制）+ FR-27 五类提示词任务 + 静态托管；LU-13：计量（`ai_usage_records` + usage API）与发布清单 HMAC 签名已落地；签名复验需 `DEVICE_AGENT_RELEASE_KEY` |

> **开发线说明**：本仓库在 2026-12-03 出现了第二条开发线（`e35b8ec`，scoped device tools + TLS + SDK 打包 + 答辩文档）。
> 当前 `main` 是「以该线为基线、补齐 M5–M8」的结果（`94b2210`）。我方完整版本存于分支 `feat/m5-m8`（`25c93cc`）。

排期与验收口径以 [`AGENTS.md`](AGENTS.md) 为准，答辩一律用 **LU 编号**。

---

## 验收命令

| 命令 | 验证什么 | 当前结果 |
| --- | --- | --- |
| `bun run typecheck` | tsc 类型检查 | 0 error |
| `bun run lint` | Biome（格式化 + lint + import 排序） | ✅ **exit 0**（212 文件，0 warning / 24 infos，均非阻断） |
| `bun test` | 单元测试 + 集成测试 | **567 pass / 0 fail**（45 文件） |
| `bun run db:check` | 起临时库跑完迁移，核对表数与 PRAGMA | 29 表 / 6 迁移 / WAL / FK on |
| `bun run e2e:m3` | 真实 broker 上的设备闭环 | 16 项全 PASS |
| `bun run verify:m4` | SSE 端到端（不依赖 broker） | 16 项全 PASS |
| `bun run verify:merge` | 合并探活：既有路由与新增路由共存 | 18 项全 PASS（含未鉴权 401） |
| `bun run verify:real-model` | 本地假 OpenAI 服务验证 openai-completions 流式链路 | 全 PASS |
| `bun run verify:release` | 发布清单 HMAC 签名复验 | 带同一 `DEVICE_AGENT_RELEASE_KEY` 时通过；未带且清单已签名时按预期 exit 1 |
| `bun run verify:transport` | HTTP/TLS、cookie/Bearer 鉴权、请求 ID 与超时强制关闭 | 全 PASS（Git Bash 下跑） |
| `bun run a2a:peer` | 起第二个本地 Agent 对端（3200，A2A 演示） | 可用 |
| `bun run verify:power` | 设备级用电自治（接入/限电/恢复/迁移/零模型） | 7 组全 PASS |
| `bun run verify:power-cloud` | 双边缘 + 云端停机自治/重启补传 | 4 项全 PASS |
| `bun run demo` | 答辩现场演示（含控制台登录） | 可用 |
| `bun run demo:power` | 多场景用电控制台（3107） | 可用 |
| `bun run build` | 编译单文件可执行 + 发行拷 drizzle | `dist/device-agent.exe` 实测可启动 |

> 2026-12-08 复跑：`bun run lint` **exit 0**（212 文件，0 warning / 24 infos）；`bun test` **567 pass / 0 fail**（45 文件）；`db:check` 29 表 / 6 迁移；`verify:power` 7 组、`verify:power-cloud` 4 项全 PASS；A2A 双网关互发消息已实测。

---

## 仓库结构

```
edge-nano-agent/
├─ AGENTS.md                    项目规约、进度、环境事实、踩过的坑（改代码前先读）
├─ device-agent/                ★ 本次实现（独立 Bun workspace）
│  ├─ apps/agent-gateway/       唯一可执行应用（agent / tools / automation / http-api / standalone）
│  ├─ web/                      控制台源码（零依赖 SPA；embed 成 src/web/assets.generated.ts）
│  ├─ packages/                 shared / persistence / iot-platform / prompts / skitter
│  ├─ config/                   mosquitto.conf + config.schema.json
│  ├─ drizzle/                  drizzle-kit 生成的迁移
│  ├─ docs/                     报告 docx、答辩 PPT、话术脚本、答辩与验收、课程覆盖矩阵
│  ├─ tests/e2e.sh              六个运行场景统一入口（工作流/定时由自动化测试覆盖）
│  ├─ scripts/                  demo / e2e / verify / merge-probe / build / broker / db 自检
│  └─ README.md                 实现细节与已知偏差
└─ （归档）EdgeGuard 旧方案      01-*.md / 02-*.md / 03-*.md / services/ / docker/ 等
```

`device-agent/` 是**唯一在写的目录**，其余为历史材料。

---

## 环境要求

| 项 | 要求 | 本机实测 |
| --- | --- | --- |
| Bun | ≥ 1.3.0 | 1.4.5 |
| Node | ≥ 22（仅 tsc / 工具链用） | v24.20.0 |
| MQTT broker | mosquitto 2.x（真实 broker） | 2.1.4，项目托管在 **1884** |
| 操作系统 | Windows / macOS / Linux | Windows |

- **1884 而非 1883**：mosquitto 安装器会注册一个 SYSTEM 身份的 Windows 服务占着 `127.0.0.1:1883`，
  停止它需要 UAC 管理员权限。项目不依赖该服务，用独立端口 + 自带配置，换机器可复现。
- npm 官方源在本机不可达，`device-agent/.npmrc` 已固定 `registry=https://registry.npmmirror.com`。

---

## 归档：EdgeGuard（勿继续施工）

仓库里 `01-大作业需求文档.md`、`02-大作业类型推荐.md`、`03-开发迭代方案.md`、
`多边缘节点协同的工业设备故障关联 Agent 全解析.md`、`services/`、`docker/`、`docker-compose.yml`
属于 **2026-11-23 之前的方向**（Python 边缘故障关联 Agent），已降级为历史参考。

方向已于 2026-11-23 转为老师下发的《Device-Agent 开发指南》（TypeScript / Bun），
不要再往 EdgeGuard 里加功能。其中可借鉴的经验（MQTT 通配符层级匹配、QoS1 幂等去重、
状态落库思想）已吸收进 `device-agent/` 的 LU-03 / LU-04。

---

## 注意

- 仓库是 **PUBLIC** 的。老师下发的课件、《需求说明书》禁止入库。
- `device-agent/.device_agent/`（config.json 含密钥、sqlite、日志）与 `node_modules/` 已 gitignore。
