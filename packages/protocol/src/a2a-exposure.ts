/**
 * Scoped A2A URL grammar, immutable workload-bound exposure policies, and
 * fail-closed access mapping for `https://a2a.openscout.app`.
 *
 * Pure and runtime-agnostic: runs identically in the local broker, CLI,
 * browsers, and edge workers.
 */

import {
  can,
  type AccessAction,
  type AccessChecks,
  type AccessDecision,
  type AccessTurn,
  type HostResource,
  type Principal,
} from "./access-evaluator.js";
import { A2A_JSON_RPC_METHODS, A2A_LEGACY_JSON_RPC_METHODS } from "./a2a.js";
import { isValidWorkloadId, isValidWorkloadIssuerUrl } from "./workload-grant.js";

export const CANONICAL_A2A_ORIGIN = "https://a2a.openscout.app" as const;
export const CANONICAL_A2A_AUDIENCE = "https://a2a.openscout.app" as const;
export const CANONICAL_A2A_TOKEN_ENDPOINT = `${CANONICAL_A2A_ORIGIN}/oauth/token` as const;

export const AGENT_EXPOSURE_SCOPES = ["machine", "owner", "team", "global"] as const;
export type AgentExposureScope = (typeof AGENT_EXPOSURE_SCOPES)[number];

export const AGENT_EXECUTION_POSTURES = [
  "read-only",
  "approve-on-effect",
  "sandboxed",
  "auto",
] as const;
export type AgentExecutionPosture = (typeof AGENT_EXECUTION_POSTURES)[number];

export const AGENT_CARD_VISIBILITIES = ["private", "members", "public"] as const;
export type AgentCardVisibility = (typeof AGENT_CARD_VISIBILITIES)[number];

export const AGENT_OFFLINE_QUEUE_MODES = ["hub", "reject"] as const;
export type AgentOfflineQueueMode = (typeof AGENT_OFFLINE_QUEUE_MODES)[number];

export const A2A_OAUTH_SCOPES = ["a2a:discover", "a2a:request", "a2a:read-own"] as const;
export type A2AOAuthScope = (typeof A2A_OAUTH_SCOPES)[number];

const A2A_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const RESERVED_A2A_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  "health",
  "healthz",
  "oauth",
  "auth",
  "login",
  "device",
  "w",
  "t",
  "u",
  "v1",
  "api",
  "admin",
  "internal",
  "console",
  "mcp",
  "a2a",
  "assets",
  "static",
  ".well-known",
]);

export interface AgentExposurePolicy {
  /** Immutable workload identifier (`wl_...`) anchoring grants, ACLs, and revocations. */
  workloadId: string;
  /** Concentric reachability scope. Defaults to `"machine"` (never leaves the host). */
  scope: AgentExposureScope;
  /** Team slug, required when `scope === "team"`. */
  teamId?: string;
  /** Owner handle for `/@{owner}/{agent}` URLs. */
  ownerHandle?: string;
  /** Optional node slug when pinning `/@{owner}/{node}/{agent}`. */
  node?: string;
  /** Mutable human-readable agent slug within the owner or team namespace. */
  slug?: string;
  /** Controls who may fetch `GET .../card`. */
  cardVisibility: AgentCardVisibility;
  /** Execution boundary enforced locally when work arrives from this scope. */
  posture: AgentExecutionPosture;
  /** Explicit WAG issuer URLs permitted for cross-org / global calls. */
  allowedIssuers?: string[];
  /** Optional explicit WAG `sub` allowlist. */
  allowedSubjects?: string[];
  /** Whether offline asks queue durably in Hub (`"hub"`) or fail fast (`"reject"`). */
  offlineQueue: AgentOfflineQueueMode;
  /** Optional maximum queued task lifetime in seconds. */
  maxTaskTtlSeconds?: number;
}

export type ScopedA2ARoute =
  | {
      kind: "owner";
      owner: string;
      node?: string;
      agent: string;
      surface: "rpc" | "card";
    }
  | {
      kind: "team";
      team: string;
      agent: string;
      surface: "rpc" | "card";
    }
  | {
      kind: "workload";
      workloadId: string;
      surface: "rpc" | "card";
    };

export interface AgentExposureValidationResult {
  valid: boolean;
  errors: string[];
}

export function isValidA2ASlug(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!A2A_SLUG_PATTERN.test(value)) return false;
  if (value.includes("..")) return false;
  return true;
}

export function isReservedA2ARootSegment(value: string): boolean {
  return RESERVED_A2A_ROOT_SEGMENTS.has(value.toLowerCase());
}

export function isAgentExposureScope(value: unknown): value is AgentExposureScope {
  return typeof value === "string" && (AGENT_EXPOSURE_SCOPES as readonly string[]).includes(value);
}

export function isAgentExecutionPosture(value: unknown): value is AgentExecutionPosture {
  return typeof value === "string" && (AGENT_EXECUTION_POSTURES as readonly string[]).includes(value);
}

export function isAgentCardVisibility(value: unknown): value is AgentCardVisibility {
  return typeof value === "string" && (AGENT_CARD_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * Only `owner`, `team`, and `global` targets may ever be registered on the edge.
 * `machine`-scoped agents remain strictly host-local.
 */
export function isEdgeRoutableScope(scope: AgentExposureScope): boolean {
  return scope === "owner" || scope === "team" || scope === "global";
}

export function defaultAgentExposurePolicy(workloadId: string): AgentExposurePolicy {
  return {
    workloadId,
    scope: "machine",
    cardVisibility: "private",
    posture: "approve-on-effect",
    offlineQueue: "reject",
  };
}

export function validateAgentExposurePolicy(
  policy: Partial<AgentExposurePolicy> | null | undefined,
): AgentExposureValidationResult {
  const errors: string[] = [];
  if (!policy || typeof policy !== "object") {
    return { valid: false, errors: ["exposure policy is required"] };
  }
  if (!isValidWorkloadId(policy.workloadId)) {
    errors.push("workloadId must be a valid immutable wl_ identifier");
  }
  if (!isAgentExposureScope(policy.scope)) {
    errors.push(`scope must be one of: ${AGENT_EXPOSURE_SCOPES.join(", ")}`);
  }
  if (!isAgentCardVisibility(policy.cardVisibility)) {
    errors.push(`cardVisibility must be one of: ${AGENT_CARD_VISIBILITIES.join(", ")}`);
  }
  if (!isAgentExecutionPosture(policy.posture)) {
    errors.push(`posture must be one of: ${AGENT_EXECUTION_POSTURES.join(", ")}`);
  }
  if (policy.offlineQueue !== "hub" && policy.offlineQueue !== "reject") {
    errors.push(`offlineQueue must be one of: ${AGENT_OFFLINE_QUEUE_MODES.join(", ")}`);
  }

  if (policy.scope === "machine") {
    if (policy.cardVisibility && policy.cardVisibility !== "private") {
      errors.push("machine-scoped agents must use cardVisibility 'private'");
    }
    if (policy.offlineQueue === "hub") {
      errors.push("machine-scoped agents cannot enable hub offlineQueue");
    }
  }

  if (policy.scope === "owner" && policy.cardVisibility === "public") {
    errors.push("owner-scoped agents cannot use public cardVisibility; use scope 'global' explicitly");
  }

  if (policy.scope === "team") {
    if (!isValidA2ASlug(policy.teamId) || isReservedA2ARootSegment(policy.teamId)) {
      errors.push("team-scoped agents require a valid non-reserved teamId slug");
    }
    if (policy.cardVisibility === "public") {
      errors.push("team-scoped agents cannot use public cardVisibility; use scope 'global' explicitly");
    }
  } else if (policy.teamId !== undefined) {
    if (!isValidA2ASlug(policy.teamId) || isReservedA2ARootSegment(policy.teamId)) {
      errors.push("teamId must be a valid non-reserved slug");
    }
  }

  if (policy.ownerHandle !== undefined) {
    if (!isValidA2ASlug(policy.ownerHandle) || isReservedA2ARootSegment(policy.ownerHandle)) {
      errors.push("ownerHandle must be a valid non-reserved slug");
    }
  }

  if (policy.node !== undefined && !isValidA2ASlug(policy.node)) {
    errors.push("node must be a valid lowercase slug");
  }

  if (policy.slug !== undefined && !isValidA2ASlug(policy.slug)) {
    errors.push("slug must be a valid lowercase slug");
  }

  if (policy.allowedIssuers !== undefined) {
    if (!Array.isArray(policy.allowedIssuers)) {
      errors.push("allowedIssuers must be an array of HTTPS issuer URLs");
    } else {
      for (const issuer of policy.allowedIssuers) {
        if (!isValidWorkloadIssuerUrl(issuer)) {
          errors.push(`invalid WAG issuer URL: ${String(issuer)}`);
        }
      }
    }
  }

  if (policy.allowedSubjects !== undefined) {
    if (!Array.isArray(policy.allowedSubjects) || policy.allowedSubjects.some((s) => typeof s !== "string" || !s.trim())) {
      errors.push("allowedSubjects must be an array of non-empty subject strings");
    }
  }

  if (policy.maxTaskTtlSeconds !== undefined) {
    if (!Number.isInteger(policy.maxTaskTtlSeconds) || policy.maxTaskTtlSeconds <= 0 || policy.maxTaskTtlSeconds > 7 * 24 * 3600) {
      errors.push("maxTaskTtlSeconds must be an integer between 1 and 604800");
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Canonical opaque workload URL (`https://a2a.openscout.app/w/{workloadId}`).
 * Survives slug renames and never reveals human-readable handles.
 */
export function buildCanonicalWorkloadA2AUrl(
  workloadId: string,
  origin: string = CANONICAL_A2A_ORIGIN,
): string {
  if (!isValidWorkloadId(workloadId)) {
    throw new Error(`Invalid workloadId: ${workloadId}`);
  }
  const base = origin.replace(/\/+$/, "");
  return `${base}/w/${workloadId}`;
}

/**
 * Build the primary scoped A2A endpoint URL for an edge-routable exposure policy.
 * Returns `null` for `machine`-scoped policies (which have no edge URL).
 */
export function buildScopedA2AUrl(
  policy: AgentExposurePolicy,
  origin: string = CANONICAL_A2A_ORIGIN,
): string | null {
  if (!isEdgeRoutableScope(policy.scope)) {
    return null;
  }
  const base = origin.replace(/\/+$/, "");
  if (policy.scope === "team" && policy.teamId && policy.slug) {
    return `${base}/t/${policy.teamId}/${policy.slug}`;
  }
  if ((policy.scope === "owner" || policy.scope === "global") && policy.ownerHandle && policy.slug) {
    if (policy.node) {
      return `${base}/@${policy.ownerHandle}/${policy.node}/${policy.slug}`;
    }
    return `${base}/@${policy.ownerHandle}/${policy.slug}`;
  }
  return buildCanonicalWorkloadA2AUrl(policy.workloadId, base);
}

export function buildScopedA2ACardUrl(
  policy: AgentExposurePolicy,
  origin: string = CANONICAL_A2A_ORIGIN,
): string | null {
  const endpointUrl = buildScopedA2AUrl(policy, origin);
  return endpointUrl ? `${endpointUrl}/card` : null;
}

/**
 * Parse a pathname on `a2a.openscout.app` into a canonical scoped route.
 * Fails closed (`null`) on path traversal, encoded separators, uppercase slugs,
 * reserved segments, or unrecognized prefixes.
 */
export function parseScopedA2APath(pathname: string): ScopedA2ARoute | null {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) {
    return null;
  }
  if (pathname.includes("\\") || pathname.includes("\0") || pathname.includes("..") || /%2f|%5c|%00/i.test(pathname)) {
    return null;
  }
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (trimmed.includes("//")) {
    return null;
  }

  let surface: "rpc" | "card" = "rpc";
  let basePath = trimmed;
  if (trimmed.endsWith("/.well-known/agent-card.json")) {
    surface = "card";
    basePath = trimmed.slice(0, -"/.well-known/agent-card.json".length);
  } else if (trimmed.endsWith("/card")) {
    surface = "card";
    basePath = trimmed.slice(0, -"/card".length);
  }

  const segments = basePath.split("/").filter(Boolean);
  if (segments.length < 2 || segments.length > 3) {
    return null;
  }

  const first = segments[0]!;

  // /w/{workloadId}
  if (first === "w") {
    if (segments.length !== 2) return null;
    const workloadId = segments[1]!;
    if (!isValidWorkloadId(workloadId)) return null;
    return { kind: "workload", workloadId, surface };
  }

  // /t/{team}/{agent}
  if (first === "t") {
    if (segments.length !== 3) return null;
    const team = segments[1]!;
    const agent = segments[2]!;
    if (!isValidA2ASlug(team) || isReservedA2ARootSegment(team) || !isValidA2ASlug(agent)) {
      return null;
    }
    return { kind: "team", team, agent, surface };
  }

  // /@{owner}/{agent} or /@{owner}/{node}/{agent}
  if (first.startsWith("@")) {
    const owner = first.slice(1);
    if (!isValidA2ASlug(owner) || isReservedA2ARootSegment(owner)) {
      return null;
    }
    if (segments.length === 2) {
      const agent = segments[1]!;
      if (!isValidA2ASlug(agent)) return null;
      return { kind: "owner", owner, agent, surface };
    }
    const node = segments[1]!;
    const agent = segments[2]!;
    if (!isValidA2ASlug(node) || !isValidA2ASlug(agent)) return null;
    return { kind: "owner", owner, node, agent, surface };
  }

  return null;
}

/**
 * Map an A2A JSON-RPC method to the exact Scout `AccessAction` required.
 * Returns `null` for unrecognized or disallowed methods (fail closed).
 */
export function requiredAccessActionForA2AMethod(method: string): AccessAction | null {
  switch (method) {
    case A2A_JSON_RPC_METHODS.sendMessage:
    case A2A_LEGACY_JSON_RPC_METHODS.sendMessage:
    case A2A_JSON_RPC_METHODS.sendStreamingMessage:
    case A2A_LEGACY_JSON_RPC_METHODS.sendStreamingMessage:
      return "request";
    case A2A_JSON_RPC_METHODS.getTask:
    case A2A_LEGACY_JSON_RPC_METHODS.getTask:
    case A2A_JSON_RPC_METHODS.listTasks:
    case A2A_LEGACY_JSON_RPC_METHODS.listTasks:
    case A2A_JSON_RPC_METHODS.cancelTask:
    case A2A_LEGACY_JSON_RPC_METHODS.cancelTask:
    case A2A_JSON_RPC_METHODS.subscribeToTask:
    case A2A_LEGACY_JSON_RPC_METHODS.subscribeToTask:
      return "read-own";
    case A2A_JSON_RPC_METHODS.getExtendedAgentCard:
    case A2A_LEGACY_JSON_RPC_METHODS.getExtendedAgentCard:
      return "discover";
    default:
      return null;
  }
}

export function isA2ATaskReadOwnMethod(method: string): boolean {
  return requiredAccessActionForA2AMethod(method) === "read-own";
}

export function oauthScopeForA2AAction(action: AccessAction): A2AOAuthScope | null {
  switch (action) {
    case "discover":
      return "a2a:discover";
    case "request":
      return "a2a:request";
    case "read-own":
      return "a2a:read-own";
    default:
      return null;
  }
}

/**
 * Default per-action check policy corresponding to a target's execution posture.
 * Never grants `admin` or `manage` across a remote A2A boundary.
 */
export function checkEffectsForPosture(posture: AgentExecutionPosture): AccessChecks {
  switch (posture) {
    case "read-only":
      return { write: "never", admin: "never", manage: "never" };
    case "approve-on-effect":
      return { write: "ask", admin: "never", manage: "never" };
    case "sandboxed":
    case "auto":
      return { admin: "never", manage: "never" };
  }
}

/**
 * Evaluate an A2A access decision using Scout's shared `can()` evaluator.
 * Fails closed for `machine`-scoped targets and unrecognized methods.
 */
export function evaluateScopedA2AAccess(input: {
  policy: AgentExposurePolicy;
  principal: Principal;
  action: AccessAction;
  hostResource?: HostResource;
  turn?: AccessTurn | null;
  now?: number;
}): AccessDecision {
  if (!isEdgeRoutableScope(input.policy.scope)) {
    return {
      effect: "never",
      reason: "principal_policy_denied",
    };
  }
  if (input.hostResource && (input.hostResource.kind !== "host" || input.hostResource.id !== input.policy.workloadId)) {
    return {
      effect: "never",
      reason: "principal_policy_denied",
    };
  }
  const resource: HostResource = input.hostResource ?? {
    kind: "host",
    id: input.policy.workloadId,
    checks: checkEffectsForPosture(input.policy.posture),
  };
  return can(
    input.principal,
    input.action,
    resource,
    input.turn ?? null,
    input.now === undefined ? undefined : { now: input.now },
  );
}

/**
 * Build standard A2A 1.0 `securitySchemes` and `security` entries for an
 * edge-hosted `a2a.openscout.app` Agent Card.
 */
export function buildScopedA2ASecuritySchemes(
  targetUrl: string,
  options: {
    tokenEndpoint?: string;
    authorizationOrigin?: string;
    audience?: string;
    includeOAuth2?: boolean;
  } = {},
): {
  securitySchemes: Record<string, unknown>;
  security: Array<Record<string, string[]>>;
} {
  const tokenUrl = options.tokenEndpoint ?? CANONICAL_A2A_TOKEN_ENDPOINT;
  const authOrigin = (options.authorizationOrigin ?? "https://openscout.app").replace(/\/+$/, "");
  const audience = options.audience ?? CANONICAL_A2A_AUDIENCE;
  const securitySchemes: Record<string, unknown> = {
    wag: {
      type: "http",
      scheme: "bearer",
      bearerFormat: "oauth-wag+jwt",
      description: `Short-lived Workload Authorization Grant (RFC 7523 jwt-bearer) exchanged at ${tokenUrl} with aud=${audience} and RFC 8707 resource=${targetUrl}.`,
    },
  };
  const security: Array<Record<string, string[]>> = [
    { wag: ["a2a:request", "a2a:read-own"] },
  ];
  if (options.includeOAuth2) {
    securitySchemes.oauth2 = {
      type: "oauth2",
      description: `OAuth 2.1 authorization code with PKCE bound to RFC 8707 resource=${targetUrl}.`,
      flows: {
        authorizationCode: {
          authorizationUrl: `${authOrigin}/oauth/authorize`,
          tokenUrl,
          scopes: {
            "a2a:discover": "Fetch scoped A2A Agent Card metadata",
            "a2a:request": "Submit A2A tasks to this target",
            "a2a:read-own": "Read or cancel tasks you submitted to this target",
          },
        },
      },
    };
    security.push({ oauth2: ["a2a:request", "a2a:read-own"] });
  }
  return { securitySchemes, security };
}
