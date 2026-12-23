import type { DurableAction, DurableTrackerMetadata, ScoutTrackerProbe, ScoutTrackerWakeOn } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";

const USAGE = [
  "Usage:",
  "  scout track gh-run <owner/repo> <runId> [options]",
  "  scout track gh-run <owner/repo> --workflow <file-or-name> [--branch <ref>] [--tag <tag>] [options]",
  "  scout track gh-pr <owner/repo> <prNumber> [options]",
  "  scout track npm <package@version> [options]",
  "  scout track http <url> [--expect-status <code>] [--expect-contains <text>] [--fail-status <code>] [options]",
  "  scout track list [--live] [--json]",
  "  scout track show <id> [--json]",
  "  scout track cancel <id> [--json]",
].join("\n");

export const TRACK_HELP = `${USAGE}

Register a deterministic background tracker in the Scout runtime so long-running
external work (CI runs, PR checks, npm publishes, HTTP endpoints) is watched
without burning an agent. When the target succeeds, fails, cancels, or times out,
the runtime posts a durable update, optionally notifies Scout Desk, and wakes a
target agent with a pointer to the result.

Options:
  --title <text>                    -> human label for Feed posts and Desk callouts
  --interval <duration>             -> check cadence (e.g. 15s, 1m; min 5s, default 15s)
  --timeout <duration>              -> stop waiting after (e.g. 30m, 2h; default 30m)
  --grace <duration>                -> first-run grace window before not-found fails (default 15s)
  --wake <agent>                    -> Scout agent ID to call back with a pointer when settled
  --wake-on <fail|done|always|defer>      -> when to wake --wake (default: fail)
  --wake-on defer                   -> send failures immediately and include quiet successes on the next
                                       tracker wake for the same agent, owner and project (up to 10)
  --no-post                         -> do not publish a Feed post on completion
  --no-desk                         -> do not publish a Scout Desk callout on completion
  --json                            -> print raw JSON response

Examples:
  scout track gh-run openscout-app/scout 47689687114 --wake builder --wake-on fail
  scout track gh-pr openscout-app/scout 469 --wake builder --wake-on always
  scout track npm @openscout/scout@0.7.4 --timeout 20m
  scout track http https://openscout.app/ --expect-status 200
  scout track list --live`;

export function parseDurationMs(raw: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(raw.trim());
  if (!match) throw new ScoutCliError(`Invalid duration "${raw}". Expected e.g. 15s, 5m, 1h.`);
  const n = Number(match[1]);
  const unit = match[2];
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return n * mult;
}

export function parseNpmSpec(raw: string): { package: string; version: string } {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) {
    throw new ScoutCliError(`Expected <package@version> (e.g. @openscout/scout@0.7.4), got "${raw}".`);
  }
  return { package: trimmed.slice(0, at), version: trimmed.slice(at + 1) };
}

function normalizeWakeOn(raw: string): ScoutTrackerWakeOn {
  const v = raw.trim().toLowerCase();
  if (v === "fail" || v === "failure" || v === "on_failure") return "on_failure";
  if (v === "done" || v === "success" || v === "on_success") return "on_success";
  if (v === "defer") return "defer_success";
  if (v === "always") return "always";
  throw new ScoutCliError(`Invalid --wake-on value "${raw}". Expected fail, done, always, or defer.`);
}

export type ParsedTrackCommand =
  | { action: "list"; liveOnly: boolean }
  | { action: "show"; id: string }
  | { action: "cancel"; id: string }
  | {
      action: "create";
      title?: string;
      probe: ScoutTrackerProbe;
      callback: { post: boolean; notifyDesk: boolean; wakeAgent?: string; wakeOn?: ScoutTrackerWakeOn };
      intervalMs?: number;
      timeoutMs?: number;
      graceMs?: number;
    };

export function parseTrackArgs(rawArgs: string[]): ParsedTrackCommand {
  const args = rawArgs.flatMap((arg) =>
    /^--[a-z-]+=/i.test(arg) ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg],
  );
  const sub = args[0];
  if (!sub || sub === "list" || sub === "ls") {
    let liveOnly = false;
    for (let i = sub ? 1 : 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--live") liveOnly = true;
      else if (a === "--json") continue;
      else throw new ScoutCliError(USAGE);
    }
    return { action: "list", liveOnly };
  }
  if (sub === "show" || sub === "get") {
    const id = args[1];
    if (!id || id.startsWith("--")) throw new ScoutCliError(USAGE);
    return { action: "show", id };
  }
  if (sub === "cancel" || sub === "stop") {
    const id = args[1];
    if (!id || id.startsWith("--")) throw new ScoutCliError(USAGE);
    return { action: "cancel", id };
  }

  const positional: string[] = [];
  let title: string | undefined;
  let intervalMs: number | undefined;
  let timeoutMs: number | undefined;
  let graceMs: number | undefined;
  let wakeAgent: string | undefined;
  let wakeOn: ScoutTrackerWakeOn | undefined;
  let post = true;
  let notifyDesk = true;
  let workflow: string | undefined;
  let branch: string | undefined;
  let tag: string | undefined;
  let expectStatus: number | undefined;
  let expectBodyContains: string | undefined;
  let failStatus: number | undefined;

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    const next = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new ScoutCliError(USAGE);
      return v;
    };
    if (a === "--title") title = next();
    else if (a === "--interval") intervalMs = parseDurationMs(next());
    else if (a === "--timeout") timeoutMs = parseDurationMs(next());
    else if (a === "--grace") graceMs = parseDurationMs(next());
    else if (a === "--wake") wakeAgent = next();
    else if (a === "--wake-on") wakeOn = normalizeWakeOn(next());
    else if (a === "--no-post") post = false;
    else if (a === "--no-desk") notifyDesk = false;
    else if (a === "--workflow") workflow = next();
    else if (a === "--branch") branch = next();
    else if (a === "--tag") tag = next();
    else if (a === "--expect-status") expectStatus = Number(next());
    else if (a === "--expect-contains") expectBodyContains = next();
    else if (a === "--fail-status") failStatus = Number(next());
    else if (a === "--json") continue;
    else if (a.startsWith("--")) throw new ScoutCliError(`Unknown flag: ${a}\n\n${USAGE}`);
    else positional.push(a);
  }

  let probe: ScoutTrackerProbe;
  if (sub === "gh-run") {
    const repo = positional[0];
    if (!repo) throw new ScoutCliError(USAGE);
    const runIdRaw = positional[1];
    const runId = runIdRaw !== undefined ? Number(runIdRaw) : undefined;
    if (runIdRaw !== undefined && (!Number.isSafeInteger(runId) || runId! <= 0)) {
      throw new ScoutCliError(`Invalid GitHub run ID "${runIdRaw}".`);
    }
    if (runId === undefined && !workflow) {
      throw new ScoutCliError("`scout track gh-run` requires either <runId> or --workflow <name>.");
    }
    probe = {
      kind: "gh-run",
      repo,
      ...(runId !== undefined ? { runId } : {}),
      ...(workflow ? { workflow } : {}),
      ...(branch ? { branch } : {}),
      ...(tag ? { tag } : {}),
    };
  } else if (sub === "gh-pr") {
    const repo = positional[0];
    const pr = Number(positional[1]);
    if (!repo || !Number.isSafeInteger(pr) || pr <= 0) throw new ScoutCliError(USAGE);
    probe = { kind: "gh-pr", repo, pr };
  } else if (sub === "npm") {
    const spec = positional[0];
    if (!spec) throw new ScoutCliError(USAGE);
    const { package: pkg, version } = parseNpmSpec(spec);
    probe = { kind: "npm", package: pkg, version };
  } else if (sub === "http") {
    const url = positional[0];
    if (!url) throw new ScoutCliError(USAGE);
    probe = {
      kind: "http",
      url,
      ...(expectStatus !== undefined ? { expectStatus } : {}),
      ...(expectBodyContains ? { expectBodyContains } : {}),
      ...(failStatus !== undefined ? { failStatus } : {}),
    };
  } else {
    throw new ScoutCliError(`Unknown tracker target "${sub}".\n\n${USAGE}`);
  }

  if (wakeOn === "defer_success" && !wakeAgent?.trim()) throw new ScoutCliError("--wake-on defer requires --wake <agent>");
  return {
    action: "create",
    title,
    probe,
    callback: {
      post,
      notifyDesk,
      ...(wakeAgent ? { wakeAgent, wakeOn: wakeOn ?? "on_failure" } : {}),
    },
    intervalMs,
    timeoutMs,
    graceMs,
  };
}

function formatTrackerLine(action: DurableAction): string {
  const meta = (action.metadata ?? {}) as unknown as DurableTrackerMetadata;
  const last = meta.lastCheck?.summary ? ` — ${meta.lastCheck.summary}` : "";
  const wake = meta.callback?.wakeAgent ? ` [wake ${meta.callback.wakeAgent} ${meta.callback.wakeOn ?? "on_failure"}]` : "";
  return `${action.id}  ${action.state.padEnd(9)}  ${meta.title ?? meta.probe?.kind ?? "tracker"} (${meta.checks ?? 0} checks)${wake}${last}`;
}

async function brokerRequest<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T> {
  const baseUrl = resolveScoutBrokerUrl();
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      method: init?.method ?? "GET",
      ...(init?.body !== undefined ? { body: init.body } : {}),
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl) ?? undefined,
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let parsed: { error?: string; detail?: string } | undefined;
      try {
        parsed = JSON.parse(error.body) as { error?: string; detail?: string };
      } catch {}
      throw new ScoutCliError(
        parsed?.detail ? `${parsed.error}: ${parsed.detail}` : parsed?.error || `tracker request failed (${error.status})`,
      );
    }
    throw error;
  }
}

export async function runTrackCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(TRACK_HELP);
    return;
  }
  const parsed = parseTrackArgs(args);
  if (parsed.action === "list") {
    const res = await brokerRequest<{ trackers: DurableAction[] }>(
      `/v1/trackers${parsed.liveOnly ? "?live=1" : ""}`,
    );
    context.output.writeValue(res, (value) =>
      value.trackers.length ? value.trackers.map(formatTrackerLine).join("\n") : "No trackers.",
    );
    return;
  }
  if (parsed.action === "show") {
    const res = await brokerRequest<{ tracker: DurableAction }>(`/v1/trackers/${encodeURIComponent(parsed.id)}`);
    context.output.writeValue(res, (value) => formatTrackerLine(value.tracker));
    return;
  }
  if (parsed.action === "cancel") {
    const res = await brokerRequest<{ tracker: DurableAction }>(`/v1/trackers/${encodeURIComponent(parsed.id)}/cancel`, {
      method: "POST",
      body: {},
    });
    context.output.writeValue(res, (value) => `Cancelled ${value.tracker.id}`);
    return;
  }

  const ownerId = await resolveScoutSenderId(null, context.cwd, context.env);
  const res = await brokerRequest<{ tracker: DurableAction }>("/v1/trackers", {
    method: "POST",
    body: {
      ...(parsed.title ? { title: parsed.title } : {}),
      probe: parsed.probe,
      callback: parsed.callback,
      ...(parsed.intervalMs !== undefined ? { intervalMs: parsed.intervalMs } : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(parsed.graceMs !== undefined ? { graceMs: parsed.graceMs } : {}),
      ownerId,
      currentDirectory: context.cwd,
    },
  });
  context.output.writeValue(res, (value) => `Tracking ${formatTrackerLine(value.tracker)}`);
}
