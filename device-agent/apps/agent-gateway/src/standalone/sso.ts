/**
 * 跳转式单点登录（SSO）：`GET /api/auth/login-url` 与 `GET /api/auth/callback`。
 *
 * 契约来源（老师指南 07 章 7.5 + 10 章 10.2）：
 *   - `/auth/login-url`：跳转式登录，返回带 `state` 的授权 URL
 *   - `/auth/callback`：SSO 回调，校验 `state` 后签发 `da_console_session`，302 回监控页
 *
 * 三个刻意的设计：
 *   1. **未配置不假装成功**：`DEVICE_AGENT_SSO_ISSUER` / `DEVICE_AGENT_SSO_CLIENT_ID`
 *      缺失时两个端点都返回 501 + `SSO_NOT_CONFIGURED`；配了但 URL 非法返回
 *      `SSO_MISCONFIGURED`。绝不用 200 + 空 URL 糊弄前端（那会让跳转链路白跳一次）。
 *   2. **state 一次性 + 10 分钟过期**：单机场景用内存 `Map` 就够（多副本要换 Redis/表）。
 *      校验成功即删除，重放同一 state 直接 400。
 *   3. **口令登录不受影响**：SSO 打开时 `POST /api/auth/login` 仍然可用，
 *      否则口令被 SSO 接管后就无法应急登录（运维后门不能因为接了 IdP 就消失）。
 *
 * 安全边界（如实记录）：本实现校验 state + 要求授权码非空后签发会话；
 * 与真实 IdP 交换 `code`（token endpoint + JWT 验签）不在课程范围内，
 * 因为课程环境没有可用的 IdP。接真实 IdP 时在 `handleCallback` 里补一步 code exchange。
 */
import { randomBytes } from "node:crypto";

/** state 有效期：10 分钟（指南要求"随机、一次性、10 分钟过期"）。 */
export const SSO_STATE_TTL_MS = 10 * 60 * 1000;

/** 待校验 state 的内存上限：超出后先清过期项，再淘汰最旧的一条（防内存被打爆）。 */
export const SSO_MAX_PENDING_STATES = 512;

/** SSO 成功后的落地页（指南 10.2 的监控页）。 */
export const SSO_CALLBACK_REDIRECT = "/workspace/monitoring";

export const SSO_ERRORS = {
  /** 未配置 issuer / clientId：501 */
  NOT_CONFIGURED: "SSO_NOT_CONFIGURED",
  /** 配了但值非法（issuer 不是绝对 URL 等）：501 */
  MISCONFIGURED: "SSO_MISCONFIGURED",
  /** 回调缺 state：400 */
  STATE_MISSING: "SSO_STATE_MISSING",
  /** state 不存在 / 已被用过（重放）：400 */
  STATE_INVALID: "SSO_STATE_INVALID",
  /** state 存在但超过 10 分钟：400 */
  STATE_EXPIRED: "SSO_STATE_EXPIRED",
  /** 回调缺 code：400 */
  CODE_MISSING: "SSO_CODE_MISSING",
  /** IdP 在回调里回了 error=...：400 */
  IDP_ERROR: "SSO_IDP_ERROR",
} as const;

export type SsoErrorCode = (typeof SSO_ERRORS)[keyof typeof SSO_ERRORS];

export type SsoEnv = Record<string, string | undefined>;

export interface SsoConfig {
  /** OIDC issuer（绝对 URL，末尾斜杠会被规范化掉） */
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** 授权端点；默认 `${issuer}/authorize`，可用 DEVICE_AGENT_SSO_AUTHORIZE_URL 覆盖 */
  authorizeUrl: string;
  /** 回调地址；默认按请求 origin 推成 `<origin>/api/auth/callback` */
  redirectUri?: string;
  scope: string;
  /** SSO 登录后会话里的用户名（默认与口令账号一致 = admin） */
  username: string;
}

export interface SsoConfigIssue {
  /** HTTP 状态码：未配置/配错都是 501（能力缺失，不是客户端的错） */
  status: number;
  code: SsoErrorCode;
  message: string;
}

export interface SsoConfigResult {
  config?: SsoConfig;
  issue?: SsoConfigIssue;
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeIssuer(value: string): string {
  return value.replace(/\/+$/, "");
}

function required(env: SsoEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 读取 SSO 配置。
 *
 * 返回值只有一支：`issue` 存在表示不可用（端点据此回 501），否则 `config` 必然存在。
 * 不用 discriminated union——`strict:false` 下布尔判别式不窄化（AGENTS.md 工程坑）。
 */
export function readSsoConfig(
  env: SsoEnv = process.env,
  defaultUsername = "admin",
): SsoConfigResult {
  const issuerRaw = required(env, "DEVICE_AGENT_SSO_ISSUER");
  const clientId = required(env, "DEVICE_AGENT_SSO_CLIENT_ID");
  if (!issuerRaw || !clientId) {
    return {
      issue: {
        status: 501,
        code: SSO_ERRORS.NOT_CONFIGURED,
        message:
          "SSO is not configured: set DEVICE_AGENT_SSO_ISSUER and DEVICE_AGENT_SSO_CLIENT_ID to enable redirect sign-in.",
      },
    };
  }
  if (!isAbsoluteHttpUrl(issuerRaw)) {
    return {
      issue: {
        status: 501,
        code: SSO_ERRORS.MISCONFIGURED,
        message: "DEVICE_AGENT_SSO_ISSUER must be an absolute http(s) URL.",
      },
    };
  }

  const issuer = normalizeIssuer(issuerRaw);
  const authorizeRaw = required(env, "DEVICE_AGENT_SSO_AUTHORIZE_URL") ?? `${issuer}/authorize`;
  if (!isAbsoluteHttpUrl(authorizeRaw)) {
    return {
      issue: {
        status: 501,
        code: SSO_ERRORS.MISCONFIGURED,
        message: "DEVICE_AGENT_SSO_AUTHORIZE_URL must be an absolute http(s) URL.",
      },
    };
  }

  const redirectUri = required(env, "DEVICE_AGENT_SSO_REDIRECT_URI");
  if (redirectUri !== undefined && !isAbsoluteHttpUrl(redirectUri)) {
    return {
      issue: {
        status: 501,
        code: SSO_ERRORS.MISCONFIGURED,
        message: "DEVICE_AGENT_SSO_REDIRECT_URI must be an absolute http(s) URL.",
      },
    };
  }

  const username = required(env, "DEVICE_AGENT_SSO_USER") ?? defaultUsername;
  const scope = required(env, "DEVICE_AGENT_SSO_SCOPE") ?? "openid profile email";

  return {
    config: {
      issuer,
      clientId,
      authorizeUrl: authorizeRaw,
      ...(redirectUri !== undefined ? { redirectUri } : {}),
      scope,
      username,
    },
  };
}

/** 一次已签发的 state（返回给调用方拼进授权 URL）。 */
export interface SsoStateEntry {
  state: string;
  expiresAt: number;
}

export type SsoStateVerdict = "ok" | "expired" | "unknown";

export interface SsoStateStoreOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  /** 测试注入：默认 crypto.randomBytes(32) */
  randomToken?: () => string;
}

/**
 * 一次性 state 存储：内存 Map + 惰性 TTL 清理。
 *
 * 为什么不做定时器：登录是低频操作，每次签发/校验时顺手清理过期项即可；
 * 为几十条 state 启一个 setInterval 反而是多余的常驻资源。
 */
export class SsoStateStore {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly randomToken: () => string;

  constructor(options: SsoStateStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? SSO_STATE_TTL_MS;
    this.maxEntries = options.maxEntries ?? SSO_MAX_PENDING_STATES;
    this.now = options.now ?? (() => Date.now());
    this.randomToken = options.randomToken ?? (() => randomBytes(32).toString("base64url"));
  }

  /** 当前未过期的 state 条数（测试与诊断用）。 */
  size(now: number = this.now()): number {
    this.sweep(now);
    return this.entries.size;
  }

  issue(now: number = this.now()): SsoStateEntry {
    this.sweep(now);
    if (this.entries.size >= this.maxEntries) {
      // Map 迭代顺序 = 插入顺序，删第一个就是淘汰最旧的一条
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    const state = this.randomToken();
    const expiresAt = now + this.ttlMs;
    this.entries.set(state, expiresAt);
    return { state, expiresAt };
  }

  /**
   * 校验并**立即删除** state（一次性）。
   * 返回 `expired` 与 `unknown` 分开，是为了让 400 的 code 能说清"过期"还是"伪造/重放"。
   */
  consume(state: string, now: number = this.now()): SsoStateVerdict {
    if (state.length === 0) return "unknown";
    const expiresAt = this.entries.get(state);
    if (expiresAt === undefined) return "unknown";
    this.entries.delete(state);
    return expiresAt <= now ? "expired" : "ok";
  }

  /** 清理过期 state，返回本次删掉的条数。 */
  sweep(now: number = this.now()): number {
    let removed = 0;
    for (const [state, expiresAt] of this.entries) {
      if (expiresAt <= now) {
        this.entries.delete(state);
        removed += 1;
      }
    }
    return removed;
  }
}

export interface SsoLoginUrl {
  url: string;
  state: string;
  expiresAt: number;
}

/**
 * 回调结果：单结构 + 可选字段（`strict:false` 下判别式不窄化）。
 * `ok === true` 时 `user` / `redirectTo` 必有值；否则 `code` / `message` 必有值。
 */
export interface SsoCallbackResult {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  user?: string;
  redirectTo?: string;
}

export interface SsoServiceOptions {
  env?: SsoEnv;
  /** 测试注入：直接给配置，跳过 env 解析 */
  config?: SsoConfig;
  /** 测试注入：直接给配置错误 */
  configIssue?: SsoConfigIssue;
  /** 口令账号名：SSO 用户默认沿用（`DEVICE_AGENT_SSO_USER` 可覆盖） */
  consoleUsername?: string;
  now?: () => number;
  ttlMs?: number;
  maxPendingStates?: number;
  stateStore?: SsoStateStore;
}

function failure(status: number, code: SsoErrorCode, message: string): SsoCallbackResult {
  return { ok: false, status, code, message };
}

export class SsoService {
  readonly config?: SsoConfig;
  readonly configIssue?: SsoConfigIssue;
  private readonly states: SsoStateStore;
  private readonly now: () => number;

  constructor(options: SsoServiceOptions = {}) {
    const username = options.consoleUsername ?? "admin";
    const resolved =
      options.config !== undefined || options.configIssue !== undefined
        ? { config: options.config, issue: options.configIssue }
        : readSsoConfig(options.env ?? process.env, username);
    this.config = resolved.config;
    this.configIssue = resolved.issue;
    this.now = options.now ?? (() => Date.now());
    this.states =
      options.stateStore ??
      new SsoStateStore({
        ttlMs: options.ttlMs,
        maxEntries: options.maxPendingStates,
        now: this.now,
      });
  }

  isConfigured(): boolean {
    return this.config !== undefined && this.configIssue === undefined;
  }

  /** 未配置时端点据此回 501；已配置返回 undefined。 */
  issue(): SsoConfigIssue | undefined {
    return this.configIssue;
  }

  /** 待校验 state 数量（诊断用）。 */
  pendingStates(): number {
    return this.states.size();
  }

  /**
   * 生成授权 URL。
   * @param origin 当前请求的 origin（`http://127.0.0.1:3000`），用于默认 redirect_uri
   */
  createLoginUrl(origin: string, now: number = this.now()): SsoLoginUrl {
    const config = this.config;
    if (!config) {
      // 调用方必须先查 isConfigured()；这里兜底成显式错误而不是拼一个坏 URL
      throw new Error(`${SSO_ERRORS.NOT_CONFIGURED}: SSO config is missing`);
    }
    const entry = this.states.issue(now);
    const redirectUri = config.redirectUri ?? `${origin}/api/auth/callback`;
    const url = new URL(config.authorizeUrl);
    // 保留授权端点自带的 query（部分 IdP 把 realm 放在 query 里）
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", config.scope);
    url.searchParams.set("state", entry.state);
    return { url: url.toString(), state: entry.state, expiresAt: entry.expiresAt };
  }

  /**
   * 校验回调：IdP error → state → code，全过才签发会话（由 HTTP 层写 cookie）。
   * state 在 code 校验之前就被消耗：带合法 state 但缺 code 的回调也不能留着重放。
   */
  handleCallback(url: URL, now: number = this.now()): SsoCallbackResult {
    const config = this.config;
    if (!config) {
      const issue = this.configIssue;
      return failure(
        issue?.status ?? 501,
        issue?.code ?? SSO_ERRORS.NOT_CONFIGURED,
        issue?.message ?? "SSO is not configured.",
      );
    }

    const params = url.searchParams;
    const idpError = (params.get("error") ?? "").trim();
    if (idpError.length > 0) {
      return {
        ok: false,
        status: 400,
        code: SSO_ERRORS.IDP_ERROR,
        message: `identity provider returned "${idpError}".`,
        details: {
          error: idpError,
          ...(params.get("error_description")
            ? { errorDescription: params.get("error_description") }
            : {}),
        },
      };
    }

    const state = (params.get("state") ?? "").trim();
    if (state.length === 0) {
      return failure(400, SSO_ERRORS.STATE_MISSING, "query parameter state is required.");
    }
    const verdict = this.states.consume(state, now);
    if (verdict === "expired") {
      return failure(
        400,
        SSO_ERRORS.STATE_EXPIRED,
        "state has expired; restart sign-in from /api/auth/login-url.",
      );
    }
    if (verdict !== "ok") {
      return failure(
        400,
        SSO_ERRORS.STATE_INVALID,
        "state is unknown or already used; restart sign-in from /api/auth/login-url.",
      );
    }

    const code = (params.get("code") ?? "").trim();
    if (code.length === 0) {
      return failure(400, SSO_ERRORS.CODE_MISSING, "query parameter code is required.");
    }

    return {
      ok: true,
      status: 302,
      user: config.username,
      redirectTo: SSO_CALLBACK_REDIRECT,
    };
  }
}

export function createSsoService(options: SsoServiceOptions = {}): SsoService {
  return new SsoService(options);
}
