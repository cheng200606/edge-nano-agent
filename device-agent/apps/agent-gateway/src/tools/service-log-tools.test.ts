import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeviceService } from "@device-agent/persistence/device-service";

import { createServiceLogTools, QUERY_SERVICE_LOGS_TOOL } from "./service-log-tools";

let home: string;

function stamp(d = new Date()): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

async function seed(lines: string[]): Promise<void> {
  await mkdir(join(home, "logs"), { recursive: true });
  await writeFile(join(home, "logs", `${stamp()}.log`), lines.join("\n"), "utf8");
}

function tool(scope = {}) {
  return createServiceLogTools({
    service: {} as DeviceService,
    scope,
    logDir: home,
  })[0];
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "service-logs-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("query_service_logs", () => {
  test("按 level 过滤，只返回命中的 JSONL 行", async () => {
    await seed([
      JSON.stringify({ level: "info", msg: "boot" }),
      JSON.stringify({ level: "error", msg: "boom" }),
      JSON.stringify({ level: "debug", msg: "noise" }),
    ]);
    const out = await tool().execute("t", { level: "error" }, undefined, undefined as never);
    const details = out.details as { matched: number; lines: string[] };
    expect(details.matched).toBe(1);
    expect(details.lines).toHaveLength(1);
    expect(details.lines[0]).toContain("boom");
  });

  test("contains 与 limit 生效，保留最新的若干行", async () => {
    await seed(
      Array.from({ length: 5 }, (_, i) => JSON.stringify({ level: "info", msg: `step ${i}` })),
    );
    const out = await tool().execute(
      "t",
      { contains: "step", limit: 2 },
      undefined,
      undefined as never,
    );
    const details = out.details as { returned: number; truncated: boolean; lines: string[] };
    expect(details.returned).toBe(2);
    expect(details.truncated).toBe(true);
    expect(details.lines[1]).toContain("step 4");
  });

  test("日志文件不存在时报 LOG_NOT_FOUND 且带 code", async () => {
    const error = await tool()
      .execute("t", { date: "1999-01-01" }, undefined, undefined as never)
      .then(() => undefined)
      .catch((e: { code?: string }) => e);
    expect(error?.code).toBe("LOG_NOT_FOUND");
  });

  test("工具名与描述符登记一致", () => {
    expect(tool().name).toBe(QUERY_SERVICE_LOGS_TOOL);
  });
});
