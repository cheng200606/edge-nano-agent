/**
 * 定时任务事件（`GET /api/timers/events` 的 SSE 数据源）。
 *
 * 为什么需要它：执行结果通过 `originSessionId` 回传到原会话（指南 9.4），
 * 前端控制台要能「看着任务到点跑起来」，而不是轮询列表。
 *
 * 三个设计点：
 *   1. **进程内广播**（不引 Redis）：单机部署够用；多副本时按副本各自推自己的事件，
 *      事件里带 `timerId` 让前端去重。
 *   2. **订阅返回退订函数**：SSE 断连必须立刻退订，否则监听器泄漏。
 *   3. **发送失败只摘掉该订阅**：一个坏客户端不能把调度器的 emit 拖死
 *      （emit 是调度热路径，绝不允许抛异常）。
 */
import type { TimerEventType, TimerEventView } from "./types";

export type TimerEventListener = (event: TimerEventView) => void;

export interface TimerEventInput {
  type: TimerEventType;
  timerId: string;
  at?: number;
  status?: string;
  runId?: string;
  sessionId?: string;
  originSessionId?: string;
  instruction?: string;
  summary?: string;
  error?: string;
  nextRunAt?: number;
  occurrences?: number;
}

const MAX_LISTENERS = 100;
const MAX_HISTORY = 100;

export class TimerEventHub {
  private readonly listeners = new Set<TimerEventListener>();
  private readonly history: TimerEventView[] = [];

  /** 最近事件（SSE 首帧回放用，避免「连上后先空白 5 秒」）。 */
  recent(limit = 20): TimerEventView[] {
    return this.history.slice(-limit);
  }

  subscriberCount(): number {
    return this.listeners.size;
  }

  subscribe(listener: TimerEventListener): () => void {
    if (this.listeners.size >= MAX_LISTENERS) {
      throw new Error(
        `[TIMER_EVENT_SUBSCRIBER_LIMIT] refusing to open more than ${MAX_LISTENERS} timer event subscriptions`,
      );
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(input: TimerEventInput): TimerEventView {
    const event: TimerEventView = {
      type: input.type,
      timerId: input.timerId,
      at: input.at ?? Date.now(),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.originSessionId === undefined ? {} : { originSessionId: input.originSessionId }),
      ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.error === undefined ? {} : { error: input.error }),
      ...(input.nextRunAt === undefined ? {} : { nextRunAt: input.nextRunAt }),
      ...(input.occurrences === undefined ? {} : { occurrences: input.occurrences }),
    };

    this.history.push(event);
    if (this.history.length > MAX_HISTORY)
      this.history.splice(0, this.history.length - MAX_HISTORY);

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 坏订阅只摘掉它自己，不影响其它订阅者与调度器
        this.listeners.delete(listener);
      }
    }
    return event;
  }
}
