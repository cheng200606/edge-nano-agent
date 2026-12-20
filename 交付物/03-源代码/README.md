# 03-源代码（仓库内不重复存放）

交付包里的 `03-源代码/` 含 `device-agent/`（约 280 MB，其中 `node_modules` 约 268 MB）和 `LICENSE`。仓库本身即源码，故此处只放说明。

## 对应关系

- 源码目录：仓库根目录 `device-agent/`（本文件位于 `交付物/03-源代码/`，即 `../../device-agent/`）
- 许可证：仓库根目录 `LICENSE`（与交付包内 `03-源代码/LICENSE` md5 一致 `4716c2a1…`）
- 交付快照对应提交：`c1ffdd7`（`merge: 对齐 origin/main（A2A/SSO/降档运行）并保留本地用电自治改造`），之后仓库又合入了 `b8ed44d`（报告文档）与本地 lint 修正，代码等价

## 打包前最后一轮改动（已从交付源码同步回仓库）

交付包里的源码比 `c1ffdd7` 多出两处未提交修改，2026-12-20 已逐项同步并验证：

1. `device-agent/scripts/power-demo-all.ts`：Mosquitto 查找顺序新增首选 `tools/mosquitto`（交付包自带便携版，一键启动依赖此路径）；同时把 `tools/mosquitto/` 同步到 `device-agent/tools/mosquitto/`
2. `device-agent/web/app.js`：设置页在 `managedDemoMqtt` 模式下保存时不再写入 `mqtt` 段、不再清空已保存的 MQTT 密码（避免 `DORM_CHECK_TIMEOUT`）；同步后 `bun run web:embed` 重建的 `assets.generated.ts` 与交付包内文件 md5 一致 `450f9555…`

其余 3 个文件（`scripts/mqtt-broker.ps1`、`start-demo.ps1`、`assets.generated.ts`）与仓库仅差换行符（LF/CRLF），内容逐行相同，未改动仓库版本。

同步后：`bun run typecheck` 0 error、`bun run lint` 0 error、`bun test` 597 pass / 0 fail。
