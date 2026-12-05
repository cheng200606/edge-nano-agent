# 分支合并审核 Spec

## Why
`main` 已按 2026-12-03 的裁决以 `e35b8ec` 为基线补齐（`94b2210` 移植），但远程仍保留另一条开发线 `feat/m5-m8`（`25c93cc`）。仓库最新状态已推进到 `8d37e9a`，需要基于当前事实审核 `main` 与 `feat/m5-m8` 两条分支，判断 `feat/m5-m8` 是否可以合并进 `main`、合并会带来什么风险，以及是否存在尚未移植的功能。

## What Changes
- 只读审核 `main`（当前 `8d37e9a`）与 `feat/m5-m8`（`25c93cc`）两条分支。
- 新增审核报告 `device-agent/docs/分支合并审核.md`（含进度快照、差异矩阵、试合并冲突、质量门结果、功能覆盖判定、合并结论）。
- **不修改任何代码**；**不改写历史**；**不推送**；**不实际合并**。试合并只在临时 worktree 中进行并在结束后清理。

## Impact
- Affected specs: 无（纯审计，不新增产品能力）
- Affected code: 无代码改动；仅新增一份审核报告文档。临时 worktree 位于仓库外或 `.git/worktrees`，结束后用 `git worktree remove` 清理。

## ADDED Requirements

### Requirement: 仓库进度快照
审核报告 SHALL 记录审核时点的仓库事实：
- 两条分支的 HEAD SHA、最近提交列表、工作区是否干净；
- `AGENTS.md` 中记录的进度/质量门与当前实际的对照（当前 AGENTS.md 写 main=`beca801`/429 pass，实际 main 已到 `8d37e9a`，且新增了课程报告 docx 与提交身份约定文档）；
- 里程碑（M0–M8 已完成、M9 控制台未做）与课程交付物现状。

#### Scenario: 快照可复核
- **WHEN** 阅读报告中的任一条进度陈述
- **THEN** 能对应到具体 commit、文件路径或命令输出

### Requirement: 分支差异矩阵
审核 SHALL 以 `feat/m5-m8` 与 `main` 的共同祖先 `9672f40` 为基准，对 `25c93cc` 改动的 96 个文件逐文件按 blob 哈希分类，并复核以下预审数字（审核时以实际命令结果为准）：

| 分类 | 预审数量 |
| --- | --- |
| 两侧内容一致（已移植） | 59 |
| 两侧内容不同 | 23 |
| 分支独有（main 不存在） | 14 |
| 分支删除 | 0 |

#### Scenario: 预审数字可复现
- **WHEN** 按报告给出的命令重新执行比对
- **THEN** 得到相同的分类与数量，或报告记录差异原因

### Requirement: 试合并冲突评估
审核 SHALL 在临时 worktree 中执行 `git merge --no-commit --no-ff 25c93cc`（目标为 `main` HEAD），记录：
- 冲突文件完整列表；
- 试合并后与 `main` 的树差异（即合并会新增/修改哪些内容）；
- 是否会引入两套并行实现（如 `http-api/routing.ts` 与 `http-api/routes.ts`、`tools/product-device-tools.ts` 与 `tools/device-tools.ts`、`tools/use-command.ts` 与 scoped `device-tools.ts`）。

#### Scenario: 冲突统计可信
- **WHEN** 报告声明"N 个文件冲突"或"无冲突"
- **THEN** 附有 `git status`/`git diff --name-status` 原始输出片段作为证据

### Requirement: 质量门验证
审核 SHALL 分别验证两条分支的工程质量：
- `main`：`bun install`（如需要）→ `bun run typecheck` → `bun test` → `bun run lint` → `bun run verify:merge`；
- `feat/m5-m8`：在独立 worktree 中 `bun install` → `bun run typecheck` → `bun test` → `bun run lint`；
- 记录通过数/失败数/退出码；失败项如实记录，不修代码。

#### Scenario: 质量门结果如实
- **WHEN** 任一命令失败
- **THEN** 报告记录失败命令、首个错误与文件位置，不掩盖

### Requirement: 分支独有功能覆盖判定
审核 SHALL 对 14 个"分支独有"文件逐个给出判定：能力是否已被 `main` 的对应实现覆盖。至少覆盖以下对位关系：
- `http-api/routing.ts`（及 `routing.test.ts`、`gateway.test.ts`、`http-server.test.ts`、`not-implemented.test.ts`）↔ `main` 的 `http-api/routes.ts` / `route-table.ts` / 各 api 测试；
- `tools/product-device-tools.ts` / `tools/use-command.ts` / `tools/tools.test.ts` / `tools/capabilities-count.ts` ↔ `main` 的 scoped `tools/device-tools.ts` 及 `use_command` 链路；
- `agent/capabilities.ts` / `capabilities.test.ts` ↔ `main` 的工具装配（`agent/tools.ts`、`tools/tool-provider.ts`）；
- `automation/**/demo.ts`、`workflow/gateway-demo.ts` 是否为演示脚本，`main` 是否有等价物。

判定必须附证据（对位文件路径 + 关键行或测试名），结论只能是"已被覆盖 / 未被覆盖（列出缺失能力）"。

#### Scenario: 判定可追溯
- **WHEN** 报告中出现"功能已覆盖"
- **THEN** 同时给出 `main` 中实现该能力的文件与至少一个对应测试

### Requirement: 合并结论
审核报告 SHALL 给出以下三类之一并附证据：
1. **可直接合并**：无冲突且分支带来 main 缺失的价值；
2. **不可直接合并**：存在冲突或会回退/重复 main 已实现的内容，需先做具体处理（列出处理项）；
3. **无需合并（已超集）**：`main` 已覆盖分支全部有效内容，建议将分支标记为已归档，不再合并。

并给出下一步建议（例如：保留 `feat/m5-m8` 仅作存档 / 移植剩余 X / 关闭分支）。

#### Scenario: 结论唯一且可执行
- **WHEN** 阅读报告结论
- **THEN** 能明确回答"是否合并、为什么、下一步做什么"

## MODIFIED Requirements
无。

## REMOVED Requirements
无。
