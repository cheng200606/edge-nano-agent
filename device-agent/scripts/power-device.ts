import { Database } from "bun:sqlite";
import { createInterface } from "node:readline";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readPublishedPowerCatalog } from "../apps/agent-gateway/src/devices/device-onboarding";
import { POWER_SCENES } from "../apps/agent-gateway/src/devices/dorm-power";
import {
  localPowerBroker,
  makePowerSimulator,
} from "../apps/agent-gateway/src/devices/dorm-power-simulator";
import { readPowerStrategy } from "../apps/agent-gateway/src/devices/power-strategy";
import * as schema from "../packages/persistence/src/db/schema.sqlite";

const selected = process.argv[2] ?? "all";
const scenes = POWER_SCENES.filter(({ deviceId }) => selected === "all" || selected === deviceId);
if (!scenes.length) {
  process.stderr.write("POWER_DEVICE_UNKNOWN: use all, dorm-301, classroom-201 or charging-01\n");
  process.exitCode = 1;
} else {
  const broker = localPowerBroker();
  const catalogPath = process.env.DORM_DEVICE_CATALOG_DB;
  const source = catalogPath ? new Database(catalogPath, { readonly: true }) : undefined;
  const catalogDb = source ? drizzle(source, { schema }) : undefined;
  const catalog = catalogDb ? () => readPublishedPowerCatalog({ db: catalogDb }) : undefined;
  const devices = scenes.map((scene) =>
    makePowerSimulator(
      broker,
      scene,
      true,
      catalog,
      catalogDb ? () => readPowerStrategy({ db: catalogDb }, scene.deviceId) : undefined,
    ),
  );
  const lines = createInterface({ input: process.stdin, terminal: false });
  process.once("SIGINT", () => lines.close());
  process.once("SIGTERM", () => lines.close());
  for (const device of devices) device.start();
  process.stdout.write(
    `Power devices: ${scenes.map(({ deviceId }) => deviceId).join(", ")} on ${broker.host}\n`,
  );
  try {
    for await (const line of lines) if (line.trim() === "quit") break;
  } finally {
    lines.close();
    await Promise.all(devices.map((device) => device.stop()));
    source?.close();
  }
}
