/**
 * 记忆组工具：remember_memory / search_memory / list_memories / forget_memory。
 *
 * 对应真实源码：apps/agent-gateway/src/tools/memory-tools.ts
 *
 * 直接用 drizzle 读写 `memory_items`（表已存在，不改结构）：
 *   - 作用域隔离：scope_key = `device:<product>:<device>` / `product:<product>` / `global`
 *   - 同一作用域同一 key 走 upsert（schema 已有唯一索引 uq_memory_items_scope_key）
 *   - 过期项（expires_at != 0 且已过期）不参与检索与列表
 *   - 每次写操作补一条 memory_events，便于审计
 */
import { randomUUID } from "node:crypto";
import { memoryEvents, memoryItems } from "@device-agent/persistence/db/schema-memory";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { and, desc, eq, gt, or, sql } from "drizzle-orm";

import {
  type AgentScope,
  type AgentToolsDeps,
  assertNotAborted,
  defineTool,
  jsonResult,
  nowMs,
  readBoundedInt,
} from "./tool-provider";

const MEMORY_KIND_SCHEMA = Type.Union(
  [
    Type.Literal("fact"),
    Type.Literal("preference"),
    Type.Literal("procedure"),
    Type.Literal("note"),
  ],
  { description: "Memory kind. Default: fact." },
);

const DEFAULT_IMPORTANCE = 50;

export function memoryScopeKey(scope: AgentScope): string {
  if (scope.productId && scope.deviceId) return `device:${scope.productId}:${scope.deviceId}`;
  if (scope.productId) return `product:${scope.productId}`;
  if (scope.deviceId) return `device:${scope.deviceId}`;
  return "global";
}

type MemoryRow = typeof memoryItems.$inferSelect;

function toView(row: MemoryRow) {
  return {
    id: row.id,
    scopeKey: row.scopeKey,
    key: row.key,
    value: row.value,
    kind: row.kind,
    importance: row.importance,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function recordMemoryEvent(
  deps: AgentToolsDeps,
  action: "created" | "updated" | "deleted",
  memoryId: string,
  scopeKey: string,
  detail: unknown,
): void {
  deps.database.db
    .insert(memoryEvents)
    .values({
      memoryId,
      action,
      scopeKey,
      detail: detail ?? {},
      createdAt: nowMs(deps),
    })
    .run();
}

function readKind(value: unknown): "fact" | "preference" | "procedure" | "note" {
  if (value === undefined) return "fact";
  if (value === "fact" || value === "preference" || value === "procedure" || value === "note") {
    return value;
  }
  throw new Error('kind must be one of "fact", "preference", "procedure", "note".');
}

function readTtlMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1_000) {
    throw new Error("ttlMs must be an integer >= 1000 (or omit it for a permanent memory).");
  }
  return value;
}

function createRememberTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "remember_memory",
    label: "Remember memory",
    description:
      "Create or update one long-term memory in the current scope. Same key in the same scope is overwritten intentionally. Returns the stored item. Use for durable user preferences or facts, not for transient device readings.",
    parameters: Type.Object(
      {
        key: Type.String({
          minLength: 1,
          maxLength: 200,
          description: "Stable lookup key within the current scope, e.g. preferred_unit.",
        }),
        value: Type.String({
          minLength: 1,
          maxLength: 8_000,
          description: "Memory content as plain text.",
        }),
        kind: Type.Optional(MEMORY_KIND_SCHEMA),
        importance: Type.Optional(
          Type.Number({ minimum: 0, maximum: 100, description: "0-100. Default: 50." }),
        ),
        ttlMs: Type.Optional(
          Type.Number({
            minimum: 1_000,
            description: "Time to live in ms. Omit for a permanent memory.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const key = params.key.trim();
      if (key.length === 0) throw new Error("key must not be empty.");
      const kind = readKind(params.kind);
      const importance = readBoundedInt(
        params.importance,
        DEFAULT_IMPORTANCE,
        0,
        100,
        "importance",
      );
      const ttlMs = readTtlMs(params.ttlMs);
      const scopeKey = memoryScopeKey(deps.scope);
      const now = nowMs(deps);
      const expiresAt = ttlMs ? now + ttlMs : 0;

      const existing = deps.database.db
        .select()
        .from(memoryItems)
        .where(and(eq(memoryItems.scopeKey, scopeKey), eq(memoryItems.key, key)))
        .get();

      const id = existing?.id ?? `mem-${randomUUID()}`;
      // 原子 upsert：并行工具调用写同一个 key 时不会撞唯一索引
      deps.database.db
        .insert(memoryItems)
        .values({
          id,
          scopeKey,
          kind,
          key,
          value: params.value,
          importance,
          expiresAt,
          source: `agent:${deps.sessionId}`,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [memoryItems.scopeKey, memoryItems.key],
          set: {
            value: params.value,
            kind,
            importance,
            expiresAt,
            source: `agent:${deps.sessionId}`,
            updatedAt: now,
          },
        })
        .run();

      const stored = deps.database.db
        .select()
        .from(memoryItems)
        .where(and(eq(memoryItems.scopeKey, scopeKey), eq(memoryItems.key, key)))
        .get();
      if (!stored) throw new Error(`Memory "${key}" could not be stored.`);
      recordMemoryEvent(deps, existing ? "updated" : "created", stored.id, scopeKey, {
        key,
        kind,
      });
      return jsonResult({ created: existing === undefined, item: toView(stored) });
    },
  });
}

function createSearchMemoryTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "search_memory",
    label: "Search memories",
    description:
      "Search long-term memories in the current scope by case-insensitive substring over key and value. Read-only. Returns at most 50 items ordered by importance.",
    parameters: Type.Object(
      {
        query: Type.String({
          minLength: 1,
          maxLength: 200,
          description: "Substring to search for.",
        }),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Default: 20." })),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const query = params.query.trim();
      if (query.length === 0) throw new Error("query must not be empty.");
      const limit = readBoundedInt(params.limit, 20, 1, 50, "limit");
      const scopeKey = memoryScopeKey(deps.scope);
      const needle = query.toLowerCase();
      const now = nowMs(deps);

      const rows = deps.database.db
        .select()
        .from(memoryItems)
        .where(
          and(
            eq(memoryItems.scopeKey, scopeKey),
            or(eq(memoryItems.expiresAt, 0), gt(memoryItems.expiresAt, now)),
            or(
              sql`instr(lower(${memoryItems.key}), ${needle}) > 0`,
              sql`instr(lower(${memoryItems.value}), ${needle}) > 0`,
            ),
          ),
        )
        .orderBy(desc(memoryItems.importance), desc(memoryItems.updatedAt))
        .limit(limit)
        .all();

      return jsonResult({ scopeKey, query, count: rows.length, items: rows.map(toView) });
    },
  });
}

function createListMemoriesTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "list_memories",
    label: "List memories",
    description:
      "List long-term memories in the current scope, optionally filtered by kind. Read-only. Returns at most 200 items ordered by importance.",
    parameters: Type.Object(
      {
        kind: Type.Optional(MEMORY_KIND_SCHEMA),
        limit: Type.Optional(
          Type.Number({ minimum: 1, maximum: 200, description: "Default: 50." }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const limit = readBoundedInt(params.limit, 50, 1, 200, "limit");
      const scopeKey = memoryScopeKey(deps.scope);
      const now = nowMs(deps);
      const conditions = [
        eq(memoryItems.scopeKey, scopeKey),
        or(eq(memoryItems.expiresAt, 0), gt(memoryItems.expiresAt, now)),
      ];
      if (params.kind !== undefined) conditions.push(eq(memoryItems.kind, readKind(params.kind)));

      const rows = deps.database.db
        .select()
        .from(memoryItems)
        .where(and(...conditions))
        .orderBy(desc(memoryItems.importance), desc(memoryItems.updatedAt))
        .limit(limit)
        .all();

      return jsonResult({ scopeKey, count: rows.length, items: rows.map(toView) });
    },
  });
}

function createForgetMemoryTool(deps: AgentToolsDeps): AgentTool {
  return defineTool({
    name: "forget_memory",
    label: "Forget memory",
    description:
      "Delete one long-term memory by key in the current scope. Returns deleted=false when the key is absent, so retrying is safe.",
    parameters: Type.Object(
      {
        key: Type.String({ minLength: 1, maxLength: 200, description: "Key to delete." }),
      },
      { additionalProperties: false },
    ),
    execute: async (params, signal) => {
      assertNotAborted(signal);
      const key = params.key.trim();
      if (key.length === 0) throw new Error("key must not be empty.");
      const scopeKey = memoryScopeKey(deps.scope);

      const existing = deps.database.db
        .select()
        .from(memoryItems)
        .where(and(eq(memoryItems.scopeKey, scopeKey), eq(memoryItems.key, key)))
        .get();
      if (!existing) return jsonResult({ scopeKey, key, deleted: false });

      deps.database.db.delete(memoryItems).where(eq(memoryItems.id, existing.id)).run();
      recordMemoryEvent(deps, "deleted", existing.id, scopeKey, { key, kind: existing.kind });
      return jsonResult({ scopeKey, key, deleted: true });
    },
  });
}

export function createMemoryTools(deps: AgentToolsDeps): AgentTool[] {
  return [
    createRememberTool(deps),
    createSearchMemoryTool(deps),
    createListMemoriesTool(deps),
    createForgetMemoryTool(deps),
  ];
}
