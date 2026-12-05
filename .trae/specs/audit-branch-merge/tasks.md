# Tasks

- [x] Task 1: 基线确认：`git fetch origin`，记录 `main`（当前 `8d37e9a`）与 `origin/feat/m5-m8`（`25c93cc`）的 HEAD、最近提交、工作区状态；核对 `AGENTS.md` 进度描述与实际的差异。
- [x] Task 2: 差异矩阵复核：以共同祖先 `9672f40` 为基准，对 `25c93cc` 改动的 96 个文件按 blob 哈希分类为「已移植 / 内容不同 / 分支独有 / 分支删除」，输出完整文件清单，核对预审的 59/23/14/0。
- [x] Task 3: 试合并评估：`git worktree add` 临时目录检出 `main` HEAD，执行 `git merge --no-commit --no-ff 25c93cc`，记录冲突文件、合并会新增/修改的路径、是否引入并行实现；结束后清理 worktree 与临时分支（不动 `main` 与远程）。
- [x] Task 4: main 质量门：在仓库 `device-agent/` 运行 `bun run typecheck`、`bun test`、`bun run lint`、`bun run verify:merge`，记录结果；必要时 `bun install`。
- [x] Task 5: feat/m5-m8 质量门：在 Task 3 的临时 worktree（或另建干净 worktree）检出 `25c93cc`，`bun install` 后运行 `typecheck`、`test`、`lint`，记录通过数/失败数。
- [x] Task 6: 分支独有功能覆盖判定：对 14 个分支独有文件逐个判定是否被 `main` 覆盖，重点核对 `routing` ↔ `route-table`、`product-device-tools`/`use-command` ↔ `device-tools`、`capabilities` ↔ 工具装配、各 `demo.ts`，每条判定附实现文件与测试证据。
- [x] Task 7: 撰写报告：新建 `device-agent/docs/分支合并审核.md`，包含进度快照、差异矩阵、试合并结果、质量门、覆盖判定、最终结论（可直接合并 / 不可直接合并 / 无需合并）与下一步建议。
- [x] Task 8: 独立复核：按 `checklist.md` 逐项复核报告的每条结论是否有命令输出或文件引用支撑，未通过项回到对应 Task 修正。
- [x] Task 9: 修正复核发现的引证问题：`agent/tools.ts:42` → `:153`（两处）、补充 main 路由导入的两份实现说明、`workflow-tools.test.ts` 存在性、`SKILL.md:23` 与 `SHUTTING_DOWN` 常量说明，并记录远端 main 审核期间推进到 `3b6c1fa`。

# Task Dependencies
- Task 2 依赖 Task 1（需要确认基线 SHA）
- Task 3 依赖 Task 2（需要差异清单定位冲突预期）
- Task 4、Task 5 相互独立，可在 Task 1 后并行
- Task 6 依赖 Task 2
- Task 7 依赖 Task 3、4、5、6
- Task 8 依赖 Task 7
