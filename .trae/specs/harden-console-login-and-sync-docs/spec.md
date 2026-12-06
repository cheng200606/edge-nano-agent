# 控制台登录加固与交付前文档同步 Spec

## Why

仓库已推进到交付前状态（`main` 最新 `e10615d`，M0–M9 + LU-13 完成，510 测试全绿），但仍有三类低风险缺口：

1. **控制台登录无失败限流**：`POST /api/auth/login` 可直接被暴力尝试；`docs/答辩与验收.md` 也把“登录失败限流未做”列为已知未完成项。
2. **文档与代码漂移**：根 `README.md` 仍写 447 测试 / 31 文件 / 24 张表 / LU-13 未做；`web/app.js` 保留已不存在的 `PRODUCT_VERSIONS_NOT_IMPLEMENTED` 死分支；`tools/extensions/registry.ts` 注释声称已接入装配，实际未被 `createAgentTools()` 消费。
3. **验收脚本不可发现**：`scripts/verify-real-model.ts` 可独立运行，但没有注册为 `bun run` 脚本。

## What Changes

- 新增控制台登录失败限流：默认同一 username + 客户端 IP 在 60 秒内失败 5 次后返回 429 `LOGIN_RATE_LIMITED` 并带 `Retry-After`；成功登录清零；阈值可用环境变量覆盖。**不改变**正常登录与 `INVALID_CREDENTIALS` 语义。
- 删除 `web/app.js` 中 `PRODUCT_VERSIONS_NOT_IMPLEMENTED` 死分支，并重新执行 `web:embed`。
- 将动态扩展工具接入 `createAgentTools()` 装配（默认空注册表，无设备作用域工具目录仍为 19），并调用已有的重名冲突校验。
- 同步根 `README.md` 的里程碑、表数、测试数、lint 文件数与 LU-13 状态。
- 注册 `bun run verify:real-model`，并在验收文档登记。
- 更新 `docs/答辩与验收.md`、`docs/分支合并审核.md` 的过期表述。

## Impact

- Affected specs: LU-12 控制台认证、LU-06 工具装配、LU-13 验收材料。
- Affected code:
  - `device-agent/apps/agent-gateway/src/standalone/http-server.ts`
  - `device-agent/apps/agent-gateway/src/standalone/console-auth.ts`（新增限流模块的调用方）
  - `device-agent/apps/agent-gateway/src/standalone/login-rate-limit.ts`（新增）
  - `device-agent/apps/agent-gateway/src/agent/tools.ts`
  - `device-agent/apps/agent-gateway/src/tools/extensions/registry.ts`
  - `device-agent/web/app.js` + `src/web/assets.generated.ts`（web:embed 产物）
  - `device-agent/package.json`
  - 根 `README.md`、`device-agent/docs/答辩与验收.md`、`device-agent/docs/分支合并审核.md`
- 兼容性：限流只在失败登录路径生效；空动态注册表下工具数量与顺序不变。

## 不做（明确边界）

- 不实现 SSO 的 IdP code exchange、A2A/IM/语音通道、ELK 自动布局、配置热加载。
- 不新增第 20 个工具：原系统工具清单未取得，贸然新增可能破坏 L1 契约一致；工具数口径在文档中如实保留。
- 不修改 `.device_agent/` 运行态，不改数据库 schema。

## ADDED Requirements

### Requirement: 控制台登录失败限流

The system SHALL limit repeated console login failures per username + client IP.

#### Scenario: 达到失败阈值
- **WHEN** 同一 username + IP 在窗口内连续 5 次提供错误口令
- **THEN** 下一次 `POST /api/auth/login` 返回 429，错误码 `LOGIN_RATE_LIMITED`，响应头带 `Retry-After`（秒）

#### Scenario: 限流期间正确口令也不放行
- **WHEN** 某 key 已被限流
- **THEN** 窗口内即使口令正确也返回 429，窗口结束后恢复

#### Scenario: 成功登录清零
- **WHEN** 未达阈值时用正确口令登录成功
- **THEN** 该 key 的失败计数清零，后续仍可正常登录

#### Scenario: 配置覆盖
- **WHEN** 设置 `DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS` / `DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS`
- **THEN** 使用该值；非法值回退默认 5 次 / 60000ms

#### Scenario: 不影响豁免路径
- **WHEN** 限流触发
- **THEN** `/livez`、`/readyz`、`/assets/*`、`/login` 等豁免路径仍正常响应

### Requirement: 动态扩展工具参与装配

The system SHALL include enabled dynamic tools in the per-turn tool set.

#### Scenario: 默认空注册表
- **WHEN** 没有注册任何动态工具
- **THEN** `createAgentTools()` 结果与现状一致（无设备作用域 19 个）

#### Scenario: 名称冲突
- **WHEN** 动态工具与内置工具或保留名冲突
- **THEN** 装配抛错，不静默覆盖

### Requirement: 验收脚本可发现

The system SHALL expose `bun run verify:real-model`.

#### Scenario: 直接运行
- **WHEN** 执行 `bun run verify:real-model`
- **THEN** 本地假 OpenAI 兼容服务链路校验通过并以 0 退出

## MODIFIED Requirements

### Requirement: 控制台登录端点

`POST /api/auth/login` SHALL 先检查限流再校验口令；未限流时保持 200 / 400 / 401 现有语义。

### Requirement: 交付文档

根 README、`docs/答辩与验收.md`、`docs/分支合并审核.md` SHALL 与当前代码事实一致（25 表、510 测试、LU-13 已完成、`query_service_logs` 已实现）。

## REMOVED Requirements

### Requirement: 前端版本历史降级提示

**Reason**: `GET /api/products/:id/versions` 已实现，`PRODUCT_VERSIONS_NOT_IMPLEMENTED` 不会出现。
**Migration**: 删除死分支，保留通用错误提示。
