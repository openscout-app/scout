import { setTimeout as delay } from "node:timers/promises";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  OBSERVED_SESSION_BRIEF_LIMITS,
  parseScoutComposerRouteTarget,
  type ObservedSessionActionSummary,
  type ObservedSessionBrief,
  type ObservedSessionWatchCondition,
} from "@openscout/protocol";

import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { INTERPRET_HELP, INTERPRET_USAGE, writeFacts, type Interpreter, type InterpretTarget } from "../interpret.ts";
import { parsePeekCommandOptions } from "../options.ts";
import { normalizeObservedSessionBriefOptions, readObservedSessionBrief, type ReadObservedSessionBriefOptions } from "../../lib/core/runtime-read.ts";
import { formatCompactAgeSeconds } from "./radar.ts";

export const PEEK_WATCH_INTERVAL_MS = 2_000;

export const PEEK_HELP = `scout peek — read or watch a non-intrusive live brief for one session

Usage:
  scout peek <ref> [--on <machine>] [--harness <name>] [--node <id>] [--json] ${INTERPRET_USAGE}
  scout peek <ref> [--on <machine>] [--harness <name>] [--node <id>] --watch [--until idle|changed|blocked] [--timeout <sec>] [--json]

Options:
  --on <machine>                Read a session on another mesh machine (aliases: --host, --machine)
  --harness <name>              Narrow session lookup by harness (claude, codex, pi)
  --node <id>                   Narrow session lookup by node id
  --watch                       Watch live session events (with 2s fallback) until the condition holds
  --until <idle|changed|blocked> Condition for --watch (default: idle)
  --timeout <sec>               Watch timeout in seconds (default: 120)
  --json                        Emit exact ObservedSessionBrief JSON

${INTERPRET_HELP}

Canonical refs (<node>/<harness>/<session-id>) route to that machine automatically.
Watch never interrupts or sends a message to the session.

Examples:
  scout peek tlm
  scout peek sess-123 --on archie
  scout peek sess-123 --harness codex
  scout peek tlm --watch --until idle --timeout 180
  scout peek sess-123 --json
  scout peek sess-123 --interpret tlm --question "is this ready to merge?"`;

function oneLine(value: string | null | undefined, maxChars: number): string {
  const collapsed = (value ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatBriefIdentity(brief: ObservedSessionBrief): string {
  return `${brief.identity.nodeId}/${brief.identity.harness}/${brief.identity.nativeSessionId}`;
}

function formatWorkspaceSummary(brief: ObservedSessionBrief): string {
  const { workspace } = brief;
  if (!workspace.available) {
    return `${brief.cwd ?? "(unknown)"} · git unavailable`;
  }
  const repoBranch = `${workspace.repoName ?? "(repo)"}@${workspace.branch ?? "detached"}`;
  const commit = workspace.headCommit ? ` (${workspace.headCommit})` : "";
  const syncParts: string[] = [];
  if (typeof workspace.ahead === "number" && workspace.ahead > 0) syncParts.push(`+${workspace.ahead}`);
  if (typeof workspace.behind === "number" && workspace.behind > 0) syncParts.push(`-${workspace.behind}`);
  const sync = syncParts.length > 0 ? ` [${syncParts.join("/")}]` : "";
  return `${repoBranch}${commit}${sync} · ${workspace.changedCount} dirty`;
}

function formatActionLine(action: ObservedSessionActionSummary): string {
  const statusLabel = action.status === "completed" ? "ok" : action.status;
  const target = action.target ? ` ${oneLine(action.target, 84)}` : "";
  return `  [${statusLabel}] ${action.tool}${target}`;
}

/**
 * Render the brief as plain text. `transcriptHint` adds the command that shows
 * the full recent transcript; pass it only when the session is on this machine,
 * because `scout tail` reads the local firehose.
 */
export function renderObservedSessionBrief(
  brief: ObservedSessionBrief,
  options: { transcriptHint?: boolean } = {},
): string {
  const agentLinks = brief.links
    .filter((link) => link.kind === "agent")
    .map((link) => link.id)
    .join(", ");
  const titleSuffix = brief.title ? ` — ${oneLine(brief.title, 64)}` : "";
  const age = formatCompactAgeSeconds(brief.activity.ageSeconds);
  const stateParts = [
    brief.activity.state,
    ...(age ? [age] : []),
    ...(brief.activity.activeTool ? [`tool ${brief.activity.activeTool}`] : []),
    ...(brief.coverage.headTailTruncated ? ["head+tail window"] : []),
  ];

  const lines: string[] = [
    `session:  ${formatBriefIdentity(brief)}${agentLinks ? ` (${agentLinks})` : ""}${titleSuffix}`,
    ...(brief.model ? [`model:    ${oneLine(brief.model, OBSERVED_SESSION_BRIEF_LIMITS.modelChars)}`] : []),
    `state:    ${stateParts.join(" · ")}`,
    `repo:     ${formatWorkspaceSummary(brief)}`,
  ];

  if (brief.workspace.dirtyFiles.length > 0) {
    const shownDirty = brief.workspace.dirtyFiles.slice(0, 4);
    const remainingDirty = Math.max(0, brief.workspace.changedCount - shownDirty.length);
    lines.push(
      `dirty:    ${shownDirty.join(", ")}${remainingDirty > 0 ? ` (+${remainingDirty} more)` : ""}`,
    );
  } else if (brief.touchedFiles.length > 0) {
    const shownTouched = brief.touchedFiles.slice(0, 4);
    const remainingTouched = Math.max(0, brief.touchedFiles.length - shownTouched.length);
    lines.push(
      `touched:  ${shownTouched.map((file) => `${file.path}${file.state === "modified" ? "*" : ""}`).join(", ")}${remainingTouched > 0 ? ` (+${remainingTouched} more)` : ""}`,
    );
  }

  lines.push(`goal:     ${brief.goal ? oneLine(brief.goal, 120) : "(none)"}`);
  lines.push(`intent:   ${brief.latestIntent ? oneLine(brief.latestIntent, OBSERVED_SESSION_BRIEF_LIMITS.intentChars) : "(none)"}`);

  const shownActions = brief.recentActions.slice(-5);
  if (shownActions.length === 0) {
    lines.push("actions:  none");
  } else {
    lines.push(`actions:  last ${shownActions.length} of ${brief.recentActions.length}`);
    for (const action of shownActions) {
      lines.push(formatActionLine(action));
    }
  }

  if (brief.blockers.length === 0) {
    lines.push("blockers: none");
  } else {
    const shownBlockers = brief.blockers.slice(0, 4);
    lines.push(`blockers: ${brief.blockers.length}`);
    for (const blocker of shownBlockers) {
      lines.push(`  ! ${oneLine(blocker, 120)}`);
    }
  }

  if (options.transcriptHint && /^[A-Za-z0-9._:-]+$/u.test(brief.identity.nativeSessionId)) {
    lines.push(`more:     scout tail --session ${brief.identity.nativeSessionId} --transcripts --once`);
  }

  return lines.join("\n");
}

export function matchesObservedSessionWatchCondition(
  condition: ObservedSessionWatchCondition,
  current: ObservedSessionBrief,
  baseline: ObservedSessionBrief,
  isInitialRead: boolean,
): boolean {
  switch (condition) {
    case "idle":
      return current.activity.state !== "working";
    case "blocked":
      return current.blockers.length > 0 || current.activity.state === "waiting_for_approval";
    case "changed":
      if (isInitialRead) return false;
      return (
        current.latestIntent !== baseline.latestIntent
        || current.workspace.changedCount !== baseline.workspace.changedCount
        || JSON.stringify(current.recentActions) !== JSON.stringify(baseline.recentActions)
        || JSON.stringify(current.blockers) !== JSON.stringify(baseline.blockers)
      );
  }
}

export type PeekCommandDependencies = {
  readBrief?: (
    context: Pick<ScoutCommandContext, "env">,
    opts: ReadObservedSessionBriefOptions,
  ) => Promise<ObservedSessionBrief>;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Optional event-driven waiter used by `--watch` on local sessions.
   * Resolves early when live activity arrives on the session's tail stream,
   * or after `maxWaitMs` as a fallback tick.
   */
  waitForActivity?: (input: {
    context: Pick<ScoutCommandContext, "env">;
    sessionId: string;
    maxWaitMs: number;
  }) => Promise<void>;
  now?: () => number;
  intervalMs?: number;
  interpret?: Interpreter;
};

/**
 * Subscribe to the runtime's scoped `/v1/tail/stream` SSE endpoint for one
 * session and wake immediately when any `tail.event` arrives, falling back to
 * `maxWaitMs` if the stream is quiet or unavailable.
 */
export async function waitForTailStreamActivity(input: {
  context: Pick<ScoutCommandContext, "env">;
  sessionId: string;
  maxWaitMs: number;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const maxWaitMs = Math.max(1, input.maxWaitMs);
  const baseUrl = input.context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const streamUrl = new URL("/v1/tail/stream", baseUrl);
  streamUrl.searchParams.set("sessionId", input.sessionId);
  streamUrl.searchParams.set("limit", "1");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxWaitMs);
  timer.unref?.();

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const fetchFn = input.fetchImpl ?? fetch;
    const response = await fetchFn(streamUrl, {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      await delay(maxWaitMs, undefined, { signal: controller.signal }).catch(() => {});
      return;
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!controller.signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.includes("event: tail.event")) {
        // Brief coalesce so the transcript write settles before reading the brief.
        await delay(Math.min(50, maxWaitMs)).catch(() => {});
        return;
      }
      if (buffer.length > 16_384) {
        buffer = buffer.slice(-2_048);
      }
    }
  } catch {
    // Aborted on timeout or runtime unreachable; fall through to next brief read.
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}

/** Peek never messages the session it reads, so that session cannot interpret itself. */
function refusePeekedSession(brief: ObservedSessionBrief, ref: string, target: InterpretTarget): string | null {
  // A role is asked in a fresh session, so its live session is left alone.
  if (target.kind === "role") return null;
  const plain = (value: string) => value.replace(/^(?:@|session:)+/i, "").toLowerCase();
  // Every id the ask path would read out of this spelling ("sid:x", "session:codex:x", "id:agent").
  const route = parseScoutComposerRouteTarget(target.name);
  const named = [target.name];
  if (route?.kind === "session_id") named.push(route.sessionId);
  if (route?.kind === "agent_id") named.push(route.agentId);
  if (route?.kind === "binding_ref") named.push(route.ref);
  if (route?.kind === "agent_label") named.push(route.label);
  const links = brief.links.map((link) => plain(link.id));
  const own = new Set([...[ref, brief.identity.nativeSessionId, formatBriefIdentity(brief)].map(plain), ...links]);
  // "@builder" reaches "builder.main.host": an agent's id opens with its short label.
  const short = new Set(links.map((id) => id.split(".")[0]!));
  return named.map(plain).some((name) => own.has(name) || (route?.kind === "agent_label" && short.has(name)))
    ? "that is the session being peeked at, and peek never messages it. Nothing was sent."
    : null;
}

export async function runPeekCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: PeekCommandDependencies = {},
): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(PEEK_HELP);
    return;
  }

  const options = parsePeekCommandOptions(args, defaultScoutContextDirectory(context));
  const readBrief = deps.readBrief ?? readObservedSessionBrief;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const waitForActivity = deps.waitForActivity ?? (
    !options.on && !deps.sleep
      ? waitForTailStreamActivity
      : undefined
  );
  const intervalMs = deps.intervalMs ?? PEEK_WATCH_INTERVAL_MS;

  const writeBrief = (brief: ObservedSessionBrief) => writeFacts(context, {
    facts: brief,
    render: (facts: ObservedSessionBrief) => renderObservedSessionBrief(facts, {
      transcriptHint: !options.on && !normalizeObservedSessionBriefOptions(options).nodeId,
    }),
    json: options.json,
    options,
    subject: "Scout session brief",
    defaultQuestion: "what is this session really doing, is it on track for its goal, and does it need anything?",
    refuse: (target) => refusePeekedSession(brief, options.ref, target),
    interpreter: deps.interpret,
  });

  const baseline = await readBrief(context, {
    on: options.on,
    ref: options.ref,
    harness: options.harness,
    nodeId: options.nodeId,
  });

  if (!options.watch) {
    await writeBrief(baseline);
    return;
  }

  const condition = options.until ?? "idle";
  const deadline = now() + options.timeoutSeconds * 1_000;
  let current = baseline;
  let isInitialRead = true;

  while (true) {
    if (matchesObservedSessionWatchCondition(condition, current, baseline, isInitialRead)) {
      await writeBrief(current);
      return;
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw new ScoutCliError(
        `peek watch timed out after ${options.timeoutSeconds}s waiting for ${condition} on ${formatBriefIdentity(current)}`,
      );
    }
    const waitBudgetMs = Math.min(intervalMs, remainingMs);
    if (waitForActivity) {
      await waitForActivity({
        context,
        sessionId: baseline.identity.nativeSessionId,
        maxWaitMs: waitBudgetMs,
      });
    } else {
      await sleep(waitBudgetMs);
    }
    isInitialRead = false;
    current = await readBrief(context, {
      on: options.on,
      nodeId: baseline.identity.nodeId,
      harness: baseline.identity.harness,
      nativeSessionId: baseline.identity.nativeSessionId,
    });
  }
}
