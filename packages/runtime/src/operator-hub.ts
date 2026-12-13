import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { canonicalRequest } from "./broker-request-receipts.js";
import {
  applyComputerPolicyChange,
  cloneDefaultComputerPolicy,
  evaluateComputerPolicy,
  evaluatePrincipalAccess,
  parseComputerPolicy,
  parseComputerPolicyChange,
  parsePrincipalPolicy,
  parsePrincipalSelector,
  principalMatches,
  type ComputerPolicy,
  type ComputerPolicyCapability,
  type ComputerPolicyChange,
  type ComputerPolicyEvaluation,
  type ComputerPolicySubject,
  type PrincipalAccessTarget,
  type PrincipalPolicy,
  type ScoutPrincipal,
} from "@openscout/protocol";
import type { HubChange, HubNotificationPrefs, HubProposal } from "@openscout/protocol";

export function hubObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

export function notificationPatch(input: unknown): Partial<HubNotificationPrefs> {
  const patch: Partial<HubNotificationPrefs> = {};
  for (const [key, value] of Object.entries(hubObject(input))) {
    switch (key) {
      case "desktopBanners":
        if (typeof value !== "boolean") throw new Error("desktopBanners must be boolean");
        patch[key] = value; break;
      case "pushLevel":
        if (value !== "off" && value !== "mentions" && value !== "all") throw new Error("Invalid pushLevel");
        patch[key] = value; break;
      case "mutedChannels":
      case "mutedDevices":
        if (!Array.isArray(value) || value.length > 256 || !value.every(v => typeof v === "string" && v.length > 0 && v.length <= 256)) throw new Error(`Invalid ${key}`);
        patch[key] = [...new Set<string>(value)].sort(); break;
      case "quietHours": {
        if (value === null) { patch[key] = null; break; }
        const { start, end } = hubObject(value);
        const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
        if (typeof start !== "string" || typeof end !== "string" || !clock.test(start) || !clock.test(end)) throw new Error("Quiet hours require HH:mm start and end");
        patch[key] = { start, end }; break;
      }
      default: throw new Error(`Unknown preference: ${key}`);
    }
  }
  return patch;
}

export function hubChange(value: unknown): HubChange {
  const { kind, harness, patch, list, rule, replace, keyId, enrollmentId, tier, grantId, requestId } = hubObject(value);
  if (kind === "principal-policy") {
    const { kind: _, ...policy } = hubObject(value);
    return principalPolicyChange(policy);
  }
  if (kind === "computer-policy") {
    const { kind: _, ...change } = hubObject(value);
    return { kind: "computer-policy", ...parseComputerPolicyChange(change) };
  }
  if (kind === "notifications") return { kind, patch: notificationPatch(patch) };
  if (kind === "hook-repair" && (harness === "claude" || harness === "antigravity")) return { kind, harness };
  if (kind === "access-rule" && (list === "allow" || list === "ask" || list === "deny")
    && typeof rule === "string" && (replace === undefined || replace === null || typeof replace === "string")) {
    return { kind, list, rule: rule.trim(), ...(replace === undefined ? {} : { replace: typeof replace === "string" ? replace.trim() : null }) };
  }
  if (kind === "host-enroll" && typeof enrollmentId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(enrollmentId)
    && (tier === "observe" || tier === "control")) return { kind, enrollmentId, tier };
  if (kind === "host-revoke" && typeof keyId === "string" && /^[0-9a-f]{64}$/.test(keyId)) return { kind, keyId };
  if (kind === "guest-revoke") {
    const hasGrantId = typeof grantId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(grantId);
    const hasRequestId = typeof requestId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId);
    if ((hasGrantId && !hasRequestId && requestId === undefined) || (hasRequestId && !hasGrantId && grantId === undefined)) {
      return hasGrantId ? { kind, grantId } : { kind, requestId };
    }
  }
  throw new Error("Invalid Hub change");
}

type State = {
  prefs: HubNotificationPrefs;
  proposals: HubProposal[];
  principalPolicies: PrincipalPolicy[];
  computerPolicy: ComputerPolicy;
};
type PolicyChange = Extract<HubChange, { kind: "principal-policy" }>;
export function computerPolicyPreview(current: ComputerPolicy, change: ComputerPolicyChange) {
  return { before: current, after: applyComputerPolicyChange(current, change) };
}
export function principalPolicyChange(input: unknown): PolicyChange {
  const policy = hubObject(input);
  if (policy.rules === null) {
    const { selector } = parsePrincipalPolicy({ ...policy, rules: [] });
    return { kind: "principal-policy", selector, rules: null };
  }
  return { kind: "principal-policy", ...parsePrincipalPolicy(policy) };
}
const selectorKey = (selector: PrincipalPolicy["selector"]) => JSON.stringify(parsePrincipalSelector(selector));

/** Pure change preview; null removes management, [] means deny all. */
export function principalPolicyPreview(policies: PrincipalPolicy[], change: PolicyChange) {
  const before = policies.find(p => selectorKey(p.selector) === selectorKey(change.selector)) ?? null;
  const after = change.rules === null ? null : { selector: change.selector, rules: change.rules };
  return { before, after };
}
export function applyPrincipalPolicy(policies: PrincipalPolicy[], change: PolicyChange): PrincipalPolicy[] {
  const { before, after } = principalPolicyPreview(policies, change);
  const next = policies.filter(p => p !== before);
  if (after) next.push(after);
  if (next.length > 256) throw new Error("Principal policy limit exceeded");
  return next;
}

export class OperatorHubStore {
  constructor(private readonly path: string) {}

  // The runtime is the only writer and atomically renames on change. Never
  // turn a read/parse error into an empty policy. Observe replacements on disk.
  private cache?: { stamp: string; policies: PrincipalPolicy[]; computerPolicy: ComputerPolicy };
  private cachedState() {
    const stat = statSync(this.path, { throwIfNoEntry: false, bigint: true });
    const stamp = stat ? [stat.ino, stat.ctimeNs, stat.size].join(":") : "absent";
    if (this.cache?.stamp !== stamp) {
      const state = this.read();
      this.cache = { stamp, policies: state.principalPolicies, computerPolicy: state.computerPolicy };
    }
    return this.cache;
  }
  policies(): PrincipalPolicy[] {
    return this.cachedState().policies;
  }
  computerPolicy(): ComputerPolicy {
    return this.cachedState().computerPolicy;
  }
  evaluateComputer(subject: ComputerPolicySubject, capability: ComputerPolicyCapability): ComputerPolicyEvaluation {
    return evaluateComputerPolicy(this.computerPolicy(), subject, capability);
  }
  managed(principal: ScoutPrincipal): boolean {
    return this.policies().some(policy => principalMatches(policy.selector, principal));
  }
  permits(principal: ScoutPrincipal, target: PrincipalAccessTarget): boolean {
    return evaluatePrincipalAccess(this.policies(), principal, target) !== "deny";
  }
  read(): State {
    try {
      const state = JSON.parse(readFileSync(this.path, "utf8"));
      if (!state?.prefs || !Array.isArray(state.proposals)) throw new Error("Invalid Hub state");
      const raw = Object.hasOwn(state, "principalPolicies") ? state.principalPolicies : [];
      if (!Array.isArray(raw) || raw.length > 256) throw new Error("Invalid principal policies");
      const computerPolicy = Object.hasOwn(state, "computerPolicy") && state.computerPolicy !== undefined
        ? parseComputerPolicy(state.computerPolicy)
        : cloneDefaultComputerPolicy();
      return { ...state, principalPolicies: raw.map(parsePrincipalPolicy), computerPolicy };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {
        prefs: { quietHours: null, pushLevel: "mentions", mutedChannels: [], mutedDevices: [], desktopBanners: true },
        proposals: [],
        principalPolicies: [],
        computerPolicy: cloneDefaultComputerPolicy(),
      };
    }
  }

  write(state: State): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  proposalId(change: HubChange, rationale: string, requestId: string, proposedBy?: ScoutPrincipal): string {
    return createHash("sha256").update(canonicalRequest(
      change.kind === "principal-policy" || change.kind === "computer-policy" || change.kind === "guest-revoke"
        ? [change, rationale, requestId, proposedBy ?? null]
        : [change, rationale, requestId],
    )).digest("hex");
  }

  /**
   * Idempotently queue a pending `computer-policy` allow proposal so the operator
   * sees it in Scout Web / Hub without mutating policy directly. Reuses any
   * fresh already-pending proposal for the exact same change and proposer,
   * respects prior declines, and never mutates active policy.
   */
  queueComputerPolicyProposal(input: {
    agent: string;
    capabilities: ComputerPolicyCapability[];
    rationale: string;
    proposedBy?: ScoutPrincipal;
  }): HubProposal | null {
    const change = hubChange({
      kind: "computer-policy",
      upsertRule: { agent: input.agent, effect: "allow", capabilities: input.capabilities },
    }) as Extract<HubChange, { kind: "computer-policy" }>;
    const canonicalChange = canonicalRequest(change);
    const canonicalProposer = canonicalRequest(input.proposedBy ?? null);
    const state = this.read();
    // Respect a prior operator decline for the same change instead of re-prompting.
    const declined = state.proposals.some(
      (entry) => entry.state === "declined" && canonicalRequest(entry.change) === canonicalChange,
    );
    if (declined) return null;
    const currentPreview = computerPolicyPreview(state.computerPolicy, change);
    const canonicalCurrentPreview = canonicalRequest(currentPreview);
    const existing = state.proposals.find(
      (entry) =>
        entry.state === "pending"
        && canonicalRequest(entry.change) === canonicalChange
        && canonicalRequest(entry.proposedBy ?? null) === canonicalProposer,
    );
    if (existing) {
      if (canonicalRequest(existing.preview) === canonicalCurrentPreview) return existing;
      existing.preview = currentPreview;
      this.write(state);
      return existing;
    }
    const rationale = input.rationale.trim().slice(0, 2048) || "Allow Scout Computer capability";
    const requestId = `computer-policy:${input.agent}:${input.capabilities.join(",")}`;
    const id = this.proposalId(change, rationale, requestId, input.proposedBy);
    const byId = state.proposals.find((entry) => entry.id === id);
    if (byId && byId.state === "pending") return byId;
    if (state.proposals.length >= 256) {
      const settled = state.proposals.findIndex((entry) => entry.state !== "pending" && entry.state !== "applying");
      if (settled < 0) return null;
      state.proposals.splice(settled, 1);
    }
    const proposal: HubProposal = {
      id: byId ? this.proposalId(change, rationale, `${requestId}:${randomUUID()}`, input.proposedBy) : id,
      change,
      rationale,
      ...(input.proposedBy ? { proposedBy: input.proposedBy } : {}),
      preview: currentPreview,
      state: "pending",
    };
    state.proposals.push(proposal);
    this.write(state);
    return proposal;
  }
}
