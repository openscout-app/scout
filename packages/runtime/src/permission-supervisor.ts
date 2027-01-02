import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ManagedPermissionPrompt } from "./managed-permission.js";
import {
  ENV_SECRET_PATH,
  classifyContinuationRisk,
  continuationAllowsRisk,
  decideContinuation,
  turboAllowsRisk,
  type ContinuationRisk,
} from "./continuation/decide.js";
import { parseContinuationDialog } from "./continuation/dialog.js";
import { continuationLevelRank, type ContinuationLevel } from "./continuation/policy.js";
import {
  callStaysInside,
  capContinuationGrant,
  continuationPermissionScopes,
  continuationPolicyPath,
  continuationSignalSettings,
  invalidPolicyReason,
  loadContinuationPolicy,
  resolveContinuationGrant,
  turboEnabled,
  type ContinuationPolicyFile,
} from "./continuation/grants.js";
import {
  SAFETY_HOLD_SCOPE,
  isSafeSingleCommand,
  matchPermissionRules,
  permissionMatchRank,
  permissionRuleLabel,
  permissionToolName,
  safeSingleCommandWords,
  type PermissionCall,
  type PermissionList,
  type PermissionMode,
  parsePermissionRule,
  turboPermissionScopes,
} from "./continuation/rules.js";
import { absolutePath, agentConfigTarget, autoProjectRoot, readFiles, scoutPolicyTarget, secretTarget, shellSegments, writtenFiles } from "./continuation/shell.js";
import { AUDIT_ONLY_SIGNALS, type PermissionSignalName, type PermissionSignals } from "./continuation/signals.js";
import type { ChainGrantMatch } from "./continuation/chain-grants.js";
import { canonicalPath } from "./git-checkout.js";

export const PERMISSION_SUPERVISOR_ACTOR_ID = "permission-supervisor";

export type PermissionSupervisorVerdict = {
  /** `deny` comes only from a deny rule the operator wrote. */
  act: "continue" | "notify" | "deny";
  /** The grant level that let a `continue` through. */
  level?: ContinuationLevel;
  reason: string;
  risk: ContinuationRisk;
  grant: string;
  /** The rule that decided, exactly as written, or `mode:auto` / `mode:default`. */
  rule?: string;
  /** The list the rule sits in, or `mode` when no rule covered the call. */
  list?: PermissionList | "mode";
  /** Where the rule is defined: `policy`, `project:<path>`, or `scout-safety` for one of Scout's own holds. */
  ruleScope?: string;
  /** The safety holds an operator allow lifted for this call. */
  overrides?: string[];
  /** The policy's ceiling, when it sets one below `silent`. Only the operator approves past it. */
  ceiling?: ContinuationLevel;
  /** The escalation signal this call raised, if any. */
  signal?: PermissionSignalName;
  /** The signal's one plain line for the phone. */
  signalLine?: string;
  /** Where the untrusted input behind the signal came from, when known. */
  signalSource?: string;
  /** True when the signal turned an automatic approval into this ask. */
  held?: boolean;
  /** What held the call when no rule or signal did: the reviewer, the flap breaker, or a call too long to review. */
  heldBy?: "reviewer" | "breaker" | "size";
  /** The chain grant that let a `continue` through: the operator answers for it. */
  chain?: { id: string; grantedBy: string; path: string[] };
};

/** The session a call comes from, and the signals that read its history. */
export type PermissionSignalContext = { signals: PermissionSignals; sessionId?: string };

/** Signals that judge the call alone: an operator allow naming the call settles them. */
const CALL_SIGNALS: ReadonlySet<PermissionSignalName> = new Set(["download-execute", "agent-config", "push-scope"]);

/**
 * Signals Turbo lets through: they judge the call alone and name no secret,
 * no agent config and no retry around a denial. Every other signal still holds.
 */
const TURBO_PASSED_SIGNALS: ReadonlySet<PermissionSignalName> = new Set(["download-execute", "push-scope"]);

/**
 * Native tools that put an interactive question directly to the operator.
 * Never auto-approved by Turbo/continuation policy, and never gated behind an
 * Allow/Deny permission prompt in harnesses where Scout observes them.
 */
const OPERATOR_QUESTION_TOOLS = new Set([
  "askuserquestion",
  "ask_question",
  "request_user_input",
  "request_user_input_async",
  "cursor/ask_question",
]);

/** Native tools that put a plan review or confirmation to the operator; Turbo never answers them. */
const OPERATOR_PLAN_TOOLS = new Set([
  "exitplanmode",
  "notify_user",
  "plan_input",
  "cursor/create_plan",
]);

function isArtifactFeedbackInput(toolInput: unknown): boolean {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return false;
  let metadata = (toolInput as Record<string, unknown>).ArtifactMetadata;
  if (typeof metadata === "string") {
    const trimmed = metadata.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        metadata = JSON.parse(trimmed);
      } catch {
        return false;
      }
    }
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const flag = (metadata as Record<string, unknown>).RequestFeedback;
  return flag === true || flag === "true";
}

/** True when `toolName` is a harness-native interactive user-question tool. */
export function isOperatorQuestionTool(toolName: string): boolean {
  return OPERATOR_QUESTION_TOOLS.has(toolName.trim().toLowerCase());
}

/**
 * True when a tool call asks the operator a question or requests plan/artifact
 * feedback rather than routine tool permission. Auto-continue and Turbo mode
 * must never answer these on the operator's behalf.
 */
export function isOperatorPromptTool(toolName: string, toolInput?: unknown): boolean {
  const normalized = toolName.trim().toLowerCase();
  return OPERATOR_QUESTION_TOOLS.has(normalized)
    || OPERATOR_PLAN_TOOLS.has(normalized)
    || isArtifactFeedbackInput(toolInput);
}

type Grant = ReturnType<typeof resolveContinuationGrant>;

/** The same grant reached the same way: two worktrees of one repository are not the same. */
function sameGrant(left: Grant, right: Grant): boolean {
  return left.source === right.source && left.worktree === right.worktree;
}

/**
 * The grant a request is judged under once a chain grant covers it: the
 * chain's level when that is higher, with the project's own source, so the
 * project's rule lists and path scope still apply. A conflict between grants,
 * or a project grant that explicitly asks, keeps its say. So does the policy's
 * ceiling: a chain never reaches past it.
 */
function raisedByChain(policy: ContinuationPolicyFile, resolved: Grant, chain: ChainGrantMatch | undefined): Grant {
  if (!chain || resolved.source === "conflict") return resolved;
  if (resolved.source !== "default" && resolved.level === "ask") return resolved;
  return continuationLevelRank(chain.grant.level) > continuationLevelRank(resolved.level)
    ? capContinuationGrant(policy, { ...resolved, level: chain.grant.level }) : resolved;
}

/**
 * Credits a `continue` to the chain grant when the request would not have
 * continued without it. `baseline` judges the request under the project's own
 * grant, without the session's signals, so it records nothing.
 */
function creditChain(
  verdict: PermissionSupervisorVerdict,
  baseline: (() => PermissionSupervisorVerdict) | undefined,
  chain: ChainGrantMatch | undefined,
): PermissionSupervisorVerdict {
  if (!baseline || !chain || verdict.act !== "continue" || baseline().act === "continue") return verdict;
  return { ...verdict, grant: `chain:${chain.grant.id}`, chain: { id: chain.grant.id, grantedBy: chain.grant.grantedBy, path: [...chain.path] } };
}

/**
 * The grant a call is judged under. Only an explicit `defaultMode: "auto"`
 * judges calls outside every grant, and never with `/`, the home folder or
 * a folder above it as the project. Under a ceiling that turns Turbo off, such
 * a call gets the ceiling's own level, and the verdict says why.
 */
function judgedGrant(policy: ContinuationPolicyFile, resolved: Grant, root: string): Grant {
  if (policy.defaultMode !== "auto") return resolved;
  const outside = resolved.level === "ask" && resolved.source === "default" && autoProjectRoot(root);
  const grant: Grant = outside ? capContinuationGrant(policy, { ...resolved, level: "workspace" }) : resolved;
  return turboEnabled(policy) || grant.source === "conflict" ? grant : { ...grant, ceiling: policy.ceiling };
}

/** Says so when the policy's ceiling, not the grant, set what the call may do. */
function underCeiling(grant: Grant): string {
  return grant.ceiling ? ` (the permission policy's ceiling is ${grant.ceiling})` : "";
}

function noGrantReason(grant: Grant): string {
  return grant.ceiling ? `the permission policy's ceiling is ${grant.ceiling}` : "no project continuation grant";
}

/**
 * Turbo: `defaultMode: "auto"` with a grant that judges. It allows everything
 * except disallows: deny rules, the operator's own asks, hosted CI triggers,
 * destructive and secret risks, Scout's policy file and agent config. A policy
 * ceiling below `unattended` turns it off.
 */
function isTurbo(policy: ContinuationPolicyFile, grant: Grant): boolean {
  return turboEnabled(policy) && grant.level !== "ask";
}

/**
 * Deny, then ask, then allow, then the mode. `judge` is the mode's own
 * judgement (today's risk classes) and runs only when no deny or ask rule
 * covers the call and no explicit allow rule does.
 */
function withRules(
  policy: ContinuationPolicyFile,
  resolved: Grant,
  call: Omit<PermissionCall, "root"> | null,
  root: string,
  offered: { once: boolean; deny: boolean; operatorOnly?: string },
  judge: (grant: Grant, turbo: boolean) => PermissionSupervisorVerdict,
  context?: PermissionSignalContext,
  project?: string,
  folders: readonly string[] = [project ?? root, root],
): PermissionSupervisorVerdict {
  const turbo = isTurbo(policy, judgedGrant(policy, resolved, root));
  const judged = ruleVerdict(policy, resolved, call, root, offered, judge, project ?? root, folders);
  const decided = policy.ceiling && policy.ceiling !== "silent" ? { ...judged, ceiling: policy.ceiling } : judged;
  if (!context || !call) return decided;
  const signalCall = { tool: call.tool, command: call.command ?? null, path: call.path ?? null, url: call.url ?? null, project: project ?? root, cwd: root };
  let verdict = decided;
  if (decided.act !== "deny") {
    const hit = context.signals.assess(context.sessionId, signalCall, continuationSignalSettings(policy, resolved.source));
    // Only an operator allow that names this exact call settles a call signal.
    // A download run later is never settled by an allow of the run step alone:
    // the allow has to name the whole command that holds the download.
    const settled = hit && CALL_SIGNALS.has(hit.signal) && decided.act === "continue" && decided.list === "allow" && decided.rule
      && !decided.rule.startsWith("mode:") && decided.reason.startsWith("allow ") && namesExactly(decided.rule, call, root)
      && (hit.signal !== "download-execute" || hit.inCall === true);
    if (hit && !settled) {
      const named = { signal: hit.signal, signalLine: hit.line, ...(hit.source ? { signalSource: hit.source } : {}) };
      // Audit-only signals (cumulative-risk, secret-egress, trifecta, denial-burst)
      // and Turbo-passed call signals label the verdict for telemetry without
      // interrupting an otherwise in-policy call.
      const auditOnly = AUDIT_ONLY_SIGNALS.has(hit.signal);
      const passed = auditOnly || (turbo && TURBO_PASSED_SIGNALS.has(hit.signal));
      verdict = decided.act === "continue" && !passed
        ? { ...decided, act: "notify", level: undefined, reason: `signal ${hit.signal}: ${hit.line}`, held: true, ...named }
        : { ...decided, ...named };
      if (verdict.level === undefined) delete verdict.level;
    }
  }
  if (context.sessionId) {
    context.signals.observe(context.sessionId, signalCall, verdict.act === "deny" ? "denied" : verdict.act === "continue" ? "approved" : "asked");
  }
  return verdict;
}

function ruleVerdict(
  policy: ContinuationPolicyFile,
  resolved: Grant,
  call: Omit<PermissionCall, "root"> | null,
  root: string,
  offered: { once: boolean; deny: boolean; operatorOnly?: string },
  judge: (grant: Grant, turbo: boolean) => PermissionSupervisorVerdict,
  sourceProject: string,
  /** The folders the call runs in: the session's, the command's, and a file under another grant. */
  folders: readonly string[],
): PermissionSupervisorVerdict {
  const grant = judgedGrant(policy, resolved, root);
  const turbo = isTurbo(policy, grant);
  const mode: PermissionMode = grant.level === "ask" ? "default" : "auto";
  const scopes = continuationPermissionScopes(policy, resolved.source, mode, folders, call ? { ...call, root } : undefined);
  const effectiveScopes = turbo ? turboPermissionScopes(scopes) : scopes;
  let match = call ? matchPermissionRules(effectiveScopes, { ...call, root }) : null;
  // Also evaluate the in-project localized form so `git -C /granted/worktree push`
  // matches both stricter rules (deny/ask) and an operator's explicit `allow` rule
  // without weakening any grant or rule precedence boundary.
  if (call?.tool === "Bash" && call.command && isSafeSingleCommand(call.command)) {
    const localized = localizeProjectCommand(call.command, projectPathScope(sourceProject, policy, resolved.source), root);
    if (localized !== call.command) {
      const localMatch = matchPermissionRules(effectiveScopes, { ...call, command: localized, root });
      if (permissionMatchRank(localMatch) > permissionMatchRank(match)) match = localMatch;
    }
  }
  const named = match
    ? { rule: match.rule, list: match.list, ruleScope: match.scope, ...(match.overrides ? { overrides: match.overrides } : {}) }
    : null;
  // An ask grant stops automatic approval, not risk classification. The
  // permission service also needs the red line when choosing whom to ask.
  const guard = call && guardedCall(call, root);
  const risk: ContinuationRisk = guard || (call?.path && (ENV_SECRET_PATH.test(call.path) || SECRET_PATH.test(call.path)))
    ? "secrets" : call?.tool === "Bash" ? classifyContinuationRisk(call.command) : "unknown";
  // No rule or grant in an invalid file is known, so nothing stands in for the operator.
  if (policy.problem && !offered.operatorOnly) {
    return { act: "notify", reason: invalidPolicyReason(policy.problem), risk, grant: grant.source };
  }
  if (match?.list === "deny") {
    return offered.deny
      ? { act: "deny", reason: `deny rule ${match.rule}`, risk, grant: grant.source, ...named }
      : { act: "notify", reason: `deny rule ${match.rule}; the harness offers no deny`, risk, grant: grant.source, ...named };
  }
  if (match?.list === "ask") {
    // Say whose rule it is: the operator's own, Scout's safety hold, or Scout's default.
    const reason = match.hold ? permissionRuleLabel(match)
      : match.builtin ? `Scout's default ask rule ${match.rule}` : `ask rule ${match.rule}`;
    return { act: "notify", reason, risk, grant: grant.source, ...named };
  }
  if (offered.operatorOnly) {
    return { act: "notify", reason: offered.operatorOnly, risk, grant: grant.source };
  }
  let verdict: PermissionSupervisorVerdict;
  if (match?.list === "allow" && !match.builtin) {
    verdict = offered.once
      ? { act: "continue", level: grant.level, reason: permissionRuleLabel(match), risk, grant: grant.source, ...named }
      : { act: "notify", reason: "one-time approval is not offered", risk, grant: grant.source, ...named };
  } else {
    const judged = staysInWorktree(judge(grant, turbo), grant, turbo, call, root);
    // A built-in allow rule names what auto passed; it never passes anything itself.
    verdict = judged.act === "continue" && match?.builtin ? { ...judged, ...named! } : { ...judged, rule: `mode:${mode}`, list: "mode" };
  }
  if (verdict.act !== "continue" || !call) {
    return risk === "secrets" || risk === "destructive" ? { ...verdict, risk } : verdict;
  }
  // Whatever passed it, a call that touches a secret or agent config continues
  // only under an operator rule that names that exact path or command, and a
  // write to Scout's own policy file never continues on its own.
  if (!guard) return verdict;
  const exact = match && !match.builtin && match.list === "allow" && namesExactly(match.rule, call, root);
  if (guard.kind !== "policy" && exact) return verdict;
  const { level: _level, ...held } = verdict;
  return { ...held, act: "notify", reason: guard.reason, risk };
}

/**
 * A linked worktree takes its repository's level, never its folder: what the
 * level passes has to stay in the worktree, symlinks followed. Turbo lets calls
 * leave a project whatever grant covers it, so there this adds nothing.
 */
function staysInWorktree(
  verdict: PermissionSupervisorVerdict,
  grant: Grant,
  turbo: boolean,
  call: Omit<PermissionCall, "root"> | null,
  root: string,
): PermissionSupervisorVerdict {
  if (verdict.act !== "continue" || turbo || !grant.worktree || (call && callStaysInside({ ...call, root }, grant.worktree))) return verdict;
  return { act: "notify", reason: "the call leaves the worktree", risk: verdict.risk, grant: grant.source };
}

type Guard = { kind: "policy" | "config" | "secret"; reason: string };

/** The protected thing a call touches: Scout's policy file, agent config, or a secret. */
export function guardedCall(call: Omit<PermissionCall, "root">, root: string): Guard | null {
  const policyPath = continuationPolicyPath();
  const writes: string[] = [];
  const reads: string[] = [];
  if ((call.tool === "Edit" || call.tool === "Write") && call.path) writes.push(absolutePath(call.path, root));
  if (call.tool === "Read" && call.path) reads.push(absolutePath(call.path, root));
  if (call.tool === "Bash" && call.command) {
    for (const segment of shellSegments(call.command)) {
      writes.push(...writtenFiles(segment, root));
      reads.push(...readFiles(segment).map((file) => absolutePath(file, root)));
      // Any command can carry a secret as an operand (`git add ~/.ssh/id_ed25519`,
      // `scp ~/.aws/credentials host:`), so every plain word and `--flag=value` is checked.
      for (const word of [...segment.words.slice(1), ...segment.redirects]) {
        const value = word.startsWith("-") ? (word.includes("=") ? word.slice(word.indexOf("=") + 1) : "") : word;
        if (value && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) reads.push(absolutePath(value, root));
      }
    }
    if ((ENV_SECRET_PATH.test(call.command) || SECRET_PATH.test(call.command)) && !reads.some((file) => secretTarget(file, root))) reads.push(call.command);
  }
  for (const file of writes) {
    if (scoutPolicyTarget(file, policyPath)) return { kind: "policy", reason: "writes Scout's permission rules" };
  }
  for (const file of writes) {
    const target = agentConfigTarget(file, root, policyPath);
    if (target) return { kind: "config", reason: `writes agent config (${target})` };
  }
  for (const file of [...reads, ...writes]) {
    const secret = file === call.command ? "a secret path" : secretTarget(file, root);
    if (secret) return { kind: "secret", reason: `touches a secret (${secret})` };
  }
  return null;
}

/** An allow rule with no wildcard that names this very path or command. */
function namesExactly(rule: string, call: Omit<PermissionCall, "root">, root: string): boolean {
  const parsed = parsePermissionRule(rule);
  if (!parsed || parsed.pattern === null || /[*?]/.test(parsed.pattern)) return false;
  if (parsed.tool === "Bash") return call.tool === "Bash" && call.command?.trim().replace(/\s+/g, " ") === parsed.pattern.replace(/\s+/g, " ");
  if (!call.path || (parsed.tool !== call.tool && !(parsed.tool === "Edit" && call.tool === "Write"))) return false;
  const pattern = parsed.pattern;
  const target = pattern.startsWith("//") ? pattern.slice(1) : pattern.startsWith("~/") ? absolutePath(pattern, root)
    : resolve(root, pattern.replace(/^\//, ""));
  return resolve(target) === absolutePath(call.path, root);
}

function dialogCall(dialog: ReturnType<typeof parseContinuationDialog>): Omit<PermissionCall, "root"> | null {
  if (!dialog.commandExact || !dialog.command) return null;
  if (dialog.action === "edit") return { tool: "Edit", path: dialog.command };
  if (dialog.action === "write") return { tool: "Write", path: dialog.command };
  return { tool: "Bash", command: dialog.command };
}

export function decidePermissionSupervisor(
  prompt: Pick<ManagedPermissionPrompt, "projectRoot" | "cwd" | "text" | "decisions"> & { sessionId?: string },
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  signals?: PermissionSignals,
  chain?: ChainGrantMatch,
): PermissionSupervisorVerdict {
  const codex = codexCommand(prompt.text);
  const commandCwd = codex && !("invalid" in codex) ? codex.cwd : prompt.cwd;
  const projectGrant = resolveContinuationGrant(policy, {
    herdrSession: "",
    paneId: "",
    cwd: prompt.projectRoot,
    foregroundCwd: commandCwd,
  });
  const resolved = raisedByChain(policy, projectGrant, chain);
  const raised = resolved !== projectGrant;
  const dialog = codex ? null : parseContinuationDialog(prompt.text);
  const call = codex
    ? ("invalid" in codex ? null : { tool: "Bash", command: codex.command })
    : dialogCall(dialog!);
  const offered = { once: prompt.decisions.includes("once"), deny: prompt.decisions.includes("deny") };
  const context = signals ? { signals, ...(prompt.sessionId ? { sessionId: prompt.sessionId } : {}) } : undefined;
  const run = (judged: Grant, signalContext?: PermissionSignalContext) => withRules(policy, judged, call, commandCwd ?? prompt.projectRoot, offered, (grant, turbo) => {
    const notify = (reason: string, risk: ContinuationRisk = "unknown"): PermissionSupervisorVerdict => ({
      act: "notify", reason, risk, grant: grant.source,
    });
    const allows = (risk: ContinuationRisk) => turbo ? turboAllowsRisk(risk) : continuationAllowsRisk(grant.level, risk);
    const passes = (risk: ContinuationRisk): PermissionSupervisorVerdict => ({
      act: "continue", level: grant.level, reason: `${turbo ? "turbo" : grant.level} continues ${risk}`, risk, grant: grant.source,
    });
    const stops = (risk: ContinuationRisk) => notify(`${turbo ? "turbo" : grant.level} does not auto-continue ${risk}${underCeiling(grant)}`, risk);
    if (codex && "invalid" in codex) return notify(codex.reason ?? "unparsed Codex command");
    if (codex && !codex.cwd) return notify("command has no working directory");
    if (!turbo && commandCwd !== undefined && !withinProject(prompt.projectRoot, commandCwd)) {
      return notify("command leaves the granted project");
    }
    if (grant.level === "ask") return notify(noGrantReason(grant));
    if (!offered.once) return notify("one-time approval is not offered");

    const inProject = projectPathScope(prompt.projectRoot, policy, grant.source);
    const effectiveCwd = commandCwd ?? prompt.projectRoot;
    if (codex) {
      const risk = classifyPermissionCommandRisk(codex.command, inProject, effectiveCwd);
      return allows(risk) ? passes(risk) : stops(risk);
    }

    const verdict = decideContinuation({ paneBody: prompt.text, policy: grant.level });
    const riskOnly = verdict.act === "notify" && verdict.reason === `${grant.level} does not auto-continue ${verdict.risk}`;
    const command = dialog!.commandExact && dialog!.action !== "edit" && dialog!.action !== "write";
    const localizedOnly = riskOnly && verdict.risk === "unknown" && command;
    // Turbo judges any exact dialog by its risk; an inexact one was never read whole.
    const turboJudges = turbo && riskOnly && dialog!.commandExact;
    if (verdict.act !== "continue" && !localizedOnly && !turboJudges) return notify(verdict.reason, verdict.risk);
    const risk = command ? classifyPermissionCommandRisk(dialog!.command, inProject, effectiveCwd) : verdict.risk;
    return allows(risk) ? passes(risk) : stops(risk);
  }, signalContext, prompt.projectRoot);
  return creditChain(run(resolved, context), raised ? () => run(projectGrant) : undefined, chain);
}

/** The command or path a managed prompt asks about, for the record: Codex's command, or the dialog's exact one. */
export function permissionPromptCommand(text: string): string | null {
  const codex = codexCommand(text);
  if (codex) return "invalid" in codex ? null : codex.command;
  const dialog = parseContinuationDialog(text);
  return dialog.command ?? null;
}

/** The rule tool a managed prompt is for: Bash, Edit or Write, or none when the dialog names no tool. */
export function permissionPromptTool(text: string): string | undefined {
  if (codexCommand(text)) return "Bash";
  const action = parseContinuationDialog(text).action;
  return action === "bash" ? "Bash" : action === "edit" ? "Edit" : action === "write" ? "Write" : undefined;
}

/** A package script that tests, checks or builds, optionally namespaced (`landing:build`, `test:unit`). */
const LOCAL_SCRIPT = /^(?:[\w.-]+:)*(?:test|lint|typecheck|check|build)(?::[\w.-]+)*$/;
/** Characters after which a command's words are no longer plain; the classifier refuses these itself. */
const UNPLAIN = /[;&|<>`\n\\$"'#*?{}[\]!]/;
/** Options that only move a package manager, swift, or git into another directory. */
const DIRECTORY_OPTION = new Set(["--cwd", "--prefix", "--dir", "--package-path", "-C"]);
const DIRECTORY_TOOLS = new Set(["bun", "npm", "pnpm", "yarn", "git", "swift"]);
const OUTSIDE_PROJECT_PATH = /(?:^|\s|=|@)(?:~|\/)|\.\./;
const ATTACHED_ABSOLUTE_PATH = /^--?[A-Za-z][A-Za-z0-9-]*=?(?:\/|~)/;
const HTTP_URL = /^https?:\/\/\S+$/i;
const FILE_URL = /\bfile:/i;
const SECRET_PATH = /\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\.npmrc\b|\baws_secret|\bcredentials\b|(?:^|[\s/'"=])\.(?:ssh|aws|gnupg|kube|azure)(?:\/|\b)/i;

function stringField(input: unknown, keys: readonly string[]): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/**
 * Policy evaluator for Claude PermissionRequest and ACP permission requests. Returns `continue` only when the active
 * operator-owned continuation grant explicitly covers the tool call's risk
 * inside the granted project; every escalation returns `notify`.
 */
export function decideNativeToolSupervisor(
  input: {
    projectRoot: string;
    cwd?: string;
    toolName: string;
    toolInput: unknown;
    sessionId?: string;
  },
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  signals?: PermissionSignals,
  chain?: ChainGrantMatch,
): PermissionSupervisorVerdict {
  const context = signals ? { signals, ...(input.sessionId ? { sessionId: input.sessionId } : {}) } : undefined;
  const effectiveCwd = input.cwd ?? input.projectRoot;
  const tool = input.toolName.trim().toLowerCase();
  const ruleTool = permissionToolName(input.toolName);
  const call: Omit<PermissionCall, "root"> = ruleTool === "Bash"
    ? { tool: ruleTool, command: stringField(input.toolInput, ["CommandLine", "command"]) }
    : ruleTool === "Read" || ruleTool === "Edit" || ruleTool === "Write"
      ? { tool: ruleTool, path: stringField(input.toolInput, ["Path", "file_path", "TargetFile", "path"]) }
      : ruleTool === "WebFetch"
        ? { tool: ruleTool, url: stringField(input.toolInput, ["url", "Url"]) }
        : { tool: ruleTool };
  let resolved = resolveContinuationGrant(policy, {
    herdrSession: "",
    paneId: "",
    cwd: input.projectRoot,
    foregroundCwd: effectiveCwd,
  });
  let ruleProjectRoot = input.projectRoot;
  const folders = [input.projectRoot, effectiveCwd];
  const isFileCall = ruleTool === "Read" || ruleTool === "Edit" || ruleTool === "Write";
  // `~/` names the home folder, as the guards read it, never `<cwd>/~`.
  let fileTarget = isFileCall && call.path ? absolutePath(call.path, effectiveCwd) : null;
  // If a file call targets a path covered by a different project grant (for
  // example a narrower child `ask` project), switch both the resolved grant and
  // the rule lookup folders before `withRules()` runs so neither parent grant
  // `permissions.allow` nor the parent's `projectRules` can bypass it.
  if (fileTarget) {
    // A repository's grant reaches one worktree. A link out of it is judged where it lands.
    if (resolved.worktree) {
      const landing = canonicalPath(fileTarget);
      if (!withinProject(resolved.worktree, landing)) fileTarget = landing;
    }
    const target = { herdrSession: "", paneId: "", cwd: fileTarget, foregroundCwd: fileTarget };
    const inside = withinProject(input.projectRoot, fileTarget);
    let targetGrant = resolveContinuationGrant(policy, target);
    // A file in some other worktree is not under that repository's grant for
    // this session. Only a stricter grant there has a say.
    if (targetGrant.worktree && !sameGrant(targetGrant, resolved) && targetGrant.level !== "ask"
      && !(inside && continuationLevelRank(targetGrant.level) < continuationLevelRank(resolved.level))) {
      targetGrant = resolveContinuationGrant(policy, target, { inherit: false });
    }
    if (targetGrant.source !== "default" && !sameGrant(targetGrant, resolved)) {
      if (inside && continuationLevelRank(targetGrant.level) <= continuationLevelRank(resolved.level)) {
        resolved = targetGrant;
        ruleProjectRoot = targetGrant.worktree ?? (targetGrant.source.startsWith("project:") ? targetGrant.source.slice("project:".length) : "");
        folders.push(fileTarget);
      } else {
        resolved = { level: "ask", source: "conflict" };
        ruleProjectRoot = "";
      }
    }
  }
  const projectGrant = resolved;
  resolved = raisedByChain(policy, resolved, chain);
  const raised = resolved !== projectGrant;
  const operatorOnly = isOperatorPromptTool(input.toolName, input.toolInput)
    ? `${input.toolName} requires operator approval` : undefined;
  const run = (judged: Grant, signalContext?: PermissionSignalContext) => withRules(policy, judged, call, effectiveCwd, { once: true, deny: true, operatorOnly }, (grant, turbo) => {
    const notify = (reason: string, risk: ContinuationRisk = "unknown"): PermissionSupervisorVerdict => ({
      act: "notify",
      reason,
      risk,
      grant: grant.source,
    });
    const passes = (risk: ContinuationRisk): PermissionSupervisorVerdict => ({
      act: "continue", level: grant.level, reason: `${turbo ? "turbo" : grant.level} continues ${risk}`, risk, grant: grant.source,
    });
    if (!turbo && input.cwd !== undefined && !withinProject(input.projectRoot, input.cwd)) {
      return notify("command leaves the granted project");
    }
    if (grant.level === "ask") return notify(noGrantReason(grant));

    if (ruleTool === "Bash") {
      const command = call.command;
      if (!command) return notify("command is missing");
      const risk = classifyPermissionCommandRisk(command, projectPathScope(input.projectRoot, policy, grant.source), input.cwd ?? input.projectRoot);
      if (turbo) return turboAllowsRisk(risk) ? passes(risk) : notify(`turbo does not auto-continue ${risk}`, risk);
      if (!continuationAllowsRisk(grant.level, risk)) {
        return notify(`${grant.level} does not auto-continue ${risk}${underCeiling(grant)}`, risk);
      }
      return passes(risk);
    }

    if (isFileCall) {
      const rawPath = call.path;
      if (!rawPath || !fileTarget) return notify("file path is missing");
      if (ENV_SECRET_PATH.test(rawPath) || SECRET_PATH.test(rawPath)) return notify("path matches secret pattern", "secrets");
      const inSameGrant = projectPathScope(input.projectRoot, policy, grant.source)(fileTarget) !== null;
      if (!inSameGrant) {
        if (!withinProject(input.projectRoot, fileTarget)) {
          return turbo ? passes("unknown") : notify(`file path leaves the granted project${underCeiling(grant)}`, "unknown");
        }
        return notify("file path is governed by a narrower project grant", "unknown");
      }
      if (!continuationAllowsRisk(grant.level, "workspace")) {
        return notify(`${grant.level} does not auto-continue workspace`, "workspace");
      }
      return { act: "continue", level: grant.level, reason: `${grant.level} continues workspace`, risk: "workspace", grant: grant.source };
    }

    // Turbo passes any other tool; operator questions and plan gates returned above.
    if (turbo) return passes("unknown");
    return notify(`${input.toolName} requires operator approval`);
  }, signalContext, ruleProjectRoot, folders);
  return creditChain(run(resolved, context), raised ? () => run(projectGrant) : undefined, chain);
}

/** Answers whether an absolute path lies inside the project under the same grant that covers the request. */
type ProjectPathScope = (path: string) => string | null;

function projectPathScope(projectRoot: string, policy: ContinuationPolicyFile, grantSource: string): ProjectPathScope {
  return (path) => {
    if (path.split("/").includes("..") || !withinProject(projectRoot, path)) return null;
    // A path under a narrower (or different) grant keeps that grant's say.
    const own = resolveContinuationGrant(policy, { herdrSession: "", paneId: "", cwd: projectRoot, foregroundCwd: path });
    if (own.source !== grantSource) return null;
    return relative(resolve(projectRoot), resolve(path)) || ".";
  };
}

/**
 * Rewrites absolute paths that stay inside the granted project as project-relative
 * ones, then drops a leading directory option (`bun --cwd x`, `bun run --cwd x`,
 * `git -C x`) that only moves the command deeper into the project. Agents that
 * run from a parent folder address every worktree by absolute path; without this
 * every one of their commands reads as leaving the project. Anything that is not
 * plain words is returned unchanged, for the classifier to refuse.
 */
function quoteWordIfNeeded(word: string): string | null {
  if (!/[\s|'"()&;<>#*?{}[\]!$`\\]/.test(word)) return word;
  if (!word.includes("'") && !/[\n\r]/.test(word)) return `'${word}'`;
  if (!/["$`\\!\n\r]/.test(word)) return `"${word}"`;
  return null;
}

export function localizeProjectCommand(command: string, inProject: ProjectPathScope, cwd?: string): string {
  const parsed = safeSingleCommandWords(command);
  if (!parsed) return command;
  let changed = false;
  const words = parsed.map((word, index) => {
    // Preserve argv[0] verbatim so a project-local binary never masquerades as a system tool.
    if (index === 0) return word;
    const attached = /^(--?[A-Za-z][A-Za-z0-9-]*=)(\/.*)$/.exec(word);
    const prefix = attached?.[1] ?? "";
    const path = attached?.[2] ?? word;
    if (!path.startsWith("/")) return word;
    const local = inProject(path);
    if (local === null) return word;
    changed = true;
    return `${prefix}${local}`;
  });
  if (DIRECTORY_TOOLS.has(words[0] ?? "")) {
    const at = words[0] === "swift" ? 2 : words[0] !== "git" && words[1] === "run" ? 2 : 1;
    const option = words[at] ?? "";
    const rawOption = parsed[at] ?? "";
    const [name, inline] = option.includes("=") ? [option.slice(0, option.indexOf("=")), option.slice(option.indexOf("=") + 1)] : [option, undefined];
    const rawInline = rawOption.includes("=") ? rawOption.slice(rawOption.indexOf("=") + 1) : undefined;
    const toolAllowsOption = DIRECTORY_OPTION.has(name)
      && ((name === "-C") === (words[0] === "git" || words[0] === "pnpm"))
      && ((name === "--package-path") === (words[0] === "swift"));
    if (toolAllowsOption) {
      const target = inline ?? words[at + 1];
      const rawTarget = rawInline ?? parsed[at + 1];
      if (target && rawTarget && !target.startsWith("/") && !target.startsWith("~") && !target.split("/").includes("..") && !target.startsWith("-")) {
        // An originally-absolute target was already verified by `inProject` above.
        // An originally-relative target must resolve inside the same grant from `cwd`.
        const targetAllowed = rawTarget.startsWith("/")
          ? true
          : Boolean(cwd && inProject(resolve(cwd, target)) !== null);
        if (targetAllowed) {
          words.splice(at, inline === undefined ? 2 : 1);
          changed = true;
        }
      }
    }
  }
  if (!changed) return command;
  const quoted = words.map(quoteWordIfNeeded);
  if (quoted.some((word) => word === null)) return command;
  return quoted.join(" ");
}

function classifyPermissionCommandRisk(rawCommand: string | null, inProject?: ProjectPathScope, cwd?: string): ContinuationRisk {
  const command = rawCommand && inProject ? localizeProjectCommand(rawCommand, inProject, cwd) : rawCommand;
  const risk = classifyContinuationRisk(command);
  if (!command) return risk;
  // Never downgrade an already-classified destructive or secrets command to
  // `unknown` when single-command tokenization or path checks fail (for example
  // `rm -rf /tmp/x`, `cat ~/.ssh/id_ed25519`, or chained destructive commands).
  if (risk === "destructive" || risk === "secrets") return risk;
  const words = safeSingleCommandWords(command);
  if (!words) return "unknown";
  const pathWords = words.filter((word, index) => !HTTP_URL.test(word) || !remoteHttpOperand(words, index));
  if (pathWords.some((word) => FILE_URL.test(word) || OUTSIDE_PROJECT_PATH.test(word) || ATTACHED_ABSOLUTE_PATH.test(word))) {
    return "unknown";
  }
  if (risk !== "workspace") return risk;
  if (/^(?:bun|npm|pnpm|yarn)$/.test(words[0] ?? "") && words[1] === "run" && !LOCAL_SCRIPT.test(words[2] ?? "")) {
    return "unknown";
  }
  return risk;
}

function remoteHttpOperand(words: string[], index: number): boolean {
  const executable = words[0]?.toLowerCase();
  if (executable === "curl") {
    if (index !== words.length - 1) return false;
    const previous = words[index - 1] ?? "";
    return previous === "--url" || !previous.startsWith("-");
  }
  if (executable === "git" && words[1]?.toLowerCase() === "push") {
    return index === 2 || (words[2] === "--" && index === 3);
  }
  return false;
}

function withinProject(projectRoot: string, cwd: string): boolean {
  if (!cwd || !isAbsolute(cwd) || !isAbsolute(projectRoot)) return false;
  const root = resolve(projectRoot);
  const target = resolve(cwd);
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export const CODEX_COMMAND_LIMIT = 8_192;

function codexCommand(text: string): { command: string; cwd?: string } | { invalid: true; reason?: string } | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const request = value as Record<string, unknown>;
  if (request.method !== "item/commandExecution/requestApproval") return undefined;
  if (typeof request.command !== "string" || !request.command.trim()) return { invalid: true };
  if (request.cwd !== undefined && typeof request.cwd !== "string") return { invalid: true };
  if (request.command.length > CODEX_COMMAND_LIMIT) {
    // Explain the hold without making a truncated command eligible for evaluation or logging.
    return {
      invalid: true,
      reason: `Codex sent a ${request.command.length}-character command. Automatic approval checks commands up to ${CODEX_COMMAND_LIMIT} characters.`,
    };
  }
  return { command: request.command, ...(typeof request.cwd === "string" ? { cwd: request.cwd } : {}) };
}

export type PermissionHeldBy = "rule" | "signal" | "mode" | "guard" | "reviewer" | "breaker" | "size" | "unassessed";

/** Says what held a call, from its verdict or from the parts of it a record keeps. */
export function permissionHold(verdict: Record<string, unknown> | null | undefined): { heldBy: PermissionHeldBy; reason: string } {
  const reason = typeof verdict?.reason === "string" && verdict.reason.trim() ? verdict.reason.trim() : null;
  if (!verdict || !reason) return { heldBy: "unassessed", reason: "No permission rule or reviewer assessed this call." };
  if (verdict.heldBy === "reviewer" || verdict.heldBy === "breaker" || verdict.heldBy === "size") return { heldBy: verdict.heldBy, reason };
  if (verdict.signal && (verdict.held === true || verdict.held === "true")) {
    return { heldBy: "signal", reason: typeof verdict.signalLine === "string" && verdict.signalLine ? verdict.signalLine : reason };
  }
  if (verdict.ruleScope === SAFETY_HOLD_SCOPE) return { heldBy: "guard", reason };
  if (verdict.list === "allow" || verdict.list === "ask" || verdict.list === "deny") return { heldBy: "rule", reason };
  return { heldBy: verdict.list === "mode" ? "mode" : "guard", reason };
}
