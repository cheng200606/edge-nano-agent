import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const powerStrategies = sqliteTable(
  "power_strategies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deviceId: text("device_id").notNull(),
    definition: text("definition", { mode: "json" }).$type<unknown>(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("power_strategies_device_id").on(table.deviceId, table.id)],
);
