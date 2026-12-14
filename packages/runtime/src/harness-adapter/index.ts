export {
  MAX_OBSERVED_SUMMARY_BYTES,
  type AdapterRawRef,
  type CoreDecision,
  type CoreDecisionRequest,
  type DecisionResponder,
  type DriftSnapshot,
  type DriveMessageInput,
  type DriveResumeInput,
  type DriveSessionHandle,
  type DriveStartInput,
  type DriveSteerInput,
  type DriveTurnResult,
  type GuardedHarnessAdapter,
  type HarnessAdapter,
  type HarnessCapability,
  type HarnessDecidePort,
  type HarnessDescription,
  type HarnessDrivePort,
  type HarnessModelInfo,
  type HarnessObservePort,
  type KnownHarnessCapability,
  type NativeDecisionOutcome,
  type ObservedEventKind,
  type ObservedHarnessEvent,
  type ObservedUsage,
  type ObserveParseError,
  type ObserveResult,
  type ObserveTarget,
  type RawRefResolution,
} from "./types.js";

export { DriftMeter, clampSummaryBytes, sha256Hex } from "./drift-meter.js";

export {
  AutoApproveForbiddenError,
  HarnessContractError,
  assertNoAutoApproveConfig,
  isApprovalOptionKind,
  wrapHarnessAdapter,
  type WrapHarnessAdapterOptions,
} from "./guard.js";

export {
  MAX_RAW_REF_BYTES,
  createJsonlObservePort,
  type JsonlObserverSpec,
} from "./jsonl-observer.js";

export {
  AcpHarnessManifestSchema,
  createConfigDrivenAcpAdapter,
  loadAcpHarnessManifestFile,
  parseAcpHarnessManifest,
  type AcpHarnessManifest,
} from "./acp-config-adapter.js";

export {
  GENERIC_JSONL_MANIFEST,
  HarnessAdapterRegistry,
  createHarnessAdapterRegistry,
  type HarnessAdapterRegistryOptions,
  type ManifestLoadIssue,
} from "./registry.js";

export {
  computeLatencySummary,
  formatReplayScorecard,
  replaySessionDirectory,
  runAdapterContractKit,
  runAdapterDoctor,
  type AdapterContractFixture,
  type AdapterContractReport,
  type AdapterDoctorSummary,
  type ContractCheckItem,
  type LatencySummary,
  type RawRefVerificationSummary,
  type ReplayDirectoryOptions,
  type ReplayScorecard,
} from "./doctor.js";

export {
  formatReplayCliUsage,
  parseReplayCliArgs,
  runReplayCli,
  type ReplayCliArgs,
} from "./replay-cli.js";
