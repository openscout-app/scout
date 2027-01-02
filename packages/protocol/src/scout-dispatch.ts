import type { AgentHarness, WakePolicy } from "./actors.js";
import type { AdvertiseScope, DeliveryTransport, MetadataMap, ScoutId } from "./common.js";
import type { AgentRosterDiagnosticCode } from "./agent-roster.js";
import type { RouteAliasDiagnosticCode, RouteAliasResolutionProof, RouteAliasScope } from "./route-aliases.js";

/** `failed`: the runtime refused the ask or could not start it, so there is no invocation. */
export type ScoutDispatchKind = "ambiguous" | "unknown" | "unparseable" | "unavailable" | "failed";

export type ScoutCandidateEndpointState = "online" | "offline" | "unknown";

export type ScoutRouteTargetKind =
  | "agent_id"
  | "agent_label"
  | "existing_handle"
  | "runtime_profile"
  | "route_alias"
  | "target_handle"
  | "session_id"
  | "binding_ref"
  | "project_path"
  | "channel"
  | "broadcast";

export type ScoutRouteAmbiguousPolicy = "reject" | "ask";

export interface ScoutCallerContext {
  actorId?: ScoutId;
  nodeId?: ScoutId;
  displayName?: string;
  handle?: string;
  currentDirectory?: string;
  metadata?: MetadataMap;
}

export type ScoutRouteTarget =
  | { kind: "agent_id"; agentId: ScoutId; value?: string }
  | { kind: "agent_label"; label: string; value?: string }
  | { kind: "existing_handle"; handle: string; value?: string }
  | {
      kind: "runtime_profile";
      profile: string;
      projectPath: string;
      reasoningEffort?: string;
      /**
       * Optional mesh machine to start the runtime profile session on
       * (`scout ask --on <host> --profile opus --project <path>`).
       */
      host?: string;
      value?: string;
    }
  | { kind: "route_alias"; alias: string; scope?: RouteAliasScope; bindingId?: ScoutId; value?: string }
  | { kind: "target_handle"; handle: string; value?: string }
  | {
      kind: "session_id";
      /** Canonical writes use a broker `sess.*` handle. Native ids are legacy resolver inputs only. */
      sessionId: ScoutId;
      harness?: AgentHarness;
      /**
       * Opt-in for native ids: if the session is live outside Scout (e.g. open
       * in the operator's terminal), continue it as a new Scout-owned fork
       * rather than refusing. The receipt's targetSessionId names the fork.
       */
      forkIfLive?: boolean;
      /**
       * Always fork the session, one fork per key, and continue that fork on
       * later deliveries with the same key. Agent threads use the thread's
       * conversation id. Claude only.
       */
      forkKey?: string;
      /**
       * Host part of a `sess.<token>@<host>` or `<nodeId>/<harness>/<id>`
       * address: the broker authority that owns the session. Scopes resolution
       * to that host; it never widens it.
       */
      host?: string;
      /**
       * Optional working-directory hint on the owning host used when waking or
       * resuming a native harness session (`ask` with `targetSessionId` + `projectPath`).
       */
      projectPath?: string;
      value?: string;
    }
  | { kind: "binding_ref"; ref: string; value?: string }
  | {
      kind: "project_path";
      /** The project folder, as it exists on the machine that will run the session. */
      projectPath: string;
      /**
       * The mesh machine to start the session on (`scout ask --on archie`). When set,
       * the path is resolved on that machine only: no local check, no peer ranking.
       */
      host?: string;
      /**
       * With `host: "cloud"`, the provider's environment to start the session in,
       * such as a Codex Cloud environment id. The host's default when absent.
       */
      environment?: string;
      value?: string;
    }
  | { kind: "channel"; channel: string; value?: string }
  | { kind: "broadcast"; value?: string };

export interface ScoutRoutePolicy {
  preferLocalNodeId?: ScoutId;
  ambiguous?: ScoutRouteAmbiguousPolicy;
  allowHistoricalDirectId?: boolean;
  /** @deprecated use allowHistoricalDirectId */
  allowStaleDirectId?: boolean;
}

export type ScoutDispatchUnavailableReason =
  | "manual_wake_required"
  | "retired"
  | "superseded_registration"
  | "session_reference_not_attachable"
  /** @deprecated use superseded_registration or session_reference_not_attachable */
  | "stale_registration"
  | "unknown";

export interface ScoutDispatchCandidate {
  agentId: ScoutId;
  displayName: string;
  label: string;
  authorityNodeId?: ScoutId;
  homeNodeId?: ScoutId;
  advertiseScope?: AdvertiseScope;
  selector?: string | null;
  defaultSelector?: string | null;
  workspace?: string | null;
  node?: string | null;
  projectRoot?: string | null;
  endpointState: ScoutCandidateEndpointState;
  transport?: DeliveryTransport | null;
}

export interface ScoutDispatchUnavailableTarget {
  agentId: ScoutId;
  displayName: string;
  reason: ScoutDispatchUnavailableReason;
  detail: string;
  wakePolicy?: WakePolicy | null;
  endpointState: ScoutCandidateEndpointState;
  transport?: DeliveryTransport | null;
  projectRoot?: string | null;
}

/** Why a target did not resolve: a route alias or a roster code diagnostic. */
export type ScoutDispatchDiagnosticCode = RouteAliasDiagnosticCode | AgentRosterDiagnosticCode;

export interface ScoutDispatchEnvelope {
  kind: ScoutDispatchKind;
  askedLabel: string;
  detail: string;
  candidates: ScoutDispatchCandidate[];
  target?: ScoutDispatchUnavailableTarget;
  dispatchedAt: number;
  dispatcherNodeId: ScoutId;
  diagnosticCode?: ScoutDispatchDiagnosticCode;
  /** Exact-session wake refusal code (session_unknown, session_live_unbound, …). */
  sessionWakeReason?: string;
  aliasResolution?: RouteAliasResolutionProof;
}

export interface ScoutDispatchRecord extends ScoutDispatchEnvelope {
  id: ScoutId;
  invocationId?: ScoutId;
  conversationId?: ScoutId;
  requesterId?: ScoutId;
  /** What was asked, for an ask that has no invocation. Absent on older records. */
  request?: ScoutDispatchRequest;
}

export interface ScoutDispatchRequest {
  requestId?: ScoutId;
  /** `consult` is an ask; `tell` is an FYI, which is never a task. */
  intent: "consult" | "tell";
  /** The request text; a long one is cut and ends in "…". */
  body: string;
  projectPath?: string;
  harness?: string;
  model?: string;
}
