/**
 * Host-authoritative Share custody records evaluated through Scout's single
 * access evaluator (`can()`).
 *
 * Shares narrow access below a signed `scout-access/1` envelope to a specific
 * project, session, work item, or immutable Show revision, enforce real sandbox
 * boundaries for non-operator execution, and serialize revocation via a
 * monotonic `authGeneration`.
 */

import { can, type AccessAction, type AccessDecision, type ContentRole, type PrincipalPerson } from "./access-evaluator.js";

export const SHARE_RESOURCE_KINDS = ["project", "session", "work", "show"] as const;
export type ShareResourceKind = (typeof SHARE_RESOURCE_KINDS)[number];

export const SHARE_CAPABILITIES = ["view", "comment", "prompt", "cancel"] as const;
export type ShareCapability = (typeof SHARE_CAPABILITIES)[number];

export type ShareSandboxBoundary = "process" | "container" | "vm" | "remote_vm";

/**
 * Enforced runtime sandbox requirement. A bare profile name is never treated as
 * containment because a named profile can resolve to `host`.
 */
export interface ShareSandboxRequirement {
  boundary: readonly ShareSandboxBoundary[];
  filesystem: "readonly_bind" | "copy_in" | "project_worktree";
  hostLoopbackReachable: false;
  lanReachable?: false;
  tailnetReachable?: false;
  network?: "none" | "egress_allowlist";
  credentials?: "none" | "proxied" | "sandbox_signin";
}

export interface ShareSponsorConfig {
  harnesses: string[];
  maxTurns?: number;
  accountMode: "subscription" | "api_key_profile";
}

export interface ShareRecord {
  id: string;
  requestId: string;
  revision: number;
  authGeneration: number;
  hostNodeId: string;
  networkId: string;
  resource: {
    kind: ShareResourceKind;
    id: string;
  };
  subjectPrincipalId: string;
  /** Composite `<issuerKeyId>:<grantId>` reference to a Share-bound scout-access/1 grant. */
  accessGrantRef: string;
  boardChannel?: string;
  can: ShareCapability[];
  /** Explicit opt-in for unsandboxed host execution (default false). */
  unsandboxed: boolean;
  sandboxRequire?: ShareSandboxRequirement;
  sponsor: ShareSponsorConfig | null;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface ShareCreateInput {
  requestId?: string;
  networkId: string;
  resource: { kind: ShareResourceKind; id: string };
  subjectPrincipalId: string;
  accessGrantRef: string;
  boardChannel?: string;
  can: ShareCapability[];
  unsandboxed?: boolean;
  sandboxRequire?: ShareSandboxRequirement;
  sponsor?: ShareSponsorConfig | null;
  expiresAt?: number;
}

export interface ShareUpdateInput {
  can?: ShareCapability[];
  unsandboxed?: boolean;
  sandboxRequire?: ShareSandboxRequirement | null;
  sponsor?: ShareSponsorConfig | null;
  expiresAt?: number | null;
}

export interface ShareAccessReadiness {
  ready: boolean;
  protectedIngressEnforced: boolean;
  authGeneration: number;
  reason?: string;
}

export interface ShareTargetResource {
  kind: ShareResourceKind;
  id: string;
  projectId?: string;
  sessionId?: string;
  createdAt?: number;
  /** True when the target session was forked from a parent predating the Share or marked private. */
  forkedFromPrivateOrPrior?: boolean;
  /** Explicit host privacy override that beats any ancestor project Share. */
  privateToHost?: boolean;
}

export interface ShareEvaluationInput {
  share: ShareRecord;
  principalId: string;
  capability: ShareCapability;
  target: ShareTargetResource;
  /** Current monotonic authorization generation on the owning runtime. */
  currentAuthGeneration?: number;
  /** Required when capability is `prompt` and `share.unsandboxed` is false. */
  resolvedSandboxEnforced?: boolean;
  now?: number;
}

export interface ShareEvaluationDecision {
  allowed: boolean;
  reason: string;
  canDecision?: AccessDecision;
  authGeneration: number;
}

export function isShareResourceKind(value: unknown): value is ShareResourceKind {
  return typeof value === "string" && (SHARE_RESOURCE_KINDS as readonly string[]).includes(value);
}

export function isShareCapability(value: unknown): value is ShareCapability {
  return typeof value === "string" && (SHARE_CAPABILITIES as readonly string[]).includes(value);
}

/** Verify that a sandbox requirement enforces a real non-host isolation boundary. */
export function hasEnforcedShareSandbox(req: ShareSandboxRequirement | undefined): boolean {
  if (!req) return false;
  if (!Array.isArray(req.boundary) || req.boundary.length === 0) return false;
  if (req.hostLoopbackReachable !== false) return false;
  return req.boundary.every((b) => b === "process" || b === "container" || b === "vm" || b === "remote_vm");
}

/** Map a Share capability onto Scout's single `can()` action vocabulary. */
export function mapShareCapabilityToAccessAction(capability: ShareCapability): AccessAction {
  switch (capability) {
    case "view":
      return "read";
    case "comment":
      return "write";
    case "prompt":
      return "request";
    case "cancel":
      return "cancel";
  }
}

function contentRoleForShare(capabilities: readonly ShareCapability[]): ContentRole {
  if (capabilities.includes("comment") || capabilities.includes("prompt")) return "editor";
  if (capabilities.includes("view")) return "viewer";
  return "discover";
}

function targetWithinShareScope(share: ShareRecord, target: ShareTargetResource): { ok: boolean; reason?: string } {
  if (target.privateToHost) {
    return { ok: false, reason: "resource_private_to_host" };
  }
  if (share.resource.kind === "show") {
    return target.kind === "show" && target.id === share.resource.id
      ? { ok: true }
      : { ok: false, reason: "outside_show_share" };
  }
  if (share.resource.kind === "work") {
    return target.kind === "work" && target.id === share.resource.id
      ? { ok: true }
      : { ok: false, reason: "outside_work_share" };
  }
  if (share.resource.kind === "session") {
    if (target.kind === "session" && target.id === share.resource.id) return { ok: true };
    if ((target.kind === "show" || target.kind === "work") && target.sessionId === share.resource.id) return { ok: true };
    return { ok: false, reason: "outside_session_share" };
  }
  // Project Share: downward-only containment with pre-issuedAt and fork exclusion.
  const matchesProject =
    (target.kind === "project" && target.id === share.resource.id) ||
    target.projectId === share.resource.id;
  if (!matchesProject) return { ok: false, reason: "outside_project_share" };
  if (target.kind === "session") {
    if (target.forkedFromPrivateOrPrior) return { ok: false, reason: "session_forked_from_private_or_prior" };
    if (target.createdAt !== undefined && target.createdAt < share.issuedAt) {
      return { ok: false, reason: "session_predates_share" };
    }
  }
  return { ok: true };
}

/**
 * Pure Share evaluation delegated through Scout's single `can()` evaluator.
 * Fails closed on revocation, expiry, stale authGeneration, scope escape,
 * private overrides, fork leaks, and missing sandbox enforcement.
 */
export function evaluateShareAccess(input: ShareEvaluationInput): ShareEvaluationDecision {
  const now = input.now ?? Date.now();
  const { share } = input;
  const authGeneration = share.authGeneration;

  if (share.revokedAt !== undefined) {
    return { allowed: false, reason: "share_revoked", authGeneration };
  }
  if (share.expiresAt !== undefined && share.expiresAt <= now) {
    return { allowed: false, reason: "share_expired", authGeneration };
  }
  if (input.currentAuthGeneration !== undefined && share.authGeneration < input.currentAuthGeneration) {
    return { allowed: false, reason: "share_auth_generation_stale", authGeneration };
  }
  if (share.subjectPrincipalId !== input.principalId) {
    return { allowed: false, reason: "share_subject_mismatch", authGeneration };
  }
  if (!share.can.includes(input.capability)) {
    return { allowed: false, reason: `share_missing_capability:${input.capability}`, authGeneration };
  }

  const scopeCheck = targetWithinShareScope(share, input.target);
  if (!scopeCheck.ok) {
    return { allowed: false, reason: scopeCheck.reason ?? "outside_share_scope", authGeneration };
  }

  if (input.capability === "prompt" && !share.unsandboxed) {
    if (!hasEnforcedShareSandbox(share.sandboxRequire)) {
      return { allowed: false, reason: "sandbox_requirement_missing", authGeneration };
    }
    if (input.resolvedSandboxEnforced === false) {
      return { allowed: false, reason: "sandbox_boundary_not_enforced", authGeneration };
    }
  }

  const action = mapShareCapabilityToAccessAction(input.capability);
  const principal: PrincipalPerson = { kind: "person", id: input.principalId, hostRole: "member" };
  const canDecision =
    action === "read" || action === "write"
      ? can(principal, action, {
          kind: "content",
          id: `${input.target.kind}:${input.target.id}`,
          roles: { [input.principalId]: contentRoleForShare(share.can) },
        })
      : can(principal, action, {
          kind: "host",
          id: share.hostNodeId,
          grants: {
            [input.principalId]: [
              ...(share.can.includes("prompt") ? (["request"] as const) : []),
              ...(share.can.includes("cancel") ? (["cancel"] as const) : []),
            ],
          },
        });

  if (canDecision.effect !== "allow") {
    return { allowed: false, reason: `can_denied:${canDecision.reason}`, canDecision, authGeneration };
  }
  return { allowed: true, reason: "allowed", canDecision, authGeneration };
}
