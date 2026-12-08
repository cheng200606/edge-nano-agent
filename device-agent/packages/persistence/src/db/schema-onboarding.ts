import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const deviceOnboarding = sqliteTable(
  "device_onboarding",
  {
    id: text("id").primaryKey(),
    productId: text("product_id").notNull(),
    deviceId: text("device_id").notNull(),
    modelId: text("model_id"),
    observed: text("observed", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    firstSeenAt: integer("first_seen_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    status: text("status", { enum: ["pending", "approved", "rejected"] }).notNull(),
    draft: text("draft", { mode: "json" }).$type<unknown>(),
    reviewedAt: integer("reviewed_at"),
    catalogVersion: integer("catalog_version"),
  },
  (table) => [uniqueIndex("device_onboarding_catalog_version").on(table.catalogVersion)],
);
