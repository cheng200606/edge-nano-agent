/**
 * 登录限流的 HTTP 集成测试：起真实 `createHttpServer`（端口 0），
 * 验证 429 + `LOGIN_RATE_LIMITED` + `Retry-After`、窗口恢复、成功登录清零、
 * 以及豁免路径 `/livez` 不受影响。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { CONSOLE_COOKIE_NAME, ConsoleAuth } from "./console-auth";
import { createHealthRegistry } from "./health";
import { createHttpServer, type HttpServerHandle } from "./http-server";
import { LoginRateLimiter } from "./login-rate-limit";

const PASSWORD = "correct-horse";
const USERS = "admin";

const homes: string[] = [];
const servers: HttpServerHandle[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "da-login-limit-"));
  homes.push(home);
  return home;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function startServer(limiter: LoginRateLimiter): HttpServerHandle {
  const home = tempHome();
  const server = createHttpServer({
    port: 0,
    health: createHealthRegistry(),
    home,
    config: loadDefaultDeviceAgentConfig(),
    consoleAuth: new ConsoleAuth({ home, secret: "s".repeat(32), password: PASSWORD }),
    loginRateLimiter: limiter,
  });
  servers.push(server);
  return server;
}

function login(server: HttpServerHandle, body: unknown): Promise<Response> {
  return fetch(`${server.url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("login rate limit over HTTP", () => {
  test("2 次错误后第 3 次即使口令正确也 429，带正整数 Retry-After", async () => {
    const limiter = new LoginRateLimiter({ maxAttempts: 2, now: () => 1_000_000 });
    const server = startServer(limiter);

    for (let i = 0; i < 2; i += 1) {
      const res = await login(server, { username: USERS, password: "wrong-password" });
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("INVALID_CREDENTIALS");
    }

    const limited = await login(server, { username: USERS, password: PASSWORD });
    expect(limited.status).toBe(429);
    expect((await limited.json()).code).toBe("LOGIN_RATE_LIMITED");

    const retryAfter = limited.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    const seconds = Number(retryAfter);
    expect(Number.isInteger(seconds)).toBe(true);
    expect(seconds).toBeGreaterThan(0);
  });

  test("窗口过后正确口令放行并签发 da_console_session", async () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({ maxAttempts: 1, now: () => now });
    const server = startServer(limiter);

    const wrong = await login(server, { username: USERS, password: "wrong-password" });
    expect(wrong.status).toBe(401);

    const blocked = await login(server, { username: USERS, password: PASSWORD });
    expect(blocked.status).toBe(429);

    now += 60_000 + 1;

    const recovered = await login(server, { username: USERS, password: PASSWORD });
    expect(recovered.status).toBe(200);
    const setCookie = recovered.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${CONSOLE_COOKIE_NAME}=`);
  });

  test("成功登录清零：未达阈值时正确登录后，再错口令仍是 401 而非 429", async () => {
    const limiter = new LoginRateLimiter({ maxAttempts: 2, now: () => 1_000_000 });
    const server = startServer(limiter);

    const firstWrong = await login(server, { username: USERS, password: "wrong-password" });
    expect(firstWrong.status).toBe(401);

    const success = await login(server, { username: USERS, password: PASSWORD });
    expect(success.status).toBe(200);

    const secondWrong = await login(server, { username: USERS, password: "wrong-password" });
    expect(secondWrong.status).toBe(401);
    expect((await secondWrong.json()).code).toBe("INVALID_CREDENTIALS");
  });

  test("限流期间 /livez 仍 200（豁免路径不受影响）", async () => {
    const limiter = new LoginRateLimiter({ maxAttempts: 1, now: () => 1_000_000 });
    const server = startServer(limiter);

    await login(server, { username: USERS, password: "wrong-password" });
    const blocked = await login(server, { username: USERS, password: PASSWORD });
    expect(blocked.status).toBe(429);

    const livez = await fetch(`${server.url}/livez`);
    expect(livez.status).toBe(200);
    expect((await livez.json()).status).toBe("ok");
  });

  test("现有 200 / 400 / 401 语义不变，且 400 不计数", async () => {
    // maxAttempts=1：只要 400 被计入，后面的 401 就会变成 429
    const limiter = new LoginRateLimiter({ maxAttempts: 1, now: () => 1_000_000 });
    const server = startServer(limiter);

    const invalidJson = await login(server, "not-json");
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json()).code).toBe("LOGIN_BODY_INVALID");

    const missingPassword = await login(server, { username: USERS });
    expect(missingPassword.status).toBe(400);
    expect((await missingPassword.json()).code).toBe("LOGIN_FIELDS_REQUIRED");

    const wrongPassword = await login(server, { username: USERS, password: "wrong-password" });
    expect(wrongPassword.status).toBe(401);
    expect((await wrongPassword.json()).code).toBe("INVALID_CREDENTIALS");

    // 上面两次 400 未计数，所以此时才 1 次失败 → 第三次错误口令已经触发 429
    const nowLimited = await login(server, { username: USERS, password: "wrong-password" });
    expect(nowLimited.status).toBe(429);
  });

  test("正确口令直接登录 200 + 会话 cookie", async () => {
    const limiter = new LoginRateLimiter({ now: () => 1_000_000 });
    const server = startServer(limiter);

    const res = await login(server, { username: USERS, password: PASSWORD });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authenticated: boolean; user: string };
    expect(body.authenticated).toBe(true);
    expect(body.user).toBe(USERS);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${CONSOLE_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
  });
});
