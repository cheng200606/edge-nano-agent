/**
 * 设备事件 → 工作流运行器的桥（可选接线，指南 8.2）。
 *
 * 不修改 MQTT 入口的前提下，用 `device_events` 表做事件总线：
 *   - 游标（自增 id）只前移，进程重启从当前最大 id 开始，不重放历史
 *   - telemetry / device_event / command_response 行经 `workflowEventFromDeviceEvent`
 *     归一化后交给 runner
 *   - 额外扫描 `devices.status`，状态迁移生成 device_online / device_offline 事件
 *
 * 为什么轮询而不是在 ingress 里加回调：
 *   ingress 已经把每条上行落库，`device_events` 是唯一事实来源；
 *   轮询不会重复消费（游标 + 去重键双保险），也不用侵入 M4 的入口代码。
 *
 * 生产接线：`const bridge = createWorkflowEventBridge({...}); bridge.start();`
 * 关闭顺序：先 `bridge.stop()`，再关 DB。
 */
import type { DatabaseHandle } from "@device-agent/persistence/db/client";
import { deviceEvents, devices } from "@device-agent/persistence/db/schema-core";
import type { DeviceService } from "@device-agent/persistence/device-service";
import { asc, desc, gt } from "drizzle-orm";

import type { Logger } from "../../utils/logger";
import { workflowEventFromDeviceEvent, workflowEventFromStatusChange } from "./events";
import type { WorkflowRunner } from "./runner";

export interface WorkflowEventBridgeOptions {
  runner: WorkflowRunner;
  service: DeviceService;
  logger: Logger;
  /** 默认 1000ms；太小会空转，太大事件延迟明显 */
  pollIntervalMs?: number;
  /** 单批最多取多少行，默认 100 */
  batchSize?: number;
  /** 是否监听设备在线状态迁移，默认 true */
  trackDeviceStatus?: boolean;
  now?: () => number;
}

export interface WorkflowEventBridge {
  start(): void;
  stop(): void;
  /** 手动拉一轮（测试与运维自检用），返回本轮处理的设备事件行数 */
  pollOnce(): Promise<number>;
  cursor(): number;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_BATCH_SIZE = 100;

export function createWorkflowEventBridge(
  options: WorkflowEventBridgeOptions,
): WorkflowEventBridge {
  const db = resolveDatabase(options.service).db;
  const pollIntervalMs = clampInt(options.pollIntervalMs, 100, 60_000, DEFAULT_POLL_INTERVAL_MS);
  const batchSize = clampInt(options.batchSize, 1, 500, DEFAULT_BATCH_SIZE);
  const trackDeviceStatus = options.trackDeviceStatus ?? true;
  const now = options.now ?? (() => Date.now());

  let cursor = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  let started = false;
  const deviceStatus = new Map<string, string>();

  const pollDeviceStatus = async (): Promise<number> => {
    if (!trackDeviceStatus) return 0;
    const rows = db
      .select({ productId: devices.productId, deviceId: devices.id, status: devices.status })
      .from(devices)
      .all();
    let emitted = 0;
    for (const row of rows) {
      const key = `${row.productId}::${row.deviceId}`;
      const previous = deviceStatus.get(key);
      deviceStatus.set(key, row.status);
      if (previous === undefined || previous === row.status) continue;
      const event = workflowEventFromStatusChange({
        productId: row.productId,
        deviceId: row.deviceId,
        previous,
        next: row.status,
        occurredAt: now(),
      });
      if (!event) continue;
      emitted += 1;
      await options.runner.handleEvent(event);
    }
    return emitted;
  };

  const pollOnce = async (): Promise<number> => {
    if (polling) return 0;
    polling = true;
    let handled = 0;
    try {
      for (;;) {
        const rows = db
          .select()
          .from(deviceEvents)
          .where(gt(deviceEvents.id, cursor))
          .orderBy(asc(deviceEvents.id))
          .limit(batchSize)
          .all();
        if (rows.length === 0) break;
        for (const row of rows) {
          cursor = row.id;
          const event = workflowEventFromDeviceEvent(row);
          if (!event) continue;
          handled += 1;
          await options.runner.handleEvent(event);
        }
        if (rows.length < batchSize) break;
      }
      await pollDeviceStatus();
      return handled;
    } catch (error) {
      options.logger.error("workflow event bridge poll failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return handled;
    } finally {
      polling = false;
    }
  };

  const schedule = (): void => {
    if (timer) return;
    timer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    timer.unref?.();
  };

  return {
    start() {
      if (started) return;
      started = true;
      const last = db
        .select({ id: deviceEvents.id })
        .from(deviceEvents)
        .orderBy(desc(deviceEvents.id))
        .limit(1)
        .get();
      cursor = last?.id ?? 0;
      if (trackDeviceStatus) {
        const rows = db
          .select({ productId: devices.productId, deviceId: devices.id, status: devices.status })
          .from(devices)
          .all();
        for (const row of rows) {
          deviceStatus.set(`${row.productId}::${row.deviceId}`, row.status);
        }
      }
      options.logger.info("workflow event bridge started", {
        cursor,
        pollIntervalMs,
        trackDeviceStatus,
      });
      schedule();
    },
    stop() {
      started = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    pollOnce,
    cursor() {
      return cursor;
    },
  };
}

function resolveDatabase(service: DeviceService): DatabaseHandle {
  const candidate = (service as unknown as { handle?: unknown }).handle;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    typeof (candidate as { close?: unknown }).close !== "function" ||
    !("db" in candidate)
  ) {
    throw new Error("workflow event bridge requires a DeviceService with an open database handle");
  }
  return candidate as DatabaseHandle;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}
