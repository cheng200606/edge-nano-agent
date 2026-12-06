/**
 * 登录失败限流器单测：窗口计数、窗口过期恢复、reset、key 隔离、环境变量解析。
 *
 * 关键口径（spec）：
 *   - 5 次失败后第 5 次 check 已限流（数量 >= maxAttempts）
 *   - 窗口结束后恢复不限流
 *   - 成功登录 reset 后立即恢复
 *   - 非法环境变量回退默认 5 次 / 60000ms
 */
import { describe, expect, test } from "bun:test";

import {
  createLoginRateLimiterFromEnv,
  LOGIN_RATE_LIMIT_DEFAULTS,
  LoginRateLimiter,
} from "./login-rate-limit";

const KEY = "admin|127.0.0.1";

describe("login-rate-limit", () => {
  test("前 4 次失败不限流，第 5 次后限流且 retryAfterSeconds 为正整数", () => {
    const now = 1_000_000;
    const limiter = new LoginRateLimiter({ now: () => now });

    for (let i = 0; i < 4; i += 1) limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(false);

    limiter.recordFailure(KEY);
    const status = limiter.check(KEY);
    expect(status.limited).toBe(true);
    expect(status.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(status.retryAfterSeconds)).toBe(true);
  });

  test("注入可控时钟：窗口过期后恢复不限流", () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ now: () => now });

    for (let i = 0; i < LOGIN_RATE_LIMIT_DEFAULTS.maxAttempts; i += 1) limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(true);

    now = LOGIN_RATE_LIMIT_DEFAULTS.windowMs + 1;
    expect(limiter.check(KEY).limited).toBe(false);
  });

  test("reset 清零后立即恢复", () => {
    const now = 1_000_000;
    const limiter = new LoginRateLimiter({ maxAttempts: 1, now: () => now });

    limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(true);

    limiter.reset(KEY);
    expect(limiter.check(KEY).limited).toBe(false);
  });

  test("不同 key 互不影响", () => {
    const now = 1_000_000;
    const limiter = new LoginRateLimiter({ maxAttempts: 2, now: () => now });
    const other = "admin|192.168.1.10";

    limiter.recordFailure(KEY);
    limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(true);
    expect(limiter.check(other).limited).toBe(false);

    limiter.recordFailure(other);
    expect(limiter.check(other).limited).toBe(false);
  });

  test("retryAfterSeconds 随剩余窗口递减且不小于 1", () => {
    let now = 0;
    const limiter = new LoginRateLimiter({ maxAttempts: 1, windowMs: 60_000, now: () => now });

    limiter.recordFailure(KEY);
    expect(limiter.check(KEY).retryAfterSeconds).toBe(60);

    now = 59_000;
    expect(limiter.check(KEY).retryAfterSeconds).toBe(1);

    now = 59_999;
    expect(limiter.check(KEY).retryAfterSeconds).toBe(1);
  });

  test("非法环境变量回退默认 5 次", () => {
    for (const raw of ["not-a-number", "0", "-3", "", "   ", "2.5"]) {
      const limiter = createLoginRateLimiterFromEnv({
        DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS: raw,
      });
      for (let i = 0; i < 4; i += 1) limiter.recordFailure(KEY);
      expect(limiter.check(KEY).limited).toBe(false);
      limiter.recordFailure(KEY);
      expect(limiter.check(KEY).limited).toBe(true);
    }
  });

  test("合法环境变量生效：2 次失败即限流", () => {
    const limiter = createLoginRateLimiterFromEnv({
      DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS: "2",
    });
    limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(false);
    limiter.recordFailure(KEY);
    expect(limiter.check(KEY).limited).toBe(true);
  });

  test("合法窗口配置生效：1ms 窗口很快过期", async () => {
    const limiter = createLoginRateLimiterFromEnv({
      DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS: "1",
      DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS: "1",
    });
    limiter.recordFailure(KEY);
    await Bun.sleep(10);
    expect(limiter.check(KEY).limited).toBe(false);
  });

  test("非法窗口回退 60000ms：10ms 后仍限流", async () => {
    const limiter = createLoginRateLimiterFromEnv({
      DEVICE_AGENT_CONSOLE_LOGIN_MAX_ATTEMPTS: "1",
      DEVICE_AGENT_CONSOLE_LOGIN_WINDOW_MS: "0",
    });
    limiter.recordFailure(KEY);
    await Bun.sleep(10);
    expect(limiter.check(KEY).limited).toBe(true);
  });
});
