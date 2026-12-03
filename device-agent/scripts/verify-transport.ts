import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";
import { createMockStreamFn } from "../apps/agent-gateway/src/agent/model-mock";
import { startGateway } from "../apps/agent-gateway/src/gateway";
import { createHealthRegistry } from "../apps/agent-gateway/src/standalone/health";
import { resolveHttpSecurity } from "../apps/agent-gateway/src/standalone/http-security";
import { createHttpServer } from "../apps/agent-gateway/src/standalone/http-server";

const home = mkdtempSync(join(tmpdir(), "da-transport-"));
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

  const generated = Bun.spawnSync([
    "openssl",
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
  });
  try {
    assert.ok(server.url.startsWith("https://127.0.0.1:"));
    const tls = { ca: readFileSync(cert, "utf8") };
    const denied = await fetch(new URL("/api/version", server.url), {
      tls,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).code, "UNAUTHORIZED");
    const allowed = await fetch(new URL("/api/version", server.url), {
      tls,
      signal: AbortSignal.timeout(3000),
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(allowed.status, 200);
    assert.match(allowed.headers.get("x-request-id") ?? "", /^[a-f0-9-]{36}$/);
    assert.notEqual(allowed.headers.get("x-request-id"), denied.headers.get("x-request-id"));
    assert.equal((await allowed.json()).version, "0.5.1");
    process.stdout.write("PASS HTTP TLS modes, trusted HTTPS, auth and request correlation\n");
  } finally {
    await server.close(true);
  }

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
    const sessionId = "forced-shutdown";
    const response = await fetch(new URL("/api/chat", gw.server.url), {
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
    process.stdout.write("PASS timed shutdown stops new traffic and does not run queued turns\n");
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
