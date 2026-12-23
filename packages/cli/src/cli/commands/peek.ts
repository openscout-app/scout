import { setTimeout as delay } from "node:timers/promises";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  parseScoutComposerRouteTarget,
  type ObservedSessionBrief,
  type ObservedSessionWatchCondition,
} from "@openscout/protocol";

import { defaultScoutContextDirectory, type ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { INTERPRET_HELP, INTERPRET_USAGE, writeFacts, type Interpreter, type InterpretTarget } from "../interpret.ts";
import { parsePeekCommandOptions } from "../options.ts";
import { normalizeObservedSessionBriefOptions, readObservedSessionBrief, type ReadObservedSessionBriefOptions } from "../../lib/core/runtime-read.ts";
import { formatBriefIdentity, renderObservedSessionBrief } from "../../lib/ui/terminal/peek.ts";
export { renderObservedSessionBrief };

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
