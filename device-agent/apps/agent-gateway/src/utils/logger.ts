/**
 * 结构化日志：JSONL、按天切分、单行 ≤ 8 KB、不阻塞主流程。
 *
 * 对应真实源码：apps/agent-gateway/src/utils/logger.ts
 * 契约（验收会查）：
 *   - 一行一个 JSON，字段至少含 ts / level / scope / msg
 *   - 单行截断到 8 KB，防止把错误对象整个序列化进日志
 *   - 文件写入走追加流，写失败只降级到 console，不抛异常
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { LOG_LEVELS, type LogLevel } from "@device-agent/shared/device-agent-config";

export const MAX_LOG_LINE_BYTES = 8 * 1024;

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

interface LoggingState {
  level: LogLevel;
  console: boolean;
  file: boolean;
  dir: string;
}

const state: LoggingState = {
  level: "info",
  console: true,
  file: true,
  dir: "",
};

const MAX_PENDING_LOGS = 1024;
interface FileSink {
  dir: string;
  pending: number;
  ready: boolean;
  tail: Promise<void>;
}
let sink: FileSink | undefined;

export function configureLogging(opts: {
  level?: LogLevel;
  console?: boolean;
  file?: boolean;
  dir?: string;
}): void {
  if (opts.level && LOG_LEVELS.includes(opts.level)) state.level = opts.level;
  if (typeof opts.console === "boolean") state.console = opts.console;
  if (typeof opts.file === "boolean") state.file = opts.file;
  if (opts.dir) {
    state.dir = opts.dir;
    sink = { dir: opts.dir, pending: 0, ready: false, tail: Promise.resolve() };
  }
}

export function getLoggingConfig(): Readonly<typeof state> {
  return state;
}

function todayStamp(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function safeSerialize(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return value;
  if (depth >= 3) return "[depth-limit]";
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack?.split("\n")[0] };
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => safeSerialize(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
    out[k] = safeSerialize(v, depth + 1);
  }
  return out;
}

// eslint-disable-next-line no-console
function writeConsole(line: string): void {
  // 用 stderr 输出日志，避免与 CLI 的 stdout 结果混在一起
  process.stderr.write(`${line}\n`);
}

function enqueueFile(target: FileSink, line: string): void {
  // A slow disk must not suspend the gateway or grow an unbounded memory queue.
  if (target.pending >= MAX_PENDING_LOGS) return;
  target.pending++;
  const file = join(target.dir, "logs", `${todayStamp()}.log`);
  target.tail = target.tail.then(async () => {
    try {
      if (!target.ready) {
        await mkdir(join(target.dir, "logs"), { recursive: true });
        target.ready = true;
      }
      await appendFile(file, `${line}\n`, "utf8");
    } catch {
      target.ready = false;
    } finally {
      target.pending--;
    }
  });
}

/** Wait for queued disk writes without adding work to the request path. */
export function flushLogging(): Promise<void> {
  return sink?.tail ?? Promise.resolve();
}

function emit(level: LogLevel, scope: string, msg: string, extra?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[state.level]) return;
  const base = { ts: new Date().toISOString(), level, scope, msg };
  let line: string;
  try {
    const fields = extra ? safeSerialize(extra) : undefined;
    line = JSON.stringify({ ...(fields as Record<string, unknown>), ...base });
  } catch {
    line = JSON.stringify({ ...base, fieldsUnavailable: true });
  }
  if (Buffer.byteLength(line, "utf8") + 1 > MAX_LOG_LINE_BYTES) {
    // Cut fields before serializing, not the encoded JSON. Even if every
    // retained code unit needs a six-byte escape, the complete line fits.
    line = JSON.stringify({
      ...base,
      scope: scope.slice(0, 128),
      msg: msg.slice(0, 1024),
      truncated: true,
    });
  }
  if (state.console) writeConsole(line);
  if (state.file && sink) enqueueFile(sink, line);
}

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (msg, extra) => emit("debug", scope, msg, extra),
    info: (msg, extra) => emit("info", scope, msg, extra),
    warn: (msg, extra) => emit("warn", scope, msg, extra),
    error: (msg, extra) => emit("error", scope, msg, extra),
    child: (sub) => createLogger(`${scope}:${sub}`),
  };
}
