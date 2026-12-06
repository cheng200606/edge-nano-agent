/**
 * schema 聚合出口：drizzle-kit 与运行时都从这里读全部表定义。
 *
 * 共 25 张表 = 指南 22 张 + product_versions + device_commands + ai_usage_records
 * （前两张是 AGENTS.md 点名的核心表，指南清单里没有单列；
 *   ai_usage_records 是 LU-13 计量新增，取并集）
 */

export * from "./schema-automation";
export * from "./schema-commands";
export * from "./schema-core";
export * from "./schema-integration";
export * from "./schema-memory";
export * from "./schema-timers";
export * from "./schema-usage";
export * from "./schema-voice";
