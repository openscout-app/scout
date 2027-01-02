/**
 * Permission Advisor: analyzes the continuation audit log and current policy
 * to surface repeatable approval friction, simulate candidate rules against
 * in-window requests, and emit two-prong tuning recommendations:
 *   - Prong A (inside the harness): Claude Code / Antigravity / Codex rules
 *     that prevent unnecessary escalations before they reach Scout.
 *   - Prong B (outside the harness): Scout `continuation-policy.json` changes
 *     (allow rules, built-in ask lifts, project grants, signal calibration).
 *
 * Pure and read-only by default. Never suggests lifting operator-written asks,
 * clusters with prior operator denials, secret/policy touches, home-directory
 * grants, blanket shell/interpreter allows, or destructive defaults.
 */

import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

import {
  continuationAuditPath,
  continuationPermissionScopes,
  continuationPolicyPath,
  loadContinuationPolicy,
  resolveContinuationGrant,
  type ContinuationPolicyFile,
} from "./grants.js";
import {
  permissionRecordRow,
  permissionRulesView,
  readContinuationAudit,
  type PermissionRecordRow,
} from "./permission-log.js";
import {
  DEFAULT_PERMISSION_RULES,
  isSafeSingleCommand,
  matchPermissionRules,
  parsePermissionRule,
  permissionScope,
  permissionToolName,
  safeSingleCommandWords,
  type PermissionCall,
  type PermissionList,
  type PermissionMode,
} from "./rules.js";
import { guardedCall, localizeProjectCommand } from "../permission-supervisor.js";

const DAY_MS = 24 * 60 * 60_000;

export type PermissionAdvisorOptions = {
  since?: number;
  until?: number;
  minAsks?: number;
  project?: string;
  agent?: string;
  limit?: number;
};

export type AdvisorCategory = "builtin-ask" | "workspace-unknown" | "outside-grant" | "signal";
export type AdvisorSafetyTier = "safe_local" | "workflow_publish" | "cross_boundary";

export type AdvisorProngA = {
  claudeCode?: string;
  antigravity?: string;
  codex?: string;
};

export type AdvisorProngB = {
  action: "allow" | "lift-ask-and-allow" | "grant-project";
  rule?: string;
  removeFromAsk?: string;
  project?: string;
  wouldPrevent: number;
  shadowedBy?: string[];
};

export type PermissionAdvisorRecommendation = {
  id: string;
  shape: string;
  category: AdvisorCategory;
  safetyTier: AdvisorSafetyTier;
  askedCount: number;
  answeredCount: number;
  approvedCount: number;
  deniedCount: number;
  approvalRate: number;
  frictionScore: number;
  backends: string[];
  samples: string[];
  why: string;
  prongA: AdvisorProngA;
  prongB: AdvisorProngB;
};

export type PermissionAdvisorSignalReport = {
  signal: string;
  fired: number;
  held: number;
  yes: number;
  no: number;
  approvalRate: number | null;
  note: string;
};

export type PermissionAdvisorStaleRule = {
  scope: string;
  list: PermissionList;
  rule: string;
};

export type PermissionAdvisorReport = {
  since: number;
  until: number;
  summary: {
    totalDecisions: number;
    autoApproved: number;
    autoDenied: number;
    asked: number;
    answered: number;
    operatorApprovalRate: number | null;
    deflectionRate: number | null;
    estimatedInterruptionsPreventable: number;
  };
  byBackend: Array<{ backend: string; approved: number; asked: number; answered: number; denied: number }>;
  recommendations: PermissionAdvisorRecommendation[];
  signals: PermissionAdvisorSignalReport[];
  staleAllowRules: PermissionAdvisorStaleRule[];
};

const BUILTIN_ASK_SET = new Set<string>(DEFAULT_PERMISSION_RULES.ask);
const PUBLISH_PREFIXES = new Set(["git push", "gh pr create", "gh pr merge", "gh workflow run", "gh run rerun", "npm publish", "bun publish"]);
const CROSS_BOUNDARY_BINS = new Set(["ssh", "scp", "rsync", "sftp", "curl", "wget"]);
const NEVER_BLANKET_ALLOW_BINS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh",
  "sudo", "su", "doas", "eval", "exec", "env",
  "python", "python3", "node", "perl", "ruby", "deno",
  "npx", "bunx", "osascript", "xargs", "find", "awk",
]);
const TWO_WORD_BINS = new Set(["git", "gh", "bun", "npm", "pnpm", "yarn", "cargo", "swift", "scout", "docker", "kubectl", "launchctl"]);
const THREE_WORD_GROUPS = new Set(["gh pr", "gh run", "gh issue", "gh repo", "gh workflow", "git worktree", "bun run"]);

function canonicalBashShape(command: string | null): { shape: string; suggestedRule: string | null; binary: string } {
  if (!command) return { shape: "Bash:(empty)", suggestedRule: null, binary: "" };
  const words = safeSingleCommandWords(command);
  if (!words) return { shape: "Bash:(compound)", suggestedRule: null, binary: "" };
  // Strip leading VAR=val assignments.
  let offset = 0;
  while (offset < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[offset]!)) offset++;
  const rest = words.slice(offset);
  if (!rest.length) return { shape: "Bash:(empty)", suggestedRule: null, binary: "" };
  const bin = basename(rest[0]!);
  // Unwrap leading directory options (`git -C <dir> push`, `bun --cwd <dir> test`, `swift test --package-path ...`).
  const clean: string[] = [bin];
  for (let i = 1; i < rest.length; i++) {
    const token = rest[i]!;
    if ((bin === "git" || bin === "pnpm") && token === "-C") { i++; continue; }
    if ((bin === "bun" || bin === "npm" || bin === "yarn") && (token === "--cwd" || token === "--prefix")) { i++; continue; }
    if (bin === "swift" && token === "--package-path") { i++; continue; }
    if (token.startsWith("--cwd=") || token.startsWith("--prefix=") || token.startsWith("--package-path=")) continue;
    clean.push(token);
  }
  const w1 = clean[1] && !clean[1].startsWith("-") && !clean[1].includes("/") ? clean[1] : "";
  const w2 = w1 && clean[2] && !clean[2].startsWith("-") && !clean[2].includes("/") ? clean[2] : "";
  const pair = w1 ? `${bin} ${w1}` : bin;
  let prefix = bin;
  if (THREE_WORD_GROUPS.has(pair) && w2) {
    prefix = `${pair} ${w2}`;
  } else if (TWO_WORD_BINS.has(bin) && w1) {
    prefix = pair;
  } else if (bin === "curl") {
    const hosts = [...command.matchAll(/\bhttps?:\/\/([^/\s:'"]+)/gi)].map((m) => m[1]!.toLowerCase());
    if (hosts.length > 0 && hosts.every((h) => h.startsWith("127.0.0.1") || h.startsWith("localhost") || h.startsWith("[::1]"))) {
      return { shape: "Bash(curl localhost)", suggestedRule: "Bash(curl *http://127.0.0.1:*/*)", binary: "curl" };
    }
  }
  const candidate = `Bash(${prefix}:*)`;
  return {
    shape: `Bash(${prefix})`,
    suggestedRule: parsePermissionRule(candidate) ? candidate : null,
    binary: bin,
  };
}

function rowToCall(row: PermissionRecordRow): PermissionCall | null {
  if (!row.tool) return null;
  const tool = permissionToolName(row.tool);
  const root = row.project ?? "/";
  if (tool === "Bash") return row.command ? { tool, command: row.command, root } : null;
  if (tool === "Read" || tool === "Edit" || tool === "Write") return row.command ? { tool, path: row.command, root } : null;
  return { tool, root };
}

function classifyClusterSafety(shape: string, sampleRows: PermissionRecordRow[]): AdvisorSafetyTier | "never" {
  // Always run built-in deny and guardedCall (secret, agent-config, policy) checks
  // on every observed row, including outside-grant file operations where rule is null.
  const denyScope = permissionScope("builtin-deny", { deny: [...DEFAULT_PERMISSION_RULES.deny] }, { deny: false, ask: false, allow: false });
  for (const row of sampleRows) {
    const call = rowToCall(row);
    if (!call) continue;
    if (matchPermissionRules([denyScope], call)?.list === "deny") return "never";
    const guard = guardedCall(call, call.root);
    if (guard?.kind === "policy" || guard?.kind === "secret" || guard?.kind === "config") return "never";
  }

  const inner = shape.replace(/^Bash\(/, "").replace(/(?::\*|\s*\*)?\)$/, "").trim();
  const parts = inner.split(/\s+/).filter(Boolean);
  const bin = parts[0] ?? "";
  if (NEVER_BLANKET_ALLOW_BINS.has(bin)) return "never";
  // Never recommend bare `Bash(bun:*)` (allows `bun -e` arbitrary execution); subcommands like `bun test` / `bun install` are fine.
  if (parts.length === 1 && (bin === "bun" || bin === "npm" || bin === "pnpm" || bin === "yarn")) return "never";
  if (PUBLISH_PREFIXES.has(inner)) return "workflow_publish";
  if (CROSS_BOUNDARY_BINS.has(bin) || shape.startsWith("Path(")) return "cross_boundary";
  return "safe_local";
}

function within(path: string, root: string): boolean {
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

function isUnsafeGrantDirectory(dir: string, policyPath: string): boolean {
  const target = resolve(dir);
  const home = resolve(homedir());
  // Never grant `/`, `$HOME`, or any ancestor of `$HOME`.
  if (target === resolve(sep) || within(home, target)) return true;
  // Never grant a directory containing Scout's own policy file or secret stores.
  if (within(policyPath, target)) return true;
  const sensitiveCheck = guardedCall({ tool: "Write", path: resolve(target, "probe") }, target);
  if (sensitiveCheck?.kind === "policy" || sensitiveCheck?.kind === "secret" || sensitiveCheck?.kind === "config") return true;
  return false;
}

function outsideGrantBucket(filePath: string): string {
  const dir = dirname(resolve(filePath));
  const home = resolve(homedir());
  if (dir === home) return home;
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  if (dir.startsWith(prefix)) {
    const relParts = dir.slice(prefix.length).split(sep).filter(Boolean);
    if (relParts.length >= 2) return resolve(home, relParts[0]!, relParts[1]!);
    if (relParts.length === 1) return resolve(home, relParts[0]!);
  }
  const parts = dir.split(sep).filter(Boolean);
  if (parts.length >= 3) return `${sep}${parts.slice(0, 3).join(sep)}`;
  return dir;
}

function commonParentDir(paths: string[]): string | null {
  const abs = paths.filter((p) => isAbsolute(p)).map((p) => resolve(dirname(p)));
  if (!abs.length) return null;
  let parts = abs[0]!.split(sep);
  for (const dir of abs.slice(1)) {
    const next = dir.split(sep);
    let i = 0;
    while (i < parts.length && i < next.length && parts[i] === next[i]) i++;
    parts = parts.slice(0, i);
  }
  const joined = parts.join(sep) || sep;
  return joined === sep || parts.length < 3 ? null : joined;
}

function isLiftableBuiltinAsk(rule: string, policy: ContinuationPolicyFile): boolean {
  if (!BUILTIN_ASK_SET.has(rule)) return false;
  // Never suggest lifting an ask rule that the operator explicitly pinned on a project.
  for (const grant of policy.grants) {
    if (grant.scope === "project" && grant.permissions?.ask?.includes(rule)) return false;
  }
  if (Object.values(policy.projectRules ?? {}).some((lists) => lists.ask?.includes(rule))) return false;
  return true;
}

function policyWithAskLifted(policy: ContinuationPolicyFile, askRule: string): ContinuationPolicyFile {
  const currentAsk = policy.permissions?.ask ?? [...DEFAULT_PERMISSION_RULES.ask];
  return {
    ...policy,
    permissions: {
      ...policy.permissions,
      ask: currentAsk.filter((entry) => entry !== askRule),
    },
  };
}

function requestKey(row: PermissionRecordRow): string {
  return row.requestId ? `req:${row.requestId}` : `row:${row.at}:${row.tool ?? ""}:${row.command ?? ""}`;
}

function simulateCandidateAllow(
  rows: PermissionRecordRow[],
  candidateRule: string,
  policy: ContinuationPolicyFile,
  removeFromAsk?: string,
): { preventedCount: number; shadowedBy: string[]; shadowedByBuiltinAsk?: string } {
  const candidateScope = permissionScope("advisor-candidate", { allow: [candidateRule] }, { deny: false, ask: false, allow: false });
  const simPolicy = removeFromAsk ? policyWithAskLifted(policy, removeFromAsk) : policy;
  const preventedRequests = new Set<string>();
  const shadowed = new Set<string>();
  let shadowedByBuiltinAsk: string | undefined;

  for (const row of rows) {
    const call = rowToCall(row);
    if (!call) continue;
    const resolved = resolveContinuationGrant(simPolicy, { herdrSession: "", paneId: "", cwd: call.root, foregroundCwd: call.root });
    const mode: PermissionMode = resolved.level === "ask" ? "default" : "auto";
    const scopes = [candidateScope, ...continuationPermissionScopes(simPolicy, resolved.source, mode, call.root, call)];

    const evaluate = (subject: PermissionCall) => matchPermissionRules(scopes, subject);
    let decided = evaluate(call);
    if (call.tool === "Bash" && call.command && isSafeSingleCommand(call.command)) {
      const inProject = (target: string) => {
        if (target.split("/").includes("..") || !within(target, call.root)) return null;
        const own = resolveContinuationGrant(simPolicy, { herdrSession: "", paneId: "", cwd: call.root, foregroundCwd: target });
        if (own.source !== resolved.source) return null;
        const base = resolve(call.root);
        const abs = resolve(target);
        return abs === base ? "." : abs.slice(base.endsWith(sep) ? base.length : base.length + 1);
      };
      const localized = localizeProjectCommand(call.command, inProject, call.root);
      if (localized !== call.command) {
        const localDecided = evaluate({ ...call, command: localized });
        if (localDecided) {
          const rank = (entry: ReturnType<typeof matchPermissionRules>): number => {
            if (!entry) return 0;
            if (entry.list === "deny") return entry.builtin ? 4 : 5;
            if (entry.list === "ask") return entry.builtin ? 2 : 3;
            return entry.builtin ? 0 : 1;
          };
          if (rank(localDecided) > rank(decided)) decided = localDecided;
        }
      }
    }

    if (!decided) continue;
    if (decided.scope === "advisor-candidate" && decided.list === "allow" && decided.rule === candidateRule) {
      if (guardedCall(call, call.root)) continue;
      preventedRequests.add(requestKey(row));
    } else if (decided.list === "deny" || decided.list === "ask") {
      shadowed.add(`${decided.list} ${decided.rule}`);
      if (decided.list === "ask" && !shadowedByBuiltinAsk && isLiftableBuiltinAsk(decided.rule, policy)) {
        shadowedByBuiltinAsk = decided.rule;
      }
    }
  }

  return {
    preventedCount: preventedRequests.size,
    shadowedBy: [...shadowed],
    ...(shadowedByBuiltinAsk ? { shadowedByBuiltinAsk } : {}),
  };
}

function buildProngA(rule: string | null, shape: string, backends: string[], hasChainedOrQuoted: boolean): AdvisorProngA {
  const out: AdvisorProngA = {};
  if (rule) {
    out.claudeCode = `Add "${rule}" to ~/.claude/settings.json under permissions.allow`;
  }
  if (backends.some((b) => b.includes("antigravity"))) {
    const inner = shape.replace(/^Bash\(/, "").replace(/(?::\*|\s*\*)?\)$/, "").trim();
    if (hasChainedOrQuoted) {
      out.antigravity = `Keep "${inner}" as a standalone single command (avoid && / pipes / $VAR) so Antigravity prefix-approval matches cleanly`;
    } else if (rule?.startsWith("Bash(")) {
      out.antigravity = `Approve prefix "${inner}" in Antigravity so routine calls skip escalation`;
    } else if (shape.startsWith("Path(")) {
      out.antigravity = `Add ${shape.slice(5, -1)} as an allowed workspace path (or avoid dotdirs) so harness file edits do not prompt`;
    }
  }
  if (backends.some((b) => b.includes("codex")) && rule?.startsWith("Bash(")) {
    const words = shape.replace(/^Bash\(/, "").replace(/(?::\*|\s*\*)?\)$/, "").trim().split(/\s+/).filter(Boolean);
    out.codex = `Add prefix_rule(pattern=${JSON.stringify(words)}, decision="allow") in ~/.codex/rules/`;
  }
  return out;
}

/**
 * Generates a ranked two-prong Permission Advisor report from the continuation
 * audit log and current policy. Read-only; writes nothing.
 */
export function advisePermissions(
  options: PermissionAdvisorOptions = {},
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  auditPath = continuationAuditPath(),
  now = Date.now(),
  policyPath = continuationPolicyPath(),
): PermissionAdvisorReport {
  const since = options.since ?? now - 14 * DAY_MS;
  const until = options.until ?? now;
  const minAsks = Math.max(1, options.minAsks ?? 3);
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));

  const entries = readContinuationAudit(auditPath, since);
  const rows: PermissionRecordRow[] = [];
  for (const entry of entries) {
    const row = permissionRecordRow(entry);
    if (!row || row.at < since || row.at > until) continue;
    if (options.project && !(row.project && within(row.project, options.project))) continue;
    if (options.agent) {
      const needle = options.agent.toLowerCase();
      if (row.agentId !== options.agent && !row.agentName?.toLowerCase().includes(needle)) continue;
    }
    rows.push(row);
  }

  // Index operator answers by requestId for accurate approval/denial pairing.
  const answerByRequest = new Map<string, string>();
  const byBackendMap = new Map<string, { approved: number; asked: number; answered: number; denied: number }>();
  const signalMap = new Map<string, { fired: number; held: number; yes: number; no: number }>();
  const matchedAllowRules = new Set<string>();

  let autoApproved = 0;
  let autoDenied = 0;
  let asked = 0;
  let answered = 0;
  let operatorYes = 0;
  let operatorNo = 0;

  for (const row of rows) {
    if (row.decision === "answered" && row.requestId && row.answer) {
      answerByRequest.set(row.requestId, row.answer);
    }
    if (row.decision === "approved" && row.list === "allow") {
      matchedAllowRules.add(row.rule);
    }
  }

  type Cluster = {
    id: string;
    shape: string;
    category: AdvisorCategory;
    suggestedRule: string | null;
    removeFromAsk?: string;
    outsidePaths: string[];
    askedRows: PermissionRecordRow[];
    seenRequests: Set<string>;
    answeredCount: number;
    approvedCount: number;
    deniedCount: number;
    backends: Set<string>;
    samples: string[];
    hasChainedOrQuoted: boolean;
  };
  const clusters = new Map<string, Cluster>();

  for (const row of rows) {
    const backend = row.backend ?? "unknown";
    const b = byBackendMap.get(backend) ?? { approved: 0, asked: 0, answered: 0, denied: 0 };
    if (row.decision === "approved") { autoApproved++; b.approved++; }
    else if (row.decision === "denied") { autoDenied++; b.denied++; }
    else if (row.decision === "asked") { asked++; b.asked++; }
    else if (row.decision === "answered") {
      answered++; b.answered++;
      if (row.answer === "deny") operatorNo++;
      else operatorYes++;
    }
    byBackendMap.set(backend, b);

    if (row.signal) {
      const s = signalMap.get(row.signal) ?? { fired: 0, held: 0, yes: 0, no: 0 };
      if (row.decision === "asked" || row.decision === "approved" || row.decision === "denied") {
        s.fired++;
        if (row.held) s.held++;
      }
      if (row.decision === "answered") {
        if (row.answer === "deny") s.no++;
        else s.yes++;
      }
      signalMap.set(row.signal, s);
    }

    if (row.decision !== "asked") continue;

    const tool = permissionToolName(row.tool ?? "");
    const ans = row.requestId ? answerByRequest.get(row.requestId) : undefined;
    const isOutsideGrant = row.reason.includes("no project continuation grant") || row.reason.includes("leaves the granted project");
    const isAskRule = row.list === "ask";
    const isBuiltinAsk = isAskRule && isLiftableBuiltinAsk(row.rule, policy);
    const isSignalHeld = row.held === true && Boolean(row.signal);

    // Respect operator-written ask rules: never recommend lifting an ask rule the operator authored.
    if (isAskRule && !isBuiltinAsk) continue;

    let key: string;
    let shape: string;
    let category: AdvisorCategory;
    let suggestedRule: string | null = null;
    let removeFromAsk: string | undefined;

    if (isOutsideGrant && row.command && isAbsolute(row.command) && tool !== "Bash") {
      const dir = outsideGrantBucket(row.command);
      key = `outside:${dir}`;
      shape = `Path(${dir})`;
      category = "outside-grant";
    } else if (isBuiltinAsk) {
      key = `ask:${row.rule}`;
      shape = row.rule;
      category = "builtin-ask";
      suggestedRule = row.rule;
      removeFromAsk = row.rule;
    } else if (tool === "Bash") {
      // Exclude chained/compound shell commands from single-command allow recommendations
      // so `git status && git push` never inflates `Bash(git status)` approval rates.
      if (!isSafeSingleCommand(row.command)) continue;
      const parsed = canonicalBashShape(row.command);
      if (!parsed.suggestedRule) continue;
      key = `${isSignalHeld ? `signal:${row.signal}:` : "bash:"}${parsed.shape}`;
      shape = parsed.shape;
      category = isSignalHeld ? "signal" : "workspace-unknown";
      suggestedRule = parsed.suggestedRule;
    } else {
      key = `tool:${tool}`;
      shape = tool;
      category = isSignalHeld ? "signal" : "workspace-unknown";
      suggestedRule = parsePermissionRule(tool) ? tool : null;
    }

    const cluster = clusters.get(key) ?? {
      id: key,
      shape,
      category,
      suggestedRule,
      removeFromAsk,
      outsidePaths: [],
      askedRows: [],
      seenRequests: new Set<string>(),
      answeredCount: 0,
      approvedCount: 0,
      deniedCount: 0,
      backends: new Set<string>(),
      samples: [],
      hasChainedOrQuoted: false,
    };
    const rKey = requestKey(row);
    if (!cluster.seenRequests.has(rKey)) {
      cluster.seenRequests.add(rKey);
      cluster.askedRows.push(row);
      if (ans) {
        cluster.answeredCount++;
        if (ans === "deny") cluster.deniedCount++;
        else cluster.approvedCount++;
      }
    }
    cluster.backends.add(backend);
    if (row.command && isOutsideGrant && isAbsolute(row.command)) cluster.outsidePaths.push(row.command);
    if (row.command && tool === "Bash" && !isSafeSingleCommand(row.command)) cluster.hasChainedOrQuoted = true;
    if (row.command && cluster.samples.length < 3 && !cluster.samples.includes(row.command.slice(0, 120))) {
      cluster.samples.push(row.command.slice(0, 120));
    }
    clusters.set(key, cluster);
  }

  const recommendations: PermissionAdvisorRecommendation[] = [];

  for (const cluster of clusters.values()) {
    if (cluster.askedRows.length < minAsks) continue;
    // Hard safety invariant: never recommend auto-allowing a shape the operator denied
    // or never explicitly approved in this window.
    if (cluster.deniedCount > 0) continue;
    if (cluster.answeredCount === 0 || cluster.approvedCount === 0) continue;

    const approvalRate = cluster.approvedCount / cluster.answeredCount;
    if (approvalRate < 0.9) continue;

    const safetyTier = classifyClusterSafety(cluster.shape, cluster.askedRows);
    if (safetyTier === "never") continue;

    const backends = [...cluster.backends].sort();
    let prongB: AdvisorProngB;
    let why: string;

    if (cluster.category === "outside-grant") {
      const candidateDir = commonParentDir(cluster.outsidePaths) ?? dirname(resolve(cluster.outsidePaths[0]!));
      if (isUnsafeGrantDirectory(candidateDir, policyPath)) continue;
      const existing = resolveContinuationGrant(policy, { herdrSession: "", paneId: "", cwd: candidateDir, foregroundCwd: candidateDir });
      if (existing.level !== "ask") continue;
      prongB = {
        action: "grant-project",
        project: candidateDir,
        wouldPrevent: cluster.askedRows.length,
      };
      why = `${cluster.askedRows.length} file operations under ${candidateDir} escalated because no project grant covers that directory.`;
    } else {
      const rule = cluster.suggestedRule;
      if (!rule) continue;
      // Simulate candidate rule directly against this cluster's distinct in-window asks.
      const baseSim = simulateCandidateAllow(cluster.askedRows, rule, policy);
      const effectiveRemoveAsk = cluster.removeFromAsk ?? baseSim.shadowedByBuiltinAsk;
      const sim = effectiveRemoveAsk
        ? simulateCandidateAllow(cluster.askedRows, rule, policy, effectiveRemoveAsk)
        : baseSim;
      if (sim.preventedCount <= 0) continue;

      prongB = {
        action: effectiveRemoveAsk ? "lift-ask-and-allow" : "allow",
        rule,
        ...(effectiveRemoveAsk ? { removeFromAsk: effectiveRemoveAsk } : {}),
        wouldPrevent: sim.preventedCount,
        ...(baseSim.shadowedBy.length ? { shadowedBy: baseSim.shadowedBy } : {}),
      };
      why = effectiveRemoveAsk
        ? `Built-in ask rule ${effectiveRemoveAsk} prompted ${cluster.askedRows.length} times (${cluster.approvedCount}/${cluster.answeredCount} approved, 0 denied). Lifting it from ask and adding allow would prevent ${sim.preventedCount} of those asks.`
        : `Fell through to mode:auto ("unknown") ${cluster.askedRows.length} times (${cluster.approvedCount}/${cluster.answeredCount} approved, 0 denied).`;
    }

    const frictionScore = Number((prongB.wouldPrevent * approvalRate).toFixed(2));
    recommendations.push({
      id: cluster.id,
      shape: cluster.shape,
      category: cluster.category,
      safetyTier,
      askedCount: cluster.askedRows.length,
      answeredCount: cluster.answeredCount,
      approvedCount: cluster.approvedCount,
      deniedCount: cluster.deniedCount,
      approvalRate: Number(approvalRate.toFixed(3)),
      frictionScore,
      backends,
      samples: cluster.samples,
      why,
      prongA: buildProngA(cluster.suggestedRule, cluster.shape, backends, cluster.hasChainedOrQuoted),
      prongB,
    });
  }

  recommendations.sort((a, b) => b.frictionScore - a.frictionScore || b.askedCount - a.askedCount);
  const topRecommendations = recommendations.slice(0, limit);

  const signals: PermissionAdvisorSignalReport[] = [...signalMap.entries()]
    .sort((a, b) => b[1].fired - a[1].fired)
    .map(([signal, s]) => {
      const answeredSig = s.yes + s.no;
      const rate = answeredSig > 0 ? Number((s.yes / answeredSig).toFixed(3)) : null;
      const note = answeredSig >= 5 && s.no === 0
        ? `High-noise candidate: ${s.yes}/${answeredSig} approved with 0 denials — consider scoping or exempting trusted projects.`
        : s.no > 0
          ? `Catching real blocks (${s.no} denied) — keep enabled.`
          : `Low sample size (${answeredSig} answered) — keep observing.`;
      return { signal, fired: s.fired, held: s.held, yes: s.yes, no: s.no, approvalRate: rate, note };
    });

  // Surface explicit non-builtin allow rules that saw zero matches in this window.
  const rulesView = permissionRulesView(policy, policyPath);
  const staleAllowRules: PermissionAdvisorStaleRule[] = [];
  for (const scope of rulesView.scopes) {
    for (const item of scope.lists.allow) {
      if (!item.builtin && !matchedAllowRules.has(item.rule)) {
        staleAllowRules.push({ scope: scope.scope, list: "allow", rule: item.rule });
      }
    }
  }

  const totalOperatorAnswered = operatorYes + operatorNo;
  const totalEvaluated = autoApproved + autoDenied + asked;
  const estimatedInterruptionsPreventable = topRecommendations.reduce((sum, rec) => sum + rec.prongB.wouldPrevent, 0);

  return {
    since,
    until,
    summary: {
      totalDecisions: rows.length,
      autoApproved,
      autoDenied,
      asked,
      answered,
      operatorApprovalRate: totalOperatorAnswered > 0 ? Number((operatorYes / totalOperatorAnswered).toFixed(3)) : null,
      deflectionRate: totalEvaluated > 0 ? Number(((autoApproved + autoDenied) / totalEvaluated).toFixed(3)) : null,
      estimatedInterruptionsPreventable,
    },
    byBackend: [...byBackendMap.entries()]
      .map(([backend, counts]) => ({ backend, ...counts }))
      .sort((a, b) => (b.asked + b.approved) - (a.asked + a.approved)),
    recommendations: topRecommendations,
    signals,
    staleAllowRules,
  };
}
