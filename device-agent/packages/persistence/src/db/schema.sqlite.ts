/**
 * schema 聚合出口：drizzle-kit 与运行时都从这里读全部表定义。
 *
 * 指南 22 张表，加上产品版本、命令台账、AI 用量、设备接入审核、用电策略与 A2A。
 * （前两张是 AGENTS.md 点名的核心表，指南清单里没有单列；
 *   ai_usage_records 是 LU-13 计量新增，取并集）
 */

export * from "./schema-a2a";
export * from "./schema-automation";
export * from "./schema-commands";
export * from "./schema-core";
export * from "./schema-integration";
export * from "./schema-memory";
export * from "./schema-onboarding";
export * from "./schema-power-strategy";
export * from "./schema-timers";
export * from "./schema-usage";
export * from "./schema-voice";
