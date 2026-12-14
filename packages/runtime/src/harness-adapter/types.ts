/**
 * Canonical 3-port HarnessAdapter seam for OpenScout.
 *
 * Core protocol and runtime code talks only to this interface — never to
 * harness-specific branches or model-name switches. Each port (`observe`,
 * `drive`, `decide`) is optional so read-only observers, drive-only engines,
 * and full harnesses all share one uniform contract.
 */

export const MAX_OBSERVED_SUMMARY_BYTES = 512;

export type KnownHarnessCapability =
  | "observe.tail"
  | "observe.replay"
  | "drive.start"
  | "drive.resume"
  | "drive.send"
  | "drive.steer"
  | "drive.interrupt"
  | "drive.stop"
  | "resume.exact"
  | "decide.permission";

/** Open capability string so future harnesses can advertise new features without core edits. */
export type HarnessCapability = KnownHarnessCapability | (string & {});

export interface HarnessModelInfo {
  readonly id: string;
  readonly label?: string;
  readonly contextWindow?: number;
  readonly default?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HarnessDescription {
  readonly id: string;
  readonly displayName: string;
  readonly version: string | null;
  readonly transport: string;
  readonly capabilities: readonly HarnessCapability[];
  readonly models: readonly HarnessModelInfo[];
  readonly available: boolean;
  readonly detail?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Adapter-opaque pointer to the original native record on disk or in a harness store.
 * Core never interprets `locator`; resolution always passes through `resolveRawRef`.
 */
export interface AdapterRawRef {
  readonly adapterId: string;
  readonly kind: string;
  readonly locator: Readonly<Record<string, unknown>>;
  /** Lowercase hex SHA-256 of the raw record payload at observation time. */
  readonly sha256: string;
  /** Optional file/store generation guard (e.g. mtime+size or row version). */
  readonly generation?: number | string;
}

export type RawRefResolution =
  | {
      readonly ok: true;
      readonly content: unknown;
      readonly sha256: string;
      readonly generation?: number | string;
    }
  | {
      readonly ok: false;
      readonly reason: "stale" | "not_found" | "adapter_mismatch" | "forbidden";
      readonly detail?: string;
    };

export type ObservedEventKind =
  | "user"
  | "assistant"
  | "tool"
  | "tool-result"
  | "system"
  | "decision"
  | "other";

export interface ObservedUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly totalTokens?: number;
}

export interface ObservedHarnessEvent {
  readonly cursor: string;
  readonly ts: number;
  readonly kind: ObservedEventKind;
  /** Strictly bounded to <= 512 UTF-8 bytes by the seam wrapper. */
  readonly summary: string;
  readonly model?: string;
  readonly usage?: ObservedUsage;
  /** Native record discriminator; required to populate the drift meter when kind === "other". */
  readonly nativeType?: string;
  readonly rawRef: AdapterRawRef;
}

export interface ObserveParseError {
  readonly source: string;
  readonly line?: number;
  readonly offset?: number;
  readonly message: string;
}

export interface DriftSnapshot {
  readonly totalEvents: number;
  readonly unknownEvents: number;
  readonly unknownRatio: number;
  readonly unknownByNativeType: Readonly<Record<string, number>>;
}

export interface ObserveTarget {
  readonly path?: string;
  readonly sessionId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly raw?: unknown;
}

export interface ObserveResult {
  readonly events: readonly ObservedHarnessEvent[];
  readonly nextCursor?: string;
  readonly parseErrors: readonly ObserveParseError[];
  readonly drift?: DriftSnapshot;
}

export interface HarnessObservePort {
  /** Read normalized events from a session file, store, or cursor without mutating source data. */
  observe(target: ObserveTarget): Promise<ObserveResult> | ObserveResult;
  /** Resolve an adapter-opaque rawRef with mandatory sha256 / generation verification. */
  resolveRawRef(ref: AdapterRawRef): Promise<RawRefResolution> | RawRefResolution;
  /** Optional streaming tail for live out-of-loop observation. */
  tail?(target: ObserveTarget): AsyncIterable<ObservedHarnessEvent>;
  /** Optional file filter used by directory replay sweeps. */
  supportsFile?(filePath: string): boolean;
}

export interface DriveStartInput {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriveResumeInput {
  readonly cwd: string;
  readonly nativeSessionId: string;
  readonly sessionId?: string;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriveSessionHandle {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriveMessageInput {
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriveSteerInput {
  readonly instruction: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriveTurnResult {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly output: string;
  readonly status: "completed" | "interrupted" | "steered" | "failed";
  readonly model?: string;
  readonly usage?: ObservedUsage;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HarnessDrivePort {
  start(input: DriveStartInput): Promise<DriveSessionHandle>;
  resume(input: DriveResumeInput): Promise<DriveSessionHandle>;
  send(sessionId: string, input: DriveMessageInput): Promise<DriveTurnResult>;
  steer?(sessionId: string, input: DriveSteerInput): Promise<DriveTurnResult | void>;
  interrupt?(sessionId: string): Promise<void>;
  stop(sessionId: string): Promise<void>;
}

/** One canonical permission outcome shared across every harness. */
export type CoreDecision = "allow_once" | "allow_scope" | "deny";

export interface CoreDecisionRequest {
  readonly requestId: string;
  readonly adapterId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly summary: string;
  readonly toolName?: string;
  readonly scopeHint?: string;
  readonly allowedDecisions: readonly CoreDecision[];
  readonly nativeLabels?: Readonly<Partial<Record<CoreDecision, string>>>;
  readonly raw?: unknown;
}

export interface NativeDecisionOutcome {
  readonly requestId: string;
  readonly decision: CoreDecision;
  readonly nativeAction: string;
  readonly payload?: unknown;
}

export type DecisionResponder = (
  request: CoreDecisionRequest,
) => Promise<CoreDecision> | CoreDecision;

export interface HarnessDecidePort {
  /** Translate a harness-native approval prompt into one canonical decision request. */
  translatePrompt(nativePrompt: unknown): CoreDecisionRequest;
  /** Translate a core decision back into the harness-native response. */
  applyDecision(
    request: CoreDecisionRequest,
    decision: CoreDecision,
  ): Promise<NativeDecisionOutcome> | NativeDecisionOutcome;
  /** Subscribe to live approval requests emitted by the harness; returns an unsubscribe fn. */
  onDecisionRequest?(responder: DecisionResponder): () => void;
  /** Invariant: adapters must never enable auto-approval. */
  readonly autoApprove?: never;
}

export interface HarnessAdapter {
  readonly id: string;
  describe(): Promise<HarnessDescription>;
  readonly observe?: HarnessObservePort;
  readonly drive?: HarnessDrivePort;
  readonly decide?: HarnessDecidePort;
  /** Convenience alias for `observe.resolveRawRef(ref)` when implemented. */
  resolveRawRef?(ref: AdapterRawRef): Promise<RawRefResolution> | RawRefResolution;
  /** Optional static metadata inspected by the boundary guard. */
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface GuardedHarnessAdapter extends HarnessAdapter {
  /** Always present on guarded adapters; delegates to the observe port with integrity checks. */
  resolveRawRef(ref: AdapterRawRef): Promise<RawRefResolution>;
  /** Live drift meter tracking unknown native records (`kind: "other"`) across observe calls. */
  getDriftSnapshot(): DriftSnapshot;
  /** Reset the live drift meter counters. */
  resetDrift(): void;
  /**
   * Process a native approval prompt strictly through an explicit DecisionResponder.
   * Never auto-approves: if no responder is supplied or the decision is invalid, fails closed to "deny".
   */
  resolveDecision(
    nativePrompt: unknown,
    responder?: DecisionResponder,
  ): Promise<{ request: CoreDecisionRequest; outcome: NativeDecisionOutcome }>;
}
