/**
 * SSO 两个端点的验收：`GET /api/auth/login-url` 与 `GET /api/auth/callback`。
 *
 * 三条验收口径（任务书 / 指南 7.5）：
 *   1. 未配置 SSO → 两个端点都是 501 + `SSO_NOT_CONFIGURED`（不许假装成功）
 *   2. 配置后 login-url 返回带 state 的授权 URL；state 随机、一次性、10 分钟过期
 *   3. 回调 state 不对 → 400；state 合法 → 签发 da_console_session 并 302 到 /workspace/monitoring
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadDefaultDeviceAgentConfig } from "@device-agent/shared/device-agent-config";

import { CONSOLE_COOKIE_NAME, ConsoleAuth, isConsolePublicPath } from "./console-auth";
import { createHealthRegistry } from "./health";
import { createHttpServer, type HttpServerHandle } from "./http-server";
import {
  readSsoConfig,
  SSO_CALLBACK_REDIRECT,
  SSO_ERRORS,
  SSO_STATE_TTL_MS,
  SsoService,
  SsoStateStore,
} from "./sso";

const homes: string[] = [];
const servers: HttpServerHandle[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "da-sso-"));
  homes.push(home);
  return home;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close(true);
  }
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

function config(overrides: Record<string, unknown> = {}) {
  return {
    issuer: "https://idp.example.com",
    clientId: "device-agent",
    authorizeUrl: "https://idp.example.com/authorize",
    scope: "openid profile email",
    username: "admin",
    ...overrides,
  };
}

function startServer(sso: SsoService, auth?: ConsoleAuth): HttpServerHandle {
  const home = tempHome();
  const server = createHttpServer({
    port: 0,
    health: createHealthRegistry(),
    home,
    config: loadDefaultDeviceAgentConfig(),
    consoleAuth:
      auth ?? new ConsoleAuth({ home, secret: "s".repeat(32), password: "correct-horse" }),
    sso,
  });
  servers.push(server);
  return server;
}

describe("sso config", () => {
  test("issuer/clientId 缺失 → SSO_NOT_CONFIGURED", () => {
    expect(readSsoConfig({}).issue?.code).toBe(SSO_ERRORS.NOT_CONFIGURED);
    expect(readSsoConfig({ DEVICE_AGENT_SSO_ISSUER: "https://idp.example.com" }).issue?.code).toBe(
      SSO_ERRORS.NOT_CONFIGURED,
    );
  });

  test("issuer 不是绝对 URL → SSO_MISCONFIGURED", () => {
    const result = readSsoConfig({
      DEVICE_AGENT_SSO_ISSUER: "idp.example.com",
      DEVICE_AGENT_SSO_CLIENT_ID: "device-agent",
    });
    expect(result.issue?.code).toBe(SSO_ERRORS.MISCONFIGURED);
    expect(result.issue?.status).toBe(501);
  });

  test("默认授权端点 = issuer + /authorize，可被环境变量覆盖", () => {
    const base = readSsoConfig({
      DEVICE_AGENT_SSO_ISSUER: "https://idp.example.com/",
      DEVICE_AGENT_SSO_CLIENT_ID: "device-agent",
    });
    expect(base.config?.authorizeUrl).toBe("https://idp.example.com/authorize");
    expect(base.config?.issuer).toBe("https://idp.example.com");

    const custom = readSsoConfig({
      DEVICE_AGENT_SSO_ISSUER: "https://idp.example.com",
      DEVICE_AGENT_SSO_CLIENT_ID: "device-agent",
      DEVICE_AGENT_SSO_AUTHORIZE_URL: "https://idp.example.com/oauth2/authorize",
      DEVICE_AGENT_SSO_REDIRECT_URI: "https://gateway.example.com/api/auth/callback",
      DEVICE_AGENT_SSO_USER: "operator",
    });
    expect(custom.config?.authorizeUrl).toBe("https://idp.example.com/oauth2/authorize");
    expect(custom.config?.redirectUri).toBe("https://gateway.example.com/api/auth/callback");
    expect(custom.config?.username).toBe("operator");
  });
});

describe("sso state store", () => {
  test("随机 + 一次性：同一 state 只能用一次", () => {
    const store = new SsoStateStore({ now: () => 1_000 });
    const first = store.issue();
    const second = store.issue();
    expect(first.state).not.toBe(second.state);
    expect(first.expiresAt).toBe(1_000 + SSO_STATE_TTL_MS);
    expect(store.consume(first.state)).toBe("ok");
    expect(store.consume(first.state)).toBe("unknown");
    expect(store.consume("forged-state")).toBe("unknown");
  });

  test("10 分钟后过期：过期返回 expired 且不再可重试", () => {
    const store = new SsoStateStore({ now: () => 1_000 });
    // 过期前 1ms 仍然有效
    const valid = store.issue();
    expect(store.consume(valid.state, 1_000 + SSO_STATE_TTL_MS - 1)).toBe("ok");
    // 正好到 TTL 即过期（闭区间边界按"过期"处理）
    const expired = store.issue();
    expect(store.consume(expired.state, 1_000 + SSO_STATE_TTL_MS)).toBe("expired");
    // 过期项已被删除，重试只能得到 unknown
    expect(store.consume(expired.state, 1_000 + SSO_STATE_TTL_MS + 1)).toBe("unknown");
  });

  test("容量上限：超出后淘汰最旧的一条，不会无限增长", () => {
    const store = new SsoStateStore({ now: () => 1_000, maxEntries: 2 });
    const a = store.issue();
    const b = store.issue();
    const c = store.issue();
    expect(store.size()).toBe(2);
    expect(store.consume(a.state)).toBe("unknown");
    expect(store.consume(b.state)).toBe("ok");
    expect(store.consume(c.state)).toBe("ok");
  });

  test("sweep 清理过期项", () => {
    const store = new SsoStateStore({ now: () => 1_000 });
    store.issue();
    expect(store.sweep(1_000 + SSO_STATE_TTL_MS)).toBe(1);
    expect(store.size()).toBe(0);
  });
});

describe("sso service", () => {
  test("login-url 带 state/client_id/redirect_uri/scope", () => {
    const sso = new SsoService({ config: config(), now: () => 1_000 });
    const login = sso.createLoginUrl("http://127.0.0.1:3000");
    const url = new URL(login.url);
    expect(url.origin).toBe("https://idp.example.com");
    expect(url.pathname).toBe("/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("device-agent");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:3000/api/auth/callback");
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("state")).toBe(login.state);
    expect(login.expiresAt).toBe(1_000 + SSO_STATE_TTL_MS);
  });

  test("回调状态机：合法 state → 签发；重放/缺失/过期/缺 code 分别报错", () => {
    let now = 1_000;
    const sso = new SsoService({ config: config(), now: () => now });
    const login = sso.createLoginUrl("http://127.0.0.1:3000");

    const missing = sso.handleCallback(new URL("http://127.0.0.1:3000/api/auth/callback"));
    expect(missing.ok).toBe(false);
    expect(missing.status).toBe(400);
    expect(missing.code).toBe(SSO_ERRORS.STATE_MISSING);

    const wrong = sso.handleCallback(
      new URL("http://127.0.0.1:3000/api/auth/callback?state=forged&code=abc"),
    );
    expect(wrong.code).toBe(SSO_ERRORS.STATE_INVALID);

    const noCode = sso.handleCallback(
      new URL(`http://127.0.0.1:3000/api/auth/callback?state=${login.state}`),
    );
    expect(noCode.code).toBe(SSO_ERRORS.CODE_MISSING);

    // 上面那次已经消耗了 state：合法 code 也救不回来（一次性）
    const replay = sso.handleCallback(
      new URL(`http://127.0.0.1:3000/api/auth/callback?state=${login.state}&code=abc`),
    );
    expect(replay.code).toBe(SSO_ERRORS.STATE_INVALID);

    const fresh = sso.createLoginUrl("http://127.0.0.1:3000");
    const ok = sso.handleCallback(
      new URL(`http://127.0.0.1:3000/api/auth/callback?state=${fresh.state}&code=abc`),
    );
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe(302);
    expect(ok.user).toBe("admin");
    expect(ok.redirectTo).toBe(SSO_CALLBACK_REDIRECT);

    // 过期 state：换一个未被消耗的，时间推过 TTL
    const later = sso.createLoginUrl("http://127.0.0.1:3000");
    now = 1_000 + SSO_STATE_TTL_MS + 1;
    const expired = sso.handleCallback(
      new URL(`http://127.0.0.1:3000/api/auth/callback?state=${later.state}&code=abc`),
    );
    expect(expired.code).toBe(SSO_ERRORS.STATE_EXPIRED);
  });

  test("IdP 回 error=... 时透出 SSO_IDP_ERROR，不签发会话", () => {
    const sso = new SsoService({ config: config(), now: () => 1_000 });
    const result = sso.handleCallback(
      new URL("http://127.0.0.1:3000/api/auth/callback?error=access_denied"),
    );
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.code).toBe(SSO_ERRORS.IDP_ERROR);
    expect(result.details?.error).toBe("access_denied");
  });

  test("未配置时 handleCallback 也是 501，不是 302", () => {
    const sso = new SsoService({
      configIssue: {
        status: 501,
        code: SSO_ERRORS.NOT_CONFIGURED,
        message: "SSO is not configured.",
      },
    });
    expect(sso.isConfigured()).toBe(false);
    const result = sso.handleCallback(new URL("http://127.0.0.1:3000/api/auth/callback?state=x"));
    expect(result.ok).toBe(false);
    expect(result.status).toBe(501);
    expect(result.code).toBe(SSO_ERRORS.NOT_CONFIGURED);
  });
});

describe("sso http endpoints", () => {
  test("未配置：login-url 与 callback 都是 501 + SSO_NOT_CONFIGURED", async () => {
    const server = startServer(
      new SsoService({
        configIssue: {
          status: 501,
          code: SSO_ERRORS.NOT_CONFIGURED,
          message: "SSO is not configured.",
        },
      }),
    );

    const loginUrl = await fetch(`${server.url}/api/auth/login-url`);
    expect(loginUrl.status).toBe(501);
    expect((await loginUrl.json()).code).toBe(SSO_ERRORS.NOT_CONFIGURED);

    const callback = await fetch(`${server.url}/api/auth/callback?state=x&code=y`);
    expect(callback.status).toBe(501);
    expect((await callback.json()).code).toBe(SSO_ERRORS.NOT_CONFIGURED);
  });

  test("已配置：login-url 返回 URL；错误 state 400；正确 state 302 + 会话 cookie", async () => {
    const server = startServer(new SsoService({ config: config() }));

    const loginUrl = await fetch(`${server.url}/api/auth/login-url`);
    expect(loginUrl.status).toBe(200);
    const login = (await loginUrl.json()) as { mode: string; url: string; state: string };
    expect(login.mode).toBe("sso");
    expect(login.url.startsWith("https://idp.example.com/authorize?")).toBe(true);
    expect(login.url).toContain(`state=${encodeURIComponent(login.state)}`);

    const wrong = await fetch(`${server.url}/api/auth/callback?state=forged&code=abc`, {
      redirect: "manual",
    });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).code).toBe(SSO_ERRORS.STATE_INVALID);

    // 重新取一次 state（上面的错误回调不会消耗任何状态）
    const second = (await (await fetch(`${server.url}/api/auth/login-url`)).json()) as {
      state: string;
    };
    const callback = await fetch(
      `${server.url}/api/auth/callback?state=${encodeURIComponent(second.state)}&code=accepted`,
      { redirect: "manual" },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(SSO_CALLBACK_REDIRECT);
    const setCookie = callback.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${CONSOLE_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");

    // 用回调下发的 cookie 调 /api/auth/state，证明会话真的签发了
    const cookie = setCookie.split(";")[0];
    const stateResponse = await fetch(`${server.url}/api/auth/state`, {
      headers: { cookie },
    });
    const stateBody = (await stateResponse.json()) as { authenticated: boolean; user?: string };
    expect(stateBody.authenticated).toBe(true);
    expect(stateBody.user).toBe("admin");

    // 同一个 state 重放 → 400
    const replay = await fetch(
      `${server.url}/api/auth/callback?state=${encodeURIComponent(second.state)}&code=accepted`,
      { redirect: "manual" },
    );
    expect(replay.status).toBe(400);
    expect((await replay.json()).code).toBe(SSO_ERRORS.STATE_INVALID);
  });

  test("回调在鉴权豁免名单里（否则跳转链路自己就被 401 拦下）", () => {
    expect(isConsolePublicPath("/api/auth/login-url")).toBe(true);
    expect(isConsolePublicPath("/api/auth/callback")).toBe(true);
  });
});
