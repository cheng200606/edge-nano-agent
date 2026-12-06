/**
 * 合并后的探活脚本：确认两条实现线的端点同时可用。
 *
 *   bun scripts/merge-probe.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startGateway } from "../apps/agent-gateway/src/gateway";
import { createConsoleFetch, ensureConsolePassword } from "./console-session";

const PORT = 3312;
const dir = mkdtempSync(join(tmpdir(), "da-merge-"));
ensureConsolePassword();
let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}\n`);
  if (!ok) failures += 1;
}

let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
try {
  gw = await startGateway({
    port: PORT,
    databasePath: join(dir, "merge.sqlite"),
    disableMqtt: true,
  });
  const base = `http://127.0.0.1:${PORT}`;
  const apiFetch = createConsoleFetch(base);

  // console-auth：未带会话时业务 API 必须 401（指南 07 章验收项）
  const denied = await fetch(`${base}/api/products`);
  check("未鉴权 /api/products → 401", denied.status === 401, `status=${denied.status}`);

  const rows: Array<[string, string, number]> = [
    ["既有", "/livez", 200],
    ["既有", "/health", 200],
    ["既有", "/api/version", 200],
    ["本线", "/api/products", 200],
    ["本线", "/api/timers", 200],
    ["本线", "/api/workflows", 200],
    ["本线", "/api/tool-catalog", 200],
    ["本线", "/api/workflow-capabilities", 200],
    ["本线", "/api/config", 200],
  ];
  for (const [track, path, expect] of rows) {
    const res = await apiFetch(path);
    const body = await res.text();
    check(
      `${track} ${path}`,
      res.status === expect,
      `status=${res.status} body=${body.slice(0, 70)}`,
    );
  }

  // 既有 /api/chat 的 405（只允许 POST）
  const chat = await apiFetch("/api/chat");
  check("既有 GET /api/chat → 405", chat.status === 405, `allow=${chat.headers.get("allow")}`);

  // 本线 405 + Allow（走既有 byMethod）
  const m = await apiFetch("/api/products", { method: "PUT" });
  check(
    "本线 PUT /api/products → 405 + Allow",
    m.status === 405,
    `allow=${m.headers.get("allow")}`,
  );

  // 本线 404 仍由既有 404 兜底
  const nf = await apiFetch("/api/nope");
  check("未知 /api 路径 → 404", nf.status === 404, `status=${nf.status}`);

  // 脱敏：config 里不能出现明文密钥
  const cfg = await (await apiFetch("/api/config")).text();
  check("/api/config 不泄漏密钥", !cfg.includes("mqtt-super-secret") && !cfg.includes("sk-"), "");

  // 工具目录应包含各组的工具
  const catalog = (await (await apiFetch("/api/tool-catalog")).json()) as {
    tools?: Array<{ name: string }>;
  };
  const names = new Set((catalog.tools ?? []).map((t) => t.name));
  check("工具目录含记忆组", names.has("remember_memory"));
  check("工具目录含工作区组", names.has("read_file"));
  check("工具目录含工作流组", names.has("save_workflow"));
  check("工具目录含定时组", names.has("schedule_task"));
  check("工具目录含技能", names.has("use_skill"));
  process.stdout.write(`\ntool-catalog count = ${names.size}\n`);
} catch (err) {
  process.stderr.write(`FATAL ${(err as Error).message}\n`);
  failures += 1;
} finally {
  if (gw) await gw.stop();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

process.stdout.write(
  failures === 0 ? "\nMERGE PROBE OK\n" : `\nMERGE PROBE FAILED (${failures})\n`,
);
process.exit(failures === 0 ? 0 : 1);
