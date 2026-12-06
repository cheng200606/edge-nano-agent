# Tasks

- [x] Task 1: 实现登录失败限流器：新增 `apps/agent-gateway/src/standalone/login-rate-limit.ts`，按 key 维护滑动窗口失败计数，提供 `check/recordFailure/reset` 与 `retryAfterSeconds`；默认 5 次 / 60000ms，支持 `DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS` / `DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS`，非法值回退默认；带过期条目清理，避免无界增长。
  - [x] SubTask 1.1: 实现 `LoginRateLimiter` 类与配置解析
  - [x] SubTask 1.2: 新增 `login-rate-limit.test.ts`：窗口内计数、窗口过期恢复、reset、不同 key 隔离、非法配置回退
  - [x] SubTask 1.3: 验证：`bun test apps/agent-gateway/src/standalone`

- [x] Task 2: 接入 `POST /api/auth/login`：在 `http-server.ts` 用 `Bun.serve` 的 `server.requestIP(req)` 取客户端 IP，key = `${username}|${ip}`；限流命中返回 429 `LOGIN_RATE_LIMITED` + `Retry-After`，错误口令记录失败，成功登录清零；保持 400/401 现有语义，豁免路径不受影响。
  - [x] SubTask 2.1: `HttpServerOptions` 增加测试注入项（限流器），默认按环境变量创建
  - [x] SubTask 2.2: 改造 login 分支并补齐 `Retry-After`
  - [x] SubTask 2.3: 新增 HTTP 集成测试：2 次错误后第 3 次 429、限流期间正确口令仍 429、窗口后恢复、成功登录清零、`/livez` 不受影响、400 不计数
  - [x] SubTask 2.4: 验证：`bun test apps/agent-gateway/src/standalone`（37 pass）

- [x] Task 3: 清理前端死分支：删除 `web/app.js` 中 `PRODUCT_VERSIONS_NOT_IMPLEMENTED` 分支（版本历史端点已实现），保留通用错误提示；执行 `bun run web:embed` 同步 `assets.generated.ts`。
  - [x] SubTask 3.1: 修改 `showProductVersions` 的 catch 文案
  - [x] SubTask 3.2: `bun run web:embed` 并 grep 确认仓库内不再出现该错误码

- [x] Task 4: 接通动态扩展装配：在 `agent/tools.ts` 的 `createAgentTools()` 末尾接入 `getDynamicTools()`，并在合并前调用 `assertNoDynamicToolNameConflicts()`；更新 `tools/extensions/registry.ts` 的注释使其与实现一致；补单测：注册后可见、重名抛错、`clearDynamicTools()` 后无设备作用域仍为 19。
  - [x] SubTask 4.1: 修改装配与注释
  - [x] SubTask 4.2: 新增 `dynamic-tools.test.ts`（注册 → 可见 → 冲突 → 清理，名称集合比较，不写死数量）
  - [x] SubTask 4.3: 验证：`bun test apps/agent-gateway/src/agent`（47 pass）

- [x] Task 5: 同步交付文档：
  - [x] SubTask 5.1: 根 `README.md`：24 表 → 25 表；447/31 → 530/39；lint 166 文件 1 warning → 181 文件 0 warning/9 infos；M9/LU-13 改为已完成；补 `verify:release` 与 `verify:real-model` 现状
  - [x] SubTask 5.2: `docs/答辩与验收.md`：删除“登录失败限流未做”，改为“已限流（5 次/60s，可配）”；登记 `bun run verify:real-model`；530 测试
  - [x] SubTask 5.3: `docs/分支合并审核.md`：标注 `query_service_logs` 与动态扩展装配已在后续实现，最新计数 530
  - [x] SubTask 5.4: 同步 `AGENTS.md` 与 `device-agent/README.md` 的质量门数字、登录限流状态与交付物口径

- [x] Task 6: 注册真实模型验收脚本：`package.json` 增加 `"verify:real-model": "bun scripts/verify-real-model.ts"`；运行确认退出码 0。
  - [x] SubTask 6.1: 新增 script 并执行（35/35 PASS）
  - [x] SubTask 6.2: 在 `docs/答辩与验收.md` 与根 `README.md` 登记命令

- [x] Task 7: 全量质量门回归：`bun run typecheck`、`bun run lint`、`bun test`、`bun run db:check`、`bun run verify:m4`、`bun run verify:merge`；确认测试数只增不减、lint 仍 exit 0。
  - [x] SubTask 7.1: 逐条执行并记录结果
  - [x] SubTask 7.2: 追加 `verify:transport`、`build`、`verify:package` 回归（均通过）

# Task Dependencies

- Task 2 依赖 Task 1（限流器接口）
- Task 4、Task 3、Task 5、Task 6 相互独立，可在 Task 1 后并行
- Task 7 依赖 Task 1–Task 6 全部完成
