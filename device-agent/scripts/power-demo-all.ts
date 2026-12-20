import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import mqtt from "mqtt";

const root = join(import.meta.dir, "..");
const exe =
  process.env.POWER_MOSQUITTO_EXECUTABLE ??
  [
    join(root, "tools", "mosquitto"),
    process.env.MOSQUITTO_DIR,
    join(root, ".device_agent", "mosquitto-portable"),
    "D:/dsh/bianyuan/mosquitto",
    "C:/Program Files/mosquitto",
  ]
    .filter(Boolean)
    .map((dir) => join(String(dir), "mosquitto.exe"))
    .find((file) => existsSync(file)) ??
  Bun.which("mosquitto");
if (!exe) throw new Error("POWER_BROKER_MISSING: set POWER_MOSQUITTO_EXECUTABLE");

// A private loopback broker keeps rehearsal traffic separate from other running demos.
const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const port = reservation.port;
reservation.stop(true);
const url = "mqtt://127.0.0.1:" + port;
const env = { ...process.env, POWER_COMBINED_DEMO: "1", DORM_MQTT_URL: url };
const children: Bun.Subprocess[] = [];
function launch(cmd: string[], quiet = false) {
  const child = Bun.spawn({
    cmd,
    cwd: root,
    env,
    stdin: "pipe",
    stdout: quiet ? "ignore" : "inherit",
    stderr: "inherit",
  });
  children.push(child);
  return child;
}
const input = createInterface({ input: process.stdin, terminal: false });
const quit = new Promise<void>((resolve) => {
  input.on("line", (line) => {
    if (line.trim() === "quit") resolve();
  });
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
try {
  const broker = launch([exe, "-p", String(port)], true);
  let ready = false;
  for (let i = 0; i < 40 && broker.exitCode === null; i++) {
    await Bun.sleep(125);
    try {
      const client = await mqtt.connectAsync(url, { reconnectPeriod: 0, connectTimeout: 700 });
      await client.endAsync(true);
      ready = true;
      break;
    } catch {
      /* Broker may still be starting. */
    }
  }
  if (!ready || broker.exitCode !== null) throw new Error("POWER_BROKER_NOT_READY");
  process.stdout.write(`MQTT ready: ${url} (private demo). Type quit to exit.\n`);
  launch([process.execPath, "scripts/dorm-power.ts", "--appliances"]);
  launch([process.execPath, "scripts/power-panel.ts"]);
  const exit = await Promise.race([quit, ...children.map((child) => child.exited)]);
  if (typeof exit === "number" && exit !== 0) process.exitCode = exit;
} finally {
  input.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
}
