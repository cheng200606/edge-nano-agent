# 技能包（skills）

对应指南第 9 章：每个技能是一个目录，目录里放一份 `SKILL.md`。

```
.agents/skills/
├─ device-control/
│  └─ SKILL.md
├─ device-dashboard/
│  ├─ SKILL.md
│  └─ references/dashboard-template.md
└─ README.md            # 本文件（技能根下的普通文件，加载器会忽略）
```

## 约定

`SKILL.md` 首部是**极简 YAML front matter**（只做「按行 split + 冒号」）：

```markdown
---
name: device-triage
description: 当用户报告设备异常时，按此流程定位问题
metadata: {"requires.tools":["inspect_device"],"requires.features":["vision"]}
---

## 何时使用
...

## 步骤
1. 先用 inspect_device 看当前状态
2. 再查最近的 device_events
...
```

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| `name` | 是 | 与目录名一致；`^[a-z0-9][a-z0-9._:-]*$`；全局唯一 |
| `description` | 是 | 一句话说明"什么时候用"，≤ 500 字符；**只有它和 name 进系统提示词** |
| `metadata` | 否 | **单行 JSON 字符串**（不是 YAML 嵌套），见下 |

`metadata` 支持的键（扁平点号写法，也接受等价的嵌套对象）：

- `requires.tools`：依赖工具名；实际装配的工具集里不存在 → **警告并禁用**
- `requires.features`：依赖部署能力（如 `vision`）
- `requires.roles`：依赖角色
- `requires.skills`：依赖其它技能（被依赖项不可用时本技能也禁用）
- `requires.config`：依赖配置键值（JSON 子集匹配）

> ⚠️ `metadata` 写成 YAML 嵌套（换行、缩进）会被解析器切成碎片并报
> `SKILL_METADATA_INVALID`。这是有意的：只支持一种写法，避免仓库里两种混用。

## 状态（M8 / LU-10 已实现）

加载器：`apps/agent-gateway/src/agent/skills/`（`frontmatter.ts` / `loader.ts` / `registry.ts`）。

- 启动时校验：`name` 与目录名不一致、重名、缺字段、metadata 非法、`requires.*` 非数组
  → **启动失败并指出文件路径**（`SkillLoadError.code` + `file: <path>`）。
- 系统提示词只注入 `name + description`（`SkillRegistry.promptSection()`），全文按需加载。
- `use_skill` 工具（`apps/agent-gateway/src/tools/skill-tool.ts`）返回全文，并在 `details`
  里给出 `skillBase: "skill:<name>"`；读相对资源文件时必须带这个 base。
- 路径安全：`base` 只能是已加载的技能名，解析结果必须落在该技能目录内，
  `../../` 会被拒绝（`SKILL_PATH_ESCAPE`）。

不要在技能根目录里放与技能无关的**子目录**：没有 `SKILL.md` 的目录会被跳过并打一条
`SKILL_DIRECTORY_SKIPPED` 警告（不导致启动失败）。
