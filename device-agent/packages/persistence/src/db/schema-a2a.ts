/**
 * A2A 协作组：`a2a_agents`（已登记的协作 Agent）与 `a2a_tasks`（入站/出站任务）。
 *
 * 设计取舍：
 *   - 只存**远端 Agent 的调用入口**，不镜像远端能力；Agent Card 每次按需拉取/生成。
 *   - `token` 只用于出站鉴权，API 永不回显；控制台只能看到 `hasToken`。
 *   - 任务记录保留请求/响应文本，便于答辩时用同一个 id 串联控制台与远端日志。
 */
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const A2A_TASK_DIRECTIONS = ["inbound", "outbound"] as const;
export const A2A_TASK_STATES = ["submitted", "working", "completed", "failed"] as const;

export const a2aAgents = sqliteTable(
  "a2a_agents",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** JSON-RPC 端点或 Agent 根地址；调用时统一解析到 `/a2a` */
    url: text("url").notNull(),
    description: text("description").notNull().default(""),
    /** 出站 Bearer token；永不通过 API 回显 */
    token: text("token").notNull().default(""),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** 最近一次调用 HTTP 状态；0 表示网络错误 */
    lastStatus: integer("last_status"),
    lastCheckedAt: integer("last_checked_at"),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => [
    uniqueIndex("uq_a2a_agents_url").on(t.url),
    index("idx_a2a_agents_enabled").on(t.enabled),
  ],
);

export const a2aTasks = sqliteTable(
  "a2a_tasks",
  {
    id: text("id").primaryKey(),
    direction: text("direction").notNull(),
    /** 出站时是本地登记的 agent id；入站为空 */
    agentId: text("agent_id").notNull().default(""),
    contextId: text("context_id").notNull().default(""),
    state: text("state").notNull().default("submitted"),
    requestText: text("request_text").notNull().default(""),
    responseText: text("response_text").notNull().default(""),
    errorCode: text("error_code").notNull().default(""),
    errorText: text("error_text").notNull().default(""),
    createdAt: integer("created_at").notNull().default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at").notNull().default(sql`(unixepoch() * 1000)`),
  },
  (t) => [
    index("idx_a2a_tasks_created").on(t.createdAt),
    index("idx_a2a_tasks_agent").on(t.agentId),
    index("idx_a2a_tasks_direction").on(t.direction),
  ],
);
