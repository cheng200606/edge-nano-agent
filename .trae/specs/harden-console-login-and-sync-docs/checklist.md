# Checklist

- [x] 同一 username + IP 在 60 秒窗口内连续 5 次错误口令后，第 6 次 `POST /api/auth/login` 返回 429，错误码为 `LOGIN_RATE_LIMITED`，响应头 `Retry-After` 为正整数秒。
- [x] 已被限流的 key 在窗口内即使提交正确口令也返回 429；窗口过后使用正确口令可恢复 200 并拿到 `da_console_session`。
- [x] 未达阈值时成功登录会清零该 key 的失败计数；随后再次错误口令重新从 1 计数，不会立即 429。
- [x] 不同客户端 IP 的失败计数互不影响（key 含 username + IP）；`/livez` 在限流期间仍 200；400 请求不计数。
- [x] `DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS` 与 `DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS` 可覆盖默认值；非数字、0、负数、小数、空串回退默认 5 / 60000。
- [x] 登录 HTTP 测试覆盖 429 路径与窗口恢复路径，且现有 200/400/401 用例全部保持通过。
- [x] `web/app.js` 中不再出现 `PRODUCT_VERSIONS_NOT_IMPLEMENTED`，`src/web/assets.generated.ts` 已通过 `bun run web:embed` 同步（grep 无残留）。
- [x] 注册一个动态工具后 `createAgentTools()` 能返回它；动态工具与内置工具或保留名重名时装配抛错；`clearDynamicTools()` 后名称集合回到基线；无设备作用域 `/api/tool-catalog` 仍为 19。
- [x] 根 `README.md` 不再出现 447 测试 / 31 文件 / 24 张表 / “LU-13 计量未做”等过期表述；改为 530 测试 / 39 文件 / 25 表 / LU-13 已完成 / lint 181 文件 0 warning。
- [x] `bun run verify:real-model` 存在于 `package.json` 且可直接执行成功（35/35 checks，退出码 0）。
- [x] `docs/答辩与验收.md` 不再写“登录失败限流未做”，并登记 `verify:real-model`；`docs/分支合并审核.md` 明确标注 `query_service_logs` 后续已实现；`AGENTS.md` 与 `device-agent/README.md` 同步到 530 测试与限流状态。
- [x] 质量门全部通过：`typecheck` 0 error、`lint` exit 0（181 文件，0 warning / 9 infos）、`bun test` 530 pass / 0 fail（39 文件）、`db:check` 25 表/WAL/FK、`verify:m4` OK、`verify:merge` OK、`verify:transport` OK、`build` OK、`verify:package` OK。
- [x] 本次改动未触碰 `.device_agent/`、未改数据库 schema、未引入新依赖（`bun.lock` 未变）。
