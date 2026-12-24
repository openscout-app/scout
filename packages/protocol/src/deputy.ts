import { z } from "zod";

/** No autonomy level, lease or approval can lift this boundary. */
export const OPERATOR_ONLY_EFFECTS = Object.freeze([
  "git_push", "pr_merge", "release", "access_change", "external_message", "spend",
] as const);
export type OperatorOnlyEffect = typeof OPERATOR_ONLY_EFFECTS[number];

export type DeputyTier = 0 | 1 | 2;
type EffectClass = "post.brief" | "draft.local" | "ask.internal"
  | "notification.state" | "host.reversible" | "config.local.reversible";

function action<const T extends DeputyTier>(ceiling: T, ...effects: [EffectClass, ...EffectClass[]]) {
  return Object.freeze({ ceiling, effects: Object.freeze(effects) });
}

/** Closed registry. Staging a park is a local draft, never a push. */
export const DEPUTY_ACTIONS = Object.freeze({
  post_brief: action(0, "post.brief"),
  draft_pr_summary: action(1, "draft.local"),
  stage_worktree_park: action(1, "draft.local"),
  route_review: action(1, "ask.internal"),
  queue_followup: action(1, "ask.internal"),
  snooze_notice: action(2, "notification.state"),
  collapse_notice: action(2, "notification.state"),
  retry_harness_start: action(2, "host.reversible"),
  switch_crew_rung: action(2, "config.local.reversible"),
  re_run_check: action(2, "host.reversible"),
});
export type DeputyActionEffect = keyof typeof DEPUTY_ACTIONS;

const identifier = z.string().min(1).max(256).refine(s => s.trim() === s && !/[\x00-\x1f]/.test(s));
export const DeputyRequestSchema = z.strictObject({
  effect: identifier,
  /** Exact, opaque scope. No prefix matching or wildcard expansion. */
  scope: identifier,
  /** Additional declared effects can disqualify a proposal, never expand it. */
  effects: z.array(identifier).max(16).optional(),
});
export type DeputyRequest = z.infer<typeof DeputyRequestSchema>;

export const DEFAULT_DEPUTY_LEASE_MS = 14 * 86_400_000;
export const MAX_DEPUTY_LEASE_MS = 30 * 86_400_000;

const undo = z.union([
  z.strictObject({ reversible: z.literal(true), undoAction: identifier.refine(name => !operatorOnly(name)) }),
  z.strictObject({ reversible: z.literal(true), undoCommand: identifier.refine(name => !operatorOnly(name)) }),
]);

function registered(effect: string): effect is DeputyActionEffect {
  return Object.hasOwn(DEPUTY_ACTIONS, effect);
}

const count = z.int().nonnegative();
export const DeputyRuleLeaseSchema = z.strictObject({
  id: identifier,
  authoredBy: z.literal("operator"),
  effect: identifier.refine(registered),
  scope: identifier,
  tier: z.literal([0, 1, 2]).optional(),
  createdAt: count,
  expiresAt: count.optional(),
  dryRunOnly: z.boolean().default(true),
  fireCount: count.default(0),
  undoCount: count.default(0),
  undo: undo.optional(),
}).transform((rule, ctx) => {
  const ceiling = DEPUTY_ACTIONS[rule.effect].ceiling;
  const tier = rule.tier ?? ceiling;
  const expiresAt = rule.expiresAt ?? rule.createdAt + DEFAULT_DEPUTY_LEASE_MS;
  if (tier > ceiling || rule.undoCount > rule.fireCount) {
    ctx.addIssue({ code: "custom", message: "Invalid deputy tier or usage counts." });
    return z.NEVER;
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= rule.createdAt || expiresAt - rule.createdAt > MAX_DEPUTY_LEASE_MS) {
    ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "A lease must last at most 30 days." });
    return z.NEVER;
  }
  if (tier === 2) {
    if (!rule.undo) {
      ctx.addIssue({ code: "custom", path: ["undo"], message: "Tier 2 requires a concrete undo." });
      return z.NEVER;
    }
    return { ...rule, tier, expiresAt, undo: rule.undo };
  }
  return { ...rule, tier, expiresAt };
});
export type DeputyRuleLease = z.infer<typeof DeputyRuleLeaseSchema>;

export type DeputyEvaluation = {
  verdict: "deny_operator_only" | "deny_no_rule" | "deny_expired_lease" | "deny_missing_undo" | "dry_run_allow" | "allow";
  matchedRuleId?: string;
  reason: string;
  tier: DeputyTier | 3;
  requiresOperator: boolean;
};

function operatorOnly(effect: string): boolean {
  return OPERATOR_ONLY_EFFECTS.some(name => name === effect);
}

function operatorOnlyInRule(rule: Record<string, unknown>): string | undefined {
  const declared = Object.hasOwn(rule, "effects") ? rule.effects : undefined;
  if (Array.isArray(declared)) {
    const blocked = declared.find((item): item is string => typeof item === "string" && operatorOnly(item));
    if (blocked) return blocked;
  }
  const ruleUndo = Object.hasOwn(rule, "undo") ? rule.undo : undefined;
  if (ruleUndo && typeof ruleUndo === "object") {
    const candidate = ruleUndo as Record<string, unknown>;
    for (const key of ["undoAction", "undoCommand"] as const) {
      const value = Object.hasOwn(candidate, key) ? candidate[key] : undefined;
      if (typeof value === "string" && operatorOnly(value)) return value;
    }
  }
  return undefined;
}

/** Evaluate untrusted JSON as well as normalized leases. The caller supplies
 * time in epoch milliseconds; an omitted expiry is anchored to creation. */
export function evaluateDeputyRule(
  request: DeputyRequest, rules: readonly unknown[], { now, dryRun = false }: { now: number; dryRun?: boolean },
): DeputyEvaluation {
  const input = DeputyRequestSchema.safeParse(request);
  if (!input.success) {
    return { verdict: "deny_no_rule", reason: "Invalid deputy request.", tier: 3, requiresOperator: true };
  }
  const { effect, scope, effects = [] } = input.data;
  const blocked = [effect, ...effects].find(operatorOnly);
  if (blocked) {
    return { verdict: "deny_operator_only", reason: `${blocked} is operator-only.`, tier: 3, requiresOperator: true };
  }
  const noRule = (reason: string, tier: DeputyEvaluation["tier"]): DeputyEvaluation =>
    ({ verdict: "deny_no_rule", reason, tier, requiresOperator: true });
  if (!registered(effect)) return noRule("Unregistered deputy action.", 3);
  const { ceiling, effects: allowed } = DEPUTY_ACTIONS[effect];
  if (allowed.some(operatorOnly)) {
    return { verdict: "deny_operator_only", reason: "Action declares an operator-only effect.", tier: 3, requiresOperator: true };
  }
  if (effects.some(name => !allowed.some(item => item === name))) {
    return noRule("Undeclared effect for this action.", ceiling);
  }

  const matches = rules.filter((rule): rule is Record<string, unknown> =>
    !!rule && typeof rule === "object"
    && Object.hasOwn(rule, "effect") && (rule as Record<string, unknown>).effect === effect
    && Object.hasOwn(rule, "scope") && (rule as Record<string, unknown>).scope === scope);
  if (matches.some(rule => operatorOnlyInRule(rule) !== undefined)) {
    return { verdict: "deny_operator_only", reason: "Rule declares an operator-only effect.", tier: 3, requiresOperator: true };
  }
  if (matches.length !== 1) return noRule("Expected one lease for this effect and scope.", ceiling);
  const parsed = DeputyRuleLeaseSchema.safeParse(matches[0]);
  if (!parsed.success) {
    if (parsed.error.issues.length > 0 && parsed.error.issues.every(issue => issue.path[0] === "undo")) {
      return { verdict: "deny_missing_undo", reason: "A concrete reversible undo is required.", tier: ceiling, requiresOperator: true };
    }
    return noRule("Invalid deputy lease.", ceiling);
  }
  const rule = parsed.data;
  if (rules.some(other => other !== matches[0] && other && typeof other === "object" && Object.hasOwn(other, "id") && (other as Record<string, unknown>).id === rule.id)) {
    return noRule("Ambiguous deputy rule id.", ceiling);
  }
  const match = { matchedRuleId: rule.id, tier: rule.tier };
  if (!Number.isSafeInteger(now) || now < rule.createdAt || now >= rule.expiresAt) {
    return { ...match, verdict: "deny_expired_lease", reason: "Outside the deputy lease period.", requiresOperator: true };
  }
  const preview = dryRun || rule.dryRunOnly;
  return {
    ...match, verdict: preview ? "dry_run_allow" : "allow", requiresOperator: preview,
    reason: `Rule ${rule.id} matches ${effect} in ${scope}.${preview ? " Dry run only." : ""}`,
  };
}
