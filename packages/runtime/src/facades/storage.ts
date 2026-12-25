export * from "../schema.js";
export * from "../sqlite-adapter.js";
export * from "../attachments.js";
export * from "../state-storage-budget.js";
export * from "../search-records.js";
export { queryToolUseIndex, summarizeToolUseIndex, type ToolUseQueryExecutionOptions } from "../tool-use-index/store.js";
export * from "../deputy-evaluator.js";
export * from "../deputy-ledger.js";

// Both modules expose the same table with different types. Keep the schema's
// inferred type and give the narrower Drizzle bridge view its own name.
export {
  briefingsTable as drizzleBriefingsTable,
  desc,
  eq,
  openControlPlaneDrizzle,
  sql,
  type ControlPlaneBriefingRow,
  type ControlPlaneBriefingsTable,
  type ControlPlaneDrizzleDatabase,
  type ControlPlaneDrizzleOperator,
  type ControlPlaneDrizzlePredicate,
  type ControlPlaneDrizzleSqlTag,
} from "../drizzle.js";

export * from "../spine/work-cutover-surface.js";
export * from "../sqlite-table-sizes.js";
