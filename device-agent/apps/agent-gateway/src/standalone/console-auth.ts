/**
 * 控制台会话：HMAC-SHA256 签名的 cookie `da_console_session`，12 小时 TTL。
 *
 * 契约来源（老师指南）：
 *   - `00-实验单元手册.md` LU-12：cookie 必须 `HttpOnly + SameSite=Lax`，密钥长度 ≥ 32
 *   - `07-通道与API.md` §7.5：`/auth/state`、`/auth/login`、`/auth/login-url`、`/auth/logout`
 *
 * 三个刻意的设计：
 *   1. **无状态**：cookie 自带过期时间与签名，进程重启后仍然有效（只要密钥文件还在），
 *      不引入 session 表；密钥与口令文件落在 `<home>/secrets/`，不进 git。
 *   2. **默认强制**：M6 验收要求「未鉴权访问 `/api/products` 返回 401」，所以鉴权在 HTTP
 *      层统一做，默认没有"本地演示不设防"的开关。
 *   3. **口令只存哈希**：进程内只持有 SHA-256 摘要，比较用 `timingSafeEqual`；
 *      明文只存在于环境变量或 `<home>/secrets/console-password` 文件。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CONSOLE_COOKIE_NAME = "da_console_session";
export const CONSOLE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const CONSOLE_SESSION_TTL_SECONDS = CONSOLE_SESSION_TTL_MS / 1000;
export const CONSOLE_MIN_SECRET_LENGTH = 32;
export const CONSOLE_MIN_PASSWORD_LENGTH = 8;

export const CONSOLE_AUTH_ERRORS = {
  SECRET_TOO_SHORT: "CONSOLE_SECRET_TOO_SHORT",
  PASSWORD_TOO_SHORT: "CONSOLE_PASSWORD_TOO_SHORT",
  SECRET_FILE_UNREADABLE: "CONSOLE_SECRET_FILE_UNREADABLE",
  PASSWORD_FILE_UNREADABLE: "CONSOLE_PASSWORD_FILE_UNREADABLE",
} as const;

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}

export interface ConsoleSession {
  user: string;
  /** 过期时刻（毫秒，UTC） */
  exp: number;
}

export interface ConsoleAuthInfo {
  username: string;
  secretSource: "inline" | "env" | "file" | "generated";
  secretPath: string;
  passwordSource: "inline" | "env" | "file" | "generated";
  passwordPath: string;
}

export interface ConsoleAuthOptions {
  /** 运行态 home：密钥与口令文件都在 `<home>/secrets/` 下 */
  home: string;
  secret?: string;
  password?: string;
  username?: string;
  ttlMs?: number;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

/**
 * 免登录路径（其余 `/api/*` 一律要求有效会话）。
 *
 * 讲解要点：探针、版本号与登录页本身必须免鉴权，否则运维探活和登录页都进不来；
 * 静态资源在鉴权之前返回，所以登录页的 JS/CSS 能加载。
 */
const PUBLIC_EXACT = new Set([
  "/",
  "/index.html",
  "/login",
  "/favicon.ico",
  "/livez",
  "/readyz",
  "/health",
  "/api/version",
  "/api/auth/state",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/login-url",
  // SSO 回调由 IdP 直接 302 过来，浏览器此时还没有会话 cookie，
  // 漏了这条豁免就变成"跳转链路自己把自己拦在 401"。
  "/api/auth/callback",
]);

export function isConsolePublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  return pathname.startsWith("/assets/");
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readSecretFile(path: string, code: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return fail(code, `cannot read ${path}`);
  }
}

export class ConsoleAuth {
  readonly username: string;
  private readonly secret: string;
  private readonly passwordHash: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly info: ConsoleAuthInfo;

  constructor(options: ConsoleAuthOptions) {
    const env = options.env ?? process.env;
    const ttlMs = options.ttlMs ?? CONSOLE_SESSION_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      fail(CONSOLE_AUTH_ERRORS.SECRET_TOO_SHORT, "console session ttl must be positive");
    }
    this.ttlMs = ttlMs;
    this.now = options.now ?? (() => Date.now());
    this.username = options.username ?? env.DEVICE_AGENT_CONSOLE_USER?.trim() ?? "admin";
    if (this.username.trim().length === 0) this.username = "admin";

    const secretDir = join(options.home, "secrets");
    const secretPath = join(secretDir, "console-session-secret");
    const passwordPath = join(secretDir, "console-password");

    let secretSource: ConsoleAuthInfo["secretSource"] = "inline";
    let secret = options.secret;
    if (!secret) {
      const fromEnv = env.DEVICE_AGENT_CONSOLE_SECRET;
      if (fromEnv !== undefined && fromEnv.trim().length > 0) {
        secret = fromEnv.trim();
        secretSource = "env";
      } else if (existsSync(secretPath)) {
        secret = readSecretFile(secretPath, CONSOLE_AUTH_ERRORS.SECRET_FILE_UNREADABLE);
        secretSource = "file";
      } else {
        secret = randomBytes(32).toString("hex");
        mkdirSync(secretDir, { recursive: true });
        writeFileSync(secretPath, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
        secretSource = "generated";
      }
    }
    if (secret.length < CONSOLE_MIN_SECRET_LENGTH) {
      fail(
        CONSOLE_AUTH_ERRORS.SECRET_TOO_SHORT,
        `console session secret must be at least ${CONSOLE_MIN_SECRET_LENGTH} characters`,
      );
    }

    let passwordSource: ConsoleAuthInfo["passwordSource"] = "inline";
    let password = options.password;
    if (!password) {
      const fromEnv = env.DEVICE_AGENT_CONSOLE_PASSWORD;
      if (fromEnv !== undefined && fromEnv.length > 0) {
        password = fromEnv;
        passwordSource = "env";
      } else if (existsSync(passwordPath)) {
        password = readSecretFile(passwordPath, CONSOLE_AUTH_ERRORS.PASSWORD_FILE_UNREADABLE);
        passwordSource = "file";
      } else {
        password = randomBytes(12).toString("hex");
        mkdirSync(secretDir, { recursive: true });
        writeFileSync(passwordPath, `${password}\n`, { encoding: "utf8", mode: 0o600 });
        passwordSource = "generated";
      }
    }
    if (password.length < CONSOLE_MIN_PASSWORD_LENGTH) {
      fail(
        CONSOLE_AUTH_ERRORS.PASSWORD_TOO_SHORT,
        `console password must be at least ${CONSOLE_MIN_PASSWORD_LENGTH} characters`,
      );
    }

    this.secret = secret;
    this.passwordHash = sha256(password);
    this.info = {
      username: this.username,
      secretSource,
      secretPath,
      passwordSource,
      passwordPath,
    };
  }

  /** 供启动日志使用：只暴露来源与路径，绝不返回口令或密钥。 */
  describe(): Readonly<ConsoleAuthInfo> {
    return this.info;
  }

  verifyCredentials(user: string, password: string): boolean {
    if (!safeEqual(user, this.username)) return false;
    return timingSafeEqual(sha256(password), this.passwordHash);
  }

  /** 签发会话：`v1.<exp>.<user-b64url>.<hmac>`。 */
  issue(
    user: string = this.username,
    now: number = this.now(),
  ): { value: string; expiresAt: number } {
    const exp = now + this.ttlMs;
    const payload = `v1.${exp}.${Buffer.from(user, "utf8").toString("base64url")}`;
    return { value: `${payload}.${this.sign(payload)}`, expiresAt: exp };
  }

  verify(value: string, now: number = this.now()): ConsoleSession | undefined {
    const parts = value.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return undefined;
    const [version, expRaw, userRaw, signature] = parts as [string, string, string, string];
    const exp = Number(expRaw);
    if (!Number.isSafeInteger(exp) || exp <= now) return undefined;
    const payload = `${version}.${expRaw}.${userRaw}`;
    if (!safeEqual(signature, this.sign(payload))) return undefined;
    let user: string;
    try {
      user = Buffer.from(userRaw, "base64url").toString("utf8");
    } catch {
      return undefined;
    }
    if (user.length === 0) return undefined;
    return { user, exp };
  }

  /**
   * 从请求里取会话。除了 cookie，也接受配置好的 Bearer token
   * （给脚本/第三方客户端用；cookie 只给浏览器）。
   */
  authenticate(req: Request, apiToken?: string): ConsoleSession | undefined {
    const cookie = readCookie(req.headers.get("cookie"), CONSOLE_COOKIE_NAME);
    if (cookie) {
      const session = this.verify(cookie);
      if (session) return session;
    }
    if (apiToken) {
      const header = req.headers.get("authorization");
      if (header === `Bearer ${apiToken}`)
        return { user: "api-token", exp: this.now() + this.ttlMs };
    }
    return undefined;
  }

  cookieHeader(value: string, secure: boolean): string {
    return [
      `${CONSOLE_COOKIE_NAME}=${value}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${Math.floor(this.ttlMs / 1000)}`,
      secure ? "Secure" : "",
    ]
      .filter((part) => part.length > 0)
      .join("; ");
  }

  clearCookieHeader(secure: boolean): string {
    return [
      `${CONSOLE_COOKIE_NAME}=`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=0",
      secure ? "Secure" : "",
    ]
      .filter((part) => part.length > 0)
      .join("; ");
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload, "utf8").digest("base64url");
  }
}

/** 极简 Cookie 头解析：只取需要的键，不引第三方库。 */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    return part.slice(index + 1).trim();
  }
  return undefined;
}

export function createConsoleAuth(options: ConsoleAuthOptions): ConsoleAuth {
  return new ConsoleAuth(options);
}
