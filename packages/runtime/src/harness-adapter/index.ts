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

export {
  CODING_AGENT_HARNESSES,
  CODING_AGENT_HARNESS_ALIASES,
  PROFILE_DEFAULT_HARNESS,
  VENDOR_HARNESS_SIGNALS,
  type CodingAgentHarness,
  type CodingAgentHostSignalDescriptor,
  type VendorCodingAgentHarness,
} from "./coding-agent-descriptors.js";

export {
  ACP_ADAPTER_DESCRIPTORS,
  ANTIGRAVITY_ACP_DESCRIPTOR,
  CURSOR_ACP_DESCRIPTOR,
  DEFAULT_ATTACH_LOCAL_SESSION_TRANSPORT,
  DEFAULT_CARDLESS_SESSION_HARNESS,
  DEVIN_ACP_DESCRIPTOR,
  GROK_ACP_DESCRIPTOR,
  KIMI_ACP_DESCRIPTOR,
  LIVE_TERMINAL_HARNESS_NAMES,
  MANAGED_LOCAL_SESSION_TRANSPORT_DESCRIPTORS,
  OPENCODE_ACP_DESCRIPTOR,
  acpHarnessForAdapter,
  acpTransportForAdapter,
  foregroundNativeSurfaceForHarness,
  harnessFailsClosedOnUnboundHeldSession,
  harnessSupportsForegroundPlacement,
  harnessUsesTmuxSessionObservation,
  isAttachableManagedLocalSessionTransport,
  isCardlessSessionSpawnTransport,
  isManagedLocalSessionTransport,
  managedLocalSessionTransportDescriptor,
  resolveCardlessHarnessTrustFallback,
  selectCardlessTransportOverride,
  transportAllowsOfflineCandidateReuse,
  transportDefaultSessionPlacement,
  transportSupportsDirectSessionPreparation,
  transportUsesMetadataOnlyProviderSessionId,
  transportUsesThreadId,
  type AcpAdapterDescriptor,
  type AcpAdapterType,
  type CardlessSessionSpawnTransport,
  type CardlessSessionTransport,
  type LiveTerminalHarnessName,
  type ManagedLocalSessionHarness,
  type ManagedLocalSessionTransport,
  type ManagedLocalSessionTransportDescriptor,
} from "./runtime-descriptors.js";

export {
  BROKER_RUNTIME_PROFILES,
  BUILT_IN_HARNESS_CATALOG,
  CODEX_EXECUTABLE_BINARY_NAME,
  DEFAULT_HARNESS_CATALOG_SUPPORT,
  DIRECT_LOCAL_AGENT_TRANSPORTS,
  SUPPORTED_LOCAL_AGENT_HARNESS_IDS,
  isDirectLocalAgentTransport,
  usesCustomCodexExecutableInventory,
  type BrokerRuntimeProfile,
  type DirectLocalAgentTransport,
} from "./catalog-descriptors.js";

export {
  CLAUDE_TRANSCRIPT_FORMAT,
  CODEX_TRANSCRIPT_FORMAT,
  INDEXED_SESSION_HARNESSES,
  SESSION_LOCATOR_HARNESSES,
  defaultAntigravitySessionRoots,
  discoverIndexedSessionRoots,
  dispatchIndexedSessionHarness,
  indexedSessionSidecarKind,
  indexedSessionUsesClaudeProjectMirror,
  isIndexedSessionTranscriptFile,
  normalizeSessionLocatorHarness,
  usesCodexTranscriptFormat,
  type IndexedSessionHarness,
  type IndexedSessionSidecarKind,
} from "./transcript-descriptors.js";

export type {
  AntigravityHubConnection,
  AntigravityModelOption,
  DiscoverAntigravityHubOptions,
} from "./antigravity-hub.js";
export type * from "./harness-links.js";
export type * from "./codex-queue.js";
