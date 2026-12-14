# 附录 B 排错、术语与评分

---

## B.1 30 条故障对照表

按"现象 → 最可能根因 → 定位方法"组织。左侧现象取自真实日志与前端表现。

### 启动期

| # | 现象 | 根因 | 定位 |
| --- | --- | --- | --- |
| 1 | `bun run start` 立刻退出，无日志 | CLI 把未知参数当错误 | commander 加 `allowUnknownOption(true)` |
| 2 | `Cannot find module '@device-agent/shared/x'` | 子包 `exports` 缺 `"./*"` 或 tsconfig paths 不一致 | 检查两处 |
| 3 | `EADDRINUSE` | 端口被占 | `netstat -ano \| findstr 3000` |
| 4 | 启动卡在 `Loading configuration` | 配置目录在网络盘/无权限 | 换 `DEVICE_AGENT_HOME` |
| 5 | 启动即报 `Invalid Device Agent workflow config` | 旧配置字段不兼容 | 删 `config.json` 重新播种 |
| 6 | `MCP_TYPESCRIPT_PREAMBLE is not exported` | pi 依赖版本漂移 | `overrides` 钉 1.1.0 |
| 7 | exe 启动找不到 `config.schema.json` | 用了 `import.meta.dirname` 拼路径 | 改 `resolveRuntimeSidecarPath` |
| 8 | `SQLITE_CANTOPEN` | `.device_agent` 不存在或只读 | 启动前 `mkdir -p` |

### 数据库

| # | 现象 | 根因 | 定位 |
| --- | --- | --- | --- |
| 9 | `SQLITE_BUSY` | 多进程写 / 长事务 | 单实例；`busy_timeout=5000` |
| 10 | 表数量少于 22 | 建表中断但版本已写 | 检查 `__device_agent_schema` |
| 11 | 删产品后设备还在 | 未开 `foreign_keys` 或未级联 | `PRAGMA foreign_keys` |
| 12 | 事件查询越来越慢 | 缺 `(product_id, device_id, id)` 索引 | `EXPLAIN QUERY PLAN` |
| 13 | 时间显示差 8 小时 | 存了本地时间而非 UTC | 统一 `timestamp_ms` |

### 设备与 MQTT

| # | 现象 | 根因 | 定位 |
| --- | --- | --- | --- |
| 14 | 设备一直 offline | 遥测主题不匹配 | `matchTopic` 单测 + MQTTX 订阅 |
| 15 | 命令 `expired` | 未订阅 responses / requestId 不匹配 | 抓包看回执 |
| 16 | 命令 `timeout_before_publish` | broker 未连接 | `/api/agent-config/mqtt-status` |
| 17 | 同一设备状态被清空 | 全量覆盖 `reported_state` | 改浅合并 |
| 18 | 设备反复上下线 | clientId 冲突被踢 | clientId 加实例后缀 |
| 19 | 遥测重复入库 | 未做入口去重 | 加 eventId LRU |
| 20 | 首见设备未注册 | provider 不支持或产品不存在 | 看 `validation_error` 事件 |

### Agent

| # | 现象 | 根因 | 定位 |
| --- | --- | --- | --- |
| 21 | 模型不调用工具 | 工具 `description` 太模糊 / schema 非法 | `/api/tool-catalog` + 手工 curl |
| 22 | `unknown tool` | 会话复用了旧工具集 | 工具签名变化时新建 session |
| 23 | 输出到一半停住 | `maxTokens` 截断 | 看 `stopReason` |
| 24 | 前端一直"思考中" | `prompt()` 异常被吞 | 检查 `turn.ts` catch |
| 25 | 取消后仍在执行 | `signal` 未传到工具 | 工具内监听 abort |
| 26 | 中文回答变英文 | 提示词语言规则缺失 | 检查 `uiLanguage` 注入 |

### 工作流 / 定时

| # | 现象 | 根因 | 定位 |
| --- | --- | --- | --- |
| 27 | 规则存得进跑不起来 | 图校验缺失（孤立节点/非法端口） | 补 6 条校验 |
| 28 | 同一事件执行多次 | 无 dedupe key | `workflow_dedupe_keys` |
| 29 | 规则自激放大 | 动作产生的事件又触发自己 | `source=workflow` 过滤 + 最小间隔 |
| 30 | 定时 8 点变 16 点 | 缺 timezone 或用 UTC 计算 | 检查 `next_run_at` 与时区 |

---

## B.2 五个"看一眼就知道"的诊断命令

```bash
# 1. 当前是否 ready，各依赖状态
curl -s localhost:3000/health | jq

# 2. 最近 50 条错误日志
grep '"level":"error"' .device_agent/logs/*.log | tail -50 | jq -r '.time+" "+.module+" "+.msg'

# 3. 工具调用分布（判断模型是否在用工具）
grep -o 'tool_start=[a-z_]*' .device_agent/logs/*.log | sort | uniq -c | sort -rn

# 4. 命令台账（成功/超时比例）
sqlite3 .device_agent/device_agent.sqlite \
  "select status,count(*) from mqtt_command_requests group by 1;" 2>/dev/null || \
sqlite3 .device_agent/device_agent.sqlite "select type,count(*) from device_events group by 1;"

# 5. 表与索引
sqlite3 .device_agent/device_agent.sqlite ".tables" && \
sqlite3 .device_agent/device_agent.sqlite "select name,tbl_name from sqlite_master where type='index';"
```

---

## B.3 术语表

| 术语 | 含义 | 容易混淆的点 |
| --- | --- | --- |
| **Product** | 一类设备的模型与配置集合 | 不是"商品"，是设备类型 |
| **Device** | 一个具体设备实例（`productId + deviceId` 唯一） | deviceId 跨产品可重复 |
| **DeviceSpec** | 设备的数据字典（commands/properties/events） | 不是 JSON Schema，是自定义 7 类型 |
| **Provider** | 设备平台适配器（default/fleets/thingsneural） | 不是模型 provider |
| **Scope（作用域）** | 一次对话绑定的 product/device | 决定工具集与数据可见性 |
| **Namespace** | 实例/租户隔离标识 | 与 scope 不同层 |
| **Channel** | 消息入口（HTTP/MQTT/IM/语音） | 不是 WebSocket 连接 |
| **Turn** | 一次"用户输入 → 模型输出（含工具）" | 一次 turn 可含多轮工具 |
| **Tool** | 模型可调用的函数 | 与"动作（action）"不同：action 是工作流节点 |
| **Skill** | `SKILL.md` 操作手册 | 不是代码插件 |
| **Workflow / Rule** | 事件触发的自动化规则 | 规则 = 触发 + 条件 + 动作/流程 |
| **Timer** | 时间触发的任务 | 与 workflow 的 schedule 触发器不同 |
| **A2A** | Agent 之间协作 | 不是 HTTP API |
| **Decision** | 工作流中让模型做结构化分类的节点 | 不是主对话模型 |
| **Misfire** | 错过预定执行时间 | 需按策略补跑或跳过 |
| **Dedupe key** | 防重复执行的哈希键 | 需 TTL |

---

## B.4 评分 rubric（100 分）

| 维度 | 分值 | 优秀（90%+） | 合格（60–89%） | 不合格 |
| --- | --- | --- | --- | --- |
| 契约层 | 10 | DeviceSpec/MQTT/配置 schema 与原系统一致，单测覆盖边界 | 基本一致，少量字段缺失 | 自造结构，无法对接 |
| 持久化 | 15 | 表结构、索引、级联、迁移齐全；分页无重复 | 能存能查，缺索引/迁移 | 用 JSON 文件代替 |
| 设备闭环 | 20 | 命令生命周期完整（含超时/失败/迟到回执），模拟器可复现故障 | 能下发能回执，缺超时处理 | 只在工具里 publish |
| Agent 运行时 | 20 | 流式、工具、压缩、中断、续聊全可用；提示词分段清晰 | 能对话能调工具 | 一次性请求-响应 |
| 工具系统 | 10 | 权限四道闸门、schema 严格、错误可读 | 工具可用，权限粗糙 | 工具裸奔 |
| 通道与 API | 10 | SSE/重连/幂等/错误码规范 | REST 可用，SSE 可用 | 只有 CLI |
| 工作流/定时 | 10 | 图执行、决策 abstain、去重、misfire 都实现 | 线性动作可用 | 只有硬编码 if |
| 工程化 | 5 | 打包、验收脚本、日志、优雅停机 | 能打包 | 只能开发态跑 |

### B.4.1 答辩必问的 6 个问题

1. 一条命令从模型到设备再回来，经过哪几层？每层失败的表现是什么？
2. 为什么工具数量是 22 / 25 / 更多？什么条件下会变？
3. 工作流为什么允许模型参与分支？如何防止它"乱选"？
4. 会话为什么要按 scope 分目录？不分会怎样？
5. 定时任务为什么用"数据库 + 轮询"而不是内存定时器？
6. 打包成单文件后，哪些路径会失效？你怎么解决的？

---

## B.5 学生最常见的 10 个错误

1. **先写 UI 后写契约**：字段名一改，前后端一起返工。
2. **工具里直接操作数据库**：绕过 service，事务与校验全丢。
3. **把模型输出当可信数据**：直接 `JSON.parse` 后执行命令，不校验 schema。
4. **只在成功路径打日志**：出问题时没有任何线索。
5. **用 `setTimeout` 实现定时**：进程重启即丢失，且无法多实例。
6. **工作流动作不幂等**：重试导致命令下发两次。
7. **忽略取消**：用户点停止，后端还在烧 token。
8. **把密钥写进代码/日志**：一次提交就泄露。
9. **所有错误都 `catch` 后返回 200**：前端无法区分成功与失败。
10. **不做端到端验收**：单测全绿，一跑真实场景就崩。

---

## B.6 课程交付清单

| 交付物 | 要求 |
| --- | --- |
| 源码仓库 | 可按章节 tag（M0…M9）回溯 |
| README | 启动方式、配置说明、验收命令 |
| 验收脚本 | `scripts/acceptance.sh`，8 个场景可重复执行 |
| 演示 | 5 分钟：建产品 → 设备上线 → 对话下命令 → 工作流触发 → 定时执行 |
| 设计文档 | 3 页：架构图、关键取舍、未实现项与原因 |
| 答辩 | 能回答 B.4.1 的 6 个问题 |

---

## B.7 继续深入的方向

| 方向 | 起点 | 价值 |
| --- | --- | --- |
| 多租户与配额 | `cloud/`、`aiCredits` | 产品化必备 |
| 设备影子与离线命令 | `devices/store.ts`、`desired_state` | 弱网场景 |
| 视觉链路 | `vision/`、`inspect_visual_context` | 质检、识别类场景 |
| 语音全双工 | `channels/ws-voice/` | 交互体验 |
| 可观测性 | `observability/` | 成本与稳定性 |
| 决策模型调优 | `decision/` | 自动化准确率 |

---

## B.8 一句话总结

这套系统的难度不在"功能多"，而在**每一层都留了失败路径**：配置可能坏、设备可能离线、模型可能乱来、工作流可能自激、进程可能被杀。本指南反复强调的那些"约束"（枚举、白名单、快照、去重、超时、幂等），就是让系统在这些失败下仍然可解释、可恢复。
