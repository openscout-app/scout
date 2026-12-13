import { isAbsolute, resolve } from "node:path";
import {
  requestScoutBrokerJson,
  resolveLocalBrokerSocketPathForBaseUrl,
} from "@openscout/runtime/broker-api";
import type { BrokerBriefPayload } from "@openscout/runtime/client";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";
import { isOperatorTerminal } from "../operator-terminal-attribution.ts";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";

export interface ScoutBriefCommandOptions {
  as?: string;
  budgetMs?: number;
  limit?: number;
  project?: string;
  activeOnly?: boolean;
}

export function renderBriefCommandHelp(): string {
  return [
    "Usage: scout brief [--json] [--as <agent>] [--budget-ms <50..5000>] [--limit <1..50>] [--project <name|path>] [--active]",
    "",
    "Cooperative-budgeted, machine-local read snapshot: node, local agents, observed sessions,",
    "caller-owned flights, pure cached provider headroom, and explicit coverage.",
    "",
    "  --as <agent>      Scope caller-owned flights to this agent id",
    "  --budget-ms <ms>  Cooperative wall-clock budget in milliseconds (50..5000, default 1500)",
    "  --limit <n>       Cap agents, sessions, and flights per section (1..50)",
    "  --project <ref>   Filter sessions by project name or path",
    "  --active          Only include active observed sessions (--active-only also accepted)",
    "  --json            Emit machine-readable JSON",
  ].join("\n");
}

function parseIntegerFlag(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/u.test(raw.trim())) {
    throw new ScoutCliError(`${flag} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ScoutCliError(`${flag} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function parseBriefCommandOptions(args: string[]): ScoutBriefCommandOptions {
  const options: ScoutBriefCommandOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--as" || token.startsWith("--as=")) {
      if (options.as !== undefined) throw new ScoutCliError("--as may appear only once");
      const rawValue = token === "--as" ? args[++i] : token.slice("--as=".length);
      const value = rawValue?.trim() ?? "";
      if (!value || value.startsWith("-")) throw new ScoutCliError("missing value for --as");
      options.as = value;
      continue;
    }
    if (token === "--active" || token === "--active-only") {
      if (options.activeOnly) throw new ScoutCliError("--active/--active-only may appear only once");
      options.activeOnly = true;
      continue;
    }
    if (token === "--budget-ms" || token.startsWith("--budget-ms=")) {
      if (options.budgetMs !== undefined) throw new ScoutCliError("--budget-ms may appear only once");
      const rawValue = token === "--budget-ms" ? args[++i] : token.slice("--budget-ms=".length);
      const value = rawValue?.trim() ?? "";
      if (!value || value.startsWith("-")) throw new ScoutCliError("missing value for --budget-ms");
      options.budgetMs = parseIntegerFlag(value, "--budget-ms", 50, 5_000);
      continue;
    }
    if (token === "--limit" || token.startsWith("--limit=")) {
      if (options.limit !== undefined) throw new ScoutCliError("--limit may appear only once");
      const rawValue = token === "--limit" ? args[++i] : token.slice("--limit=".length);
      const value = rawValue?.trim() ?? "";
      if (!value || value.startsWith("-")) throw new ScoutCliError("missing value for --limit");
      options.limit = parseIntegerFlag(value, "--limit", 1, 50);
      continue;
    }
    if (token === "--project" || token.startsWith("--project=")) {
      if (options.project !== undefined) throw new ScoutCliError("--project may appear only once");
      const rawValue = token === "--project" ? args[++i] : token.slice("--project=".length);
      const value = rawValue?.trim() ?? "";
      if (!value || value.startsWith("-")) throw new ScoutCliError("missing value for --project");
      options.project = value;
      continue;
    }
    throw new ScoutCliError(`unknown argument for brief: ${token}`);
  }
  return options;
}

function resolveExplicitBriefAgentId(env: NodeJS.ProcessEnv): string | null {
  return env.OPENSCOUT_AGENT?.trim() || null;
}

function resolveBriefProjectFilter(rawProject: string, currentDirectory: string): string {
  const trimmed = rawProject.trim();
  if (trimmed === "." || trimmed.startsWith("./") || trimmed.startsWith("../") || isAbsolute(trimmed)) {
    return resolve(currentDirectory, trimmed);
  }
  return trimmed;
}

export function renderScoutBriefText(brief: BrokerBriefPayload & {
  whoami?: {
    defaultSenderId: string;
    currentDirectory: string;
    explicitAgentId: string | null;
    explicitSessionId: string | null;
  };
}): string {
  const lines: string[] = [];
  const nodeLabel = brief.node.name || brief.node.hostName || brief.node.id;
  const cov = brief.coverage;
  const nonOkReasons: string[] = [];
  if (cov.timedOut.length > 0) nonOkReasons.push(`timed out: ${cov.timedOut.join(", ")}`);
  const unscopedSections = Object.entries(cov.sections)
    .filter(([, status]) => status === "unscoped")
    .map(([name]) => name);
  if (unscopedSections.length > 0) nonOkReasons.push(`unscoped: ${unscopedSections.join(", ")}`);
  const unavailableSections = Object.entries(cov.sections)
    .filter(([, status]) => status === "unavailable")
    .map(([name]) => name);
  if (unavailableSections.length > 0) nonOkReasons.push(`unavailable: ${unavailableSections.join(", ")}`);
  const covTag = cov.status === "complete"
    ? `complete in ${cov.elapsedMs}ms`
    : `partial in ${cov.elapsedMs}ms${nonOkReasons.length > 0 ? ` (${nonOkReasons.join("; ")})` : ""}`;
  lines.push(`Scout Brief · ${nodeLabel} · ${covTag}`);
  if (brief.whoami) {
    lines.push(`Me: ${brief.whoami.defaultSenderId}${brief.whoami.explicitSessionId ? ` · session ${brief.whoami.explicitSessionId}` : ""}`);
  }

  lines.push(`Agents (${brief.agents.candidates.length}/${brief.agents.totalMatched}${brief.agents.truncated ? "+" : ""}):`);
  if (brief.agents.candidates.length === 0) {
    lines.push("  none");
  } else {
    const selectorCounts = new Map<string, number>();
    for (const agent of brief.agents.candidates) {
      const sel = agent.selector || agent.agentId;
      selectorCounts.set(sel, (selectorCounts.get(sel) ?? 0) + 1);
    }
    for (const agent of brief.agents.candidates) {
      const selector = agent.selector || agent.agentId;
      const disambiguator = (selectorCounts.get(selector) ?? 0) > 1 && agent.agentId !== selector
        ? ` [${agent.agentId}]`
        : "";
      const meta = [agent.state, agent.harness, agent.model, agent.workspace].filter(Boolean).join(" · ");
      lines.push(`  ${selector}${disambiguator} (${meta})`);
    }
  }

  lines.push(`Sessions (${brief.sessions.sessions.length}/${brief.sessions.totalMatched}${brief.sessions.truncated ? "+" : ""}):`);
  if (brief.sessions.sessions.length === 0) {
    lines.push("  none");
  } else {
    for (const session of brief.sessions.sessions) {
      const repo = session.repoName || "no-repo";
      const branch = session.branch ? `@${session.branch}` : "";
      const blocker = session.hasBlocker ? " · BLOCKER" : "";
      lines.push(`  ${session.harness}:${session.nativeSessionId} · ${session.state} · ${repo}${branch}${blocker}`);
    }
  }

  if (brief.flights.ownerScope !== "unavailable") {
    lines.push(`Flights [${brief.flights.ownerScope}:${brief.flights.ownerId}] (${brief.flights.flights.length}/${brief.flights.totalMatched}${brief.flights.truncated ? "+" : ""}):`);
    if (brief.flights.flights.length === 0) {
      lines.push("  none");
    } else {
      for (const flight of brief.flights.flights) {
        const labels = Array.isArray(flight.labels) && flight.labels.length > 0 ? ` [${flight.labels.join(", ")}]` : "";
        const wait = flight.waitingOnKind ? ` (waiting: ${flight.waitingOnKind})` : "";
        lines.push(`  ${flight.id} · ${flight.state} -> ${flight.targetAgentId}${labels}${wait}`);
      }
    }
  } else {
    lines.push("Flights: unscoped (no session/agent identity bound; pass --as <agent> or set OPENSCOUT_SESSION_ID / OPENSCOUT_AGENT)");
  }

  if (brief.quotas.availability === "available" && brief.quotas.windows.length > 0) {
    const summary = brief.quotas.windows
      .slice(0, 4)
      .map((w) => {
        const rem = typeof w.percentRemaining === "number"
          ? `${Math.round(w.percentRemaining)}% rem`
          : typeof w.usedPercent === "number"
            ? `${Math.round(w.usedPercent)}% used`
            : "observed";
        return `${w.provider ?? w.id}:${rem}`;
      })
      .join(", ");
    lines.push(`Quotas: ${summary}`);
  }

  return lines.join("\n");
}

export async function runBriefCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: {
    resolveBrokerUrl?: () => string;
    fetchBrief?: (brokerUrl: string, path: string, signal: AbortSignal) => Promise<BrokerBriefPayload>;
  } = {},
): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(renderBriefCommandHelp());
    return;
  }

  const options = parseBriefCommandOptions(args);
  const currentDirectory = defaultScoutContextDirectory(context);
  const brokerUrl = (deps.resolveBrokerUrl ?? resolveScoutBrokerUrl)();
  const explicitSessionId = resolveExplicitSessionId(context.env);
  const defaultSenderId = await resolveScoutSenderId(options.as ?? null, currentDirectory, context.env);
  const herdrPaneContext = Boolean(
    context.env.HERDR_PANE_ID?.trim()
    || ["1", "true", "yes", "on"].includes(context.env.HERDR_ENV?.trim().toLowerCase() ?? ""),
  );
  const interactiveHumanTerminal =
    !explicitSessionId
    && !options.as
    && !herdrPaneContext
    && isOperatorTerminal({
      env: context.env,
      stdinIsTty: Boolean(process.stdin.isTTY),
      stdoutIsTty: Boolean(process.stdout.isTTY),
    });
  const explicitAgentId =
    options.as
    ?? resolveExplicitBriefAgentId(context.env)
    ?? (interactiveHumanTerminal ? defaultSenderId : null);

  const params = new URLSearchParams();
  const budgetMs = options.budgetMs ?? 1_500;
  params.set("budgetMs", String(budgetMs));
  if (options.limit !== undefined) {
    params.set("agentLimit", String(options.limit));
    params.set("sessionLimit", String(options.limit));
    params.set("flightLimit", String(options.limit));
  }
  if (options.project) {
    params.set("project", resolveBriefProjectFilter(options.project, currentDirectory));
  }
  if (options.activeOnly) {
    params.set("activeOnly", "1");
  }
  if (explicitSessionId) {
    params.set("requesterSessionId", explicitSessionId);
  }
  if (explicitAgentId) {
    params.set("requesterId", explicitAgentId);
  }

  const path = `/v1/brief?${params.toString()}`;
  const signal = AbortSignal.timeout(budgetMs + 2_000);
  const rawPayload = deps.fetchBrief
    ? await deps.fetchBrief(brokerUrl, path, signal)
    : await requestScoutBrokerJson<BrokerBriefPayload>(brokerUrl, path, {
        signal,
        socketPath: resolveLocalBrokerSocketPathForBaseUrl(brokerUrl, context.env),
      });

  const payload: BrokerBriefPayload =
    rawPayload.flights?.ownerScope === "unavailable"
    && rawPayload.coverage?.sections?.flights === "ok"
      ? {
          ...rawPayload,
          coverage: {
            ...rawPayload.coverage,
            status: "partial",
            sections: {
              ...rawPayload.coverage.sections,
              flights: "unscoped",
            },
          },
        }
      : rawPayload;

  const enriched = {
    ...payload,
    whoami: {
      defaultSenderId,
      currentDirectory,
      explicitAgentId,
      explicitSessionId,
    },
  };
  context.output.writeValue(enriched, renderScoutBriefText);
}
