/**
 * 定时任务模块（`automation/timers`）的公共出口。
 *
 * 分层（自下而上）：
 *   cron.ts            纯函数：cron 解析 + 时区墙钟 → 绝对时刻
 *   schedule.ts        纯函数：三种调度类型、下一次时间、misfire 决策
 *   timer-events.ts    进程内事件总线（SSE 数据源）
 *   timer-manager.ts   业务门面：校验 + 快照 + 状态机（REST / 工具共用）
 *   timer-execution.ts 单次执行：独立会话 + 快照裁剪 + 退避重试 + run 记录
 *   timer-runner.ts    调度循环：每 5 秒重查、单轮 20、并发 8
 */
export * from "./cron";
export * from "./errors";
export * from "./schedule";
export * from "./timer-events";
export * from "./timer-execution";
export * from "./timer-manager";
export * from "./timer-runner";
export * from "./types";
export * from "./view";
export * from "./wiring";
