import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSOLE_COOKIE_NAME,
  CONSOLE_SESSION_TTL_SECONDS,
  ConsoleAuth,
  isConsolePublicPath,
  readCookie,
} from "./console-auth";

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "console-auth-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function auth(overrides: Partial<ConstructorParameters<typeof ConsoleAuth>[0]> = {}): ConsoleAuth {
  return new ConsoleAuth({
    home,
    secret: "s".repeat(32),
    password: "correct-horse",
    ...overrides,
  });
}

describe("console-auth", () => {
  test("签发与校验：cookie 名/属性/12h TTL 符合指南", () => {
    const a = auth();
    const issued = a.issue("admin", 1_700_000_000_000);
    expect(issued.expiresAt).toBe(1_700_000_000_000 + 12 * 60 * 60 * 1000);
    expect(a.verify(issued.value, 1_700_000_000_000)?.user).toBe("admin");

    const cookie = a.cookieHeader(issued.value, false);
    expect(cookie).toContain(`${CONSOLE_COOKIE_NAME}=`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(`Max-Age=${CONSOLE_SESSION_TTL_SECONDS}`);
    expect(cookie).not.toContain("Secure");
    expect(a.cookieHeader(issued.value, true)).toContain("Secure");
  });

  test("篡改签名或过期都拒绝", () => {
    const a = auth();
    const now = 1_700_000_000_000;
    const { value } = a.issue("admin", now);
    const parts = value.split(".");
    const tampered = [...parts.slice(0, 3), "not-a-signature"].join(".");
    expect(a.verify(tampered, now)).toBeUndefined();
    expect(a.verify(value, now + 12 * 60 * 60 * 1000 + 1)).toBeUndefined();
  });

  test("口令比较：用户名/口令都对才通过", () => {
    const a = auth();
    expect(a.verifyCredentials("admin", "correct-horse")).toBe(true);
    expect(a.verifyCredentials("admin", "wrong")).toBe(false);
    expect(a.verifyCredentials("root", "correct-horse")).toBe(false);
  });

  test("env 密钥/口令太短直接拒绝启动", () => {
    expect(() => new ConsoleAuth({ home, secret: "short", password: "correct-horse" })).toThrow(
      "CONSOLE_SECRET_TOO_SHORT",
    );
    expect(() => new ConsoleAuth({ home, secret: "s".repeat(32), password: "short" })).toThrow(
      "CONSOLE_PASSWORD_TOO_SHORT",
    );
  });

  test("密钥与口令落盘、二次启动复用同一份", () => {
    const first = new ConsoleAuth({ home });
    expect(first.describe().secretSource).toBe("generated");
    expect(first.describe().passwordSource).toBe("generated");
    const secretPath = join(home, "secrets", "console-session-secret");
    const passwordPath = join(home, "secrets", "console-password");
    expect(existsSync(secretPath)).toBe(true);
    expect(existsSync(passwordPath)).toBe(true);
    const password = readFileSync(passwordPath, "utf8").trim();

    const second = new ConsoleAuth({ home });
    expect(second.describe().secretSource).toBe("file");
    expect(second.verifyCredentials("admin", password)).toBe(true);
    const issued = first.issue("admin");
    expect(second.verify(issued.value)?.user).toBe("admin");
  });

  test("authenticate：cookie 与 Bearer token 两条路", () => {
    const a = auth();
    const { value } = a.issue();
    const withCookie = new Request("http://127.0.0.1:3000/api/products", {
      headers: { cookie: `other=1; ${CONSOLE_COOKIE_NAME}=${value}` },
    });
    expect(a.authenticate(withCookie)?.user).toBe("admin");

    const withToken = new Request("http://127.0.0.1:3000/api/products", {
      headers: { authorization: `Bearer ${"t".repeat(32)}` },
    });
    expect(a.authenticate(withToken, "t".repeat(32))?.user).toBe("api-token");
    expect(a.authenticate(withToken, "x".repeat(32))).toBeUndefined();
  });

  test("豁免名单：探针/登录/静态放行，业务 API 不放行", () => {
    for (const path of [
      "/",
      "/login",
      "/assets/app.js",
      "/livez",
      "/api/auth/login",
      "/api/version",
    ]) {
      expect(isConsolePublicPath(path)).toBe(true);
    }
    for (const path of ["/api/products", "/api/chat", "/api/tool-catalog"]) {
      expect(isConsolePublicPath(path)).toBe(false);
    }
  });

  test("readCookie 只取指定键", () => {
    expect(readCookie("a=1; da_console_session=abc; b=2", CONSOLE_COOKIE_NAME)).toBe("abc");
    expect(readCookie(null, CONSOLE_COOKIE_NAME)).toBeUndefined();
  });
});
