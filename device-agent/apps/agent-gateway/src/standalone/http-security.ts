import { readFileSync } from "node:fs";
import { createSecureContext } from "node:tls";

export interface HttpSecurity {
  hostname: string;
  token?: string;
  tls?: { cert: string; key: string };
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}

export function resolveHttpSecurity(
  overrides: { hostname?: string; apiToken?: string } = {},
  env: Record<string, string | undefined> = process.env,
): HttpSecurity {
  const hostname = overrides.hostname ?? env.HOST ?? "127.0.0.1";
  const token = overrides.apiToken ?? env.DEVICE_AGENT_API_TOKEN;
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(hostname);
  if (token !== undefined && token.length < 32)
    fail("API_TOKEN_INVALID", "Token must contain at least 32 characters.");
  if (!loopback && !token)
    fail("API_TOKEN_REQUIRED", "A non-loopback listener requires authentication.");

  const mode = env.DEVICE_AGENT_HTTP_TLS ?? "auto";
  if (!["auto", "true", "false"].includes(mode))
    fail("HTTP_TLS_MODE_INVALID", "Use auto, true, or false for DEVICE_AGENT_HTTP_TLS.");
  const certFile = env.DEVICE_AGENT_HTTP_TLS_CERT?.trim();
  const keyFile = env.DEVICE_AGENT_HTTP_TLS_KEY?.trim();
  if (mode === "false" || (mode === "auto" && !certFile && !keyFile)) {
    if (!loopback) fail("HTTP_TLS_REQUIRED", "A non-loopback listener requires TLS.");
    return { hostname, token };
  }
  if (!certFile || !keyFile)
    fail("HTTP_TLS_FILES_REQUIRED", "Set both the HTTP TLS certificate and key paths.");
  try {
    const tls = { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
    createSecureContext(tls);
    return { hostname, token, tls };
  } catch {
    return fail(
      "HTTP_TLS_FILES_INVALID",
      "HTTP TLS certificate or key is unreadable, invalid, or mismatched.",
    );
  }
}
