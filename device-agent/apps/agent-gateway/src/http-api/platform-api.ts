/**
 * 控制台配套的运维/元数据接口（M9）：
 *
 *   GET /api/logs/files      日志文件列表（文件名 / 大小 / 修改时间）
 *   GET /api/logs/tail       尾部 N 行（默认 200，上限 1000）
 *   GET /api/logs/download   下载单个日志文件
 *   GET /api/a2a/agents      A2A 未实现：返回空列表 + implemented=false，不伪造
 *   GET /api/dashboard/quick-actions  控制台快捷动作（命令 + 提示词任务）
 *
 * 日志接口只读 `<home>/logs/YYYY-MM-DD.log`，文件名必须匹配日期格式，
 * 不接受任意路径；尾部读取有大文件回退（只读末尾 4 MB）。
 */
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { validateDeviceSpec } from "@device-agent/shared/device-spec-schema";
import { PROMPT_TASK_KINDS, promptTaskDefinition } from "../agent/prompt-tasks";
import type { ApiDeps } from "./api-context";
import { API_CODES, withErrorHandling } from "./errors";
import { errorResponse, jsonResponse } from "./responses";
import { byMethod, type Route } from "./route-table";

const LOG_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.log$/;
const DEFAULT_TAIL_LINES = 200;
const MAX_TAIL_LINES = 1000;
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

function logsDir(home: string): string {
  return join(home, "logs");
}

interface LogFileSummary {
  name: string;
  size: number;
  modifiedAt: number;
}

function listLogFiles(home: string): LogFileSummary[] {
  const dir = logsDir(home);
  if (!existsSync(dir)) return [];
  const files: LogFileSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!LOG_FILE_PATTERN.test(name)) continue;
    const stat = statSync(join(dir, name));
    files.push({ name, size: stat.size, modifiedAt: stat.mtimeMs });
  }
  return files.sort((left, right) => right.modifiedAt - left.modifiedAt);
}

function readTailText(path: string): string {
  const size = statSync(path).size;
  if (size <= MAX_TAIL_BYTES) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_TAIL_BYTES);
    readSync(fd, buffer, 0, MAX_TAIL_BYTES, size - MAX_TAIL_BYTES);
    const text = buffer.toString("utf8");
    // 第一行可能从字节中间开始，丢掉
    const firstBreak = text.indexOf("\n");
    return firstBreak >= 0 ? text.slice(firstBreak + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function resolveLogFile(home: string, file: string | null): { name: string; path: string } | null {
  const name = file?.trim() ?? "";
  if (!LOG_FILE_PATTERN.test(name)) return null;
  const path = join(logsDir(home), name);
  if (!existsSync(path)) return null;
  return { name, path };
}

export function createPlatformRoutes(deps: ApiDeps): Route[] {
  const log = deps.logger.child("platform");

  return [
    byMethod("/logs/files", {
      GET: withErrorHandling(async () => jsonResponse({ files: listLogFiles(deps.home) }), log),
    }),

    byMethod("/logs/tail", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const resolved = resolveLogFile(deps.home, url.searchParams.get("file"));
        if (!resolved) {
          return errorResponse(
            404,
            API_CODES.LOG_FILE_NOT_FOUND,
            "log file not found or filename is not YYYY-MM-DD.log",
          );
        }
        const requested = Number(url.searchParams.get("lines") ?? DEFAULT_TAIL_LINES);
        const limit = Number.isInteger(requested)
          ? Math.min(Math.max(requested, 1), MAX_TAIL_LINES)
          : DEFAULT_TAIL_LINES;
        const lines = readTailText(resolved.path).split("\n");
        if (lines.at(-1) === "") lines.pop();
        const tail = lines.slice(-limit);
        return jsonResponse({
          file: resolved.name,
          lines: tail,
          returned: tail.length,
          truncated: lines.length > tail.length,
        });
      }, log),
    }),

    byMethod("/logs/download", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const resolved = resolveLogFile(deps.home, url.searchParams.get("file"));
        if (!resolved) {
          return errorResponse(404, API_CODES.LOG_FILE_NOT_FOUND, "log file not found");
        }
        return new Response(readFileSync(resolved.path), {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": `attachment; filename="${resolved.name}"`,
            "cache-control": "no-store",
          },
        });
      }, log),
    }),

    byMethod("/a2a/agents", {
      GET: withErrorHandling(
        async () =>
          jsonResponse({
            implemented: false,
            agents: [],
            note: "A2A is outside the current sprint scope (LU-08 design boundary)",
          }),
        log,
      ),
    }),

    byMethod("/dashboard/quick-actions", {
      GET: withErrorHandling(async (req) => {
        const url = new URL(req.url);
        const productId = url.searchParams.get("productId")?.trim();
        let commands: string[] = [];
        if (productId) {
          const product = deps.service.getProduct(productId);
          if (!product) {
            return errorResponse(
              404,
              API_CODES.PRODUCT_NOT_FOUND,
              `product not found: ${productId}`,
            );
          }
          const spec = validateDeviceSpec(product.deviceSpec);
          commands = spec.data ? Object.keys(spec.data.commands) : [];
        }
        const actions = [
          {
            id: "navigate.monitoring",
            label: "实时监控",
            kind: "navigate",
            to: "/workspace/monitoring",
          },
          ...commands.map((command) => ({
            id: `command.${command}`,
            label: `下发 ${command}`,
            kind: "chat",
            prompt: `对 ${productId ?? "当前产品"} 的设备下发命令 ${command}`,
            command,
          })),
          ...PROMPT_TASK_KINDS.map((kind) => ({
            id: `prompt.${kind}`,
            label: promptTaskDefinition(kind).label,
            kind: "promptTask",
            promptTask: kind,
          })),
        ];
        return jsonResponse({ actions, implemented: true });
      }, log),
    }),
  ];
}
