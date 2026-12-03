/**
 * Permission Advisor: analyzes the continuation audit log and current policy
 * to surface repeatable approval friction, simulate candidate rules via
 * dry-run, and emit two-prong tuning recommendations:
 *   - Prong A (inside the harness): Claude Code / Antigravity / Codex rules
 *     that prevent unnecessary escalations before they reach Scout.
 *   - Prong B (outside the harness): Scout `continuation-policy.json` changes
 *     (allow rules, built-in ask lifts, project grants, signal calibration).
 *
 * Pure and read-only by default. Never suggests lifting rules for clusters
 * with prior operator denials, secret touches, or destructive defaults.
 */

import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

import {
  continuationAuditPath,
  continuationPolicyPath,
  loadContinuationPolicy,
  resolveContinuationGrant,
  type ContinuationPolicyFile,
} from "./grants.js";
import {
  dryRunPermissionRule,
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
  type PermissionList,
} from "./rules.js";
import { guardedCall } from "../permission-supervisor.js";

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

const PUBLISH_PREFIXES = new Set(["git push", "gh pr create", "gh pr merge", "gh workflow run", "gh run rerun", "npm publish", "bun publish"]);
const CROSS_BOUNDARY_BINS = new Set(["ssh", "scp", "rsync", "sftp", "curl", "wget"]);
const NEVER_BLANKET_ALLOW_BINS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh", "sudo", "su", "doas", "eval", "exec", "env"]);
const TWO_WORD_BINS = new Set(["git", "gh", "bun", "npm", "pnpm", "yarn", "cargo", "swift", "scout", "docker", "kubectl", "launchctl"]);
const THREE_WORD_GROUPS = new Set(["gh pr", "gh run", "gh issue", "gh repo", "gh workflow", "git worktree", "bun run"]);

function canonicalBashShape(command: string | null): { shape: string; suggestedRule: string | null; binary: string } {
  if (!command) return { shape: "Bash:(empty)", suggestedRule: null, binary: "" };
  const words = safeSingleCommandWords(command)
    ?? command.trim().split(/\s+/).filter(Boolean);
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

function classifyClusterSafety(shape: string, rule: string | null, sampleRows: PermissionRecordRow[]): AdvisorSafetyTier | "never" {
  // Never suggest lifting any built-in deny family or guarded call (secrets, Scout policy file).
  if (rule) {
    const denyScope = permissionScope("builtin-deny", { deny: [...DEFAULT_PERMISSION_RULES.deny] }, { deny: false, ask: false, allow: false });
    for (const row of sampleRows) {
      const tool = permissionToolName(row.tool ?? "");
      const call = tool === "Bash"
        ? { tool, command: row.command, root: row.project ?? "/" }
        : { tool, path: row.command, root: row.project ?? "/" };
      if (matchPermissionRules([denyScope], call)?.list === "deny") return "never";
      if (guardedCall(call, call.root)?.kind === "policy" || guardedCall(call, call.root)?.kind === "secret") return "never";
    }
  }
  const inner = shape.replace(/^Bash\(/, "").replace(/(?::\*|\s*\*)?\)$/, "").trim();
  const bin = inner.split(/\s+/)[0] ?? "";
  if (NEVER_BLANKET_ALLOW_BINS.has(bin)) return "never";
  if (PUBLISH_PREFIXES.has(inner)) return "workflow_publish";
  if (CROSS_BOUNDARY_BINS.has(bin) || shape.startsWith("Path(")) return "cross_boundary";
  return "safe_local";
}

function within(path: string, root: string): boolean {
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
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
    const isBuiltinAsk = row.list === "ask";
    const isSignalHeld = row.held === true && Boolean(row.signal);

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
      const parsed = canonicalBashShape(row.command);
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
      answeredCount: 0,
      approvedCount: 0,
      deniedCount: 0,
      backends: new Set<string>(),
      samples: [],
      hasChainedOrQuoted: false,
    };
    cluster.askedRows.push(row);
    if (ans) {
      cluster.answeredCount++;
      if (ans === "deny") cluster.deniedCount++;
      else cluster.approvedCount++;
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

    const safetyTier = classifyClusterSafety(cluster.shape, cluster.suggestedRule, cluster.askedRows);
    if (safetyTier === "never") continue;

    const backends = [...cluster.backends].sort();
    let prongB: AdvisorProngB;
    let why: string;

    if (cluster.category === "outside-grant") {
      const targetDir = commonParentDir(cluster.outsidePaths) ?? dirname(resolve(cluster.outsidePaths[0]!));
      const existing = resolveContinuationGrant(policy, { herdrSession: "", paneId: "", cwd: targetDir, foregroundCwd: targetDir });
      if (existing.level !== "ask") continue;
      prongB = {
        action: "grant-project",
        project: targetDir,
        wouldPrevent: cluster.askedRows.length,
      };
      why = `${cluster.askedRows.length} file operations under ${targetDir} escalated because no project grant covers that directory.`;
    } else {
      const rule = cluster.suggestedRule;
      if (!rule) continue;
      // Simulate against the audit log to verify real impact and shadowing.
      const dryRun = dryRunPermissionRule({
        list: "allow",
        rule,
        since,
        limit: 200,
        ...(options.project ? { project: options.project } : {}),
      }, policy, auditPath);
      const shadowed = [...new Set(dryRun.matches.map((m) => m.shadowedBy ? `${m.shadowedBy.list} ${m.shadowedBy.rule}` : null).filter((v): v is string => Boolean(v)))];
      const shadowedByAsk = dryRun.matches.find((m) => m.shadowedBy?.list === "ask")?.shadowedBy?.rule;
      const effectiveRemoveAsk = cluster.removeFromAsk ?? shadowedByAsk;
      const wouldPrevent = effectiveRemoveAsk
        ? cluster.askedRows.length
        : Math.max(
            dryRun.matches.filter((m) => m.decision === "asked" && m.wouldBe === "allow").length,
            cluster.askedRows.filter((r) => r.command && isSafeSingleCommand(r.command)).length,
          );
      if (wouldPrevent <= 0) continue;

      prongB = {
        action: effectiveRemoveAsk ? "lift-ask-and-allow" : "allow",
        rule,
        ...(effectiveRemoveAsk ? { removeFromAsk: effectiveRemoveAsk } : {}),
        wouldPrevent,
        ...(shadowed.length ? { shadowedBy: shadowed } : {}),
      };
      why = effectiveRemoveAsk
        ? `Built-in ask rule ${effectiveRemoveAsk} prompted ${cluster.askedRows.length} times (${cluster.approvedCount}/${cluster.answeredCount} approved, 0 denied). Lifting it from ask and adding allow stops future prompts.`
        : `Fell through to mode:auto ("unknown") ${cluster.askedRows.length} times (${cluster.approvedCount}/${cluster.answeredCount} approved, 0 denied).`;
    }

    const frictionScore = Number((cluster.askedRows.length * approvalRate).toFixed(2));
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
  const rulesView = permissionRulesView(policy, continuationPolicyPath());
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
