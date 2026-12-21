import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { DeskCallout, DeskCalloutTone, DeskLooseEnd, DeskStateSnapshot } from "@openscout/protocol";
import { defaultDeskRoutinesDir, discoverDeskRoutines } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/service.ts";
import { runMenuCommand, type ScoutMenuDependencies } from "./menu.ts";

const DESK_LIFECYCLE_VERBS = new Set(["open", "launch", "start", "restart", "quit", "stop", "build"]);

const DESK_USAGE = `Usage:
  scout desk [status]
  scout desk open | launch | start | restart | quit | stop | build
  scout desk callout <text> [--source <id>] [--tone warm|atc|info|alert] [--ttl 15m] [--speak] [--action-label <label>] [--url <url>] [--session <id>] [--expand decisions|search]
  scout desk callout --clear [--id <id> | --source <id>]
  scout desk loose-end <title> --key <key> [--source <id>] [--project <name>] [--subtitle <text>] [--url <url>] [--session <id>]
  scout desk loose-end --key <key> --clear
  scout desk routines [--dir <path>] [--run <id>]`;

export const DESK_HELP = `${DESK_USAGE}

Launch or control the Scout Desk menu bar app, or publish local signals on the Desk conduit:
  - open/launch/restart/quit  Control the macOS Scout Desk menu bar app (same as \`scout menu\`).
  - callout                   Ephemeral 1-line note in the Desk top strip (replaces prior callout per source).
  - loose-end                 Idempotent item in 02 LOOSE ENDS (persists until cleared on Desk or by routine).
  - routines                  List or run local Eve-aligned routines from ~/.openscout/desk/routines/<id>/AGENT.md.`;

export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!match) throw new ScoutCliError(`invalid duration: ${raw} (expected e.g. 15m, 90s, 1h)`);
  const amount = Number.parseFloat(match[1]!);
  const unit = match[2] ?? "m";
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : 60_000;
  return Math.round(amount * multiplier);
}

function normalizeFlagArgs(args: string[]): string[] {
  return args.flatMap((arg) => {
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 2) return [arg.slice(0, eq), arg.slice(eq + 1)];
    return [arg];
  });
}

async function fetchDeskJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, resolveScoutBrokerUrl()), init);
  const payload = await response.json().catch(() => ({})) as T & { error?: string; detail?: string };
  if (!response.ok) {
    throw new ScoutCliError(
      payload.detail ? `${payload.error}: ${payload.detail}` : payload.error || `desk request failed (${response.status})`,
    );
  }
  return payload;
}

async function runCalloutSubcommand(context: ScoutCommandContext, rawArgs: string[]): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let id: string | undefined;
  let source: string | undefined;
  let tone: DeskCalloutTone | undefined;
  let ttlMs: number | undefined;
  let speak = false;
  let clear = false;
  let actionLabel: string | undefined;
  let url: string | undefined;
  let sessionId: string | undefined;
  let expandZone: "decisions" | "search" | undefined;
  const words: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const nextValue = () => {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(DESK_USAGE);
      return value;
    };
    if (arg === "--id") id = nextValue();
    else if (arg === "--source") source = nextValue();
    else if (arg === "--tone") {
      const value = nextValue();
      if (value !== "warm" && value !== "atc" && value !== "info" && value !== "alert") {
        throw new ScoutCliError(`invalid tone: ${value} (expected warm, atc, info, or alert)`);
      }
      tone = value;
    } else if (arg === "--ttl") ttlMs = parseDurationMs(nextValue());
    else if (arg === "--speak") speak = true;
    else if (arg === "--clear") clear = true;
    else if (arg === "--action-label") actionLabel = nextValue();
    else if (arg === "--url") url = nextValue();
    else if (arg === "--session") sessionId = nextValue();
    else if (arg === "--expand") {
      const value = nextValue();
      if (value !== "decisions" && value !== "search") {
        throw new ScoutCliError(`invalid expand zone: ${value} (expected decisions or search)`);
      }
      expandZone = value;
    } else if (arg.startsWith("--")) throw new ScoutCliError(DESK_USAGE);
    else words.push(arg);
  }

  if (clear) {
    const result = await fetchDeskJson<{ ok: boolean; removed: number }>("/v1/desk/callout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clear: true, ...(id ? { id } : {}), ...(source ? { source } : {}) }),
    });
    context.output.writeValue(result, (v) => `Cleared ${v.removed} Desk callout${v.removed === 1 ? "" : "s"}`);
    return;
  }

  const text = words.join(" ").trim();
  if (!text) throw new ScoutCliError(DESK_USAGE);
  const action = actionLabel && (url || sessionId || expandZone)
    ? { label: actionLabel, ...(url ? { url } : {}), ...(sessionId ? { sessionId } : {}), ...(expandZone ? { expandZone } : {}) }
    : undefined;

  const result = await fetchDeskJson<{ ok: boolean; callout: DeskCallout }>("/v1/desk/callout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text,
      ...(id ? { id } : {}),
      ...(source ? { source } : {}),
      ...(tone ? { tone } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(speak ? { speak: true } : {}),
      ...(action ? { action } : {}),
    }),
  });
  context.output.writeValue(result, (v) => `Desk callout [${v.callout.tone}] ${v.callout.text}`);
}

async function runLooseEndSubcommand(context: ScoutCommandContext, rawArgs: string[]): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let key: string | undefined;
  let source: string | undefined;
  let subtitle: string | undefined;
  let project: string | undefined;
  let url: string | undefined;
  let sessionId: string | undefined;
  let clear = false;
  const words: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const nextValue = () => {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(DESK_USAGE);
      return value;
    };
    if (arg === "--key") key = nextValue();
    else if (arg === "--source") source = nextValue();
    else if (arg === "--subtitle") subtitle = nextValue();
    else if (arg === "--project") project = nextValue();
    else if (arg === "--url") url = nextValue();
    else if (arg === "--session") sessionId = nextValue();
    else if (arg === "--clear") clear = true;
    else if (arg.startsWith("--")) throw new ScoutCliError(DESK_USAGE);
    else words.push(arg);
  }

  if (!key) throw new ScoutCliError("loose-end requires --key <key>");

  if (clear) {
    const result = await fetchDeskJson<{ ok: boolean; removed: boolean }>("/v1/desk/loose-end", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, clear: true }),
    });
    context.output.writeValue(result, (v) => v.removed ? `Cleared loose end ${key}` : `Loose end ${key} was not active`);
    return;
  }

  const title = words.join(" ").trim();
  if (!title) throw new ScoutCliError(DESK_USAGE);

  const result = await fetchDeskJson<{ ok: boolean; looseEnd: DeskLooseEnd }>("/v1/desk/loose-end", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      key,
      title,
      ...(source ? { source } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(project ? { project } : {}),
      ...(url ? { url } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  });
  context.output.writeValue(result, (v) => `Desk loose end [${v.looseEnd.key}] ${v.looseEnd.title}`);
}

async function runRoutinesSubcommand(context: ScoutCommandContext, rawArgs: string[]): Promise<void> {
  const args = normalizeFlagArgs(rawArgs);
  let dir = defaultDeskRoutinesDir();
  let runId: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const nextValue = () => {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(DESK_USAGE);
      return value;
    };
    if (arg === "--dir") dir = resolve(context.cwd, nextValue());
    else if (arg === "--run") runId = nextValue();
    else throw new ScoutCliError(DESK_USAGE);
  }

  const routines = discoverDeskRoutines(dir);
  if (!runId) {
    context.output.writeValue({ dir, routines }, () => {
      if (!routines.length) return `No Desk routines found in ${dir}`;
      return routines.map((item) => {
        const schedule = item.manifest.schedule?.every ?? item.manifest.schedule?.cron ?? "manual";
        const status = item.manifest.enabled ? "enabled" : "disabled";
        const hook = item.scriptPath ? "script" : "manifest-only";
        return `${item.manifest.id} (${item.manifest.name}) · ${status} · ${schedule} · ${hook}`;
      }).join("\n");
    });
    return;
  }

  const target = routines.find((item) => item.manifest.id === runId);
  if (!target) throw new ScoutCliError(`desk routine not found: ${runId}`);
  if (!target.scriptPath) throw new ScoutCliError(`desk routine ${runId} has no run.ts / run.js entry`);

  const desk = await fetchDeskJson<DeskStateSnapshot>("/v1/desk").catch(() => ({
    callouts: [],
    looseEnds: [],
    updatedAt: Date.now(),
  }));

  const mod = await import(pathToFileURL(target.scriptPath).href) as { default?: (ctx: unknown) => Promise<unknown> | unknown };
  if (typeof mod.default !== "function") {
    throw new ScoutCliError(`desk routine ${runId} (${target.scriptPath}) must export a default async function`);
  }

  const published: { callouts: number; looseEnds: number } = { callouts: 0, looseEnds: 0 };
  const scout = {
    desk: {
      callout: async (input: Record<string, unknown>) => {
        const res = await fetchDeskJson<{ ok: boolean; callout?: DeskCallout }>("/v1/desk/callout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: target.manifest.id,
            tone: target.manifest.desk?.tone,
            speak: target.manifest.desk?.speak,
            ...input,
          }),
        });
        published.callouts += 1;
        return res;
      },
      looseEnd: async (input: Record<string, unknown>) => {
        const res = await fetchDeskJson<{ ok: boolean; looseEnd?: DeskLooseEnd }>("/v1/desk/loose-end", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source: target.manifest.id,
            ...input,
          }),
        });
        published.looseEnds += 1;
        return res;
      },
    },
  };

  await mod.default({
    routine: target.manifest,
    data: { desk, runtime: {} },
    scout,
  });

  context.output.writeValue({ ok: true, id: runId, published }, () =>
    `Ran ${runId}: ${published.callouts} callout(s), ${published.looseEnds} loose end(s) published`);
}

export async function runDeskCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: { menu?: ScoutMenuDependencies } = {},
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(DESK_HELP);
    return;
  }
  const sub = args[0];
  if (sub && DESK_LIFECYCLE_VERBS.has(sub)) {
    await runMenuCommand(context, args, dependencies.menu);
    return;
  }
  if (!sub || sub === "status") {
    const snapshot = await fetchDeskJson<DeskStateSnapshot>("/v1/desk");
    const routines = discoverDeskRoutines();
    context.output.writeValue({ ...snapshot, routines: routines.map((r) => r.manifest) }, () => {
      const lines: string[] = [];
      lines.push(`Callouts (${snapshot.callouts.length}):`);
      if (!snapshot.callouts.length) lines.push("  none");
      for (const c of snapshot.callouts) {
        const mins = Math.max(0, Math.round((c.expiresAt - Date.now()) / 60_000));
        lines.push(`  [${c.tone}] ${c.text} (${c.source}, ${mins}m left)`);
      }
      lines.push(`Loose ends (${snapshot.looseEnds.length}):`);
      if (!snapshot.looseEnds.length) lines.push("  none");
      for (const item of snapshot.looseEnds) {
        lines.push(`  [${item.key}] ${item.title}${item.subtitle ? ` — ${item.subtitle}` : ""}`);
      }
      lines.push(`Routines (${routines.length}): ${routines.map((r) => r.manifest.id).join(", ") || "none"}`);
      return lines.join("\n");
    });
    return;
  }
  if (sub === "callout") {
    await runCalloutSubcommand(context, args.slice(1));
    return;
  }
  if (sub === "loose-end" || sub === "loose_end") {
    await runLooseEndSubcommand(context, args.slice(1));
    return;
  }
  if (sub === "routines") {
    await runRoutinesSubcommand(context, args.slice(1));
    return;
  }
  throw new ScoutCliError(DESK_USAGE);
}
