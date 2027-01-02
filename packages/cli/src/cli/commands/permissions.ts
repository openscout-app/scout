import {
  advisePermissions,
  continuationAuditPath,
  continuationPolicyPath,
  loadContinuationPolicy,
  type PermissionAdvisorReport,
} from "@openscout/runtime";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { parseDecideArgs, parsePendingArgs, runPermissionsDecide, runPermissionsPending, type DecideOptions, type PendingOptions } from "../permission-requests.ts";

export function renderPermissionsCommandHelp(): string {
  return [
    "Usage:",
    "  scout permissions pending [--session <id>] [--json]",
    "  scout permissions decide <request id> --decision once|project|deny [--version <version>] [--json]",
    "  scout permissions log [--since 7d] [--decision approved|asked|denied|closed|answered]",
    "                        [--agent <id or name>] [--rule <rule>] [--tool <tool>] [--project <path>] [--signal <name>] [--limit N] [--json]",
    "  scout permissions stats [--since 7d] [--agent <id or name>] [--project <path>] [--json]",
    "  scout permissions advise [--since 14d] [--min-asks 3] [--agent <id or name>] [--project <path>] [--limit N] [--local] [--json]",
    "  scout permissions rules [--json]",
    "  scout permissions dry-run <allow|ask|deny> '<rule>' [--project <path>] [--since 30d] [--json]",
    "  scout permissions mode [auto|default] [--json]",
    "  scout permissions chain [list] [--json]",
    "  scout permissions chain grant <agent or session> [--level workspace|unattended|silent] [--for 4h] [--outlive-session] [--json]",
    "  scout permissions chain revoke <grant id> [--json]",
    "  scout permissions chain stop <grant id> [--json]",
    "  scout permissions classifier [--provider auto|jev|xai|openai|anthropic|openrouter|custom]",
    "                               [--model <name>] [--endpoint <url>] [--enable|--disable]",
    "                               [--api-key-env <ENV_VAR>] [--clear-key] [--test] [--json]",
    "",
    "pending lists the prompts sessions on this machine wait on: what each asks, the task it",
    "holds, the decisions its harness offers and any sign-in URL. Anyone local can read it.",
    "",
    "decide answers one. Only the operator can: the runtime refuses it without operator proof,",
    "and it refuses in an agent's shell. --version names the prompt you read, so a changed",
    "prompt refuses the answer; without it the answer goes to the prompt open now.",
    "",
    "mode shows or sets the mode outside every grant: auto (Turbo) answers what no rule",
    "covers, default asks. Only the operator sets it; each change goes in the record.",
    "",
    "The permission watcher's record: every call it approved or denied, every one it asked",
    "you about, every one that closed on its own, and every answer you gave, with the rule",
    "that decided it (or mode:auto). Rules use Claude Code's Tool(pattern) syntax, as in",
    "~/.claude/settings.json: Bash(git push:*), Read(~/dev/app/**), mcp__scout__ask.",
    "",
    "advise analyzes repeated operator approvals and proposes two-prong tuning: harness",
    "prefix/allow rules (Prong A) and Scout supervisor policy rules (Prong B). Read-only.",
    "",
    "dry-run lists the past records a new rule would have matched, and the deny or ask rule",
    "that would still win over it. It writes nothing. Only the operator adds rules.",
    "",
    "chain approves, ahead of time, what one orchestrator and every agent it asks need:",
    "their requests are judged at the grant's level (default workspace). Deny rules, ask",
    "rules and escalation signals still apply, and it never writes an always-allow rule.",
    "You answer for every approval made under it: the record names you and the chain.",
    "The grant ends with the orchestrator's session (unless --outlive-session), at --for,",
    "or when revoked. revoke sends the chain's next request to you; stop also cancels the",
    "chain's running work and interrupts its sessions.",
    "",
    "Escalation signals (download-execute, agent-config, secret-egress, trifecta,",
    "encoded-egress, push-scope, denial-burst) turn an automatic approval into a question;",
    "they never deny. A held call shows \"signal <name> (held)\" in the log.",
  ].join("\n");
}

type ClassifierOptions = {
  test?: boolean;
  enabled?: boolean;
  provider?: string;
  model?: string;
  endpoint?: string;
  apiKeyEnv?: string;
  clearKey?: boolean;
};

export type ChainOptions =
  | { action: "list" }
  | { action: "grant"; agent: string; level?: string; forMs?: number; outliveSession: boolean }
  | { action: "revoke" | "stop"; id: string };

type Options = {
  command: "log" | "stats" | "advise" | "rules" | "dry-run" | "mode" | "classifier" | "chain" | "pending" | "decide";
  chain?: ChainOptions;
  pending?: PendingOptions;
  decide?: DecideOptions;
  query: URLSearchParams;
  local: boolean;
  /** For `mode`: the mode to set; absent only reads it. */
  mode?: "auto" | "default";
  classifier?: ClassifierOptions;
};

const VALUE_FLAGS = new Set(["--since", "--until", "--decision", "--agent", "--rule", "--tool", "--project", "--limit", "--via", "--signal", "--min-asks"]);
const CLASSIFIER_VALUE_FLAGS = new Set(["--provider", "--model", "--endpoint", "--api-key-env"]);

/** `7d`, `12h`, `30m`, or an epoch in milliseconds. */
export function parseSince(value: string, now = Date.now()): number {
  const relative = /^(\d+)([dhm])$/.exec(value.trim());
  if (relative) {
    const unit = relative[2] === "d" ? 86_400_000 : relative[2] === "h" ? 3_600_000 : 60_000;
    return now - Number(relative[1]) * unit;
  }
  const absolute = Number(value);
  if (Number.isFinite(absolute) && absolute > 0) return absolute;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return date;
  throw new ScoutCliError(`--since needs 7d, 12h, 30m, a date or an epoch, not ${value}`);
}

/** `30m`, `4h` or `2d`. */
export function parseDuration(value: string): number {
  const match = /^(\d+)([dhm])$/.exec(value.trim());
  if (!match || Number(match[1]) <= 0) throw new ScoutCliError(`--for needs 30m, 4h or 2d, not ${value}`);
  return Number(match[1]) * (match[2] === "d" ? 86_400_000 : match[2] === "h" ? 3_600_000 : 60_000);
}

export function parseChainArgs(args: string[]): ChainOptions {
  const words = args.filter((arg) => arg !== "--json");
  const [action = "list", ...rest] = words;
  if (action === "list") {
    if (rest.length) throw new ScoutCliError("scout permissions chain list takes no arguments");
    return { action };
  }
  if (action === "revoke" || action === "stop") {
    if (rest.length !== 1 || rest[0]!.startsWith("--")) throw new ScoutCliError(`scout permissions chain ${action} needs one grant id (see scout permissions chain list)`);
    return { action, id: rest[0]! };
  }
  if (action !== "grant") throw new ScoutCliError(`unknown permissions chain command ${action}: use list, grant, revoke or stop`);
  let agent: string | undefined;
  let level: string | undefined;
  let forMs: number | undefined;
  let outliveSession = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "--outlive-session") { outliveSession = true; continue; }
    if (flag === "--level" || flag === "--for") {
      const value = inline ?? rest[++index];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new ScoutCliError(`${flag} needs a value`);
      if (flag === "--level") {
        if (value !== "workspace" && value !== "unattended" && value !== "silent") throw new ScoutCliError("--level must be workspace, unattended or silent");
        level = value;
      } else forMs = parseDuration(value);
      continue;
    }
    if (arg.startsWith("--")) throw new ScoutCliError(`unexpected flag for permissions chain grant: ${arg}`);
    if (agent) throw new ScoutCliError("scout permissions chain grant takes one agent or session");
    agent = arg;
  }
  if (!agent) throw new ScoutCliError("scout permissions chain grant needs the orchestrator: an agent id, handle or session id");
  return { action, agent, ...(level ? { level } : {}), ...(forMs !== undefined ? { forMs } : {}), outliveSession };
}

function parse(args: string[]): Options | "help" {
  if (!args.length || args.includes("--help") || args.includes("-h")) return "help";
  const [command, ...rest] = args;
  if (command === "chain") return { command, query: new URLSearchParams(), local: false, chain: parseChainArgs(rest) };
  if (command === "pending") return { command, query: new URLSearchParams(), local: false, pending: parsePendingArgs(rest) };
  if (command === "decide") return { command, query: new URLSearchParams(), local: false, decide: parseDecideArgs(rest) };
  if (command !== "log" && command !== "stats" && command !== "advise" && command !== "rules" && command !== "dry-run" && command !== "mode" && command !== "classifier") {
    throw new ScoutCliError(`unknown permissions command ${command} (see scout permissions --help)`);
  }
  const query = new URLSearchParams();
  const positional: string[] = [];
  let local = false;
  const classifier: ClassifierOptions = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--json") continue;
    if (arg === "--local" && command === "advise") { local = true; continue; }
    if (command === "classifier") {
      if (arg === "--enable") { classifier.enabled = true; continue; }
      if (arg === "--disable") { classifier.enabled = false; continue; }
      if (arg === "--test") { classifier.test = true; continue; }
      if (arg === "--clear-key") { classifier.clearKey = true; continue; }
      const [cFlag, cInline] = arg.includes("=") && arg.startsWith("--") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      if (CLASSIFIER_VALUE_FLAGS.has(cFlag)) {
        const value = cInline ?? rest[++index];
        if (value === undefined || (cInline === undefined && value.startsWith("--"))) throw new ScoutCliError(`${cFlag} needs a value`);
        if (cFlag === "--provider") classifier.provider = value;
        else if (cFlag === "--model") classifier.model = value;
        else if (cFlag === "--endpoint") classifier.endpoint = value;
        else if (cFlag === "--api-key-env") classifier.apiKeyEnv = value;
        continue;
      }
      throw new ScoutCliError(`unexpected argument for permissions classifier: ${arg}`);
    }
    const [flag, inline] = arg.includes("=") && arg.startsWith("--") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (VALUE_FLAGS.has(flag)) {
      const value = inline ?? rest[++index];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new ScoutCliError(`${flag} needs a value`);
      const rawName = flag.slice(2);
      const name = rawName === "min-asks" ? "minAsks" : rawName;
      query.set(name, name === "since" || name === "until" ? String(parseSince(value)) : value);
      continue;
    }
    if (arg.startsWith("--")) throw new ScoutCliError(`unexpected flag for permissions: ${arg}`);
    positional.push(arg);
  }
  if (command === "dry-run") {
    const [list, rule] = positional;
    if (list !== "allow" && list !== "ask" && list !== "deny") throw new ScoutCliError("scout permissions dry-run needs a list: allow, ask or deny");
    if (!rule) throw new ScoutCliError("scout permissions dry-run needs a rule, e.g. 'Bash(bun run *build)'");
    query.set("list", list);
    query.set("rule", rule);
  } else if (command === "mode") {
    const [mode, ...extra] = positional;
    if (extra.length || (mode !== undefined && mode !== "auto" && mode !== "default")) throw new ScoutCliError("scout permissions mode takes auto or default, or nothing to show it");
    if (query.size) throw new ScoutCliError("scout permissions mode takes no flags but --json");
    return { command, query, local: false, ...(mode ? { mode } : {}) };
  } else if (command === "classifier") {
    return { command, query, local: false, classifier };
  } else if (positional.length) {
    throw new ScoutCliError(`scout permissions ${command} takes no arguments`);
  }
  return { command, query, local };
}

type ChainGrantView = {
  id: string; agentId: string; level: string; grantedBy: string; grantedAt: number;
  sessionId?: string; expiresAt?: number; active?: boolean; endedReason?: string; members?: string[];
};

export function renderChainGrant(grant: ChainGrantView): string {
  const state = grant.active === false ? `ended: ${grant.endedReason ?? "no longer applies"}` : grant.active ? "active" : "";
  const lines = [`${grant.id}  ${grant.level.padEnd(10)} ${grant.agentId}  granted by ${grant.grantedBy} ${when(grant.grantedAt)}${state ? `  (${state})` : ""}`];
  const bounds = [
    ...(grant.sessionId ? [`ends with session ${grant.sessionId}`] : []),
    ...(grant.expiresAt !== undefined ? [`until ${when(grant.expiresAt)}`] : []),
  ];
  if (bounds.length) lines.push(`  ${bounds.join(" · ")}`);
  if (grant.members && grant.members.length > 1) lines.push(`  chain now: ${grant.members.join(", ")}`);
  return lines.join("\n");
}

type Row = { at: number; decision: string; via?: string; answer?: string; rule: string; list: string; label?: string; signal?: string; signalLine?: string; held?: boolean; agentName?: string; agentId?: string; tool?: string; command: string | null; reason: string };
type Counts = Record<string, number>;
type Stats = {
  since: number; until: number; total: number; byDecision: Counts;
  byRule: Array<{ rule: string; list: string; total: number }>;
  byAgent: Array<{ agentId: string | null; agentName: string | null; total: number; byDecision: Counts }>;
  byVia: Array<{ via: string; total: number }>;
  bySignal?: Array<{ signal: string; total: number; held: number; yes: number; no: number }>;
};
type RulesView = { path: string; status?: "missing" | "ok" | "invalid"; error?: string; ceiling?: string; defaultMode: string; precedence: string; scopes: Array<{ scope: string; mode: string; lists: Record<string, Array<{ rule: string; builtin: boolean }>> }>;
  /** Left out by an older runtime. */
  diagnostics?: Array<{ scope: string; message: string; fix: string }> };
type DryRun = { rule: string; list: string; scope: string; total: number; matches: Array<Row & { wouldBe: string; wouldBeLabel?: string; shadowedBy?: { rule: string; list: string; scope?: string } }> };

function when(at: number): string {
  return new Date(at).toISOString().replace("T", " ").slice(0, 16);
}

function renderRow(row: Row): string {
  const who = row.agentName ?? row.agentId ?? "unknown agent";
  const how = row.decision === "answered" ? `answered ${row.answer ?? ""}${row.via ? ` via ${row.via}` : ""}` : row.decision;
  const line = `${when(row.at)}  ${how.padEnd(18)} ${(row.label ?? row.rule).padEnd(28)} ${who} · ${row.tool ?? "?"} ${row.command ?? ""}`.trimEnd();
  // No rule or person made this decision, so the label alone does not say why.
  if (row.list === "scout") return `${line}\n${" ".repeat(18)}${row.reason}`;
  if (!row.signal) return line;
  return `${line}\n${" ".repeat(18)}signal ${row.signal}${row.held ? " (held)" : ""}: ${row.signalLine ?? ""}`.trimEnd();
}

function renderStats(stats: Stats): string {
  const lines = [`${when(stats.since)} → ${when(stats.until)}: ${stats.total} decisions`];
  lines.push(`  ${Object.entries(stats.byDecision).map(([key, value]) => `${key} ${value}`).join(" · ")}`);
  if (stats.byRule.length) lines.push("by rule:", ...stats.byRule.slice(0, 15).map((rule) => `  ${String(rule.total).padStart(5)}  ${rule.list.padEnd(8)} ${rule.rule}`));
  if (stats.byAgent.length) lines.push("by agent:", ...stats.byAgent.slice(0, 15).map((agent) => `  ${String(agent.total).padStart(5)}  ${agent.agentName ?? agent.agentId ?? "unknown"}`));
  if (stats.bySignal?.length) {
    lines.push("by signal (fired · asks it caused · operator yes/no):", ...stats.bySignal.map((signal) =>
      `  ${String(signal.total).padStart(5)}  ${signal.signal.padEnd(18)} held ${signal.held} · yes ${signal.yes} · no ${signal.no}`));
  }
  if (stats.byVia.length) lines.push(`by surface: ${stats.byVia.map((via) => `${via.via} ${via.total}`).join(" · ")}`);
  return lines.join("\n");
}

type ModeView = { mode: string; path: string; ceiling?: string; error?: string };

export function renderMode(view: ModeView): string {
  if (view.error) return `mode ${view.mode}  ${view.path}\nINVALID: ${view.error}. Every request comes to you until it is fixed.`;
  const heldBack = view.mode === "auto" && (view.ceiling === "ask" || view.ceiling === "workspace");
  const turbo = view.mode !== "auto" ? "Turbo off" : heldBack ? `Turbo held back by ceiling ${view.ceiling}` : "Turbo on";
  return `mode ${view.mode} (${turbo})  ${view.path}${view.ceiling && !heldBack ? `\nceiling ${view.ceiling}` : ""}`;
}

export function renderRules(view: RulesView): string {
  const lines = [view.path];
  if (view.status === "invalid") lines.push(`INVALID: ${view.error ?? "the file cannot be used"}. Every request comes to you until it is fixed.`);
  else if (view.status === "missing") lines.push("No policy file. Scout forwards what each harness asks, and denies nothing.");
  if (view.ceiling) lines.push(`ceiling ${view.ceiling}: no grant, chain or Turbo goes past it`);
  lines.push(view.precedence);
  for (const scope of view.scopes) {
    lines.push("", `${scope.scope}  (mode ${scope.mode})`);
    for (const list of ["deny", "ask", "allow"]) {
      for (const rule of scope.lists[list] ?? []) lines.push(`  ${list.padEnd(6)} ${rule.rule}${rule.builtin ? (list === "allow" ? "  (default; names what auto passes)" : scope.scope === "scout-safety" ? "  (Scout safety hold)" : "  (default)") : ""}`);
    }
  }
  if (view.diagnostics?.length) {
    lines.push("", "check these:");
    for (const item of view.diagnostics) lines.push(`  ${item.scope}  ${item.message}`, `    ${item.fix}`);
  }
  return lines.join("\n");
}

function renderDryRun(result: DryRun): string {
  const lines = [`${result.list} ${result.rule} (${result.scope}) would have matched ${result.total} past records`];
  for (const match of result.matches) {
    const outcome = match.shadowedBy ? `  — ${match.shadowedBy.scope === "scout-safety" ? "Scout safety hold" : match.shadowedBy.list} ${match.shadowedBy.rule} still wins` : match.wouldBeLabel ? `  → ${match.wouldBeLabel}` : "";
    lines.push(`  ${renderRow(match)}${outcome}`);
  }
  return lines.join("\n");
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value * 100)}%`;
}

function renderAdvise(report: PermissionAdvisorReport): string {
  const { summary } = report;
  const lines = [
    `${when(report.since)} → ${when(report.until)}: ${summary.totalDecisions} decisions`,
    `  auto-approved ${summary.autoApproved} · auto-denied ${summary.autoDenied} · asked ${summary.asked} · answered ${summary.answered}`,
    `  deflection ${pct(summary.deflectionRate)} · operator approval ${pct(summary.operatorApprovalRate)} · preventable asks ~${summary.estimatedInterruptionsPreventable}`,
  ];
  if (report.byBackend.length) {
    lines.push("by backend:", ...report.byBackend.map((b) =>
      `  ${b.backend.padEnd(22)} approved ${String(b.approved).padStart(5)} · asked ${String(b.asked).padStart(4)} · answered ${String(b.answered).padStart(4)} · denied ${b.denied}`));
  }
  if (!report.recommendations.length) {
    lines.push("", "No repeated approval friction met the threshold in this window.");
  } else {
    lines.push("", `recommendations (${report.recommendations.length}):`);
    for (const rec of report.recommendations) {
      lines.push(
        "",
        `  ${rec.shape}  [${rec.category} · ${rec.safetyTier}]`,
        `    asked ${rec.askedCount} · approved ${rec.approvedCount}/${rec.answeredCount} (${pct(rec.approvalRate)}) · backends: ${rec.backends.join(", ")}`,
        `    why: ${rec.why}`,
      );
      if (rec.prongA.antigravity) lines.push(`    prong A (antigravity): ${rec.prongA.antigravity}`);
      if (rec.prongA.claudeCode) lines.push(`    prong A (claude):      ${rec.prongA.claudeCode}`);
      if (rec.prongA.codex) lines.push(`    prong A (codex):       ${rec.prongA.codex}`);
      if (rec.prongB.action === "grant-project") {
        lines.push(`    prong B (scout):       add project grant for ${rec.prongB.project} (would prevent ~${rec.prongB.wouldPrevent} asks)`);
      } else if (rec.prongB.action === "lift-ask-and-allow") {
        lines.push(`    prong B (scout):       remove "${rec.prongB.removeFromAsk}" from permissions.ask AND add "${rec.prongB.rule}" to permissions.allow (would prevent ~${rec.prongB.wouldPrevent} asks)`);
      } else {
        lines.push(`    prong B (scout):       add "${rec.prongB.rule}" to permissions.allow (would prevent ~${rec.prongB.wouldPrevent} asks)`);
      }
      if (rec.prongB.shadowedBy?.length) {
        lines.push(`    note:                  shadowed by ${rec.prongB.shadowedBy.join(", ")}`);
      }
      if (rec.samples.length) {
        lines.push(`    sample:                ${rec.samples[0]}`);
      }
    }
  }
  if (report.signals.length) {
    lines.push("", "signal calibration:");
    for (const sig of report.signals) {
      lines.push(`  ${sig.signal.padEnd(18)} fired ${String(sig.fired).padStart(4)} · held ${String(sig.held).padStart(4)} · yes ${sig.yes} · no ${sig.no} — ${sig.note}`);
    }
  }
  if (report.staleAllowRules.length) {
    lines.push("", `stale explicit allow rules (${report.staleAllowRules.length}, zero matches in window):`);
    for (const stale of report.staleAllowRules.slice(0, 15)) {
      lines.push(`  ${stale.scope}  ${stale.rule}`);
    }
  }
  return lines.join("\n");
}

function queryNumber(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null || !raw.trim()) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function runPermissionsCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const options = parse(args);
  if (options === "help") { context.output.writeText(renderPermissionsCommandHelp()); return; }
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;
  const signal = AbortSignal.timeout(15_000);
  const path = (route: string) => `${route}${options.query.size ? `?${options.query}` : ""}`;
  if (options.pending) return runPermissionsPending(context, { baseUrl, socketPath, signal }, options.pending);
  if (options.decide) return runPermissionsDecide(context, { baseUrl, socketPath, signal }, options.decide);
  if (options.command === "log") {
    const result = await requestScoutBrokerJson<{ records: Row[] }>(baseUrl, path("/v1/permissions/log"), { method: "GET", socketPath, signal });
    context.output.writeValue(result, (value) => value.records.length ? value.records.map(renderRow).join("\n") : "No permission decisions in that window.");
    return;
  }
  if (options.command === "stats") {
    const result = await requestScoutBrokerJson<Stats>(baseUrl, path("/v1/permissions/stats"), { method: "GET", socketPath, signal });
    context.output.writeValue(result, renderStats);
    return;
  }
  if (options.command === "advise") {
    const runLocal = () => {
      const policyPath = continuationPolicyPath();
      return advisePermissions({
        since: queryNumber(options.query, "since"),
        until: queryNumber(options.query, "until"),
        minAsks: queryNumber(options.query, "minAsks"),
        agent: options.query.get("agent") ?? undefined,
        project: options.query.get("project") ?? undefined,
        limit: queryNumber(options.query, "limit"),
      }, loadContinuationPolicy(policyPath), continuationAuditPath(), Date.now(), policyPath);
    };
    let result: PermissionAdvisorReport;
    if (options.local) {
      result = runLocal();
    } else {
      try {
        result = await requestScoutBrokerJson<PermissionAdvisorReport>(baseUrl, path("/v1/permissions/advise"), { method: "GET", socketPath, signal });
      } catch (error) {
        // Allow local read-only analysis when the running broker does not yet expose /v1/permissions/advise.
        if (!(error instanceof ScoutBrokerHttpError && error.status === 404)) throw error;
        result = runLocal();
      }
    }
    context.output.writeValue(result, renderAdvise);
    return;
  }
  if (options.command === "rules") {
    const result = await requestScoutBrokerJson<RulesView>(baseUrl, "/v1/permissions/rules", { method: "GET", socketPath, signal });
    context.output.writeValue(result, renderRules);
    return;
  }
  if (options.command === "chain" && options.chain) {
    const chain = options.chain;
    if (chain.action === "list") {
      const result = await requestScoutBrokerJson<{ grants: ChainGrantView[] }>(baseUrl, "/v1/permissions/chains", { method: "GET", socketPath, signal });
      context.output.writeValue(result, (value) => value.grants.length ? value.grants.map(renderChainGrant).join("\n") : "No chain grants.");
      return;
    }
    if (chain.action === "grant") {
      const result = await requestScoutBrokerJson<{ grant: ChainGrantView }>(baseUrl, "/v1/permissions/chains", {
        method: "POST", socketPath, signal,
        body: { agent: chain.agent, ...(chain.level ? { level: chain.level } : {}), ...(chain.forMs !== undefined ? { forMs: chain.forMs } : {}),
          ...(chain.outliveSession ? { session: false } : {}) },
      });
      context.output.writeValue(result, (value) => `Granted. You answer for every approval made under it.\n${renderChainGrant(value.grant)}\nRevoke: scout permissions chain revoke ${value.grant.id}`);
      return;
    }
    const result = await requestScoutBrokerJson<{ grant: ChainGrantView; cancelled?: string[]; failed?: string[] }>(baseUrl,
      `/v1/permissions/chains/${encodeURIComponent(chain.id)}/${chain.action}`, { method: "POST", socketPath, signal, body: {} });
    context.output.writeValue(result, (value) => chain.action === "revoke"
      ? `Revoked ${value.grant.id}. The chain's next request comes to you.`
      : `Stopped ${value.grant.id}: revoked, ${value.cancelled?.length ?? 0} flight(s) cancelled${value.failed?.length ? `, ${value.failed.length} could not be cancelled: ${value.failed.join(", ")}` : ""}.`);
    return;
  }
  if (options.command === "mode") {
    const result = await requestScoutBrokerJson<ModeView>(baseUrl, "/v1/permissions/mode", options.mode
      ? { method: "POST", socketPath, signal, body: { mode: options.mode } }
      : { method: "GET", socketPath, signal });
    context.output.writeValue(result, renderMode);
    return;
  }
  if (options.command === "classifier") {
    const cfg = options.classifier ?? {};
    const apiKey = cfg.apiKeyEnv ? (process.env[cfg.apiKeyEnv]?.trim() || "") : undefined;
    if (cfg.apiKeyEnv && !apiKey) {
      throw new ScoutCliError(`environment variable ${cfg.apiKeyEnv} is empty or unset`);
    }
    const hasWrite = cfg.enabled !== undefined || cfg.provider !== undefined || cfg.model !== undefined
      || cfg.endpoint !== undefined || apiKey !== undefined || cfg.clearKey === true;
    if (hasWrite) {
      const updated = await requestScoutBrokerJson<Record<string, unknown>>(baseUrl, "/v1/permissions/classifier", {
        method: "POST",
        socketPath,
        signal,
        body: {
          ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}),
          ...(cfg.provider !== undefined ? { provider: cfg.provider } : {}),
          ...(cfg.model !== undefined ? { model: cfg.model } : {}),
          ...(cfg.endpoint !== undefined ? { endpoint: cfg.endpoint } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(cfg.clearKey ? { clearKey: true } : {}),
        },
      });
      if (!cfg.test) {
        context.output.writeValue(updated, renderClassifierStatus);
        return;
      }
    }
    if (cfg.test) {
      const result = await requestScoutBrokerJson<Record<string, unknown>>(baseUrl, "/v1/permissions/classifier/test", {
        method: "POST",
        socketPath,
        signal,
        body: {
          ...(cfg.provider ? { provider: cfg.provider } : {}),
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
        },
      });
      context.output.writeValue(result, (value) => {
        if (value.ok) {
          const c = value.classification as { bucket?: string; confidence?: number; reason?: string } | undefined;
          return `ok  ${String(value.provider)} (${String(value.model)}) · ${String(value.latencyMs)}ms → ${c?.bucket ?? "?"} (${Math.round((c?.confidence ?? 0) * 100)}%) · ${c?.reason ?? ""}`;
        }
        return `failed  ${String(value.error ?? "classifier test failed")}`;
      });
      return;
    }
    const status = await requestScoutBrokerJson<Record<string, unknown>>(baseUrl, "/v1/permissions/classifier", {
      method: "GET",
      socketPath,
      signal,
    });
    context.output.writeValue(status, renderClassifierStatus);
    return;
  }
  const result = await requestScoutBrokerJson<DryRun>(baseUrl, path("/v1/permissions/rules/dry-run"), { method: "GET", socketPath, signal });
  context.output.writeValue(result, renderDryRun);
}

function renderClassifierStatus(value: Record<string, unknown>): string {
  const enabled = value.enabled === true;
  const provider = String(value.provider ?? "auto");
  const resolved = value.resolvedProvider ? String(value.resolvedProvider) : "none";
  const model = value.model ? String(value.model) : "—";
  const lines = [
    `classifier  ${enabled ? "enabled" : "disabled"}  provider=${provider} (active: ${resolved})  model=${model}`,
    "",
    "providers (BYOK):",
  ];
  const providers = Array.isArray(value.providers) ? value.providers as Array<Record<string, unknown>> : [];
  for (const p of providers) {
    const state = p.configured ? `ready (${String(p.keySource)}${p.keyHint ? ` ${String(p.keyHint)}` : ""})` : "not configured";
    const pricing = p.pricingHint ? ` · ${String(p.pricingHint)}` : "";
    lines.push(`  ${String(p.id).padEnd(11)} ${String(p.label).padEnd(16)} ${state.padEnd(28)} ${String(p.signupUrl)}${pricing}`);
  }
  return lines.join("\n");
}
