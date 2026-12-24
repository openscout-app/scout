/**
 * The work cutover surface the CLI may use through `@openscout/runtime/storage`:
 * status, rehearsal, apply and rollback. The `work.commit` writers stay
 * internal to the runtime.
 */
export {
  CutoverRehearsalError,
  inventoryCutoverSources,
  rehearseWorkCutover,
  type CutoverInventory,
  type CutoverQuarantineEntry,
  type CutoverQuarantineReason,
  type CutoverRehearsalOptions,
  type CutoverRehearsalReport,
} from "./work-cutover-rehearsal.js";
export {
  applyWorkCutover,
  rollbackWorkCutover,
  WORK_CUTOVER_APPLY_REQUESTER,
  WORK_CUTOVER_LEGACY_SOURCE,
  WorkCutoverApplyError,
  type WorkCutoverApplyOptions,
  type WorkCutoverApplyResult,
  type WorkCutoverDivergence,
  type WorkCutoverRefusal,
  type WorkCutoverRefusalCode,
  type WorkCutoverRollbackOptions,
  type WorkCutoverRollbackResult,
  type WorkCutoverVerification,
} from "./work-cutover-apply.js";
export {
  readWorkMigrationState,
  WORK_MIGRATION_PHASES,
  type WorkMigrationPhase,
  type WorkMigrationState,
} from "./work-commit.js";
