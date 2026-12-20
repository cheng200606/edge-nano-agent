# 附录 A 模块地图

> 用途：知道"某个功能在哪"，以及"读代码该从哪进"。
> 统计口径：`src` 下 `.ts` 文件数（不含 `.tsx` 与资源）。

---

## A.1 顶层结构

```
device-agent/
├─ apps/agent-gateway/        网关应用（唯一可执行）
├─ packages/
│  ├─ shared/                 契约（无副作用）
│  ├─ persistence/            存储（22 张表）
│  ├─ iot-platform/           设备平台 provider
│  ├─ prompts/                提示词模板
│  └─ skitter/                App/Agent 目录编排
├─ scripts/                   构建、模拟器、验收
├─ config/                    配置 schema
├─ .agents/skills/            技能包
└─ web/                       控制台产物（源码另仓）
```

**依赖方向是单向的**：

```
agent-gateway → iot-platform → shared
      ↓              ↓           ↑
  persistence ───────┘           │
      ↓                          │
    shared ──────────────────────┘
prompts → shared
skitter → shared
```

违反这条方向（例如 `shared` 里 import `persistence`）会导致打包循环依赖、类型推断爆炸。检查命令：

```bash
grep -rn "from \"@device-agent/persistence" packages/shared/src || echo OK
grep -rn "from \"@device-agent/iot-platform" packages/persistence/src || echo OK
```

---

## A.2 网关目录（按职责）

| 目录 | 直接文件 | 含子目录 | 职责 | 先读哪个 |
| --- | --- | --- | --- | --- |
| `agent/` | 15 | 305 | Agent 运行时、能力装配、提示词扩展 | `capabilities.ts` → `turn.ts` |
| `tools/` | 14 | 205 | 36 个工具 | `device-tools.ts` → `tool-provider.ts` |
| `http-api/` | 18 | 405 | REST 路由 | `products-api.ts` → `timers-api.ts` |
| `standalone/` | 12 | 144 | 启动、路由、调度、会话 | `start.ts` → `router.ts` |
| `cloud/` | 5 | 809 | 云端角色（多副本、租户） | 单机版可跳过 |
| `channels/` | 4 | 139 | HTTP/MQTT/A2A/IM/语音 | `base.ts` → `http/channel.ts` |
| `a2a/` | 10 | 100 | Agent 间协作、目录发布 | `collaboration.ts` |
| `utils/` | 9 | 81 | logger、队列、缓存、任务监督 | `logger.ts` |
| `devices/` | 8 | 73 | 设备操作、命令台账、MQTT 入口 | `operations.ts` → `mqtt-ingress.ts` |
| `http/` | 8 | 64 | 路由框架、SSE、错误、响应 | `routing.ts` |
| `observability/` | 7 | 49 | 指标、用量、资源 | `runtime-metrics.ts` |
| `skitter/` | 6 | 36 | App/Agent 目录与 MQTT 端口 | `index.ts` |
| `transports/` | 0 | 36 | MQTT 传输层（含 device-events） | `mqtt/transport.ts` |
| `timers/` | 4 | 16 | 调度与执行 | `timer-runner.ts` |
| `webhooks/` | 4 | 16 | 出站回调、凭据保险箱 | `service.ts` |
| `skills/` | 3 | 9 | 技能加载与校验 | `index.ts` |
| `workflows/` | 3 | 9 | 工作流运行、图执行、动作 | `workflow-runner.ts` |
| `vision/` | 3 | 9 | 帧缓存与视觉分析 | `analysis-service.ts` |
| `cli/` | 3 | 9 | 命令行与自更新 | `index.ts` |
| `bootstrap/` | 2 | 4 | 配置与数据库运行时 | `runtime-config.ts` |
| `bus/` | 2 | 4 | 消息总线 | `queue.ts` |
| `console-auth/` | 2 | 4 | 控制台登录与会话 | `routes.ts` |
| `access/` | 2 | 4 | 设备访问守卫（外部绑定） | `device-guard.ts` |
| `products/` | 2 | 4 | 产品供给、运行时上下文 | `provisioning.ts` |
| `decision/` | 1 | 1 | 决策模型 | `decision-model-service.ts` |
| `identity/` | 1 | 1 | 主体解析 | `principal-resolver.ts` |
| `sdk-toolkit/` | 1 | 1 | 设备 SDK 打包 | `bundle.ts` |

总计约 2,537 个 `.ts`（含子目录）。

---

## A.3 各包结构

### `packages/shared`（50）

```
shared/src/
├─ device-spec.ts / device-spec-schema.ts     设备模型与校验
├─ mqtt-topics.ts / mqtt-contract.ts          主题与事件
├─ device-agent-config*.ts                    配置 4 件套
├─ workflow-core.ts                           工作流 schema（最大文件）
├─ agent-context.ts / session-contract.ts     Agent 上下文与会话
├─ agent-tool-descriptor.ts                   工具元数据
├─ a2a-*.ts / cloud-*.ts                      A2A 与云端契约
├─ timezone.ts / runtime-paths.ts / workspace-env.ts
├─ config/                                    配置片段
└─ llm/                                       模型辅助（codex auth 等）
```

### `packages/persistence`（77）

```
persistence/src/
├─ db/                    schema.sqlite / schema.pg / connection / lifecycle / durable-json
├─ products/store.ts      产品
├─ devices/{store,events}.ts
├─ workflows/             规则、运行、步骤
├─ timers/{schedule,store}.ts
├─ mqtt-commands/ledger.ts 命令台账（云侧）
├─ memory/store.ts
├─ agent-runs/            运行租约、事件、审批（云侧）
├─ webhooks/              端点与凭据
├─ device-service.ts      门面
└─ runtime.ts             单例
```

### `packages/iot-platform`（77）

```
iot-platform/src/
├─ providers/{default,fleets,thingsneural}/   三套完整实现
├─ providers/registry.ts                      注册表
├─ product-model/                             DeviceSpec → 平台模型
├─ runtime-model/                             运行时模型与状态
├─ device-protocol/                           协议与模拟器行为
├─ backends/                                  后端能力（MQTT、绑定、鉴权）
└─ sdk-generation/                            设备端 SDK 生成
```

### `packages/prompts`（9）

```
prompts/src/
├─ device-agent-context.ts    上下文拼装（最常改）
├─ template.ts                模板渲染
├─ voice-*.ts                 语音场景
├─ a2a-response.ts             A2A 场景
└─ templates/*.md             8 个提示词模板
```

### `packages/skitter`（13）

App/Agent 目录、会话历史、A2A 流式响应。单机版可以最后再看。

---

## A.4 四条推荐阅读路线

**路线 1：一条命令怎么下去**（第 4、6 章）

```
tools/device-tools.ts (use_command)
→ devices/operations.ts (executeCommand)
→ devices/provider-runtime.ts
→ iot-platform/providers/default/device-protocol.ts
→ packages/shared/mqtt-topics.ts
→ transports/mqtt/transport.ts
```

**路线 2：一句话怎么变成回复**（第 5、7 章）

```
channels/http/channel.ts (POST /api/chat)
→ bus/queue.ts
→ standalone/router.ts
→ standalone/dispatch.ts
→ agent/capabilities.ts
→ agent/pi/session.ts
→ agent/turn.ts
→ standalone/reply-events.ts
→ channels/http/stream.ts (SSE)
```

**路线 3：一个事件怎么触发自动化**（第 8 章）

```
devices/mqtt-ingress.ts
→ devices/events/realtime-event-hub.ts
→ workflows/workflow-runner.ts
→ packages/shared/workflow-core.ts (match)
→ workflows/workflow-action-executor.ts
→ devices/operations.ts
```

**路线 4：一个定时任务怎么跑起来**（第 9 章）

```
timers/timer-runner.ts (loop)
→ packages/persistence/src/timers/schedule.ts (next run)
→ timers/timer-execution.ts
→ standalone/dispatch.ts (独立会话)
→ standalone/reply-events.ts (回传)
```

---

## A.5 文件命名约定

| 后缀/前缀 | 含义 | 例子 |
| --- | --- | --- |
| `*-api.ts` | REST 路由 | `products-api.ts` |
| `*-tools.ts` | 工具实现 | `memory-tools.ts` |
| `*-store.ts` | 单表数据访问 | `products/store.ts` |
| `*-runtime.ts` | 运行时装配/循环 | `timer-runner.ts`、`provider-runtime.ts` |
| `*-contract.ts` | 纯类型/schema | `mqtt-contract.ts` |
| `*-service.ts` | 有状态服务 | `device-service.ts`、`webhook/service.ts` |
| `index.ts` | 桶文件（只做导出） | `a2a/index.ts` |
| `types.ts` | 类型集中 | `skitter/types.ts` |

---

## A.6 代码规模分布（用于排期）

| 层 | 占比 | 说明 |
| --- | --- | --- |
| 通道与 API | ~30% | 路由多但逻辑浅，可批量生成 |
| Agent + 工具 | ~25% | 核心复杂度，值得慢写 |
| 存储 | ~20% | 表多，模式重复 |
| 设备平台 | ~12% | provider 三套，做一套即可 |
| 工作流/定时 | ~8% | 逻辑密度最高 |
| 其余（云、A2A、可观测） | ~5% | 单机版可裁剪 |

**教学取舍**：云角色（`cloud/` 809 个文件）与多租户可以整体不做；A2A 做"发现 + 直连"即可，不必做目录发布。
