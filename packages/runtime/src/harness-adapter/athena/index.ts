export {
  ATHENA_SIM_PROFILES,
  ATHENA_SIM_PROFILE_NAMES,
  generateAthenaTurnPlan,
  isAthenaSimProfileName,
  type AthenaSimProfileName,
  type AthenaSimProfileSpec,
  type AthenaToolCallPlan,
  type AthenaToolName,
  type AthenaTurnPlan,
  type GenerateAthenaTurnPlanOptions,
} from "./sim-profiles.js";

export {
  ATHENA_ADAPTER_ID,
  ATHENA_CAPABILITIES,
  ATHENA_KIND_MAP,
  ATHENA_MODELS,
  ATHENA_NATIVE_DECISION_ACTIONS,
  createAthenaAdapter,
  type AthenaAdapterHandle,
  type AthenaAdapterOptions,
  type AthenaNativePermissionPrompt,
  type AthenaSessionSnapshot,
  type AthenaStreamEvent,
} from "./backend.js";

export {
  parseAthenaCliArgs,
  runAthenaMockCli,
  type AthenaCliFlags,
} from "./athena-mock-cli.js";

export {
  formatAthenaBenchmarkReport,
  runAthenaStressBenchmark,
  type AthenaStressBenchmarkOptions,
  type AthenaStressBenchmarkReport,
} from "./bench-cli.js";
