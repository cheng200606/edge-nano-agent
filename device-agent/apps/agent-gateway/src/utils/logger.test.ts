import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configureLogging,
  createLogger,
  flushLogging,
  getLoggingConfig,
  MAX_LOG_LINE_BYTES,
} from "./logger";

test("log lines stay valid and bounded; the initial burst arrives once and in order", async () => {
  const prev = { ...getLoggingConfig() };
  const dir = mkdtempSync(join(tmpdir(), "da-logger-"));
  try {
    configureLogging({ file: true, console: false, dir, level: "debug" });
    const logger = createLogger("Audit");
    logger.info("first", { msg: "cannot replace record metadata", level: "ignored" });
    logger.warn("\u0000".repeat(9000), { additional: "🙂".repeat(10000) });
    logger.info("third");
    await flushLogging();
    const logs = join(dir, "logs");
    const names = readdirSync(logs);
    expect(names).toHaveLength(1);
    const lines = readFileSync(join(logs, names[0]), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    const decoded = lines.map((line) => {
      expect(Buffer.byteLength(line, "utf8") + 1).toBeLessThanOrEqual(MAX_LOG_LINE_BYTES);
      return JSON.parse(line);
    });
    expect(decoded[0]).toMatchObject({ level: "info", msg: "first", scope: "Audit" });
    expect(decoded[1]).toMatchObject({ truncated: true, level: "warn", scope: "Audit" });
    expect(decoded[2]).toMatchObject({ level: "info", msg: "third", scope: "Audit" });
  } finally {
    configureLogging(prev);
    rmSync(dir, { recursive: true, force: true });
  }
});
