/**
 * 控制台登录失败限流：按 `username|clientIp` 维护滑动窗口内的失败时间戳。
 *
 * 契约来源（spec：控制台登录加固）：
 *   - 同一 username + IP 在窗口内失败 5 次后，后续 `POST /api/auth/login` 返回
 *     429 `LOGIN_RATE_LIMITED` 并带 `Retry-After`
 *   - 成功登录清零；阈值/窗口可用 `DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS` /
 *     `DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS` 覆盖，非法值回退默认 5 次 / 60000ms
 *
 * 三个刻意的设计：
 *   1. **纯内存**：单机网关用 Map 就够（多副本部署要换 Redis / 表）。
 *   2. **滑动窗口**：每次读写只保留 `now - windowMs` 之后的失败时间戳，
 *      不做固定时间桶，避免"窗口边界前猛打一波"绕过。
 *   3. **有界**：过期条目惰性清理；跟踪的 key 超过 1000 时全表扫一次，
 *      防止暴力破解用随机用户名把 Map 撑爆内存。
 */

/** 默认值：60 秒内失败 5 次即限流（spec / 指南口径）。 */
export const LOGIN_RATE_LIMIT_DEFAULTS = {
  maxAttempts: 5,
  windowMs: 60_000,
} as const;

/** 跟踪的 key 上限：超过后触发一次全表过期清理。 */
export const LOGIN_RATE_LIMIT_MAX_TRACKED_KEYS = 1000;

export interface LoginRateLimiterOptions {
  /** 窗口内允许的失败次数；<= 0 或非整数时回退默认 5 */
  maxAttempts?: number;
  /** 滑动窗口长度（毫秒）；<= 0 或非有限值时回退默认 60000 */
  windowMs?: number;
  /** 测试注入时钟，默认 Date.now */
  now?: () => number;
}

export interface LoginRateLimitStatus {
  limited: boolean;
  /** 限流时建议客户端等待的秒数（>= 1）；未限流时为 0 */
  retryAfterSeconds: number;
}

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return value;
}

function positiveFiniteOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxAttempts = positiveIntegerOr(
      options.maxAttempts,
      LOGIN_RATE_LIMIT_DEFAULTS.maxAttempts,
    );
    this.windowMs = positiveFiniteOr(options.windowMs, LOGIN_RATE_LIMIT_DEFAULTS.windowMs);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 查该 key 是否已被限流。
   * 只统计 `[now - windowMs, now]` 内的失败次数（闭区间），
   * retryAfterSeconds 按最早一次失败滑出窗口的剩余时间向上取整。
   */
  check(key: string): LoginRateLimitStatus {
    const now = this.now();
    const active = this.prune(key, now);
    if (active.length < this.maxAttempts) {
      return { limited: false, retryAfterSeconds: 0 };
    }
    const earliest = active[0];
    const remainingMs = earliest + this.windowMs - now;
    const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
    return { limited: true, retryAfterSeconds };
  }

  /** 记录一次失败，并顺带清理该 key 的过期条目。 */
  recordFailure(key: string): void {
    const now = this.now();
    const active = this.prune(key, now);
    active.push(now);
    this.attempts.set(key, active);
    if (this.attempts.size > LOGIN_RATE_LIMIT_MAX_TRACKED_KEYS) this.sweep(now);
  }

  /** 登录成功后清零该 key（spec：成功登录不残留失败计数）。 */
  reset(key: string): void {
    this.attempts.delete(key);
  }

  /** 只保留窗口内的失败时间戳；清空后连 key 一起删除，避免空数组堆积。 */
  private prune(key: string, now: number): number[] {
    const entries = this.attempts.get(key);
    if (entries === undefined) return [];
    const cutoff = now - this.windowMs;
    const active = entries.filter((timestamp) => timestamp >= cutoff);
    if (active.length === 0) this.attempts.delete(key);
    else this.attempts.set(key, active);
    return active;
  }

  /** 全表清理：删除所有已无窗口内失败记录的 key。 */
  private sweep(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [key, entries] of this.attempts) {
      const active = entries.filter((timestamp) => timestamp >= cutoff);
      if (active.length === 0) this.attempts.delete(key);
      else this.attempts.set(key, active);
    }
  }
}

/** 解析正整数环境变量；空串/非数字/0/负数/小数一律回退默认值。 */
function readPositiveIntegerEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function createLoginRateLimiterFromEnv(
  env: Record<string, string | undefined> = process.env,
): LoginRateLimiter {
  return new LoginRateLimiter({
    maxAttempts: readPositiveIntegerEnv(
      env,
      "DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS",
      LOGIN_RATE_LIMIT_DEFAULTS.maxAttempts,
    ),
    windowMs: readPositiveIntegerEnv(
      env,
      "DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS",
      LOGIN_RATE_LIMIT_DEFAULTS.windowMs,
    ),
  });
}
