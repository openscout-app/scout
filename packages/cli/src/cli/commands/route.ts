import { knowledgeIndexEnabled, KNOWLEDGE_INDEX_OFF } from "@openscout/runtime/knowledge";
import { resolveLiveAttributionRoute, type SessionAttributionHit } from "@openscout/runtime/attribution";
import { RoutingStore, readRoutingBrokerSource, refreshRoutingIndex, resolveRoute, routingStatus, type RouteKind, type RouteResult } from "@openscout/runtime/routing";
import type { ObservedSessionRadarRow } from "@openscout/protocol";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import type { ScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { readObservedSessionRadar } from "../../lib/core/runtime-read.ts";

export const ROUTE_HELP = `scout where — advisory local topic routing (does not dispatch or report live status)

  scout where "<text>" [--machine m] [--kind project|agent|session] [--json] [--explain]
  scout where index [--full] [--json]
  scout where status [--json]
  scout where feedback "<text>" --outcome used|corrected|rejected [--target <id>] [--corrected-to <id>]

Refresh is explicit, using broker prompts, manifests, git and already-indexed chunks.
No transcript indexing, timer, model, embeddings, remote digests or ask integration.
Machine names filter, never score. Tied exact names return candidates. Scores are advisory, not probabilities.
Feedback records an explicit choice; resolving a query does not imply it was used.
Use -- before topic text that is a subcommand or begins with a dash.`;

export function parseRouteCommand(args: string[]) {
  const options: { machine?: string; kind?: RouteKind; explain?: boolean; full?: boolean; outcome?: "used" | "corrected" | "rejected"; target?: string; correctedTo?: string } = {};
  const text: string[] = [];
  let command = "query";
  if (["index", "status", "feedback"].includes(args[0] ?? "")) command = args[0];
  const rest = command === "query" ? args : args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") { text.push(...rest.slice(i + 1)); break; }
    if (arg === "--explain" && command === "query") { options.explain = true; continue; }
    if (arg === "--full" && command === "index") { options.full = true; continue; }
    if (!arg.startsWith("-")) { text.push(arg); continue; }
    const [flag, ...inline] = arg.split("=");
    const valid = command === "query" ? ["--machine", "--kind"] : command === "feedback" ? ["--outcome", "--target", "--corrected-to"] : [];
    if (!valid.includes(flag)) throw new ScoutCliError(`Unexpected where option: ${arg}`);
    const value = (inline.length ? inline.join("=") : rest[++i])?.trim();
    if (!value || value.startsWith("--")) throw new ScoutCliError(`Missing value for ${flag}`);
    if (flag === "--machine") options.machine = value;
    if (flag === "--kind") {
      if (!["project", "agent", "session"].includes(value)) throw new ScoutCliError(`Invalid where kind: ${value}`);
      options.kind = value as RouteKind;
    }
    if (flag === "--outcome") {
      if (!["used", "corrected", "rejected"].includes(value)) throw new ScoutCliError(`Invalid feedback outcome: ${value}`);
      options.outcome = value as typeof options.outcome;
    }
    if (flag === "--target") options.target = value;
    if (flag === "--corrected-to") options.correctedTo = value;
  }
  if (["index", "status"].includes(command) && text.length) throw new ScoutCliError(`Unexpected argument for where ${command}`);
  if (["query", "feedback"].includes(command) && !text.join(" ").trim()) throw new ScoutCliError("Provide where topic text");
  if (command === "feedback" && !options.outcome) throw new ScoutCliError("Feedback requires --outcome");
  return { command, query: text.join(" "), options };
}

export function renderRouteResult(result: RouteResult, explain = false): string {
  const lines = [`${result.outcome}: ${result.reason}`];
  for (const candidate of result.candidates) {
    lines.push(`  (${candidate.score.toFixed(2)}) ${candidate.target.kind} ${candidate.target.projectRoot} · ${candidate.target.nodeId} · ${candidate.target.id}`);
    if (explain) for (const [signal, value] of Object.entries(candidate.signals)) {
      lines.push(`    ${signal}: score=${value.score.toFixed(6)} rank=${value.rank} contribution=${value.contribution.toFixed(6)} terms=${value.terms.join(", ")}`);
    }
  }
  const c = result.coverage;
  lines.push(`Coverage: local only; machines=${c.machines.map((m) => m.id).join(",") || "none"}; selected=${c.selectedMachineIds.join(",") || "none"}; targets=${c.scopedTargets}/${c.targets}; signals=${c.signals.join("+")}; index age=${c.ageMs === null ? "never indexed" : `${Math.round(c.ageMs / 1000)}s`}; peer digests=0`);
  lines.push(...c.warnings.map((warning) => `  ${warning}`));
  return lines.join("\n");
}

function renderLiveAttributionLines(hits: readonly SessionAttributionHit[]): string[] {
  const lines: string[] = [];
  for (const hit of hits) {
    const r = hit.record;
    const who = [r.agentNickname, r.harness, r.model].filter(Boolean).join(" · ");
    const repo = [r.repoName, r.branch].filter(Boolean).join("@") || r.cwd || "(unknown)";
    const extraRepos = r.touchedRepos.filter((name) => name !== r.repoName);
    const repoPart = extraRepos.length > 0 ? `${repo} (+${extraRepos.join(", ")})` : repo;
    const parentPart = r.parentSessionId ? ` · child of ${r.parentSessionId}` : "";
    lines.push(`  [${r.activityState}] ${r.nativeSessionId} (${who}) · ${repoPart}${parentPart}`);
    if (hit.snippet) {
      lines.push(`    match (${hit.matchedTerms.join(", ")}): ${hit.snippet}`);
    }
  }
  return lines;
}

function renderRadarFallbackLines(rows: readonly ObservedSessionRadarRow[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const who = [row.agentNickname, row.identity.harness, row.model].filter(Boolean).join(" · ");
    const repo = [row.repoName, row.branch].filter(Boolean).join("@") || row.cwd || "(unknown)";
    const parentPart = row.parentSessionId ? ` · child of ${row.parentSessionId}` : "";
    lines.push(`  [${row.activity.state}] ${row.identity.nativeSessionId} (${who}) · ${repo}${parentPart}`);
    const summary = row.headline ?? row.goal ?? row.title;
    if (summary) lines.push(`    ${summary}`);
  }
  return lines;
}

export async function runRouteCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args[0] !== "--" && args.some((arg) => arg === "--help" || arg === "-h")) { context.output.writeText(ROUTE_HELP); return; }
  const { command, query, options } = parseRouteCommand(args);
  if (command === "query" && !knowledgeIndexEnabled()) {
    const live = resolveLiveAttributionRoute(query, options);
    if (live && live.hits.length > 0) {
      context.output.writeValue(
        { ...live.result, liveHits: live.hits },
        (r) => [
          `${r.outcome}: ${r.reason}`,
          ...renderLiveAttributionLines(r.liveHits),
          "Coverage: always-on local session attribution (deep project/transcript index is off).",
        ].join("\n"),
      );
      return;
    }
    try {
      const radar = await readObservedSessionRadar(context, {
        ...(options.machine ? { on: options.machine } : {}),
        query,
        all: true,
        limit: 5,
      });
      if (radar.sessions.length > 0) {
        context.output.writeValue(
          { outcome: radar.sessions.length === 1 ? "resolved" : "candidates", query, topic: query, sessions: radar.sessions },
          (r) => [
            `${r.outcome}: Live observed session matches; inspect with scout peek <id>`,
            ...renderRadarFallbackLines(r.sessions),
            "Coverage: live observed session radar (deep project/transcript index is off).",
          ].join("\n"),
        );
        return;
      }
    } catch {
      // Broker unreachable or busy; fall through to the index-off notice.
    }
    context.output.writeValue({ enabled: false, message: KNOWLEDGE_INDEX_OFF }, r => r.message);
    return;
  }
  if (!knowledgeIndexEnabled()) { context.output.writeValue({ enabled: false, message: KNOWLEDGE_INDEX_OFF }, r => r.message); return; }
  const store = new RoutingStore();
  try {
    if (command === "index") {
      const source = await readRoutingBrokerSource(store, resolveScoutBrokerUrl(), options.full);
      context.output.writeValue(refreshRoutingIndex(store, source), (r) => `Routing index: ${r.targets} targets, ${r.sourcesChanged} sources changed (${r.durationMs}ms)\n${r.warnings.join("\n")}`);
    } else if (command === "status") {
      context.output.writeValue(routingStatus(store), (r) => JSON.stringify(r, null, 2));
    } else if (command === "feedback") {
      store.feedback({ query, outcome: required(options.outcome, "options.outcome"), chosenTarget: options.target, correctedTo: options.correctedTo });
      context.output.writeValue({ recorded: true }, () => "Where feedback recorded.");
    } else {
      const resolved = resolveRoute(store, query, options);
      const live = resolveLiveAttributionRoute(query, options);
      if (resolved.outcome === "none" && live && live.hits.length > 0) {
        context.output.writeValue(
          { ...live.result, liveHits: live.hits },
          (r) => [`${r.outcome}: ${r.reason}`, ...renderLiveAttributionLines(r.liveHits)].join("\n"),
        );
      } else {
        context.output.writeValue(resolved, (r) => renderRouteResult(r, options.explain));
      }
    }
  } finally { store.close(); }
}
