# AGENTS.md

边缘计算课程大作业仓库。**方向（2026-11-23 用户确认）：以老师下发的《Device-Agent 开发指南》为准，用 TypeScript/Bun 还原 device-agent 0.5.1。截止日已延至 2026-12-07。**
仓库内旧 EdgeGuard 方案（Python 边缘故障关联 Agent）已降级为历史参考，**勿继续施工**。

## 必读：老师指南（本机路径，勿提交到公开仓库）
`D:\dsh\bianyuan\边缘计算大作业\开发指南\`（Teacher's course material，仓库是 PUBLIC 的，课件内容禁止入库）
> 旧文档里写的 `D:\ProfessionalSoftware\project\bianyuan\开发指南\` 已不存在；当前机器以上面路径为准。
- `README.md`：五层架构图、一条消息的完整路径、M0~M9 里程碑、三种还原度（课程采用 **M0~M8 按 L2 验收，L3 仅对 use_command / workflow-runner / timer-runner 三个文件走查**）
- `00-实验单元手册.md`：LU-00~LU-16 单元表（A 必修 80% / B 选修 15% / C 挑战 5%）、296 条需求覆盖矩阵、评分 rubric（需求覆盖 30% + 可验收性 25% + 契约一致性 20% + 代码质量 15% + 工程判断 10%）、裁剪方案——**排期与验收口径以此为准，答辩一律用 LU 编号**
- `01~11 章 + 附录A/B`：分层施工详单，每章自带"验收清单 + 常见坑"，**任何阶段不得跳过验收清单**
- ⚠️ 指南上游《需求说明书》1.3 版（35 组/259 条 FR + 37 条 NFR = 296 条）不在本机，需向老师索取；需求条目细节暂以指南引用为准

## 技术栈与命令（老师规定）
- Bun ≥ 1.3.0（**本机已装 1.4.5**）、Node ≥ 22（本机 v24.20.0 ✓）、TypeScript 5.6、Biome 2.4.5（格式化+lint+import 排序唯一真源）、zod 契约校验、Drizzle + `bun:sqlite`（**实际 29 张表：核心 25 + 用电 2 + A2A 2**）、agent 循环用 `@earendil-works/pi-agent-core@1.1.0`（**禁止手写 while 循环**）
- 命令：`bun run start` / `bun run typecheck` / `bun run lint` / `bun test` / `bun build apps/agent-gateway/src/main.ts --compile --outfile dist/device-agent.exe`
- 目录约定（指南 README §6）：`apps/agent-gateway/`（唯一可执行应用）+ `packages/{shared,persistence,iot-platform,prompts,skitter}` + `web/`；运行态 `.device_agent/`（config.json / device_agent.sqlite / logs）不提交
- MQTT broker：EMQX 5.x 或 Mosquitto（M3/LU-04 起需要）；**本机用真实 mosquitto 2.1.4，项目托管在 1884**（1883 被安装器服务占用，停止需管理员，故避开）

## 进度（截至 2026-12-06；M9 + LU-13 + 控制台增强已在本仓库 `main` 落地）
代码位于 `device-agent/`。**注意本仓库有两条并行开发线，当前主线是在对方那条线上补齐的**：

> 2026-12-03 另一条线推了 `f4091f1` / `e35b8ec`（scoped device tools + TLS + SDK 打包校验 + `docs/答辩与验收.md`、`docs/课程覆盖矩阵.md`、`tests/e2e.sh`）。
> 我方原线在 `feat/m5-m8`（`25c93cc`，96 文件，513 测试）。经用户决定：**以 `e35b8ec` 为准，只把对方没有的模块移植上去**。
> 移植结果见 `94b2210`（80 文件，+19762/−72）。

已完成里程碑（M0–M9）：
- **M0 / LU-01 骨架** ✅ 10 域配置（`.strict()` 拒未知域）、JSONL 日志 ≤8KB、`/livez` + `/readyz` 语义分离、默认只监听 127.0.0.1、CLI 分派
- **M1 / LU-02 契约层** ✅ DeviceSpec（7 类型/3 事件类型/telemetry 兼容）、spec→TypeBox、10 个 MQTT 主题模板、工具描述符、会话 ID 校验
- **M2 / LU-03 持久化** ✅ 29 张表 Drizzle schema（核心 25 + 用电 2 + A2A 2）+ 6 个 drizzle-kit 迁移 + `DeviceService` 门面（幂等注册、游标分页、命令台账四态、事务级联删除）
- **M3 / LU-04 设备闭环** ✅ 真实 mosquitto(1884) + MQTT 入口 + 命令台账回填 + 本地模拟器；`bun run e2e:m3` 16 项断言全 PASS
- **M4 / LU-05 Agent 单轮** ✅ `POST /api/chat` SSE 流式；用 pi-agent-core 的 `Agent` 类（**无手写循环**）；mock StreamFn 一行配置换真模型；会话落 `pi-sessions/<id>.jsonl`
- **M5 / LU-06 工具系统** ✅ 设备工具（对方实现，scoped `deviceId` Literal）+ 记忆 4 + 工作区 4 + 工作流 4 + 定时 4 + 技能 1 + 服务日志 1；按作用域动态装配，`/api/tool-catalog` 无协作 Agent 时 19 个、登记后 20 个（含 `a2a_delegate`）；产品白名单/语音/定时快照三道裁剪；`use_command` 全链路
- **M6 / LU-07 REST** ✅ 产品/设备/事件/标签/命令/运维 + 工作流/定时端点；405 + `Allow` 头；`/api/config` 递归脱敏；优雅关闭（drain → 等空闲 → 逐层关闭）
- **M7 / LU-09 工作流** ✅ 5 触发器 / 8 操作符 / 7 动作 / 6 节点；六条图校验；去重键；防自激三道防线；陈旧 running 启动收敛
- **M8 / LU-10 定时 + 技能** ✅ 自写 5 字段 cron（含时区、DST 多候选）+ 3 种调度类型 + 调度器（单轮 20 / 并发 8 / misfire）+ 策略快照；`SKILL.md` 校验、路径逃逸拒绝、`use_skill`
- **M9 / LU-12 控制台** ✅ `web/` 零依赖单页（十个 workspace 路由：九页 + 设备页）：监控/设备/对话、创建产品、工具、工作流编辑与运行记录、定时、日志、设置、A2A 边界、关于；产品编辑/发布/版本、设备影子/标签/命令、手写 SVG 曲线、亮暗主题与 toast；静态托管（hash 资源 / `index` no-store / SPA 回退 / `web:embed` 内联进单文件 exe）；`console-auth`（HMAC-SHA256 `da_console_session`，12h，HttpOnly + SameSite=Lax，默认强制）；FR-27 五类提示词任务（tools=none + 临时会话）
- **控制台对照指南第 10 章补齐** ✅ 工作流 SVG 画布（节点拖拽/增删、连线、节点 JSON 编辑、本地图校验、保存前 `/api/workflows/validate`）；设备事件 SSE（500ms 服务端轮询 + 120ms 前端批渲染 + 断线重连/降级 3s 轮询）；顶栏设备选择器（localStorage 持久化）；图表字段/时间窗；创建产品 `device.modeling` 流式生成 + `/api/products/validate`；日志 2s 自动刷新/复制；设置页可编辑（`PUT /api/config`，密钥不回显、写文件后重启生效）；工具页白名单开关（`permissions.tools`）。新增后端：`POST /api/products/validate`、`GET /api/products/:id/versions`、`POST /api/workflows/validate`、`GET /api/device-events/stream`、`PUT /api/config`（apiRoutes 35）
- **LU-13 / FR-13、FR-16 计量与发布** ✅ `ai_usage_records`（第 25 张表）+ `0002` 迁移；`AiUsageService` 按 provider+model 记账/聚合/成本换算，TurnService 每回合结束记账（成功/失败/取消都记）；`GET /api/usage/summary`（别名 `/api/monitoring/ai-usage`）；release manifest（文件哈希/大小/构建时间/commit/HMAC-SHA256）+ `sign:release` / `verify:release`，`build` 末尾自动生成。⚠️ 签名可复验的前提是 `DEVICE_AGENT_RELEASE_KEY` 与构建时一致；未设置时清单标记 unsigned，`verify:release` 会按预期 exit 1。
- **跳转式 SSO 端点（LU-12/FR-21 扩展）** ⚠️ `/api/auth/login-url` + `/api/auth/callback`：state 随机/一次性/10 分钟 TTL，默认未配置返回 501；**未做 IdP code exchange**，配置后回调只校验 `state` + `code` 非空就签发会话。仅作为课程端点骨架，不要当生产 SSO 用；控制台登录页仍走账号口令。
- **控制台登录失败限流** ✅ `standalone/login-rate-limit.ts`：按 `username|clientIp` 滑动窗口，默认 5 次/60 秒；命中返回 429 `LOGIN_RATE_LIMITED` + `Retry-After`；成功登录清零；`DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS` / `DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS` 可覆盖。动态扩展注册表也已接入 `createAgentTools()` 装配（默认空注册表，工具目录不变）。

- **A2A 协作** ✅ `a2a_agents` / `a2a_tasks`（第 28、29 张表）+ `0005_a2a` 迁移；`A2AService` 支持 Agent 注册、出站 JSON-RPC `message/send`、入站 `/.well-known/agent-card.json` + `POST /a2a`（Bearer token）、任务落库；控制台 A2A 页可增删 Agent、发消息、看任务历史；`a2a_delegate` 工具在登记并启用协作 Agent 后装配；`bun run a2a:peer` 可起第二个本地 Agent 对端。
- **真实模型 Key** ✅ `applyModelEnvOverrides()`：`DEVICE_AGENT_MODEL_PROVIDER/BASE_URL/API_KEY/ID/TEMPERATURE/MAX_TOKENS` 覆盖配置，provider=openai 时兼容 `OPENAI_API_KEY/BASE_URL/MODEL`；Key 不写回 `config.json`（`PUT /api/config` 读取时显式关闭 env 覆盖）。

质量门（2026-12-08 实测，A2A + 真实模型环境变量后）：
- `bun test` **567 pass / 0 fail**（45 文件，2098 expect）
- `bun run typecheck` **0 error**
- `bun run lint` **exit 0**（212 文件，0 warnings / 24 infos，均非阻断）
- 回归脚本：`bun run db:check` OK（25 表 / 3 迁移 / WAL / FK=1）、`bun run e2e:m3` OK（16 项）、`bun run verify:m4` OK（16 项）、`bun run verify:merge` OK（18 项 + 401 鉴权）、`bun run verify:transport` OK（cookie/Bearer/TLS）、`bun run verify:package` OK、`bun run build` OK（单文件 111.6 MB，含新控制台）
- `bun run verify:release`：带 `DEVICE_AGENT_RELEASE_KEY` 时通过；未带且清单 `signed=true` 时按预期 exit 1
- 课程交付物：`docs/多场景用电安全与限电自治-边缘计算课程报告.pdf`（已更新到 567 测试）、`docs/多场景用电安全与限电自治-八分钟答辩.pptx`（8 页，无测试数字）、`docs/多场景用电安全与限电自治-八分钟答辩与复演.md` 等已改为新主题名；当前代码为 567 pass / 29 表 / 6 迁移

尚未完成（如实记录）：
- **SSO 的真实身份校验**：`/api/auth/callback` 未做 IdP code exchange / JWT 验签；配置 issuer/clientId 后只校验 state + 任意非空 code，默认关闭。接真实 IdP 前不能当认证用。
- **A2A 已实现，IM / 语音仍未实现**：A2A 提供 `/.well-known/agent-card.json`、`POST /a2a`（Bearer token）、`/api/a2a/agents|tasks`、控制台 A2A 页与 `a2a_delegate`；IM / 语音通道仍按设计边界不交付。
- **`bash tests/e2e.sh` 的 SDK 段**：python + C 段依赖工具链，缺工具链时自动 SKIP（8b53213），不再中断；要实测两种客户端需装工具链。
- `/api/tool-catalog` 只列真实装配的工具：无协作 Agent 时 19 个，登记并启用 A2A Agent 后 20 个（含 `a2a_delegate`），不是描述符表全量（刻意如此：目录必须与实际可用性一致）。
- **release 签名密钥管理**：密钥只在构建/验证环境变量里，不落库；换机器验签必须导出同一把，否则 `verify:release` 会失败。
- **控制台剩余差距**：工作流画布是手写 SVG 布局，没有 ELK 自动布局；设置保存后需要重启网关（明确提示，不谎称热加载）。登录失败限流已做（5 次/60 秒，可配），但未做验证码/账户锁定。

## 硬性规则（评分红线，违反即扣分）
- **L1 契约一致**（占 20%）：接口路径、工具名、配置项必须与原系统相同；端口 3000 默认只监听 127.0.0.1（写死 0.0.0.0 是安全事故）；`/livez` 不查库、`/readyz` 语义分离
- **控制台默认强制登录**：未带 `da_console_session` 的 `/api/*` 必须 401；豁免只有 `/livez` `/readyz` `/health` `/api/version` `/api/auth/*` `/assets/*` `/login`。禁止"本地演示不设防"的默认值；脚本/第三方客户端用 Bearer token 或先 `POST /api/auth/login` 换 cookie
- Biome 0 error；禁 `console.*`（用 logger）；禁 `any`；错误必带 `code`（不能 `unknown error` 兜底）；服务端文案禁硬编码中文
- JSONL 日志单行 ≤ 8 KB；模块边界：`shared` 不得 import `persistence`（`lint:boundaries` 挡）
- 状态必须落库：先建 5 张核心表（products / product_versions / devices / device_events / device_commands）跑通再扩 22 张；幂等三件套 = 唯一键 + INSERT OR IGNORE + 去重表；SQLite 必须开 WAL
- 命令下发成功 ≠ completed，台账三态 pending / completed|failed / timeout，超时靠台账轮询不是 setTimeout
- 工具数量动态（指南 22 基线；当前无设备 19，登记 A2A 协作 Agent 后 20；带 DeviceSpec 叠加 scoped 工具），禁止写死数量断言
- 配置校验失败要列出字段路径；恢复出来的原工程源码不要全量 format（行号漂移）

## 实际进度（原「12 天冲刺路线」已作废，保留结论）

原计划是 11.24–12.05 按 M0→M9 线性推进。实际走法被两条并行开发线改变了：

- **11.24–11.28**：M0–M4 落地（骨架 → 契约 → 24 表持久化 → 真实 MQTT 设备闭环 → Agent 单轮 SSE），`bun test` 到 123 pass
- **11.29–12.02**：M5–M8 在我方 `feat/m5-m8` 线上完成（17 工具 / 完整 REST / 工作流引擎 / 定时+技能），513 pass
- **12.03**：另一条线推 `e35b8ec`（scoped device tools + TLS + SDK 打包 + 答辩文档 + `tests/e2e.sh`）
- **12.05**：用户裁决「以 `e35b8ec` 为准，只补它没有的」，移植得到 `94b2210`，随后 `65eb8dd` 修文档、`beca801` 对齐 biome schema（429 pass，main）
- **12.06**：M9 落地（console-auth → FR-27 → 九页控制台 + 静态托管 / embed），446 pass；随后修工具描述符注册表，447 pass；控制台改为默认强制登录，验收脚本统一用 `scripts/console-session.ts` 换 cookie
- **12.06 晚**：LU-13 计量与发布清单签名、SSO 端点骨架、控制台增强（产品/设备/工作流/定时/日志/图表）落地，481 pass；随后补齐工作流画布、设备事件 SSE、产品建模/校验、设备选择器、日志轮询，507 pass；再补设置页可编辑与工具白名单开关，510 pass；最后补登录失败限流、动态扩展装配与交付文档同步，530 pass；重新 `web:embed`，`bun run build` + `verify:package` OK；报告/PPT 刷新到 510/25 表，10 张截图与交付 ZIP 重打
- **12.07–12.08**：另一条线交付“多场景用电安全与限电自治”（设备接入审核、知识/推理、边缘自治、云边同步，542 pass）；本次在其上补 A2A（Agent Card + JSON-RPC + 控制台 + `a2a_delegate` + `a2a:peer`）、真实模型环境变量覆盖、`demo:power` 非 TTY 保活、移除旧命名并同步文档，当前 **567 pass / 45 文件 / 29 表 / 6 迁移**

**剩余项（截至 12-08）**：
1. **交付物人工核版**：报告/PPT 的数字快照仍是 542/25 表，与当前 567/29 不一致；答辩前重打或口头说明
2. **控制台剩余差距**：ELK 自动布局；设置保存后的重启提示已做，热加载未做
3. **答辩机准备**：`bash tests/e2e.sh` 的 SDK python/C 段缺工具链时自动 SKIP；要实跑需装工具链
4. **设计边界不交付**：IM、语音；真实 SSO 需补 code exchange（A2A 已实现，入站需 `DEVICE_AGENT_A2A_TOKEN`）

原裁剪原则仍适用：单元超期立即砍到"验收命令能跑"的最小实现；契约先定死、状态落库、异常分支必写（指南 §7 三件事）。

## 遗留内容（EdgeGuard，已归档勿续写）
- 文档：`01-大作业需求文档.md`（自拟 SRS v1.1）、`02-大作业类型推荐.md`、`03-开发迭代方案.md`（I0~I10 已作废）、`多边缘节点协同...全解析.md`
- 代码：`services/`（Python 骨架，11.21 曾端到端验证）、`docker-compose.yml`、`docker/`——保留作参考，新方案不用
- 可借鉴经验：MQTT 通配符层级匹配踩坑、QoS1 幂等去重、状态落库思想（与指南 LU-03/04 呼应）

## 环境事实（2026-11-28 实测）
- Windows + Git Bash；**Bun 1.4.5 已装**（`C:\Users\berdy\AppData\Roaming\npm\node_modules\bun\bin\bun.exe`）；Node v24.20.0
- **npm 官方源不可达，必须走 npmmirror**（仓库已带 `.npmrc` 固定）；Docker Hub 亦不可达
- **MQTT：真实 mosquitto 2.1.4**，装在 `D:\dsh\bianyuan\mosquitto`，项目托管启动在 **1884**
  - 1883 被安装器注册的 Windows 服务占用（SYSTEM 身份），停止需 UAC 管理员权限，故避开而不是复用
  - 启动/停止：`powershell -ExecutionPolicy Bypass -File device-agent/scripts/mqtt-broker.ps1 start|stop|status`
- **控制台口令与会话密钥**：`DEVICE_AGENT_CONSOLE_PASSWORD`（≥8 字符）、`DEVICE_AGENT_CONSOLE_SECRET`（≥32 字符）；不设置时自动生成到 `<home>/secrets/console-password` 与 `console-session-secret`（0600，不入库）。账号固定 `admin`（可用 `DEVICE_AGENT_CONSOLE_USER` 改）
- pip / PyPI 与 Docker Hub 均不可达；Python 依赖只能在已有镜像里用
- 仓库 PUBLIC，老师课件/需求说明书不得入库

## 工程环境坑（已踩，务必沿用）
- **git push 必须 HTTP/1.1**：默认 HTTP/2 传大包会被重置（实测卡 91s 失败）。已在本仓库设 `http.version=HTTP/1.1`；换机器要重设
- **drizzle-kit 需要 spawn esbuild**：沙箱默认禁止管道型子进程，报 `spawn EPERM`，需完整权限运行
- **drizzle-kit 用 tsx 在系统临时目录建 `tsx-<user>`**，本机报 `EPERM: mkdir`；把 `TEMP`/`TMP` 指到工作区即可
- 因此提供 `bun run db:check` 作为**不依赖 spawn 的数据库验收入口**
- **workspace 包必须在 package.json 里声明 `"workspace:*"` 依赖**：Bun 不会为未声明的 workspace 包建链接，
  表现为 `Cannot find module '@device-agent/shared/xxx'`（tsconfig paths 只在部分场景兜住）
- **`strict:false` 下布尔字面量判别式不窄化**：`ok: true | false` 的联合用 `if (!r.ok)` 收不窄，
  解析结果一律用「带可选字段的单一结构」而非 discriminated union
- **`git show <rev>:path` 在 PowerShell 下会按 ANSI 解码 UTF-8**，中文注释与引号全部变成乱码（实测 `鏃㈡湁鐨?`）。
  移植文件必须用 `git archive <rev> <path> | tar -x` 或 `git checkout <rev> -- <path>` 直接落字节，**不要用 `git show` 重定向写文件**
- **`sdk-toolkit`（对方实现）依赖 `fflate@0.8.2`**：若 `node_modules` 停留在早期 commit 的状态，
  `bun run typecheck` 会报 `Cannot find module 'fflate'`。换基线后必须先 `bun install`
- **审计别人的提交必须在干净 worktree 里做**：`git worktree add --detach <tmp> <rev>`。
  在主工作区直接跑测试会测到自己未提交的改动（实测因此误判对方"typecheck 挂了"）
- **工具描述符注册表必须与运行时保持一致**：`packages/shared/src/agent-tool-descriptor.ts` 供控制台与语音裁剪使用，
  而审批真相在 `apps/agent-gateway/src/agent/tool-approval.ts`。两者曾脱节（注册表 10 条 vs 实际 19 个工具），
  导致 UI 把 `write_file` / `execute_command` 显示成"不需要审批"，与运行时强制审批矛盾。
  新增或删除工具时**必须同时**改这两处；`contract.test.ts` 已有双向断言（缺登记 / 留幽灵都会红）。
- **PowerShell 读 UTF-8 文件必须显式 `-Encoding utf8`**，否则默认按 ANSI 解码，看到的乱码是假象而非文件损坏
- **release manifest 的签名密钥不落库**：`DEVICE_AGENT_RELEASE_KEY` 只在构建/验证环境里；换机器必须导出同一把，否则 `verify:release` 会 exit 1。不要把密钥写进仓库或 `config.json`
- **SSO 端点默认关闭，且未做 code exchange**：只配 `DEVICE_AGENT_SSO_ISSUER` / `CLIENT_ID` 就会接受“state + 任意非空 code”并签发 admin 会话；接真实 IdP 前不要开启

## Git 与协作
- 远程 `origin` = github.com/cheng200606/edge-nano-agent，主分支 `main`，conventional commits 直接提交 main
- **`main` 可能被另一条开发线推新提交**：每次推送前必须先 `git fetch origin`；若 `HEAD..origin/main` 非空，
  先 `git rebase origin/main` 再推
- **绝不 force push**。分叉时宁可另开分支（如 `feat/m5-m8`）保存工作，也不要覆盖对方提交
- 自己的实验性工作线要推命名的远程分支做存档，别只留本地
- **提交作者使用 `berdyfay <2179044007@qq.com>`**（仓库 owner 是 `cheng200606`，本机以协作者身份推送）；
  需在 GitHub 账号 `berdyfay` 的 Settings → Emails 里验证该邮箱，提交才会关联到该账号
