/**
 * M8 / LU-10 自证脚本（不依赖真实模型、不依赖 MQTT）：
 *
 *   bun apps/agent-gateway/src/automation/timers/demo.ts
 *
 * 三段输出对应任务书要求的三条证据：
 *   1. cron 解析正确性（几组表达式 + 期望的 next 时间）
 *   2. 定时任务：创建 → 到点执行 → run 记录（含 once 转 completed 与重试）
 *   3. 技能：加载校验 + 系统提示词只含 name/description + use_skill 返回全文 + 路径安全
 *
 * 执行器用 `timer-test-support` 里的假模型（同一套真实 DB / 真实调度链路），
 * 只有"模型回合"被替换成脚本化返回，因此输出可复现。
 */
import { join } from "node:path";
import {
  createSkillRegistry,
  defaultSkillDirs,
  type SkillRegistry,
} from "../../agent/skills/index";
import { createSkillTool } from "../../tools/skill-tool";
import { computeNextCronRun, getZonedDateParts } from "./cron";
import { createTimerFixture } from "./timer-test-support";

function out(line = ""): void {
  process.stdout.write(`${line}\n`);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

function formatZoned(ms: number, timeZone: string): string {
  if (ms === 0) return "-";
  const parts = getZonedDateParts(new Date(ms), timeZone);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

function utc(ms: number): string {
  return ms === 0 ? "-" : new Date(ms).toISOString();
}

const NOW = new Date("2026-12-05T00:54:41Z");
const TZ = "Asia/Shanghai";

function demoCron(): void {
  out(
    "=== 1. cron 解析（timezone=Asia/Shanghai，now=2026-12-05T00:54:41Z = 北京 08:54:41 周六）===",
  );
  out("");
  out("expr                   nextRunAt (UTC)            nextRunAt (Asia/Shanghai)");
  out("---------------------  -------------------------  -------------------------");
  const expressions = [
    "0 8 * * *",
    "*/15 * * * *",
    "0 9 * * 1",
    "0 12 * * 7",
    "30 8 6 * *",
    "0 0 10 * 1",
    "5,10,15 9 * * *",
    "0 0-6/2 * * *",
  ];
  for (const expr of expressions) {
    const next = computeNextCronRun(expr, TZ, NOW);
    out(`${expr.padEnd(21)}  ${utc(next).padEnd(25)}  ${formatZoned(next, TZ)}`);
  }
  out("");
  out("非法/永不匹配的表达式（创建期就报错，不死循环）：");
  for (const bad of ["0 0 31 2 *", "0 25 * * *", "0 0 8 * * *"]) {
    try {
      computeNextCronRun(bad, TZ, NOW);
      out(`  ${bad.padEnd(16)} -> 意外成功`);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "error";
      out(`  ${bad.padEnd(16)} -> [${code}]`);
    }
  }
  out("");
  out("同一表达式换时区（8 点指本地 8 点）：");
  for (const zone of ["Asia/Shanghai", "UTC"]) {
    const next = computeNextCronRun("0 8 * * *", zone, NOW);
    out(`  timezone=${zone.padEnd(14)} -> ${utc(next)}`);
  }
  out("");
}

async function demoTimerOnce(): Promise<void> {
  out("=== 2. 定时任务：创建 → 到点执行 → run 记录 ===");
  out("");
  const fx = createTimerFixture();
  try {
    const created = fx.manager.create({
      instruction: "Summarize devices that went offline in the current product",
      scheduleKind: "once",
      scheduleExpr: "2026-12-05 09:00",
      timezone: TZ,
      originSessionId: "session-demo",
      productId: "p1",
      executionPolicy: { toolNames: ["inspect_device", "list_product_devices"] },
    });
    out(`create  timerId   = ${created.timerId}`);
    out(`        schedule  = once ${created.scheduleExpr} (${created.timezone})`);
    out(
      `        nextRunAt = ${utc(created.nextRunAt)} = 北京 ${formatZoned(created.nextRunAt, TZ)}`,
    );
    out(`        snapshot  = tools=[${created.executionPolicy.toolNames.join(",")}]`);

    fx.turns.enqueue(
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "failed", errorCode: "AGENT_MODEL_ERROR" },
      { status: "completed", text: "3 devices offline in the last hour: plug-7, plug-9, ac-2." },
    );
    // 模拟一次真实的模型回合耗时：run 记录里就会出现 durationMs
    const runTurn = fx.turns.runTurn.bind(fx.turns);
    fx.turns.runTurn = async (request, options) => {
      fx.clock.advance(11_120);
      return runTurn(request, options);
    };

    fx.clock.set("2026-12-05T01:00:03.000Z");
    out("");
    out(`clock -> ${utc(fx.clock.nowMs())}（北京时间 09:00:03，已到点）`);
    const report = await fx.runner.tickOnce();
    out(`tickOnce -> ${JSON.stringify(report)}`);
    out(`模型调用次数 = ${fx.turns.calls.length}（前两次模拟模型 5xx，指数退避后第 3 次成功）`);
    out(`会话 ID      = ${fx.turns.calls[0].sessionId}`);
    out(`提示词首行   = ${fx.turns.calls[0].message.split("\n")[0]}`);
    out(`执行快照     = ${JSON.stringify(fx.turns.calls[0].executionPolicy)}`);

    const runs = fx.manager.listRuns(created.timerId);
    for (const run of runs.items) {
      out(
        `run 记录     = id=${run.runId} status=${run.status} durationMs=${run.durationMs} summary="${run.summary}"`,
      );
    }
    const after = fx.manager.get(created.timerId);
    out(
      `once 任务    = status=${after.status} nextRunAt=${after.nextRunAt}（成功后必须离开 active）`,
    );

    fx.clock.advance(30_000);
    const second = await fx.runner.tickOnce();
    out(`再次 tick    = ${JSON.stringify(second)}（completed 任务不会再被抢到）`);
    out(`run 总数     = ${fx.manager.listRuns(created.timerId).total}`);

    // 周期任务 + misfire=skip 的一句证据（过期 > 2 个周期才算 misfire）
    const interval = fx.manager.create({
      instruction: "Inventory every 10 minutes",
      scheduleKind: "interval",
      scheduleExpr: "10m",
      misfirePolicy: "skip",
    });
    fx.timers.updateTimer(interval.timerId, { nextRunAt: fx.clock.nowMs() - 30 * 60_000 });
    const skipReport = await fx.runner.tickOnce();
    out("");
    out(
      `misfire=skip = ${JSON.stringify(skipReport)}（计划点已过期 30 分钟，超过 2 个周期 → 跳过不补跑）`,
    );
    out(`跳过后的 nextRunAt = ${utc(fx.manager.get(interval.timerId).nextRunAt)}`);
    out(`该任务的 run 数 = ${fx.manager.listRuns(interval.timerId).total}`);
  } finally {
    fx.dispose();
  }
  out("");
}

async function demoSkills(): Promise<void> {
  out("=== 3. 技能：加载 → 提示词目录 → use_skill 全文 → 路径安全 ===");
  out("");
  const dirs = defaultSkillDirs();
  out(`技能目录 = ${dirs.join(", ")}`);
  const registry: SkillRegistry = createSkillRegistry({
    dirs,
    toolNames: [
      "list_product_devices",
      "inspect_device",
      "query_metric_page",
      "query_event_page",
      "aggregate_device_history",
      "update_device_state",
      "log_event",
      "query_service_logs",
      "use_command",
      "read_file",
      "write_file",
    ],
  });
  out(`可用技能 = [${registry.availableNames().join(", ")}]`);
  out(`被禁用   = ${registry.disabled.length} 个；警告 = ${registry.warnings.length} 条`);
  out("");
  out("--- 系统提示词片段（只含 name + description）---");
  out(registry.promptSection());
  out("");
  out("--- use_skill(device-dashboard) ---");
  const tool = createSkillTool({ skills: registry });
  const executable = tool as unknown as {
    execute: (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>;
  };
  const result = await executable.execute("demo-call", { name: "device-dashboard" });
  const text = result.content.map((item) => item.text ?? "").join("\n");
  const preview = text.split("\n").slice(0, 3).join("\n");
  out(preview);
  out(`  …（全文 ${text.length} 字符）`);
  out(`details = ${JSON.stringify(result.details)}`);
  out("");
  out("--- 未知技能：报错并列出可用项 ---");
  try {
    await executable.execute("demo-call", { name: "no-such-skill" });
  } catch (error) {
    out(`  ${(error as Error).message}`);
  }
  out("");
  out("--- 路径安全（base: skill:<name>）---");
  const ok = registry.resolveResourcePath(
    "skill:device-dashboard",
    "references/dashboard-template.md",
  );
  out(`  相对资源   -> ${ok.replace(join(process.cwd()), "<cwd>")}`);
  try {
    registry.resolveResourcePath("skill:device-dashboard", "../../../etc/passwd");
  } catch (error) {
    out(
      `  ../../../etc/passwd -> [${(error as { code?: string }).code}] ${(error as Error).message}`,
    );
  }
  try {
    registry.resolveResourcePath("workspace:p1", "a.md");
  } catch (error) {
    out(`  base=workspace:p1    -> [${(error as { code?: string }).code}]`);
  }
  out("");
}

async function main(): Promise<void> {
  demoCron();
  await demoTimerOnce();
  await demoSkills();
  out("=== demo finished ===");
}

if (import.meta.main) {
  await main();
}
