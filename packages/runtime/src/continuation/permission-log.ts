/**
 * The permission record: every decision the watcher, a rule or the operator
 * made, read back from the continuation audit log (the live file and its
 * gzipped segments), with stats and the rule writes the agent page needs.
 *
 * Rule writes are the operator's: the broker route that calls them requires
 * operator proof. Nothing here is reachable by an agent on its own.
 */

import { redactSecrets } from "./redact.js";
import { revokeHookAllowCache } from "../hook-allow-cache.js";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHAIN_GRANT_LEVEL,
  isChainGrantLevel,
  parseChainGrants,
  type ChainGrant,
} from "./chain-grants.js";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, isAbsolute, resolve, sep } from "node:path";

import { canonicalPath } from "../git-checkout.js";

import {
  clearClassifierCredential,
  classifierCredentialsPath,
  isClassifierProviderId,
  isClassifierProviderSelection,
  resolveClassifierEndpoint,
  saveClassifierCredential,
  type ClassifierProviderSelection,
} from "./classifier-credentials.js";
import {
  appendContinuationAudit,
  capContinuationLevel,
  continuationAuditPath,
  continuationPermissionScopes,
  continuationPolicyPath,
  invalidPolicyReason,
  loadContinuationPolicy,
  MAX_AUTO_APPLY_DELAY_MS,
  MIN_AUTO_APPLY_DELAY_MS,
  normalizeAutoApplyDelayMs,
  policyDocumentProblem,
  projectRuleRoot,
  projectRulesCover,
  resolveContinuationGrant,
  rolledContinuationAuditFiles,
  turboEnabled,
  type ContinuationAuditClassifier,
  type ContinuationAuditEntry,
  type ContinuationPolicyFile,
  type PolicyLoad,
} from "./grants.js";
import type { ContinuationLevel } from "./policy.js";
import {
  DEFAULT_PERMISSION_RULES,
  PERMISSION_LISTS,
  SAFETY_HOLD_RULES,
  SAFETY_HOLD_SCOPE,
  matchPermissionRules,
  parsePermissionRule,
  parsePermissionRuleList,
  permissionRuleLabel,
  permissionScope,
  permissionToolName,
  type PermissionCall,
  type PermissionList,
  type PermissionMode,
} from "./rules.js";

export const PERMISSION_DECISIONS = ["approved", "asked", "denied", "closed", "answered"] as const;
export type PermissionDecisionOutcome = (typeof PERMISSION_DECISIONS)[number];

/** One row of the record, in the page's terms. */
export type PermissionRecordRow = {
  at: number;
  decision: PermissionDecisionOutcome;
  /** How the keys fared: sent, failed, or the line's own outcome for one that sent none. */
  outcome: string;
  answer?: string;
  choices?: string[];
  choiceLabels?: Record<string, string>;
  via?: string;
  /** A matched rule, mode, operator answer or explicit absence of a verdict. */
  rule: string;
  list: string;
  ruleScope?: string;
  /** The Scout safety holds the allow rule lifted. */
  overrides?: string[];
  /** The escalation signal the call raised, its plain line, and the untrusted source behind it. */
  signal?: string;
  signalLine?: string;
  signalSource?: string;
  /** True when the signal, not the rules, made this an ask. */
  held?: boolean;
  /** True when this auto-approval was the first time this shape was allowed in the project. */
  firstSeen?: boolean;
  /** Compact telemetry when a BYOK decision classifier evaluated this call. */
  classifier?: ContinuationAuditClassifier;
  /** Short non-secret code when the classifier was enabled and fell back (e.g. `http_402`, `timeout`, `cooldown`). */
  classifierFallback?: string;
  /** The rule as the page shows it: `allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))`. */
  label: string;
  risk: string;
  reason: string;
  agentId?: string;
  agentName?: string;
  project?: string;
  tool?: string;
  command: string | null;
  requestId?: string;
  sessionId?: string;
  backend?: string;
  grant: string;
};

export type PermissionLogQuery = {
  since?: number;
  until?: number;
  decision?: PermissionDecisionOutcome;
  /** An agent id, or part of its name. */
  agent?: string;
  rule?: string;
  tool?: string;
  project?: string;
  via?: string;
  /** An escalation signal's name. */
  signal?: string;
  /** Newest first; default 200, at most 5000. */
  limit?: number;
};

type Counts = Record<PermissionDecisionOutcome, number>;
export type PermissionStats = {
  since: number;
  until: number;
  total: number;
  byDecision: Counts;
  byRule: Array<{ rule: string; list: string; total: number; byDecision: Counts }>;
  byAgent: Array<{ agentId: string | null; agentName: string | null; total: number; byDecision: Counts }>;
  byVia: Array<{ via: string; total: number }>;
  byTool: Array<{ tool: string; total: number }>;
  /**
   * Per escalation signal: how often it fired, how many of those asks it
   * caused itself (`held`), and what the operator answered.
   */
  bySignal: Array<{ signal: string; total: number; held: number; byDecision: Counts; yes: number; no: number }>;
};

const DAY_MS = 24 * 60 * 60_000;

type AuditSegmentCache = { size: number; mtimeMs: number; entries: ContinuationAuditEntry[] };
type AuditLiveCache = {
  ino: number;
  size: number;
  mtimeMs: number;
  /** Bytes up to and including the last newline: whole lines, parsed into `entries`. */
  offset: number;
  entries: ContinuationAuditEntry[];
};
type AuditMergedCache = { signature: string; entries: ContinuationAuditEntry[] };

/**
 * Parsed audit lines, kept between reads. Turbo's stream asks for the record
 * every 2s from each open panel, and the record spans rolled segments of
 * ~50k lines: re-reading and gunzipping all of it on every call held the
 * runtime's event loop for ~80ms a call. Rolled segments never change once
 * written, so each is parsed once (keyed by path, size and mtime). The live
 * file only grows by appended lines, so only new bytes are read; a roll (new
 * inode) or a shorter file reads it again from the start.
 */
const auditSegmentCache = new Map<string, AuditSegmentCache>();
const auditLiveCache = new Map<string, AuditLiveCache>();
const auditMergedCache = new Map<string, AuditMergedCache>();

function parseAuditLines(text: string, into: ContinuationAuditEntry[]): void {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as ContinuationAuditEntry;
      if (typeof entry?.at === "number") into.push(entry);
    } catch {
      // A torn line from a crash; skip it.
    }
  }
}

function readAuditSegment(file: string): ContinuationAuditEntry[] {
  let stat: { size: number; mtimeMs: number };
  try {
    stat = statSync(file);
  } catch {
    auditSegmentCache.delete(file);
    return [];
  }
  const cached = auditSegmentCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.entries;
  const entries: ContinuationAuditEntry[] = [];
  try {
    parseAuditLines(gunzipSync(readFileSync(file)).toString("utf8"), entries);
  } catch {
    // A damaged segment loses its own lines, not the rest.
  }
  auditSegmentCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, entries });
  return entries;
}

/** The live file's whole lines (cached, read incrementally) and its unterminated tail, if any. */
function readAuditLive(path: string): { entries: ContinuationAuditEntry[]; tail: ContinuationAuditEntry[]; signature: string } {
  let stat: { ino: number; size: number; mtimeMs: number };
  try {
    stat = statSync(path);
  } catch {
    // Nothing live yet.
    auditLiveCache.delete(path);
    return { entries: [], tail: [], signature: "none" };
  }
  let cached = auditLiveCache.get(path);
  if (cached && (cached.ino !== stat.ino || stat.size < cached.offset)) cached = undefined;
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { entries: cached.entries, tail: [], signature: `${stat.ino}:${cached.offset}:${stat.size}` };
  }
  const start = cached?.offset ?? 0;
  let text = "";
  try {
    const length = stat.size - start;
    if (length > 0) {
      const buffer = Buffer.allocUnsafe(length);
      const fd = openSync(path, "r");
      try {
        let read = 0;
        while (read < length) {
          const n = readSync(fd, buffer, read, length - read, start + read);
          if (n <= 0) break;
          read += n;
        }
        text = buffer.subarray(0, read).toString("utf8");
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    auditLiveCache.delete(path);
    return { entries: [], tail: [], signature: "unreadable" };
  }
  const lastNewline = text.lastIndexOf("\n");
  const whole = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
  const rest = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
  // Appended lines extend a copy, so an array already handed out never changes under its reader.
  const entries = cached ? cached.entries.slice() : [];
  parseAuditLines(whole, entries);
  const offset = start + Buffer.byteLength(whole, "utf8");
  auditLiveCache.set(path, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, offset, entries });
  // A line still being written (no newline yet) counts if it parses, and is read again once whole.
  const tail: ContinuationAuditEntry[] = [];
  if (rest.trim()) parseAuditLines(rest, tail);
  return { entries, tail, signature: `${stat.ino}:${offset}:${stat.size}` };
}

function firstAtOrAfter(entries: readonly ContinuationAuditEntry[], since: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (entries[mid]!.at < since) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Reads every line still kept, oldest first. Unreadable lines are skipped.
 * Entries are shared between reads: treat them as read-only.
 */
export function readContinuationAudit(path = continuationAuditPath(), since = 0): ContinuationAuditEntry[] {
  const files = rolledContinuationAuditFiles(path);
  const segments = files.map((file) => readAuditSegment(file));
  // Drop parsed segments that retention has since removed from this log's folder.
  const kept = new Set(files);
  const folder = dirname(path);
  for (const file of auditSegmentCache.keys()) {
    if (dirname(file) === folder && !kept.has(file)) auditSegmentCache.delete(file);
  }
  const live = readAuditLive(path);
  const signature = [...files.map((file) => {
    const cached = auditSegmentCache.get(file);
    return `${file}:${cached?.size ?? 0}:${cached?.mtimeMs ?? 0}`;
  }), live.signature].join("\u0000");
  let merged = auditMergedCache.get(path);
  if (!merged || merged.signature !== signature) {
    const all: ContinuationAuditEntry[] = [];
    for (const entries of segments) for (const entry of entries) all.push(entry);
    for (const entry of live.entries) all.push(entry);
    merged = { signature, entries: all.sort((left, right) => left.at - right.at) };
    auditMergedCache.set(path, merged);
  }
  let result = merged.entries.slice(firstAtOrAfter(merged.entries, since));
  if (live.tail.length) {
    const tail = live.tail.filter((entry) => entry.at >= since);
    if (tail.length) result = [...result, ...tail].sort((left, right) => left.at - right.at);
  }
  return result;
}

/** Forget parsed audit lines (tests, or a caller that rewrote the log in place). */
export function resetContinuationAuditCache(): void {
  auditSegmentCache.clear();
  auditLiveCache.clear();
  auditMergedCache.clear();
}

export const NO_PERMISSION_VERDICT = { rule: "no verdict", list: "unassessed" } as const;

/**
 * One line as a record row, or null for a line that is not a decision (a key
 * attempt, a pane mismatch, a claim another server took). Lines written
 * before `decision` existed read as an approval by `mode:auto`, or as the
 * operator's answer when an `operator:` grant sent them.
 */
export function permissionRecordRow(entry: ContinuationAuditEntry): PermissionRecordRow | null {
  const legacyOperator = entry.grant?.startsWith("operator:") === true;
  const decision = entry.decision
    ?? (entry.outcome === "sent" || entry.outcome === "failed" ? (legacyOperator ? "answered" : "approved") : null);
  if (!decision) return null;
  const via = entry.via ?? (entry.grant === "operator:companion" ? "mac-companion" : !legacyOperator && decision === "approved" ? "watcher" : undefined);
  // Earlier asks without a supervisor verdict wrote mode:default as a placeholder.
  // Only repair that explicit combination. A genuine mode decision is historical.
  const missing = decision === "asked" && entry.reason === "no supervisor" && !entry.classifier
    && entry.rule === "mode:default" && entry.list === "mode";
  const rule = missing ? NO_PERMISSION_VERDICT.rule : entry.rule ?? (decision === "answered" ? "operator" : "mode:auto");
  const list = missing ? NO_PERMISSION_VERDICT.list : entry.list ?? (decision === "answered" ? "operator" : "mode");
  return {
    at: entry.at,
    decision,
    outcome: entry.outcome,
    ...(entry.answer ? { answer: entry.answer } : {}),
    ...(entry.choiceLabels ? { choiceLabels: entry.choiceLabels } : {}),
    ...(Array.isArray(entry.choices) ? { choices: entry.choices.filter(value => typeof value === "string") } : {}),
    ...(via ? { via } : {}),
    rule, list,
    ...(entry.ruleScope ? { ruleScope: entry.ruleScope } : {}),
    ...(entry.overrides?.length ? { overrides: entry.overrides } : {}),
    ...(entry.signal ? { signal: entry.signal } : {}),
    ...(entry.signalLine ? { signalLine: entry.signalLine } : {}),
    ...(entry.signalSource ? { signalSource: entry.signalSource } : {}),
    ...(entry.held ? { held: true } : {}),
    ...(entry.firstSeen ? { firstSeen: true } : {}),
    ...(entry.classifier ? { classifier: entry.classifier } : {}),
    ...(entry.classifierFallback ? { classifierFallback: entry.classifierFallback } : {}),
    label: ruleLabel(list, rule, entry.overrides, entry.ruleScope),
    risk: entry.risk,
    reason: redactSecrets(entry.reason),
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    ...(entry.agentName ? { agentName: entry.agentName } : {}),
    ...(entry.projectRoot ? { project: entry.projectRoot } : {}),
    ...(entry.tool ? { tool: entry.tool } : {}),
    command: redactSecrets(entry.command) ?? null,
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.backend ? { backend: entry.backend } : {}),
    grant: entry.grant,
  };
}

function rowMatches(row: PermissionRecordRow, query: PermissionLogQuery): boolean {
  if (query.since !== undefined && row.at < query.since) return false;
  if (query.until !== undefined && row.at > query.until) return false;
  if (query.decision && row.decision !== query.decision) return false;
  if (query.rule && row.rule !== query.rule) return false;
  if (query.via && row.via !== query.via) return false;
  if (query.signal && row.signal !== query.signal) return false;
  if (query.tool && permissionToolName(row.tool ?? "") !== permissionToolName(query.tool)) return false;
  if (query.project && !(row.project && within(row.project, query.project))) return false;
  if (query.agent) {
    const needle = query.agent.toLowerCase();
    if (row.agentId !== query.agent && !row.agentName?.toLowerCase().includes(needle)) return false;
  }
  return true;
}

/** The record, newest first. */
export function readPermissionLog(query: PermissionLogQuery = {}, path = continuationAuditPath()): PermissionRecordRow[] {
  const limit = Math.min(Math.max(1, query.limit ?? 200), 5000);
  const rows: PermissionRecordRow[] = [];
  const entries = readContinuationAudit(path, query.since ?? 0);
  for (let index = entries.length - 1; index >= 0 && rows.length < limit; index--) {
    const row = permissionRecordRow(entries[index]!);
    if (row && rowMatches(row, query)) rows.push(row);
  }
  return rows;
}

function emptyCounts(): Counts {
  return { approved: 0, asked: 0, denied: 0, closed: 0, answered: 0 };
}

/** Counts by decision, rule, agent, surface and tool over a window (default: the last 7 days). */
export function permissionStats(
  query: Omit<PermissionLogQuery, "limit"> = {},
  path = continuationAuditPath(),
  now = Date.now(),
): PermissionStats {
  const since = query.since ?? now - 7 * DAY_MS;
  const until = query.until ?? now;
  const byDecision = emptyCounts();
  const rules = new Map<string, { rule: string; list: string; total: number; byDecision: Counts }>();
  const agents = new Map<string, { agentId: string | null; agentName: string | null; total: number; byDecision: Counts }>();
  const vias = new Map<string, number>();
  const tools = new Map<string, number>();
  const signals = new Map<string, PermissionStats["bySignal"][number]>();
  let total = 0;
  for (const entry of readContinuationAudit(path, since)) {
    const row = permissionRecordRow(entry);
    if (!row || !rowMatches(row, { ...query, since, until })) continue;
    total++;
    byDecision[row.decision]++;
    const rule = rules.get(`${row.list}\u0000${row.rule}`) ?? { rule: row.rule, list: row.list, total: 0, byDecision: emptyCounts() };
    rule.total++;
    rule.byDecision[row.decision]++;
    rules.set(`${row.list}\u0000${row.rule}`, rule);
    const agentKey = row.agentId ?? row.sessionId ?? "unknown";
    const agent = agents.get(agentKey) ?? { agentId: row.agentId ?? null, agentName: row.agentName ?? null, total: 0, byDecision: emptyCounts() };
    agent.total++;
    agent.byDecision[row.decision]++;
    if (!agent.agentName && row.agentName) agent.agentName = row.agentName;
    agents.set(agentKey, agent);
    if (row.via) vias.set(row.via, (vias.get(row.via) ?? 0) + 1);
    const tool = permissionToolName(row.tool ?? "unknown");
    tools.set(tool, (tools.get(tool) ?? 0) + 1);
    if (row.signal) {
      const signal = signals.get(row.signal) ?? { signal: row.signal, total: 0, held: 0, byDecision: emptyCounts(), yes: 0, no: 0 };
      if (row.decision === "asked" || row.decision === "approved" || row.decision === "denied") {
        signal.total++;
        if (row.held) signal.held++;
      }
      signal.byDecision[row.decision]++;
      if (row.decision === "answered" && row.answer === "deny") signal.no++;
      else if (row.decision === "answered") signal.yes++;
      signals.set(row.signal, signal);
    }
  }
  const byTotal = <T extends { total: number }>(items: Iterable<T>) => [...items].sort((a, b) => b.total - a.total);
  return {
    since, until, total, byDecision,
    byRule: byTotal(rules.values()),
    byAgent: byTotal(agents.values()),
    byVia: byTotal([...vias].map(([via, count]) => ({ via, total: count }))),
    byTool: byTotal([...tools].map(([tool, count]) => ({ tool, total: count }))),
    bySignal: byTotal(signals.values()),
  };
}

/* ── the definition, and the operator's rule writes ────────────────────── */

export type PermissionRulesView = {
  path: string;
  /** Whether there is a policy file and it can be relied on. See `readContinuationPolicy`. */
  status: PolicyLoad["status"];
  /** What is wrong with an invalid file. Every request comes to the operator until it is fixed. */
  error?: string;
  /** The ceiling the file sets, if any. */
  ceiling?: ContinuationLevel;
  defaultMode: PermissionMode;
  precedence: string;
  scopes: Array<{
    scope: string;
    mode: PermissionMode;
    lists: Record<PermissionList, Array<{ rule: string; builtin: boolean }>>;
  }>;
  /** Grants worth a second look. Scout never changes one on its own. */
  diagnostics: PermissionRulesDiagnostic[];
};

/**
 * Something in the policy file worth a second look.
 *
 * - `invalid-policy`: the file cannot be relied on, so everything asks.
 * - `ceiling`: something written above the file's own ceiling, so it gets less than it says.
 * - `copied-denies`: deny rules Scout itself once copied into the file. They read
 *   as the operator's and still refuse calls.
 * - `ask-grant`: a project grant at `ask`. It stops every automatic approval in
 *   that project, Turbo's included. Saving a project rule used to create one by
 *   accident, and the file does not say which ones the operator meant.
 */
export type PermissionRulesDiagnostic = {
  kind: "ask-grant" | "invalid-policy" | "ceiling" | "copied-denies";
  scope: string;
  message: string;
  /** The one edit that settles it and keeps the rest of the file. */
  fix: string;
};

function invalidPolicyDiagnostics(policy: ContinuationPolicyFile, path: string): PermissionRulesDiagnostic[] {
  return policy.problem === undefined ? [] : [{
    kind: "invalid-policy", scope: "policy", message: invalidPolicyReason(policy.problem), fix: `Correct ${path}, or move it away to go back to no policy.`,
  }];
}

function ceilingDiagnostics(policy: ContinuationPolicyFile, path: string): PermissionRulesDiagnostic[] {
  const { ceiling } = policy;
  if (!ceiling || policy.problem !== undefined) return [];
  const above = (level: ContinuationLevel) => capContinuationLevel(policy, level) !== level;
  const capped = [
    ...(policy.defaultMode === "auto" && !turboEnabled(policy) ? ["Turbo"] : []),
    ...policy.grants.filter((grant) => above(grant.level)).map((grant) =>
      `${grant.scope === "project" ? `project:${grant.path}` : `session:${grant.herdrSession}:${grant.paneId}`} (${grant.level})`),
    ...(policy.chains ?? []).filter((chain) => above(chain.level)).map((chain) => `chain:${chain.id} (${chain.level})`),
  ];
  return capped.length === 0 ? [] : [{
    kind: "ceiling", scope: "policy",
    message: `The ceiling is ${ceiling}, so these get ${ceiling} at most: ${capped.join(", ")}.`,
    fix: `If you want what they say, raise or remove "ceiling" in ${path}.`,
  }];
}

/** Adding the first deny rule used to copy Scout's built-in denies into the file, in this order. */
function copiedDenyDiagnostics(policy: ContinuationPolicyFile, path: string): PermissionRulesDiagnostic[] {
  const deny = policy.permissions?.deny ?? [];
  if (!SAFETY_HOLD_RULES.every((rule, index) => deny[index] === rule)) return [];
  return [{
    kind: "copied-denies", scope: "policy",
    message: `The first ${SAFETY_HOLD_RULES.length} deny rules are ones Scout used to copy into this file. They refuse those calls. Without them Scout asks you instead.`,
    fix: `If you did not mean to refuse them, edit ${path}: delete the first ${SAFETY_HOLD_RULES.length} entries of "permissions"."deny".`,
  }];
}

function askGrantDiagnostics(policy: ContinuationPolicyFile, path: string): PermissionRulesDiagnostic[] {
  return policy.grants.flatMap((grant) => {
    if (grant.scope !== "project" || grant.level !== "ask") return [];
    const hasRules = PERMISSION_LISTS.some((list) => grant.permissions?.[list]?.length);
    return [{
      kind: "ask-grant" as const,
      scope: `project:${grant.path}`,
      message: `This project and its linked worktrees ask for everything no rule allows${policy.defaultMode === "auto" ? ", even though Turbo is on" : ""}.`
        + (hasRules ? " Saving a project rule used to add a grant like this one." : ""),
      fix: `If you did not mean that, edit ${path}: ${hasRules
        ? `move this grant's "permissions" to "projectRules"[${JSON.stringify(grant.path)}] and delete the grant.`
        : `delete the "ask" grant for ${grant.path}.`}`,
    }];
  });
}

/** What the watcher may answer: each scope's lists, with the built-in defaults marked, then Scout's safety holds. */
export function permissionRulesView(policy = loadContinuationPolicy(), path = continuationPolicyPath()): PermissionRulesView {
  const scopes: PermissionRulesView["scopes"] = [];
  const describe = (scope: string, mode: PermissionMode, inheritAllow: boolean, explicit: ContinuationPolicyFile["permissions"], inherit: boolean) => {
    const built = permissionScope(scope, explicit, { deny: inherit, ask: inherit, allow: inherit && inheritAllow });
    const lists = { allow: [], ask: [], deny: [] } as PermissionRulesView["scopes"][number]["lists"];
    for (const list of PERMISSION_LISTS) lists[list] = built.rules[list].map((rule) => ({ rule, builtin: built.builtin[list] === true }));
    scopes.push({ scope, mode, lists });
  };
  for (const grant of policy.grants) {
    if (grant.scope !== "project") continue;
    describe(`project:${grant.path}`, grant.level === "ask" ? "default" : "auto", false, grant.permissions, false);
  }
  for (const [root, rules] of Object.entries(policy.projectRules ?? {})) {
    const existing = scopes.find(entry => entry.scope === `project:${root}`);
    if (!existing) {
      describe(`project:${root}`, policy.defaultMode ?? "default", false, rules, false);
      continue;
    }
    for (const list of PERMISSION_LISTS) {
      for (const rule of rules[list] ?? []) if (!existing.lists[list].some(item => item.rule === rule)) existing.lists[list].push({ rule, builtin: false });
    }
  }
  describe("policy", policy.defaultMode ?? "default", true, policy.permissions, true);
  scopes.push({
    scope: SAFETY_HOLD_SCOPE,
    mode: policy.defaultMode ?? "default",
    lists: { allow: [], ask: SAFETY_HOLD_RULES.map((rule) => ({ rule, builtin: true })), deny: [] },
  });
  return {
    path,
    status: policy.problem !== undefined ? "invalid" : existsSync(path) ? "ok" : "missing",
    ...(policy.problem !== undefined ? { error: policy.problem } : policy.ceiling ? { ceiling: policy.ceiling } : {}),
    defaultMode: policy.defaultMode ?? "default",
    precedence: "Deny beats ask, and ask beats allow. Anything no rule covers goes to the mode. Only your own rules deny: Scout's safety holds ask you.",
    scopes,
    diagnostics: [
      ...invalidPolicyDiagnostics(policy, path),
      ...ceilingDiagnostics(policy, path),
      ...copiedDenyDiagnostics(policy, path),
      ...askGrantDiagnostics(policy, path),
    ],
  };
}

export type PermissionRuleDryRun = {
  rule: string;
  list: PermissionList;
  scope: string;
  /** Past records the rule covers, newest first. */
  matches: Array<PermissionRecordRow & {
    /** The decision this rule would give the call now, or the rule that would still win over it. */
    wouldBe: PermissionList | "unchanged";
    shadowedBy?: { rule: string; list: PermissionList; scope: string };
    /** The Scout safety holds the new allow rule would lift for this call. */
    overrides?: string[];
    /** `allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))`. */
    wouldBeLabel?: string;
  }>;
  total: number;
};

export class PermissionRuleError extends Error {}

/**
 * What a new rule would have matched in the record, and where an existing
 * deny or ask rule would still win over it. Writes nothing.
 */
export function dryRunPermissionRule(
  input: { list: PermissionList; rule: string; project?: string; since?: number; limit?: number },
  policy = loadContinuationPolicy(),
  auditPath = continuationAuditPath(),
): PermissionRuleDryRun {
  const { list, rule, project } = validateRuleInput(input);
  const root = project && projectRuleRoot(project);
  const scope = root ? `project:${root}` : "policy";
  // A project rule is read the way a saved one is, so the preview covers the same subfolders and worktrees.
  const saved: ContinuationPolicyFile = { allowModel: false, grants: [], ...(root ? { projectRules: { [root]: { [list]: [rule] } } } : {}) };
  const covered = new Map<string, boolean>();
  const covers = (directory: string) => {
    let known = covered.get(directory);
    if (known === undefined) covered.set(directory, known = !root || projectRulesCover(saved, root, directory));
    return known;
  };
  const candidateFor = (call: PermissionCall) => root
    ? continuationPermissionScopes(saved, "default", "default", call.root, call).filter((entry) => entry.scope === scope)
    : [permissionScope(scope, { [list]: [rule] }, { deny: false, ask: false, allow: false })];
  const matches: PermissionRuleDryRun["matches"] = [];
  let total = 0;
  for (const row of readPermissionLog({ since: input.since ?? 0, limit: 5000 }, auditPath)) {
    const call = rowCall(row);
    if (!call) continue;
    if (!covers(call.root)) continue;
    const candidate = candidateFor(call);
    if (!matchPermissionRules(candidate, call)) continue;
    total++;
    if (matches.length >= (input.limit ?? 50)) continue;
    const resolved = resolveContinuationGrant(policy, { herdrSession: "", paneId: "", cwd: call.root, foregroundCwd: call.root });
    const mode: PermissionMode = resolved.level === "ask" ? "default" : "auto";
    // The new rule joins the existing ones; whatever then decides the call is the answer.
    const decided = matchPermissionRules([...candidate, ...continuationPermissionScopes(policy, resolved.source, mode, call.root, call)], call);
    const ours = decided !== null && decided.scope === scope && decided.list === list && decided.rule === rule && !decided.builtin;
    const winner = !ours && decided && !(decided.list === "allow" && decided.builtin) ? decided : null;
    matches.push({
      ...row,
      wouldBe: winner ? "unchanged" : list,
      ...(winner ? { shadowedBy: { rule: winner.rule, list: winner.list, scope: winner.scope } } : {}),
      ...(ours && decided.overrides ? { overrides: decided.overrides } : {}),
      ...(!winner ? { wouldBeLabel: ruleLabel(list, rule, ours ? decided.overrides : undefined) } : {}),
    });
  }
  return { rule, list, scope, matches, total };
}

/** A record row's rule in words. Lists that are not rule lists name themselves. */
function ruleLabel(list: string, rule: string, overrides?: string[], scope?: string): string {
  if (list === "mode" || list === "operator" || list === "unassessed" || list === "deputy" || list === "scout") return rule;
  return permissionRuleLabel({ list, rule, overrides, scope });
}

function rowCall(row: PermissionRecordRow): PermissionCall | null {
  if (!row.project || !row.tool) return null;
  const tool = permissionToolName(row.tool);
  if (tool === "Bash") return row.command ? { tool, command: row.command, root: row.project } : null;
  if (tool === "Read" || tool === "Edit" || tool === "Write") return row.command ? { tool, path: row.command, root: row.project } : null;
  return { tool, root: row.project };
}

function validateRuleInput(input: { list: unknown; rule: unknown; project?: unknown }): { list: PermissionList; rule: string; project?: string } {
  if (!PERMISSION_LISTS.includes(input.list as PermissionList)) throw new PermissionRuleError("list must be allow, ask or deny");
  if (!parsePermissionRule(input.rule)) throw new PermissionRuleError("rule must be in Tool(pattern) form, e.g. Bash(git push:*)");
  if (input.project !== undefined) {
    if (typeof input.project !== "string" || !isAbsolute(input.project) || resolve(input.project) === resolve(sep)) {
      throw new PermissionRuleError("project must be an absolute path other than /");
    }
  }
  return {
    list: input.list as PermissionList,
    rule: (input.rule as string).trim(),
    ...(typeof input.project === "string" ? { project: resolve(input.project) } : {}),
  };
}

/**
 * Appends one rule to the operator's policy file and returns the dry run for
 * it. A top-level ask list the file did not name yet starts from its built-in
 * default, so adding one rule never drops the others. There is no default deny
 * to copy: the file's deny list holds what the operator wrote. A project rule goes in
 * `projectRules` under the project's main checkout (see `projectRuleRoot`).
 * Grants are never added or changed, so the project keeps its level and Turbo.
 */
export function appendPermissionRule(
  input: { list: PermissionList; rule: string; project?: string },
  path = continuationPolicyPath(),
  auditPath = continuationAuditPath(),
): { added: boolean; dryRun: PermissionRuleDryRun } {
  const { list, rule, project } = validateRuleInput(input);
  const raw = readPolicyForWrite(path);
  let target: Record<string, unknown>;
  let legacy: readonly string[] = [];
  if (project) {
    const root = projectRuleRoot(project);
    target = projectRuleLists(raw, root);
    if (list === "allow") legacy = legacyProjectAllows(raw, root);
  } else {
    raw.permissions = raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions) ? raw.permissions : {};
    target = raw.permissions as Record<string, unknown>;
    // The ask defaults stay when the first rule of that list is written.
    if (!Array.isArray(target[list]) && list === "ask") target[list] = [...DEFAULT_PERMISSION_RULES.ask];
  }
  const current = Array.isArray(target[list]) ? target[list] as unknown[] : [];
  const added = !current.includes(rule) && !legacy.includes(rule);
  if (added) {
    const updated = [...current, rule];
    if (!parsePermissionRuleList(updated)?.includes(rule)) throw new PermissionRuleError("This rule list is full.");
    target[list] = updated;
    writePolicyFile(path, raw);
  }
  return { added, dryRun: dryRunPermissionRule({ list, rule, ...(project ? { project } : {}) }, loadContinuationPolicy(path), auditPath) };
}

/** The key an object of per-folder entries uses for `root`, however the path is spelled. */
function folderKey(entries: Record<string, unknown>, root: string): string | undefined {
  return Object.keys(entries).find((entry) => isAbsolute(entry) && canonicalPath(entry) === canonicalPath(root));
}

/** The raw rule lists kept for a project, added to the policy document when missing. */
function projectRuleLists(raw: Record<string, unknown>, root: string): Record<string, unknown> {
  raw.projectRules ??= {};
  if (!isRecord(raw.projectRules)) throw new PermissionRuleError("projectRules in the policy file is not an object; fix it by hand first");
  const key = folderKey(raw.projectRules, root) ?? root;
  const lists = raw.projectRules[key] ??= {};
  if (!isRecord(lists)) throw new PermissionRuleError(`projectRules for ${key} is not an object; fix it by hand first`);
  return lists;
}

/** Allow rules an older Scout saved for this folder. They still apply, so saving one again adds nothing. */
function legacyProjectAllows(raw: Record<string, unknown>, root: string): readonly string[] {
  if (!isRecord(raw.projectAllows)) return [];
  const key = folderKey(raw.projectAllows, root);
  return key === undefined ? [] : parsePermissionRuleList(raw.projectAllows[key]) ?? [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Preview or update a global rule without changing other policy keys. */
export function changeGlobalPermissionRule(
  input: { list: PermissionList; rule: string; replace?: string | null },
  path: string,
  apply = false,
): { before: string[]; after: string[] } {
  const { list, rule } = validateRuleInput(input);
  const raw = readPolicyForWrite(path);
  const permissions = raw.permissions ?? {};
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) throw new PermissionRuleError("Invalid permissions");
  const target = permissions as Record<string, unknown>;
  const configured = target[list];
  const before = configured === undefined ? [...DEFAULT_PERMISSION_RULES[list]] : parsePermissionRuleList(configured);
  if (!before || (Array.isArray(configured) && configured.length !== before.length)) throw new PermissionRuleError("Invalid rule list");
  const old = input.replace === null ? rule : input.replace;
  if (old !== undefined) {
    validateRuleInput({ list, rule: old });
    if (configured === undefined || !before.includes(old)) throw new PermissionRuleError("No matching explicit rule");
  }
  const after = before.filter(entry => entry !== old);
  if (input.replace !== null && !after.includes(rule)) after.push(rule);
  const validated = parsePermissionRuleList(after);
  if (!validated || validated.length !== after.length) throw new PermissionRuleError("Invalid or full rule list");
  if (apply && JSON.stringify(before) !== JSON.stringify(after)) {
    writePolicyFile(path, { ...raw, permissions: { ...target, [list]: after } });
  }
  return { before, after };
}

/** The policy file as raw JSON, ready to change. A missing file starts empty; a malformed one is refused. */
function readPolicyForWrite(path: string): Record<string, unknown> {
  if (!existsSync(path)) return { version: 1, allowModel: false, grants: [] };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new PermissionRuleError("the policy file is not valid JSON; fix it by hand first");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1) {
    throw new PermissionRuleError("the policy file is not version 1; fix it by hand first");
  }
  const problem = policyDocumentProblem(raw);
  if (problem) throw new PermissionRuleError(`the policy file is invalid: ${problem}; fix it by hand first`);
  return raw;
}

/** Writes the whole file beside itself, then renames it into place. */
function writePolicyFile(path: string, raw: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  if (path === continuationPolicyPath()) revokeHookAllowCache();
}

/* ── the global mode (Turbo) ───────────────────────────────────────────── */

export type PermissionModeView = {
  mode: PermissionMode;
  path: string;
  /** The ceiling the file sets. One below `unattended` keeps Turbo off whatever `mode` says. */
  ceiling?: ContinuationLevel;
  /** What is wrong with an invalid policy file. Every request comes to the operator until it is fixed. */
  error?: string;
  autoApplyDelayMs?: number;
  jevClassifier?: boolean;
};

/** The mode outside every grant. A missing or unknown value reads as `default`. */
export function readPermissionMode(path = continuationPolicyPath()): PermissionModeView {
  const policy = loadContinuationPolicy(path);
  const classifierEnabled = policy.classifier ? policy.classifier.enabled : Boolean(policy.jevClassifier);
  return {
    mode: policy.defaultMode ?? "default",
    path,
    ...(policy.problem !== undefined ? { error: policy.problem } : policy.ceiling ? { ceiling: policy.ceiling } : {}),
    ...(policy.autoApplyDelayMs ? { autoApplyDelayMs: policy.autoApplyDelayMs } : {}),
    ...(classifierEnabled ? { jevClassifier: true } : {}),
  };
}

/**
 * Sets `permissions.defaultMode`, optional `autoApplyDelayMs`, and optional
 * `jevClassifier`, keeping every other key in the file.
 * `default` removes `defaultMode`, `0` removes `autoApplyDelayMs`, and `false`
 * removes `jevClassifier`. One audit line records the change.
 */
export function setPermissionMode(
  input: { mode?: unknown; autoApplyDelayMs?: unknown; jevClassifier?: unknown },
  path = continuationPolicyPath(),
  auditPath = continuationAuditPath(),
  now = Date.now(),
): PermissionModeView {
  const current = loadContinuationPolicy(path);
  const previous = current.defaultMode ?? "default";
  const hasMode = input.mode !== undefined;
  const hasDelay = input.autoApplyDelayMs !== undefined;
  const hasJev = input.jevClassifier !== undefined;
  if (!hasMode && !hasDelay && !hasJev) {
    throw new PermissionRuleError("mode must be auto or default");
  }
  if (hasMode && input.mode !== "auto" && input.mode !== "default") {
    throw new PermissionRuleError("mode must be auto or default");
  }
  let nextDelay: number | undefined;
  if (hasDelay) {
    nextDelay = normalizeAutoApplyDelayMs(input.autoApplyDelayMs);
    if (nextDelay === undefined) {
      throw new PermissionRuleError(`autoApplyDelayMs must be 0 or between ${MIN_AUTO_APPLY_DELAY_MS} and ${MAX_AUTO_APPLY_DELAY_MS}`);
    }
  }
  if (hasJev && typeof input.jevClassifier !== "boolean") {
    throw new PermissionRuleError("jevClassifier must be a boolean");
  }

  const mode: PermissionMode = hasMode ? (input.mode as PermissionMode) : previous;
  const raw = readPolicyForWrite(path);
  const permissions: Record<string, unknown> = raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions)
    ? { ...(raw.permissions as Record<string, unknown>) }
    : {};

  if (hasMode) {
    if (mode === "auto") permissions.defaultMode = "auto";
    else delete permissions.defaultMode;
  }
  if (hasDelay) {
    if (nextDelay && nextDelay > 0) permissions.autoApplyDelayMs = nextDelay;
    else delete permissions.autoApplyDelayMs;
  }
  if (hasJev) {
    if (permissions.classifier && typeof permissions.classifier === "object" && !Array.isArray(permissions.classifier)) {
      permissions.classifier = { ...(permissions.classifier as Record<string, unknown>), enabled: input.jevClassifier === true };
      delete permissions.jevClassifier;
    } else if (input.jevClassifier === true) {
      permissions.jevClassifier = true;
    } else {
      delete permissions.jevClassifier;
    }
  }

  if (Object.keys(permissions).length > 0) raw.permissions = permissions;
  else delete raw.permissions;

  writePolicyFile(path, raw);
  const changes: string[] = [];
  if (hasDelay) changes.push(`autoApplyDelayMs=${nextDelay}`);
  if (hasJev) changes.push(`jevClassifier=${String(input.jevClassifier)}`);
  const reason = hasMode && changes.length === 0
    ? `operator set the default mode from ${previous} to ${mode}`
    : `operator updated permission mode (${[...(hasMode ? [`mode ${previous} -> ${mode}`] : []), ...changes].join(", ")})`;
  appendContinuationAudit({
    at: now,
    outcome: "mode-set",
    via: "operator",
    rule: `mode:${mode}`,
    list: "mode",
    ruleScope: "policy",
    level: "ask",
    grant: "operator",
    command: null,
    risk: "none",
    keys: null,
    source: "rules",
    reason,
  }, auditPath);
  return readPermissionMode(path);
}

/* ── chain grants ──────────────────────────────────────────────────────── */

/** The chain grants in the policy file, as written. Whether each still applies needs the runtime: see `chainGrantEndedReason`. */
export function readChainGrants(path = continuationPolicyPath()): ChainGrant[] {
  return loadContinuationPolicy(path).chains ?? [];
}

function auditChainChange(
  outcome: "chain-granted" | "chain-revoked" | "chain-stopped",
  grant: ChainGrant,
  reason: string,
  auditPath: string,
  now: number,
): void {
  appendContinuationAudit({
    at: now, outcome, via: "operator",
    rule: `chain:${grant.id}`, list: "chain", ruleScope: "policy",
    level: grant.level, grant: `chain:${grant.id}`, grantedBy: grant.grantedBy, chain: [grant.agentId], agentId: grant.agentId,
    ...(grant.sessionId ? { sessionId: grant.sessionId } : {}),
    command: null, risk: "none", keys: null, source: "rules", reason,
  }, auditPath);
}

/**
 * Approves, ahead of time, the requests of `agentId` and of every agent it
 * asks. One grant per orchestrator: a new grant replaces the old one. Only
 * the operator calls this; the grant names them, and they answer for it.
 */
export function grantChain(
  input: { agentId: unknown; level?: unknown; grantedBy: string; sessionId?: string; expiresAt?: number },
  path = continuationPolicyPath(),
  auditPath = continuationAuditPath(),
  now = Date.now(),
  createId: () => string = () => `chain-${randomUUID().slice(0, 8)}`,
): ChainGrant {
  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
  if (!agentId) throw new PermissionRuleError("agentId is required");
  const level = input.level === undefined ? DEFAULT_CHAIN_GRANT_LEVEL : input.level;
  if (!isChainGrantLevel(level)) throw new PermissionRuleError("level must be workspace, unattended or silent");
  if (input.expiresAt !== undefined && (!Number.isFinite(input.expiresAt) || input.expiresAt <= now)) {
    throw new PermissionRuleError("expiresAt must be in the future");
  }
  const grant: ChainGrant = {
    id: createId(), agentId, level, grantedBy: input.grantedBy, grantedAt: now,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  };
  const raw = readPolicyForWrite(path);
  const kept = parseChainGrants(raw.chains).filter((entry) => entry.agentId !== agentId);
  writePolicyFile(path, { ...raw, chains: [...kept, grant] });
  auditChainChange("chain-granted", grant,
    `${grant.grantedBy} granted ${grant.level} to the chain of ${agentId}${grant.sessionId ? ` while session ${grant.sessionId} runs` : ""}`
      + (grant.expiresAt !== undefined ? ` until ${new Date(grant.expiresAt).toISOString()}` : ""),
    auditPath, now);
  return grant;
}

/**
 * Ends a chain grant. The chain's next request goes to the operator again;
 * approvals already made stay in the record under the grant. `stopped` marks
 * a revoke that came with a stop of the chain's sessions.
 */
export function revokeChain(
  input: { id: unknown; revokedBy: string; stopped?: boolean },
  path = continuationPolicyPath(),
  auditPath = continuationAuditPath(),
  now = Date.now(),
): ChainGrant {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const raw = readPolicyForWrite(path);
  const grants = parseChainGrants(raw.chains);
  const grant = grants.find((entry) => entry.id === id);
  if (!grant) throw new PermissionRuleError(`no chain grant ${id || "(empty id)"}`);
  const kept = grants.filter((entry) => entry.id !== id);
  const next = { ...raw };
  if (kept.length) next.chains = kept;
  else delete next.chains;
  writePolicyFile(path, next);
  auditChainChange(input.stopped ? "chain-stopped" : "chain-revoked", grant,
    `${input.revokedBy} ${input.stopped ? "stopped" : "revoked"} the chain grant of ${grant.agentId}`, auditPath, now);
  return grant;
}

export type PermissionClassifierUpdateInput = {
  enabled?: unknown;
  provider?: unknown;
  model?: unknown;
  endpoint?: unknown;
  apiKey?: unknown;
  clearKey?: unknown;
  keyProvider?: unknown;
};

/**
 * Updates the pluggable permission classifier settings in `continuation-policy.json`
 * and optionally saves or clears a BYOK provider API key in the local `0600`
 * `classifier-credentials.json` file. Keys are never written to policy or audit files.
 */
export function setPermissionClassifierConfig(
  input: PermissionClassifierUpdateInput,
  options: {
    policyPath?: string;
    auditPath?: string;
    credentialsPath?: string;
    now?: number;
  } = {},
): void {
  const policyPath = options.policyPath ?? continuationPolicyPath();
  const auditPath = options.auditPath ?? continuationAuditPath();
  const credentialsPath = options.credentialsPath ?? classifierCredentialsPath();
  const now = options.now ?? Date.now();

  const hasEnabled = input.enabled !== undefined;
  const hasProvider = input.provider !== undefined;
  const hasModel = input.model !== undefined;
  const hasEndpoint = input.endpoint !== undefined;
  const hasApiKey = input.apiKey !== undefined;
  const hasClearKey = input.clearKey === true;

  if (!hasEnabled && !hasProvider && !hasModel && !hasEndpoint && !hasApiKey && !hasClearKey) {
    throw new PermissionRuleError("Provide at least one classifier setting to update.");
  }
  if (hasEnabled && typeof input.enabled !== "boolean") {
    throw new PermissionRuleError("enabled must be a boolean");
  }
  if (hasProvider && !isClassifierProviderSelection(input.provider)) {
    throw new PermissionRuleError("provider must be auto, jev, xai, openai, anthropic, openrouter, or custom");
  }
  if (hasModel && input.model !== null && typeof input.model !== "string") {
    throw new PermissionRuleError("model must be a string or null");
  }
  if (hasEndpoint && input.endpoint !== null && typeof input.endpoint !== "string") {
    throw new PermissionRuleError("endpoint must be a URL string or null");
  }
  if (hasApiKey && typeof input.apiKey !== "string") {
    throw new PermissionRuleError("apiKey must be a string");
  }

  const currentPolicy = loadContinuationPolicy(policyPath);
  const currentCfg = currentPolicy.classifier ?? (currentPolicy.jevClassifier ? { enabled: true, provider: "jev" as const } : { enabled: false, provider: "auto" as const });
  const nextProvider: ClassifierProviderSelection = hasProvider ? (input.provider as ClassifierProviderSelection) : (currentCfg.provider ?? "auto");

  if (hasEndpoint && typeof input.endpoint === "string" && input.endpoint.trim()) {
    const checkProvider = nextProvider === "auto" ? "custom" : nextProvider;
    const valid = resolveClassifierEndpoint(checkProvider, input.endpoint.trim());
    if (!valid) {
      throw new PermissionRuleError("endpoint must be an https URL (http is allowed only for loopback hosts)");
    }
  }

  const targetKeyProvider = input.keyProvider !== undefined
    ? (isClassifierProviderId(input.keyProvider) ? input.keyProvider : null)
    : (nextProvider === "auto" ? null : nextProvider);

  if ((hasApiKey || hasClearKey) && !targetKeyProvider) {
    throw new PermissionRuleError("Specify a concrete provider (jev, xai, openai, anthropic, openrouter, or custom) when saving or clearing an API key.");
  }

  if (hasClearKey && targetKeyProvider) {
    clearClassifierCredential(targetKeyProvider, credentialsPath);
  } else if (hasApiKey && targetKeyProvider) {
    saveClassifierCredential(targetKeyProvider, (input.apiKey as string).trim(), credentialsPath);
  }

  const policyChanged = hasEnabled || hasProvider || hasModel || hasEndpoint;
  const changes: string[] = [];
  if (policyChanged) {
    const raw = readPolicyForWrite(policyPath);
    const permissions: Record<string, unknown> = raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions)
      ? { ...(raw.permissions as Record<string, unknown>) }
      : {};
    const providerChanged = hasProvider && nextProvider !== (currentCfg.provider ?? "auto");
    const nextClassifier: Record<string, unknown> = {
      enabled: hasEnabled ? (input.enabled as boolean) : currentCfg.enabled,
      provider: nextProvider,
      ...(!providerChanged && currentCfg.model ? { model: currentCfg.model } : {}),
      ...(!providerChanged && currentCfg.endpoint ? { endpoint: currentCfg.endpoint } : {}),
    };
    if (hasModel) {
      const m = typeof input.model === "string" ? input.model.trim().slice(0, 120) : "";
      if (m) nextClassifier.model = m;
      else delete nextClassifier.model;
    }
    if (hasEndpoint) {
      const e = typeof input.endpoint === "string" ? input.endpoint.trim().slice(0, 400) : "";
      if (e) nextClassifier.endpoint = e;
      else delete nextClassifier.endpoint;
    }
    delete permissions.jevClassifier;
    permissions.classifier = nextClassifier;
    raw.permissions = permissions;
    writePolicyFile(policyPath, raw);

    if (hasEnabled) changes.push(`enabled=${String(input.enabled)}`);
    if (hasProvider) changes.push(`provider=${nextProvider}`);
    if (hasModel) changes.push(`model=${typeof input.model === "string" && input.model.trim() ? input.model.trim() : "default"}`);
    if (hasEndpoint) changes.push(`endpoint=${typeof input.endpoint === "string" && input.endpoint.trim() ? "custom" : "default"}`);
  }
  if (hasClearKey && targetKeyProvider) changes.push(`cleared ${targetKeyProvider} key`);
  else if (hasApiKey && targetKeyProvider) changes.push(`updated ${targetKeyProvider} key`);

  appendContinuationAudit({
    at: now,
    outcome: "mode-set",
    via: "operator",
    rule: `classifier:${nextProvider}`,
    list: "mode",
    ruleScope: "policy",
    level: "ask",
    grant: "operator",
    command: null,
    risk: "none",
    keys: null,
    source: "rules",
    reason: `operator updated permission classifier (${changes.join(", ")})`,
  }, auditPath);
}

function within(path: string, root: string): boolean {
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}
