// @openscout/core — Core types and interfaces.
// Zero hardcoded harness names, transport names, or surface names.

export type SessionStatus = "live" | "idle" | "closed" | "unknown";

export type FlightState =
  | "reserved"
  | "dispatched"
  | "running"
  | "waiting"
  | "delivered"
  | "completed"
  | "failed"
  | "cancelled"
  | "uncertain";

export type GateKind = "permission" | "question" | "decision";

export type GateState = "open" | "answered" | "denied" | "expired" | "cancelled";

export type DeliveryState = "pending" | "leased" | "acked" | "failed";

export type SurfaceTier = "protocol" | "terminal" | "gui";

export type ActivityState = "idle" | "busy" | "waiting" | "unknown";

export type DeliveryMode = "submit" | "steer" | "queue" | "draft" | "fork" | "new";

export type SandboxProfile = "read-only" | "workspace-write" | "danger-full-access";

export type TrustState = "trusted" | "pending" | "revoked";

export interface SessionPolicy {
  readonly sandbox?: SandboxProfile;
  readonly allowedPaths?: readonly string[];
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly autoApproveTools?: boolean;
}

export interface RuntimeConfig {
  readonly model?: string;
  readonly systemPrompt?: string;
  readonly reasoningEffort?: "none" | "low" | "medium" | "high" | "max";
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface Session {
  readonly id: string;
  readonly authorityNode: string;
  readonly harness: string;
  readonly nativeId: string | null;
  readonly nativeHome: string | null;
  readonly forkedFrom: string | null;
  readonly agentId: string | null;
  readonly projectDir: string;
  readonly status: SessionStatus;
  readonly policy: SessionPolicy;
  readonly requestedRuntime: RuntimeConfig;
  readonly observedRuntime: RuntimeConfig;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface Agent {
  readonly id: string;
  readonly name: string;
  readonly harness: string;
  readonly projectDir: string;
  readonly runtime: RuntimeConfig;
  readonly policy: SessionPolicy;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface Route {
  readonly id: string;
  readonly fromId: string;
  readonly alias: string;
  readonly targetKind: "session" | "agent" | "peer";
  readonly targetId: string;
  readonly priority: number;
  readonly createdAt: number;
}

export interface Message {
  readonly id: string;
  readonly conversationId: string;
  readonly sessionId: string | null;
  readonly senderId: string;
  readonly role: "user" | "assistant" | "system";
  readonly body: string;
  readonly mode: DeliveryMode;
  readonly replyTo: string | null;
  readonly requestId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface Flight {
  readonly id: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly senderId: string;
  readonly requestId: string | null;
  readonly requestHash: string | null;
  readonly ownerEpoch: string;
  readonly adapterId: string | null;
  readonly nativeTurnId: string | null;
  readonly parentFlightId: string | null;
  readonly state: FlightState;
  readonly output: string | null;
  readonly errorCode: ErrorCode | null;
  readonly errorMessage: string | null;
  readonly startedAt: number;
  readonly dispatchedAt: number | null;
  readonly acceptedAt: number | null;
  readonly finishedAt: number | null;
}

export interface GateOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface Gate {
  readonly id: string;
  readonly flightId: string;
  readonly sessionId: string;
  readonly kind: GateKind;
  readonly prompt: string;
  readonly options: readonly GateOption[];
  readonly state: GateState;
  readonly answer: GateAnswer | null;
  readonly answeredBy: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export interface GateAnswer {
  readonly decision?: "approve" | "deny";
  readonly scope?: "once" | "always";
  readonly selected?: readonly string[];
  readonly text?: string;
  readonly reason?: string;
}

export interface DeliveryRecord {
  readonly id: string;
  readonly messageId: string;
  readonly recipientId: string;
  readonly state: DeliveryState;
  readonly leaseUntil: number | null;
  readonly ackedAt: number | null;
  readonly createdAt: number;
}

export interface ChangeEntry {
  readonly seq: number;
  readonly epoch: string;
  readonly collection: "sessions" | "agents" | "routes" | "messages" | "flights" | "gates" | "deliveries" | "peers";
  readonly entityId: string;
  readonly rev: number;
  readonly op: "upsert" | "delete";
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly at: number;
}

export interface Peer {
  readonly nodeId: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly trustState: TrustState;
  readonly lastSeenAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

// ---------------------------------------------------------------------------
// Targets, requests, and normalized requests
// ---------------------------------------------------------------------------

export type SessionTarget =
  | { readonly kind: "session"; readonly id: string; readonly host?: string }
  | { readonly kind: "native"; readonly id: string; readonly harness?: string; readonly host?: string }
  | { readonly kind: "agent"; readonly id: string; readonly host?: string; readonly session?: "active" | "new" }
  | { readonly kind: "project"; readonly dir: string; readonly harness?: string; readonly host?: string };

export interface SurfaceSelection {
  readonly adapterId: string;
  readonly location?: string;
}

export interface DeliveryRequest {
  readonly target: SessionTarget;
  readonly body: string;
  readonly mode?: DeliveryMode;
  readonly senderId: string;
  readonly requestId?: string;
  readonly conversationId?: string;
  readonly harness?: string;
  readonly surface?: SurfaceSelection;
  readonly policy?: Partial<SessionPolicy>;
  readonly runtime?: Partial<RuntimeConfig>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export interface NormalizedDeliveryRequest {
  readonly target: SessionTarget;
  readonly body: string;
  readonly mode: DeliveryMode;
  readonly senderId: string;
  readonly requestId: string | null;
  readonly requestHash: string;
  readonly conversationId: string | null;
  readonly harness: string | null;
  readonly surface: SurfaceSelection | null;
  readonly policy: Partial<SessionPolicy>;
  readonly runtime: Partial<RuntimeConfig>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number | null;
}

export interface ControlRequest {
  readonly target: SessionTarget;
  readonly action: "interrupt" | "close" | "answer";
  readonly senderId: string;
  readonly gateId?: string;
  readonly answer?: GateAnswer;
  readonly reason?: string;
}

export interface FyiRequest {
  readonly conversationId: string;
  readonly senderId: string;
  readonly recipients: readonly string[];
  readonly body: string;
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface FyiResult {
  readonly ok: true;
  readonly message: Message;
  readonly deliveries: readonly DeliveryRecord[];
}

// ---------------------------------------------------------------------------
// Step 1: Find / Identify Session
// ---------------------------------------------------------------------------

export interface ResolvedSession {
  readonly session: Session;
  readonly matchedBy: string;
  readonly isRemote: boolean;
  readonly isNew: boolean;
  readonly candidateNativeId?: string;
  readonly candidateHarness?: string;
  readonly candidateProjectDir?: string;
}

export type ResolveOutcome =
  | { readonly status: "resolved"; readonly resolved: ResolvedSession }
  | { readonly status: "ambiguous"; readonly candidates: readonly Session[]; readonly reason: string }
  | { readonly status: "not_found"; readonly reason: string };

export interface SessionResolverContext {
  readonly localNodeId: string;
  readonly localAliases: readonly string[];
  readonly readOnly: boolean;
  readonly defaultHarness: string | null;
}

export interface SessionResolver {
  readonly id: string;
  readonly priority: number;
  resolve(target: SessionTarget, ctx: SessionResolverContext): Promise<ResolveOutcome | null>;
}

// ---------------------------------------------------------------------------
// Step 2: Identify Harness
// ---------------------------------------------------------------------------

export interface HarnessIdentity {
  readonly harness: string;
  readonly confidence: "explicit" | "verified" | "inferred";
  readonly nativeId: string | null;
  readonly nativeHome: string | null;
  readonly resumable: boolean;
  readonly livePids: readonly number[];
  readonly externalLivePids: readonly number[];
  readonly blockedReason?: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly location?: string;
  };
  readonly runtimeHints?: Readonly<Record<string, unknown>>;
}

export interface HarnessProvider {
  readonly harness: string;
  identify(session: Session, req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null>;
  isInstalled?(): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Step 3: Apply Adapter (Unified single-adapter-per-transport model)
// ---------------------------------------------------------------------------

export interface AdapterCapabilities {
  readonly canResume: boolean;
  readonly canSpawn: boolean;
  readonly canFork: boolean;
  readonly canSteer: boolean;
  readonly canQueue: boolean;
  readonly canDraft: boolean;
  readonly canAnswer: boolean;
  readonly canInterrupt: boolean;
  readonly canClose: boolean;
}

export interface SurfaceChoice {
  readonly adapterId: string;
  readonly surfaceTier: SurfaceTier;
  readonly location: string;
  readonly activity: ActivityState;
  readonly pid?: number;
}

export interface AdapterHandle {
  readonly adapterId: string;
  readonly harness: string;
  readonly surfaceTier: SurfaceTier;
  readonly sessionId: string;
  readonly nativeId: string | null;
  readonly location: string;
  readonly activity: ActivityState;
  readonly pid?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type AdapterProbeResult =
  | { readonly state: "live"; readonly handle: AdapterHandle }
  | { readonly state: "cold" }
  | { readonly state: "unavailable"; readonly reason: string; readonly location?: string }
  | { readonly state: "conflict"; readonly reason: string; readonly surfaces: readonly SurfaceChoice[] };

export interface LaunchConstraints {
  readonly sandbox?: SandboxProfile;
  readonly allowedPaths?: readonly string[];
  readonly autoApproveTools?: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export interface AdapterOpenInput {
  readonly session: Session;
  readonly identity: HarnessIdentity;
  readonly mode: DeliveryMode;
  readonly runtime: RuntimeConfig;
  readonly policy: SessionPolicy;
  readonly constraints: LaunchConstraints;
  readonly location?: string;
}

export interface AdapterSendInput {
  readonly flightId: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly body: string;
  readonly mode: DeliveryMode;
  readonly senderId: string;
  readonly runtime: RuntimeConfig;
  readonly policy: SessionPolicy;
  readonly constraints: LaunchConstraints;
  readonly beforeWrite: () => Promise<void>;
}

export type AdapterSendResult =
  | {
      readonly accepted: true;
      readonly nativeTurnId?: string | null;
      readonly nativeId?: string | null;
      readonly immediateOutput?: string | null;
      /** True when input was delivered to a fire-and-forget surface (channel/steer/queue) with no turn output stream. */
      readonly deliveredOnly?: boolean;
      readonly immediateComplete?: boolean;
    }
  | {
      readonly accepted: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly nothingSent: boolean;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export type TurnEvent =
  | { readonly type: "bound"; readonly nativeId: string; readonly nativeHome?: string | null; readonly observedRuntime?: Partial<RuntimeConfig> }
  | { readonly type: "accepted"; readonly nativeTurnId?: string | null }
  | { readonly type: "delta"; readonly text: string }
  | {
      readonly type: "waiting";
      readonly gateId: string;
      readonly kind: GateKind;
      readonly prompt: string;
      readonly options?: readonly GateOption[];
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "ended";
      readonly status: "completed" | "failed" | "cancelled";
      readonly output?: string | null;
      readonly errorCode?: ErrorCode;
      readonly errorMessage?: string;
      readonly nativeId?: string | null;
      readonly observedRuntime?: Partial<RuntimeConfig>;
    };

export type TurnEventSink = (event: TurnEvent) => void;

export interface DeliveryAdapter {
  readonly id: string;
  readonly harness: string;
  readonly surfaceTier: SurfaceTier;
  readonly priority: number;
  readonly capabilities: AdapterCapabilities;

  probe(session: Session, identity: HarnessIdentity): Promise<AdapterProbeResult>;
  open?(input: AdapterOpenInput): Promise<AdapterHandle>;
  send(handle: AdapterHandle, input: AdapterSendInput, sink: TurnEventSink): Promise<AdapterSendResult>;
  answer?(handle: AdapterHandle, gateId: string, answer: GateAnswer): Promise<void>;
  interrupt?(handle: AdapterHandle, nativeTurnId?: string | null): Promise<void>;
  close?(handle: AdapterHandle): Promise<void>;
  shutdown?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Guards (Policy enforcement — tighten-only, fail-closed)
// ---------------------------------------------------------------------------

export interface GuardContext {
  readonly session: Session;
  readonly identity: HarnessIdentity;
  readonly adapter: DeliveryAdapter;
  readonly handle: AdapterHandle | null;
  readonly request: NormalizedDeliveryRequest;
  readonly effectivePolicy: SessionPolicy;
}

export type GuardDecision =
  | { readonly allow: true; readonly constraints?: LaunchConstraints }
  | {
      readonly allow: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly hint?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export interface DeliveryGuard {
  readonly id: string;
  readonly priority: number;
  check(ctx: GuardContext): Promise<GuardDecision>;
}

// ---------------------------------------------------------------------------
// Step 4: Errors & Traces
// ---------------------------------------------------------------------------

export type ErrorCode =
  | "session_not_found"
  | "ambiguous_session"
  | "ambiguous_harness"
  | "harness_mismatch"
  | "harness_required"
  | "unsupported_harness"
  | "no_adapter"
  | "surface_unavailable"
  | "multiple_surfaces"
  | "live_session_not_attachable"
  | "session_busy"
  | "session_waiting"
  | "activity_unknown"
  | "mode_unsupported"
  | "policy_denied"
  | "gate_not_found"
  | "gate_already_resolved"
  | "identity_conflict"
  | "turn_failed"
  | "cancelled"
  | "uncertain_delivery"
  | "remote_unavailable"
  | "remote_rejected"
  | "invalid_request"
  | "internal_error";

export interface DispatchError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly hint?: string;
  readonly retryable: boolean;
  readonly nothingSent: boolean;
  readonly uncertain: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface TraceStep {
  readonly stage: "normalize" | "resolve" | "identify" | "select" | "guard" | "open" | "reserve" | "deliver" | "mesh" | "error";
  readonly actor: string;
  readonly outcome: string;
  readonly durationMs: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface DispatchTrace {
  readonly traceId: string;
  readonly startedAt: number;
  readonly steps: readonly TraceStep[];
}

export type DispatchResult =
  | {
      readonly ok: true;
      readonly session: Session;
      readonly message: Message;
      readonly flight: Flight;
      readonly adapterId: string;
      readonly replayed: boolean;
      readonly trace: DispatchTrace;
    }
  | {
      readonly ok: false;
      readonly error: DispatchError;
      readonly session?: Session;
      readonly flight?: Flight;
      readonly trace: DispatchTrace;
    };

export interface InspectResult {
  readonly ok: boolean;
  readonly session?: Session;
  readonly identity?: HarnessIdentity;
  readonly probes: readonly {
    readonly adapterId: string;
    readonly surfaceTier: SurfaceTier;
    readonly canSpawn?: boolean;
    readonly state: AdapterProbeResult["state"];
    readonly handle?: AdapterHandle;
    readonly reason?: string;
    readonly surfaces?: readonly SurfaceChoice[];
  }[];
  readonly openGates: readonly Gate[];
  readonly activeFlight?: Flight;
  readonly error?: DispatchError;
  readonly trace: DispatchTrace;
}

export interface ControlResult {
  readonly ok: boolean;
  readonly session?: Session;
  readonly gate?: Gate;
  readonly error?: DispatchError;
  readonly trace: DispatchTrace;
}

// ---------------------------------------------------------------------------
// Remote Forwarder (implemented by @openscout/mesh, optional in core)
// ---------------------------------------------------------------------------

export interface RemoteForwarder {
  forwardDispatch(peer: Peer, req: NormalizedDeliveryRequest, trace: DispatchTrace): Promise<DispatchResult>;
  forwardInspect(peer: Peer, target: SessionTarget): Promise<InspectResult>;
  forwardControl(peer: Peer, req: ControlRequest): Promise<ControlResult>;
  forwardWait?(peer: Peer, flightId: string, timeoutMs: number): Promise<Flight | null>;
}

// ---------------------------------------------------------------------------
// HTTP Route Extensions (for plugins like @openscout/mesh — zero hardcoding in core)
// ---------------------------------------------------------------------------

export interface HttpRouteContext {
  readonly req: Request;
  readonly url: URL;
  readonly method: string;
  readonly pathname: string;
}

export type HttpRouteHandler = (ctx: HttpRouteContext) => Promise<Response | null>;

// ---------------------------------------------------------------------------
// Runtime Plugins (Pi-style composition)
// ---------------------------------------------------------------------------

export interface RuntimePlugin {
  readonly id: string;
  register(registry: RegistryRegistrar): void;
  shutdown?(): Promise<void>;
}

export interface RegistryRegistrar {
  registerResolver(resolver: SessionResolver): void;
  registerProvider(provider: HarnessProvider): void;
  registerAdapter(adapter: DeliveryAdapter): void;
  registerGuard(guard: DeliveryGuard): void;
  registerHttpHandler?(handler: HttpRouteHandler): void;
}
