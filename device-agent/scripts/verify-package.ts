import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifySdkAgainstPackage } from "../apps/agent-gateway/src/sdk-toolkit/verify";

const verifySdk = process.argv.includes("--sdk");
const token = verifySdk ? crypto.randomUUID() : undefined;
const root = mkdtempSync(join(tmpdir(), "device-agent-package-"));
const delivery = join(root, "delivery");
const home = join(root, "runtime");
try {
  cpSync(join(import.meta.dir, "../dist"), delivery, { recursive: true });
  const exe = process.platform === "win32" ? "device-agent.exe" : "device-agent";
  const child = Bun.spawn([join(delivery, exe)], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      DEVICE_AGENT_HOME: home,
      DEVICE_AGENT_HTTP_TLS: "false",
      DEVICE_AGENT_API_TOKEN: token,
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    let output = "";
    let verified = false;
    const deadline = AbortSignal.timeout(15000);
    const stop = () => child.kill();
    deadline.addEventListener("abort", stop, { once: true });
    try {
      const reader = child.stderr.getReader();
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        output += Buffer.from(chunk).toString();
        const url = output.match(/"url":"(http:\/\/127\.0\.0\.1:\d+)"/)?.[1];
        if (!url) continue;
        const health = await fetch(new URL("/livez", url), { signal: deadline });
        if (!health.ok || (await health.json()).version !== "0.5.1") throw Error("PACKAGE_HEALTH");
        const db = new Database(join(home, "device_agent.sqlite"), { readonly: true });
        try {
          db.query("SELECT id FROM device_commands LIMIT 1").all();
          db.query("SELECT id FROM products LIMIT 1").all();
        } finally {
          db.close();
        }
        process.stdout.write("PASS packaged gateway startup, migrations and liveness\n");
        verified = true;
        deadline.removeEventListener("abort", stop);
        if (token) await verifySdkAgainstPackage(url, token, root);
        break;
      }
      if (!verified) throw Error("PACKAGE_STARTUP");
    } finally {
      deadline.removeEventListener("abort", stop);
    }
  } finally {
    child.kill();
    await child.exited;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
