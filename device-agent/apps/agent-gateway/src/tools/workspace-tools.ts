/**
 * 工作区组工具：read_file / write_file / list_directory / execute_command。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/workspace-tools.ts
 *
 * 安全边界（指南 6.2「路径白名单 + 审批」）：
 *   1. 所有路径先 resolve 到 workspaceRoot 下，再用 relative 判定是否越界；
 *   2. 对已存在的路径 realpath 一次，防止符号链接把读写引到工作区外；
 *   3. write_file / execute_command 走 capability-policy 的审批闸门，
 *      没有预授权且没有审批通道时**默认拒绝**；
 *   4. execute_command 不经过 shell：argv 数组直接交给 spawn，避免 ; | && 注入。
 */
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";

import { assertToolApproved } from "../agent/capability-policy";
import {
  type AgentToolsDeps,
  assertNotAborted,
  defineTool,
  jsonResult,
  readBoundedInt,
} from "./tool-provider";

const MAX_READ_BYTES = 256 * 1024;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_COMMAND_OUTPUT = 16 * 1024;
const MAX_COMMAND_TIMEOUT_MS = 120_000;

function assertInside(realRoot: string, candidate: string, requested: string): void {
  const rel = relative(realRoot, candidate);
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Path "${requested}" is outside the workspace.`);
  }
}

function toWorkspacePath(realRoot: string, target: string): string {
  const rel = relative(realRoot, target);
  return rel === "" ? "." : rel.split("\\").join("/");
}

/** workspaceRoot 不存在时先建出来；返回真实路径，后续比较都用它。 */
async function ensureWorkspaceRoot(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  return realpath(root);
}

/** 词法层白名单：先挡住 `../`、绝对路径这类最直接的越界。 */
function resolveTarget(realRoot: string, requested: string): string {
  const text = requested.trim();
  if (text.length === 0) throw new Error("path must not be empty.");
  const target = resolve(realRoot, text);
  assertInside(realRoot, target, requested);
  return target;
}

/** 符号链接层白名单：找到最近的已存在祖先并 realpath，确认仍在工作区内。 */
async function assertNoSymlinkEscape(
  realRoot: string,
  target: string,
  requested: string,
): Promise<void> {
  let probe = target;
  for (let i = 0; i < 32; i += 1) {
    try {
      // 用 lstat：坏掉的符号链接也要被识别出来，不能当成"路径不存在"绕过检查
      await lstat(probe);
      break;
    } catch {
      // 路径不存在就继续找父目录；到根还找不到就交给后续 fs 调用报错
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realProbe: string;
  try {
    realProbe = await realpath(probe);
  } catch {
    throw new Error(`Path "${requested}" could not be resolved (broken symbolic link?).`);
  }
  assertInside(realRoot, realProbe, requested);
}

async function approve(
  deps: AgentToolsDeps,
  toolName: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<void> {
  await assertToolApproved(toolName, input, {
    sessionId: deps.sessionId,
    preauthorizedTools: deps.preauthorizedTools,
    requestApproval: deps.requestApproval,
    timeoutMs: deps.approvalTimeoutMs,
    signal,
  });
}

function truncateOutput(
  text: string,
  maxChars = MAX_COMMAND_OUTPUT,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}…[truncated]`, truncated: true };
}

function createReadFileTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "read_file",
    label: "Read workspace file",
    description:
      "Read a UTF-8 text file inside the workspace. Read-only. Large files are truncated to maxBytes and flagged; do not use for binary files.",
    parameters: Type.Object(
      {
        path: Type.String({
          minLength: 1,
          maxLength: 1024,
          description: "Path relative to the workspace root.",
        }),
        maxBytes: Type.Optional(
          Type.Number({
            minimum: 1,
            maximum: MAX_READ_BYTES,
            description: "Byte budget. Default: 65536.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const realRoot = await ensureWorkspaceRoot(deps.workspaceRoot);
      const target = resolveTarget(realRoot, params.path);
      await assertNoSymlinkEscape(realRoot, target, params.path);

      const info = await stat(target);
      if (info.isDirectory()) {
        throw new Error(`Path "${params.path}" is a directory; use list_directory.`);
      }
      if (!info.isFile()) throw new Error(`Path "${params.path}" is not a regular file.`);

      const maxBytes = readBoundedInt(
        params.maxBytes,
        DEFAULT_READ_BYTES,
        1,
        MAX_READ_BYTES,
        "maxBytes",
      );
      const bytesToRead = Math.min(info.size, maxBytes);
      const buffer = Buffer.alloc(bytesToRead);
      if (bytesToRead > 0) {
        const handle = await open(target, "r");
        try {
          await handle.read(buffer, 0, bytesToRead, 0);
        } finally {
          await handle.close();
        }
      }

      return jsonResult({
        path: toWorkspacePath(realRoot, target),
        bytes: info.size,
        returnedBytes: bytesToRead,
        truncated: info.size > maxBytes,
        content: buffer.toString("utf8"),
      });
    },
  });
}

function createWriteFileTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "write_file",
    label: "Write workspace file",
    description:
      "Create or overwrite a UTF-8 text file inside the workspace, creating parent directories. Requires user approval; nothing is written when approval is missing or denied.",
    parameters: Type.Object(
      {
        path: Type.String({
          minLength: 1,
          maxLength: 1024,
          description: "Path relative to the workspace root.",
        }),
        content: Type.String({ description: "UTF-8 text to write." }),
        append: Type.Optional(
          Type.Boolean({ description: "Append instead of overwrite. Default: false." }),
        ),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params, signal) => {
      assertNotAborted(signal);
      await approve(deps, "write_file", params, signal);
      assertNotAborted(signal);

      const bytes = Buffer.byteLength(params.content, "utf8");
      if (bytes > MAX_WRITE_BYTES) {
        throw new Error(
          `content is ${bytes} bytes; the workspace limit is ${MAX_WRITE_BYTES} bytes.`,
        );
      }

      const realRoot = await ensureWorkspaceRoot(deps.workspaceRoot);
      const target = resolveTarget(realRoot, params.path);
      await assertNoSymlinkEscape(realRoot, target, params.path);

      const existing = await stat(target).catch(() => undefined);
      if (existing?.isDirectory()) {
        throw new Error(`Path "${params.path}" is a directory, not a file.`);
      }
      const created = existing === undefined;

      await mkdir(dirname(target), { recursive: true });
      const append = params.append === true;
      if (append) {
        await appendFile(target, params.content, "utf8");
      } else {
        await writeFile(target, params.content, "utf8");
      }

      return jsonResult({
        path: toWorkspacePath(realRoot, target),
        bytesWritten: bytes,
        created,
        appended: append,
      });
    },
  });
}

function createListDirectoryTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "list_directory",
    label: "List workspace directory",
    description:
      "List files and directories under one workspace path. Read-only. Results are capped at 200 entries; symlinks are reported but not followed.",
    parameters: Type.Object(
      {
        path: Type.Optional(
          Type.String({
            maxLength: 1024,
            description: "Directory relative to the workspace root. Default: workspace root.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const realRoot = await ensureWorkspaceRoot(deps.workspaceRoot);
      const target = resolveTarget(realRoot, params.path ?? ".");
      await assertNoSymlinkEscape(realRoot, target, params.path ?? ".");

      const info = await stat(target);
      if (!info.isDirectory()) throw new Error(`Path "${params.path ?? "."}" is not a directory.`);

      const dirents = await readdir(target, { withFileTypes: true });
      const entries = await Promise.all(
        dirents.slice(0, MAX_LIST_ENTRIES).map(async (dirent) => {
          let size: number | null = null;
          if (dirent.isFile()) {
            try {
              size = (await stat(resolve(target, dirent.name))).size;
            } catch {
              size = null;
            }
          }
          return {
            name: dirent.name,
            type: dirent.isDirectory()
              ? "directory"
              : dirent.isFile()
                ? "file"
                : dirent.isSymbolicLink()
                  ? "symlink"
                  : "other",
            size,
          };
        }),
      );
      entries.sort((a, b) => {
        const rank = (type: string): number => (type === "directory" ? 0 : type === "file" ? 1 : 2);
        if (rank(a.type) !== rank(b.type)) return rank(a.type) - rank(b.type);
        return a.name.localeCompare(b.name);
      });

      return jsonResult({
        path: toWorkspacePath(realRoot, target),
        count: entries.length,
        truncated: dirents.length > MAX_LIST_ENTRIES,
        entries,
      });
    },
  });
}

function createExecuteCommandTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "execute_command",
    label: "Execute workspace command",
    description:
      "Run one executable with an argument array inside the workspace. No shell is used, so pipes and redirects are not interpreted. Requires user approval; prefer a dedicated tool when one exists.",
    parameters: Type.Object(
      {
        command: Type.String({
          minLength: 1,
          maxLength: 260,
          description: "Executable name or path, e.g. git or node.",
        }),
        args: Type.Optional(
          Type.Array(Type.String({ maxLength: 2_000 }), {
            maxItems: 50,
            description: "Arguments passed verbatim as argv.",
          }),
        ),
        cwd: Type.Optional(
          Type.String({
            maxLength: 1024,
            description: "Working directory under the workspace. Default: root.",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Number({
            minimum: 1_000,
            maximum: MAX_COMMAND_TIMEOUT_MS,
            description: "Kill the process after this many ms. Default: 30000.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    execute: async (params, signal) => {
      assertNotAborted(signal);
      await approve(deps, "execute_command", params, signal);
      assertNotAborted(signal);

      const command = params.command.trim();
      if (command.length === 0) throw new Error("command must not be empty.");
      const args = Array.isArray(params.args) ? params.args : [];
      if (args.some((arg) => typeof arg !== "string")) throw new Error("args must be strings.");

      const realRoot = await ensureWorkspaceRoot(deps.workspaceRoot);
      const cwd = resolveTarget(realRoot, params.cwd ?? ".");
      await assertNoSymlinkEscape(realRoot, cwd, params.cwd ?? ".");
      const cwdInfo = await stat(cwd);
      if (!cwdInfo.isDirectory()) throw new Error(`cwd "${params.cwd ?? "."}" is not a directory.`);

      const timeoutMs = readBoundedInt(
        params.timeoutMs,
        30_000,
        1_000,
        MAX_COMMAND_TIMEOUT_MS,
        "timeoutMs",
      );
      const startedAt = Date.now();
      let timedOut = false;

      const proc = Bun.spawn([command, ...args], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, timeoutMs);
      const onAbort = (): void => {
        proc.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      let stdout = "";
      let stderr = "";
      let exitCode = -1;
      try {
        [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }

      if (signal?.aborted) throw new Error("Operation aborted");

      const out = truncateOutput(stdout);
      const err = truncateOutput(stderr);
      return jsonResult({
        command,
        args,
        cwd: toWorkspacePath(realRoot, cwd),
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: out.text,
        stderr: err.text,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
      });
    },
  });
}

export function createWorkspaceTools(deps: AgentToolsDeps): AgentTool[] {
  return [
    createReadFileTool(deps),
    createWriteFileTool(deps),
    createListDirectoryTool(deps),
    createExecuteCommandTool(deps),
  ];
}
