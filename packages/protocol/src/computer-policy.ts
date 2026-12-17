/**
 * Scout Computer agent policy: controls which agents can start and use
 * Scout Computer, and at what capability tier.
 *
 * Pure and synchronous so both the runtime enforcement boundary and dry-run
 * previews evaluate the exact same rules.
 *
 * Default posture:
 * - Local agents: allow `agent_screen` (off-screen Agent Screen, still gated by
 *   Scout Computer's per-lease operator consent prompt); deny `live_desktop`
 *   unless explicitly allowed.
 * - Exact-agent `allow` rules match only when caller identity is broker-verified
 *   (`st1.*` claims or an enrolled control-tier mesh peer `peer:<nodeId>`);
 *   unverified local sessions evaluate against `*` and `localDefaults` only.
 * - Authenticated control-tier mesh peers (`trustedPeer: true` or verified
 *   `peer:<id>` callers) evaluate against the same policy rules and defaults
 *   (`agent_screen` allowed by default, `live_desktop` denied unless allowed).
 * - Unverified remote, guest, scoped device, or forwarded callers: always deny.
 */

export const COMPUTER_POLICY_CAPABILITIES = [
  "agent_screen",
  "live_desktop",
] as const;

export type ComputerPolicyCapability = (typeof COMPUTER_POLICY_CAPABILITIES)[number];
export type ComputerPolicyEffect = "allow" | "deny";

export type ComputerPolicyRule = {
  /** Exact agent id (case-insensitive normalized) or "*" for wildcard default override. */
  agent: string;
  effect: ComputerPolicyEffect;
  capabilities: ComputerPolicyCapability[];
};

export type ComputerPolicy = {
  /** Capabilities allowed for local agents when no matching rule applies. */
  localDefaults: ComputerPolicyCapability[];
  /** Explicit allow/deny overrides by agent id (or "*"). Deny wins at the same specificity. */
  rules: ComputerPolicyRule[];
};

export type ComputerPolicyChange = {
  /** Reset to built-in defaults (clears rules and restores localDefaults). */
  reset?: boolean;
  /** Replace localDefaults. */
  localDefaults?: ComputerPolicyCapability[];
  /** Replace the full rule list. */
  rules?: ComputerPolicyRule[];
  /** Upsert a rule for one agent + effect (merges capabilities, removes conflicting effect for those capabilities). */
  upsertRule?: ComputerPolicyRule;
  /** Remove all rules for an agent id (or "*"). */
  removeAgent?: string;
};

export type ComputerPolicySubject = {
  agent: string;
  local: boolean;
  identityVerified?: boolean;
  /** True when the request arrived from an enrolled control-tier mesh peer over the dedicated mesh computer RPC route. */
  trustedPeer?: boolean;
};

export type ComputerPolicyDenyOrAllowReason =
  | "remote_denied"
  | "agent_rule_deny"
  | "agent_rule_allow"
  | "wildcard_rule_deny"
  | "wildcard_rule_allow"
  | "local_default_allow"
  | "local_default_deny"
  | "peer_default_allow"
  | "peer_default_deny";

export type ComputerPolicyEvaluation = {
  effect: ComputerPolicyEffect;
  capability: ComputerPolicyCapability;
  agent: string;
  local: boolean;
  identityVerified: boolean;
  reason: ComputerPolicyDenyOrAllowReason;
  matchedRule: ComputerPolicyRule | null;
};

export const DEFAULT_COMPUTER_POLICY: ComputerPolicy = Object.freeze({
  localDefaults: ["agent_screen"],
  rules: [],
});

const CAPABILITY_ALIASES: Readonly<Record<string, ComputerPolicyCapability>> = {
  // Legacy names kept as silent aliases so saved policies and scripts keep working.
  start: "agent_screen",
  observe: "agent_screen",
  read: "agent_screen",
  agent_screen: "agent_screen",
  "agent-screen": "agent_screen",
  agent: "agent_screen",
  live_desktop: "live_desktop",
  "live-desktop": "live_desktop",
  live: "live_desktop",
};

function policyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a computer policy object");
  }
  return value as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new Error(`Unknown computer policy field: ${key}`);
  }
}

export function normalizeComputerPolicyAgent(value: unknown): string {
  if (typeof value !== "string") throw new Error("Computer policy agent must be a string");
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > 256 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error("Invalid computer policy agent identifier");
  }
  return trimmed;
}

export function parseComputerPolicyCapability(value: unknown): ComputerPolicyCapability {
  if (typeof value !== "string") throw new Error("Computer policy capability must be a string");
  const normalized = CAPABILITY_ALIASES[value.trim().toLowerCase()];
  if (!normalized) {
    throw new Error(`Unknown computer policy capability "${value}". Expected one of: ${COMPUTER_POLICY_CAPABILITIES.join(", ")}`);
  }
  return normalized;
}

export function parseComputerPolicyCapabilities(input: unknown, allowEmpty = false): ComputerPolicyCapability[] {
  if (!Array.isArray(input) || input.length > 16) {
    throw new Error("Computer policy capabilities must be an array");
  }
  const seen = new Set<ComputerPolicyCapability>();
  for (const item of input) {
    seen.add(parseComputerPolicyCapability(item));
  }
  if (!allowEmpty && seen.size === 0) {
    throw new Error("Computer policy rule requires at least one capability");
  }
  return COMPUTER_POLICY_CAPABILITIES.filter((cap) => seen.has(cap));
}

export function parseComputerPolicyRule(input: unknown): ComputerPolicyRule {
  const obj = policyObject(input);
  onlyKeys(obj, ["agent", "effect", "capabilities"]);
  const agent = normalizeComputerPolicyAgent(obj.agent);
  if (obj.effect !== "allow" && obj.effect !== "deny") {
    throw new Error('Computer policy rule effect must be "allow" or "deny"');
  }
  const capabilities = parseComputerPolicyCapabilities(obj.capabilities, false);
  return { agent, effect: obj.effect, capabilities };
}

export function parseComputerPolicy(input: unknown): ComputerPolicy {
  const obj = policyObject(input);
  onlyKeys(obj, ["localDefaults", "rules"]);
  const localDefaults = obj.localDefaults === undefined
    ? [...DEFAULT_COMPUTER_POLICY.localDefaults]
    : parseComputerPolicyCapabilities(obj.localDefaults, true);
  if (obj.rules !== undefined && (!Array.isArray(obj.rules) || obj.rules.length > 256)) {
    throw new Error("Computer policy rules must be an array of at most 256 entries");
  }
  const rules = (obj.rules ?? []).map(parseComputerPolicyRule);
  return { localDefaults, rules };
}

export function cloneDefaultComputerPolicy(): ComputerPolicy {
  return {
    localDefaults: [...DEFAULT_COMPUTER_POLICY.localDefaults],
    rules: [],
  };
}

export function parseComputerPolicyChange(input: unknown): ComputerPolicyChange {
  const obj = policyObject(input);
  onlyKeys(obj, ["reset", "localDefaults", "rules", "upsertRule", "removeAgent"]);
  const change: ComputerPolicyChange = {};
  if (obj.reset !== undefined) {
    if (typeof obj.reset !== "boolean") throw new Error("reset must be boolean");
    change.reset = obj.reset;
  }
  if (obj.localDefaults !== undefined) {
    change.localDefaults = parseComputerPolicyCapabilities(obj.localDefaults, true);
  }
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules) || obj.rules.length > 256) {
      throw new Error("Computer policy rules must be an array of at most 256 entries");
    }
    change.rules = obj.rules.map(parseComputerPolicyRule);
  }
  if (obj.upsertRule !== undefined) {
    change.upsertRule = parseComputerPolicyRule(obj.upsertRule);
  }
  if (obj.removeAgent !== undefined) {
    change.removeAgent = normalizeComputerPolicyAgent(obj.removeAgent);
  }
  if (
    change.reset !== true
    && change.localDefaults === undefined
    && change.rules === undefined
    && change.upsertRule === undefined
    && change.removeAgent === undefined
  ) {
    throw new Error("Computer policy change must specify reset, localDefaults, rules, upsertRule, or removeAgent");
  }
  return change;
}

export function applyComputerPolicyChange(
  current: ComputerPolicy,
  change: ComputerPolicyChange,
): ComputerPolicy {
  let next: ComputerPolicy = change.reset
    ? cloneDefaultComputerPolicy()
    : {
        localDefaults: [...current.localDefaults],
        rules: current.rules.map((rule) => ({ ...rule, capabilities: [...rule.capabilities] })),
      };

  if (change.localDefaults !== undefined) {
    next.localDefaults = [...change.localDefaults];
  }
  if (change.rules !== undefined) {
    next.rules = change.rules.map((rule) => ({ ...rule, capabilities: [...rule.capabilities] }));
  }
  if (change.removeAgent !== undefined) {
    next.rules = next.rules.filter((rule) => rule.agent !== change.removeAgent);
  }
  if (change.upsertRule !== undefined) {
    const incoming = change.upsertRule;
    const incomingCaps = new Set(incoming.capabilities);
    const updatedRules: ComputerPolicyRule[] = [];
    let merged = false;
    for (const rule of next.rules) {
      if (rule.agent !== incoming.agent) {
        updatedRules.push(rule);
        continue;
      }
      if (rule.effect === incoming.effect) {
        const combined = new Set([...rule.capabilities, ...incoming.capabilities]);
        updatedRules.push({
          agent: rule.agent,
          effect: rule.effect,
          capabilities: COMPUTER_POLICY_CAPABILITIES.filter((cap) => combined.has(cap)),
        });
        merged = true;
      } else {
        // Strip overwritten capabilities from the opposite effect for the same agent.
        const remaining = rule.capabilities.filter((cap) => !incomingCaps.has(cap));
        if (remaining.length > 0) {
          updatedRules.push({ ...rule, capabilities: remaining });
        }
      }
    }
    if (!merged) {
      updatedRules.push({ ...incoming, capabilities: [...incoming.capabilities] });
    }
    if (updatedRules.length > 256) {
      throw new Error("Computer policy rule limit exceeded");
    }
    next.rules = updatedRules;
  }
  return next;
}

export function evaluateComputerPolicy(
  policy: ComputerPolicy,
  subject: ComputerPolicySubject,
  capability: ComputerPolicyCapability,
): ComputerPolicyEvaluation {
  const agent = subject.agent.trim().toLowerCase() || "scout";
  const identityVerified = subject.identityVerified === true;
  const isVerifiedMeshPeer = identityVerified && (subject.trustedPeer === true || /^peer:[^\s]+$/.test(agent));

  if (!subject.local && !isVerifiedMeshPeer) {
    return {
      effect: "deny",
      capability,
      agent,
      local: false,
      identityVerified,
      reason: "remote_denied",
      matchedRule: null,
    };
  }

  const local = subject.local;

  // 1. Exact agent rules (deny wins over allow; exact-agent allow requires broker-verified identity).
  const exactDeny = policy.rules.find(
    (rule) => rule.agent === agent && rule.effect === "deny" && rule.capabilities.includes(capability),
  );
  if (exactDeny) {
    return { effect: "deny", capability, agent, local, identityVerified, reason: "agent_rule_deny", matchedRule: exactDeny };
  }
  if (identityVerified) {
    const exactAllow = policy.rules.find(
      (rule) => rule.agent === agent && rule.effect === "allow" && rule.capabilities.includes(capability),
    );
    if (exactAllow) {
      return { effect: "allow", capability, agent, local, identityVerified, reason: "agent_rule_allow", matchedRule: exactAllow };
    }
  }

  // 2. Wildcard "*" rules (deny wins over allow).
  const wildcardDeny = policy.rules.find(
    (rule) => rule.agent === "*" && rule.effect === "deny" && rule.capabilities.includes(capability),
  );
  if (wildcardDeny) {
    return { effect: "deny", capability, agent, local, identityVerified, reason: "wildcard_rule_deny", matchedRule: wildcardDeny };
  }
  const wildcardAllow = policy.rules.find(
    (rule) => rule.agent === "*" && rule.effect === "allow" && rule.capabilities.includes(capability),
  );
  if (wildcardAllow) {
    return { effect: "allow", capability, agent, local, identityVerified, reason: "wildcard_rule_allow", matchedRule: wildcardAllow };
  }

  // 3. Built-in / configured defaults.
  if (policy.localDefaults.includes(capability)) {
    return {
      effect: "allow",
      capability,
      agent,
      local,
      identityVerified,
      reason: local ? "local_default_allow" : "peer_default_allow",
      matchedRule: null,
    };
  }
  return {
    effect: "deny",
    capability,
    agent,
    local,
    identityVerified,
    reason: local ? "local_default_deny" : "peer_default_deny",
    matchedRule: null,
  };
}
