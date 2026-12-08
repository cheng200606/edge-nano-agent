import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";
import { createMockStreamFn } from "../apps/agent-gateway/src/agent/model-mock";
import { startGateway } from "../apps/agent-gateway/src/gateway";
import { ConsoleAuth } from "../apps/agent-gateway/src/standalone/console-auth";
import { createHealthRegistry } from "../apps/agent-gateway/src/standalone/health";
import { resolveHttpSecurity } from "../apps/agent-gateway/src/standalone/http-security";
import { createHttpServer } from "../apps/agent-gateway/src/standalone/http-server";
import { createConsoleFetch, ensureConsolePassword } from "./console-session";

/**
 * 找可用的 openssl。
 *
 * 为什么不只靠 PATH：Windows 上 Git 自带 openssl（`<Git>/usr/bin/openssl.exe`），
 * 但它只在 Git Bash 的 PATH 里，Windows 进程的 PATH 往往没有。
 * 找不到时**跳过 TLS 段**而不是让整条 e2e 变红——TLS 是传输层的附加校验，
 * 主干（cookie / Bearer / 请求 ID / 优雅关闭）仍然照跑。
 */
function resolveOpensslBinary(): string | null {
  const override = process.env.DEVICE_AGENT_OPENSSL;
  if (override) return override;
  const fromPath = Bun.which("openssl");
  if (fromPath) return fromPath;
  const candidates = [
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe",
    "/usr/bin/openssl",
    "/usr/local/bin/openssl",
  ];
  for (const candidate of candidates) {
    try {
      if (Bun.spawnSync([candidate, "version"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0)
        return candidate;
    } catch {
      // 继续试下一个
    }
  }
  return null;
}

const home = mkdtempSync(join(tmpdir(), "da-transport-"));
const CONSOLE_PASSWORD = "console-test-password";
ensureConsolePassword();
try {
  const key = join(home, "key.pem");
  const cert = join(home, "cert.pem");
  const token = crypto.randomUUID();
  const tlsFiles = { DEVICE_AGENT_HTTP_TLS_CERT: cert, DEVICE_AGENT_HTTP_TLS_KEY: key };
  assert.equal(resolveHttpSecurity({}, {}).tls, undefined);
  assert.throws(
    () => resolveHttpSecurity({}, { DEVICE_AGENT_HTTP_TLS: "true" }),
    /HTTP_TLS_FILES_REQUIRED/,
  );
  assert.throws(
    () => resolveHttpSecurity({}, { DEVICE_AGENT_HTTP_TLS_CERT: cert }),
    /HTTP_TLS_FILES_REQUIRED/,
  );
  assert.throws(() => resolveHttpSecurity({}, tlsFiles), /HTTP_TLS_FILES_INVALID/);
  assert.throws(
    () => resolveHttpSecurity({ hostname: "0.0.0.0", apiToken: token }, {}),
    /HTTP_TLS_REQUIRED/,
  );
  assert.throws(() => resolveHttpSecurity({ hostname: "0.0.0.0" }, {}), /API_TOKEN_REQUIRED/);
  assert.throws(() => resolveHttpSecurity({ apiToken: "short" }, {}), /API_TOKEN_INVALID/);
  assert.throws(
    () => resolveHttpSecurity({}, { DEVICE_AGENT_HTTP_TLS: "ignore" }),
    /HTTP_TLS_MODE_INVALID/,
  );

  const opensslBin = resolveOpensslBinary();
  await (async () => {
    if (!opensslBin) {
      process.stdout.write(
        "SKIP TLS transport checks: openssl not found (set DEVICE_AGENT_OPENSSL to a working binary)\n",
      );
      return;
    }
    const generated = Bun.spawnSync([
      opensslBin,
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    assert.equal(generated.exitCode, 0, generated.stderr.toString());
    const security = resolveHttpSecurity({ apiToken: token }, tlsFiles);
    assert.ok(security.tls);
    assert.ok(resolveHttpSecurity({}, { ...tlsFiles, DEVICE_AGENT_HTTP_TLS: "true" }).tls);
    assert.equal(
      resolveHttpSecurity({}, { ...tlsFiles, DEVICE_AGENT_HTTP_TLS: "false" }).tls,
      undefined,
    );
    const server = createHttpServer({
      port: 0,
      home,
      security,
      config: loadDefaultDeviceAgentConfig(),
      health: createHealthRegistry(),
      consoleAuth: new ConsoleAuth({ home, secret: "s".repeat(32), password: CONSOLE_PASSWORD }),
      resources: async () => Response.json({ ok: true }),
    });
    try {
      assert.ok(server.url.startsWith("https://127.0.0.1:"));
      const tls = { ca: readFileSync(cert, "utf8") };
      const request = (path: string, init: RequestInit = {}) =>
        fetch(new URL(path, server.url), { ...init, tls, signal: AbortSignal.timeout(3000) });

      // 探针与版本号免鉴权（否则运维探活与登录页都进不来）
      const publicVersion = await request("/api/version");
      assert.equal(publicVersion.status, 200);
      assert.equal((await publicVersion.json()).version, "0.5.1");

      // 业务 API 未带会话 → 401 + code
      const denied = await request("/api/products");
      assert.equal(denied.status, 401);
      assert.equal((await denied.json()).code, "UNAUTHORIZED");

      // Bearer token 是脚本/第三方客户端的第二条通道
      const bearer = await request("/api/products", {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(bearer.status, 200);
      assert.equal((await bearer.json()).ok, true);

      // 控制台 cookie：登录 → HttpOnly/SameSite → 带 cookie 访问
      const login = await request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: CONSOLE_PASSWORD }),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /da_console_session=[^;]+/);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      const cookie = /da_console_session=[^;]+/.exec(setCookie)?.[0];
      assert.ok(cookie);
      const withCookie = await request("/api/products", { headers: { cookie } });
      assert.equal(withCookie.status, 200);

      assert.match(withCookie.headers.get("x-request-id") ?? "", /^[a-f0-9-]{36}$/);
      assert.notEqual(withCookie.headers.get("x-request-id"), denied.headers.get("x-request-id"));
      process.stdout.write(
        "PASS HTTP TLS modes, console cookie auth, bearer auth and correlation\n",
      );
    } finally {
      await server.close();
    }
  })();

  writeFileSync(join(home, "config.json"), JSON.stringify({ logging: { file: false } }));
  const slow = createMockStreamFn({ chunkDelayMs: 500, chunkSize: 2 });
  const gw = await startGateway({
    home,
    port: 0,
    disableMqtt: true,
    drainTimeoutMs: 100,
    streamFn: slow,
  });
  try {
    const apiFetch = createConsoleFetch(gw.server.url);
    const sessionId = "forced-shutdown";
    const response = await apiFetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        message: "Say hello in a long paragraph.",
      }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const reader = response.body?.getReader();
    assert.ok(reader);
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstFrame = new TextDecoder().decode(first.value);
    assert.match(firstFrame, /event: delta/);
    assert.doesNotMatch(firstFrame, /event: done/);
    const queued = gw.turn.runTurn({ sessionId, message: "Second turn must not start." }).then(
      (value) => value,
      (error: unknown) => error,
    );
    const started = performance.now();
    await gw.stop();
    assert.ok(performance.now() - started < 2000);
    const closed = await queued;
    assert.ok(closed instanceof Error && "code" in closed);
    assert.equal(closed.code, "TURN_SERVICE_CLOSED");
    await reader.cancel().catch(() => {});
    await assert.rejects(
      fetch(new URL("/livez", gw.server.url), { signal: AbortSignal.timeout(1000) }),
    );
    const db = new Database(join(home, "device_agent.sqlite"), { readonly: true });
    try {
      const usage = db
        .query("SELECT status FROM ai_usage_records WHERE session_id = ?")
        .all(sessionId);
      assert.deepEqual(usage, [{ status: "cancelled" }]);
    } finally {
      db.close();
    }
    process.stdout.write(
      "PASS timed shutdown records one cancelled turn and does not run queued turns\n",
    );
  } finally {
    await gw.stop();
  }
} finally {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    process.stderr.write(`CLEANUP_DEFERRED ${String(error)}\n`);
  }
}
