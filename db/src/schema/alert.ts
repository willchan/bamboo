import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Engine alerts for Discord (DESIGN §2.3, §6.1, §10 #118), e.g. neural TTS broken or recovered.
 * The latest row of a kind family is its current state; `notified_at` is set once
 * `bamboo-tools replies` has taken it, as for imports. `text` is counts only.
 */
export const alert = sqliteTable(
  "alert",
  {
    id: text("id").primaryKey(),
    /** `tts_broken` or `tts_recovered`. */
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    data: text("data", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    createdAt: integer("created_at").notNull(),
    notifiedAt: integer("notified_at"),
  },
  (t) => [index("alert_created_at_idx").on(t.createdAt)],
);

export type Alert = typeof alert.$inferSelect;
