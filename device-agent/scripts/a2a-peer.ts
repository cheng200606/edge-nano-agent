/**
 * 启动一个本地“协作 Agent”对端，用于演示 A2A：
 *
 *   bun run a2a:peer
 *
 * 它就是一个独立 home + 独立端口的 Device-Agent 网关：
 *   - 控制台 http://127.0.0.1:3200/login（账号 admin / 口令见输出）
 *   - A2A 端点 http://127.0.0.1:3200/a2a（Bearer token 见输出）
 *
 * 主网关在 A2A 页面把上面的 URL + token 登记为协作 Agent 后，
 * `POST /api/a2a/agents/:id/message` 会真的发 JSON-RPC 过去。
 *
 * 注意：这是演示脚本，使用 `mock` 模型；要接真实模型，按 README 设置
 * `DEVICE_AGENT_MODEL_*` 环境变量即可（对端进程会继承）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { startGateway } from "../apps/agent-gateway/src/gateway";

const PORT = Number(process.env.A2A_PEER_PORT ?? 3200);
const HOME = process.env.A2A_PEER_HOME ?? join(import.meta.dir, "..", ".device_agent", "a2a-peer");
const TOKEN = process.env.DEVICE_AGENT_A2A_TOKEN ?? crypto.randomUUID().replace(/-/g, "");
const PASSWORD = process.env.DEVICE_AGENT_CONSOLE_PASSWORD ?? "a2a-peer";

process.env.DEVICE_AGENT_A2A_TOKEN = TOKEN;
process.env.DEVICE_AGENT_CONSOLE_PASSWORD = PASSWORD;

mkdirSync(HOME, { recursive: true });
// 首次启动播种一份独立配置：不同 clientId，避免和主网关抢 MQTT 连接。
try {
  writeFileSync(
    join(HOME, "config.json"),
    `${JSON.stringify(
      {
        cloud: { instanceId: "a2a-peer" },
        mqtt: { clientId: "device-agent-peer" },
        logging: { console: false },
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", flag: "wx" },
  );
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}

const gateway = await startGateway({ home: HOME, port: PORT });
process.stdout.write(
  [
    "",
    "A2A peer ready",
    `  console : http://127.0.0.1:${PORT}/login`,
    `  user    : admin / ${PASSWORD}`,
    `  a2a url : http://127.0.0.1:${PORT}`,
    `  token   : ${TOKEN}`,
    "",
    "把上面的 a2a url + token 登记到主网关的 A2A 页面。Ctrl+C 停止。",
    "",
  ].join("\n"),
);

let closing = false;
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return;
  closing = true;
  process.stdout.write(`\n[a2a:peer] ${signal}, shutting down...\n`);
  try {
    await gateway.stop();
  } finally {
    process.exit(0);
  }
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
