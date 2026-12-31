import { desc, eq, sql } from "drizzle-orm";
import { openControlPlaneDrizzle } from "./drizzle-client.js";
import { briefingsTable } from "./drizzle-schema.js";

export type ControlPlaneBriefingRow = typeof briefingsTable.$inferSelect;
export type ControlPlaneBriefingsTable = Pick<typeof briefingsTable, "$inferSelect" | keyof ControlPlaneBriefingRow>;
export type ControlPlaneDrizzleDatabase = ReturnType<typeof openControlPlaneDrizzle>;
export type ControlPlaneDrizzlePredicate = unknown;
export type ControlPlaneDrizzleOperator = (...args: readonly unknown[]) => ControlPlaneDrizzlePredicate;
export type ControlPlaneDrizzleSqlTag = (
  strings: TemplateStringsArray,
  ...params: readonly unknown[]
) => ControlPlaneDrizzlePredicate;

/**
 * Host-bound Drizzle bridge for internal control-plane DB consumers.
 *
 * This subpath intentionally keeps Drizzle/Bun SQLite off the root export while
 * preserving a narrow in-repo escape hatch for web/server code that queries
 * runtime-owned tables.
 */
export { briefingsTable, desc, eq, openControlPlaneDrizzle, sql };
