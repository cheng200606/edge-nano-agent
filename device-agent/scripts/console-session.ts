/**
 * 验收脚本共用的控制台登录 helper。
 *
 * 背景：console-auth 默认强制（指南 07 章：未鉴权 `/api/products` 必须 401）。
 * 所以脚本在起网关前把测试口令写进环境变量，起好后先换一个会话 cookie，
 * 后续请求带上 `cookie: da_console_session=...` —— 不绕鉴权，也不存明文 token。
 */
export const TEST_CONSOLE_PASSWORD = "console-test-password";

/** 起网关前调用：没设置口令时用一个仅用于本机验收的固定口令。 */
export function ensureConsolePassword(): string {
  const current = process.env.DEVICE_AGENT_CONSOLE_PASSWORD;
  if (current !== undefined && current.length >= 8) return current;
  process.env.DEVICE_AGENT_CONSOLE_PASSWORD = TEST_CONSOLE_PASSWORD;
  return TEST_CONSOLE_PASSWORD;
}

/** POST /api/auth/login，返回 `da_console_session=...` 这一段 cookie。 */
export async function loginConsole(
  baseUrl: string,
  password: string = process.env.DEVICE_AGENT_CONSOLE_PASSWORD ?? TEST_CONSOLE_PASSWORD,
  username = "admin",
): Promise<string> {
  const response = await fetch(new URL("/api/auth/login", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) {
    throw new Error(`console login failed (${response.status}): ${await response.text()}`);
  }
  const setCookie = response.headers.get("set-cookie") ?? "";
  const match = /da_console_session=[^;]+/.exec(setCookie);
  if (!match) throw new Error("console login did not return da_console_session");
  return match[0];
}

/** 惰性登录一次，之后每个请求自动带 cookie。 */
export function createConsoleFetch(
  baseUrl: string,
): (path: string, init?: RequestInit) => Promise<Response> {
  let cookie: Promise<string> | undefined;
  return async (path: string, init: RequestInit = {}): Promise<Response> => {
    cookie ??= loginConsole(baseUrl);
    const headers = new Headers(init.headers);
    headers.set("cookie", await cookie);
    return fetch(new URL(path, baseUrl), { ...init, headers });
  };
}
