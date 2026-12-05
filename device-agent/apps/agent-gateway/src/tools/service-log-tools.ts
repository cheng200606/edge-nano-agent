/**
 * `query_service_logs`：让 Agent 读取网关自身的 JSONL 日志片段，用于定位失败原因。
 *
 * 日志由 `utils/logger.ts` 写入 `<home>/logs/<YYYY-MM-DD>.log`，一行一个 JSON。
 * 这里只读不改，并且严格限制三件事，避免把模型上下文撑爆或越出日志目录：
 *   1. 文件名必须是 `YYYY-MM-DD.log`（不接受外部路径，杜绝目录穿越）；
 *   2. 返回行数上限 200、总字节上限 64 KB，单行再截断到 2 KB；
 *   3. 只读当天或历史日期的日志文件，不存在时明确报 `LOG_NOT_FOUND`。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { DeviceService } from "@device-agent/persistence/device-service";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import { guardTool, ToolError, type ToolScope } from "../agent/capability-policy";

export const QUERY_SERVICE_LOGS_TOOL = "query_service_logs";

const MAX_LINE_BYTES = 2 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_LIMIT = 200;

const Parameters = Type.Object(
  {
    date: Type.Optional(
      Type.String({
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "Log date in YYYY-MM-DD. Defaults to today (local time).",
      }),
    ),
    level: Type.Optional(
      Type.Union([
        Type.Literal("debug"),
        Type.Literal("info"),
        Type.Literal("warn"),
        Type.Literal("error"),
      ]),
    ),
    contains: Type.Optional(
      Type.String({ maxLength: 200, description: "Only keep lines containing this substring." }),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT })),
  },
  { additionalProperties: false },
);

export interface ServiceLogToolDeps {
  service: DeviceService;
  scope: ToolScope;
  logDir: string;
  allowedTools?: readonly string[];
}

function today(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function truncate(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) return line;
  let out = line;
  while (Buffer.byteLength(out, "utf8") > MAX_LINE_BYTES) out = out.slice(0, -64);
  return `${out}…[truncated]`;
}

export function createServiceLogTools(deps: ServiceLogToolDeps): AgentTool[] {
  const tool: AgentTool<typeof Parameters> = {
    name: QUERY_SERVICE_LOGS_TOOL,
    label: "Query service logs",
    description:
      "Read recent gateway log lines (JSONL). Filter by date, level or substring. Returns at most 200 lines.",
    parameters: Parameters,
    execute: async (_, args) => {
      guardTool(deps.service, deps.scope, QUERY_SERVICE_LOGS_TOOL, {}, deps.allowedTools);
      const date = args.date ?? today();
      // 双保险：schema 已限制格式，这里再挡一次非日期文件名
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
        throw new ToolError("INVALID_DATE", "date must be YYYY-MM-DD");

      const file = join(deps.logDir, "logs", `${date}.log`);
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        throw new ToolError("LOG_NOT_FOUND", `log file not found: ${date}`, 404);
      }

      const limit = args.limit ?? 50;
      const matched: string[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        if (args.contains && !line.includes(args.contains)) continue;
        if (args.level) {
          try {
            if ((JSON.parse(line) as { level?: string }).level !== args.level) continue;
          } catch {
            continue;
          }
        }
        matched.push(line);
      }

      // 最新的日志更有价值：从尾部往前取，再恢复时间正序
      const picked: string[] = [];
      let bytes = 0;
      for (let i = matched.length - 1; i >= 0 && picked.length < limit; i--) {
        const line = truncate(matched[i] as string);
        bytes += Buffer.byteLength(line, "utf8");
        if (bytes > MAX_TOTAL_BYTES) break;
        picked.push(line);
      }
      picked.reverse();

      const details = {
        file: `${date}.log`,
        matched: matched.length,
        returned: picked.length,
        truncated: matched.length > picked.length,
        lines: picked,
      };
      return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
    },
  };
  return [tool];
}
