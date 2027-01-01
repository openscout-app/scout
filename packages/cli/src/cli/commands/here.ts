import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

import type { ObservedSessionRadar, ObservedSessionRadarRow } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerRequestSocketPath } from "../../lib/core/broker/request.ts";
import {
  detectCodingAgentHost,
  detectRexBlockHarness,
  endpointMatchesTargetSessionAddress,
  runtimeSessionAddressEntries,
  type RuntimeSessionAddressEntry,
} from "@openscout/runtime";
import {
  findHarnessAncestor,
  normalizeTty,
  parseProcessRows,
  resolveLiveHarnessProcess,
  type LiveTerminalHarness,
} from "@openscout/runtime/harnesses";
import { findNearestProjectRoot } from "@openscout/runtime/setup";

import {
  readScoutBrokerSnapshotResult,
  type ScoutBrokerSnapshot,
  type ScoutBrokerSnapshotResult,
} from "../../lib/core/broker/transport.ts";
import { resolveHerdrAgentName, resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { currentSessionReturnAddress } from "../../lib/session-return-address.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const HELP_FLAGS = new Set(["--help", "-h"]);
const DEFAULT_SCOUT_WEB_URL = "http://127.0.0.1:43120";
const MAX_TAB_TITLE_CHARS = 48;

export type HereMatchSource = "env" | "process" | "endpoint" | "cwd" | "unmatched";

export type HereTerminalInfo = {
  badge: string;
  app: string | null;
  tty: string | null;
  tmuxPane: string | null;
  tmuxSession: string | null;
  rexBlock: string | null;
  rexWindow: string | null;
  herdrSession: string | null;
  herdrPane: string | null;
  harnessProcess: {
    harness: LiveTerminalHarness;
    pid: number;
    tty: string | null;
  } | null;
};

export type HereSessionInfo = {
  sessionId: string;
  sessionRef: string;
  shortId: string;
  harness: string | null;
  title: string | null;
  state: string | null;
  branch: string | null;
  agentId: string | null;
  address: string | null;
  reachability: RuntimeSessionAddressEntry["reachability"] | null;
};

export type HereActiveFlightInfo = {
  flightId: string;
  state: string;
  summary: string | null;
};

export type ScoutHereReport = {
  matched: boolean;
  matchedBy: HereMatchSource;
  shortId: string | null;
  tabTitle: string;
  oscTitleSequence: string;
  titleApplied: boolean;
  opened: boolean;
  webUrl: string;
  terminal: HereTerminalInfo;
  session: HereSessionInfo | null;
  activeFlight: HereActiveFlightInfo | null;
  senderId: string;
  currentDirectory: string;
  projectRoot: string | null;
  brokerUrl: string;
  ambiguousCwdSessions: number;
  note: string | null;
};

export type HereCommandDeps = {
  pid?: number;
  readProcessTable?: () => Promise<string>;
  readTmuxPane?: (pane: string) => Promise<{ tty: string; session: string } | null>;
  resolveHarnessProcess?: typeof resolveLiveHarnessProcess;
  readSnapshot?: (brokerUrl: string) => Promise<ScoutBrokerSnapshotResult>;
  readRadar?: (brokerUrl: string) => Promise<ObservedSessionRadar | null>;
  applyOscTitle?: (sequence: string, input: { tty: string | null; tmuxPane: string | null; title: string; isTty: boolean }) => Promise<boolean>;
  openUrl?: (url: string) => Promise<boolean>;
};

export function sanitizeOscTitle(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
}

/**
 * Deterministic short visual tag shared by `scout here` and Scout Web.
 * Takes the trailing 6 alphanumeric chars so UUIDv7 timestamps don't collide.
 */
export function shortSessionTag(sessionId: string | null | undefined): string | null {
  const trimmed = sessionId?.trim();
  if (!trimmed) return null;
  const withoutPrefix = trimmed.replace(/^session:[^:]+:/iu, "");
  const alnum = withoutPrefix.replace(/[^a-z0-9]/giu, "").toLowerCase();
  if (!alnum) return null;
  const suffix = alnum.length > 6 ? alnum.slice(-6) : alnum;
  return `#${suffix}`;
}

export function normalizeTerminalAppName(
  termProgram: string | undefined,
  env: NodeJS.ProcessEnv = {},
): string | null {
  const raw = termProgram?.trim();
  if (raw) {
    switch (raw.toLowerCase()) {
      case "ghostty": return "Ghostty";
      case "rex": return "Rex";
      case "iterm.app":
      case "iterm2": return "iTerm";
      case "apple_terminal": return "Terminal";
      case "wezterm": return "WezTerm";
      case "vscode": return "VS Code";
      case "cursor": return "Cursor";
      case "warpterminal": return "Warp";
      case "kitty": return "Kitty";
      case "alacritty": return "Alacritty";
      default: return raw;
    }
  }
  if (env.HERDR_ENV === "1") return "herdr";
  if (env.GHOSTTY_RESOURCES_DIR) return "Ghostty";
  if (env.REX_BLOCK || env.REX_WINDOW || env.REX_SESSION) return "Rex";
  return null;
}

export function formatTerminalBadge(terminal: Omit<HereTerminalInfo, "badge">): string {
  if (terminal.tmuxPane) {
    const base = terminal.tmuxSession
      ? `tmux ${terminal.tmuxSession} ${terminal.tmuxPane}`
      : `tmux ${terminal.tmuxPane}`;
    return terminal.app && terminal.app !== "tmux" ? `${base} · ${terminal.app}` : base;
  }
  if (terminal.rexBlock || terminal.rexWindow) {
    const suffix = terminal.rexWindow ? `win ${terminal.rexWindow}` : terminal.rexBlock;
    return `Rex · ${suffix}`;
  }
  if (terminal.herdrSession || terminal.herdrPane) {
    return `herdr ${[terminal.herdrSession, terminal.herdrPane].filter(Boolean).join(" / ")}`;
  }
  if (terminal.app && terminal.tty) {
    return `${terminal.app} · ${terminal.tty}`;
  }
  if (terminal.app) {
    return terminal.app;
  }
  if (terminal.tty) {
    return `terminal ${terminal.tty}`;
  }
  return "headless";
}

export function formatTerminalTabTitle(input: {
  label: string | null;
  shortId: string | null;
}): string {
  const cleanLabel = input.label ? sanitizeOscTitle(input.label) : "";
  const cleanTag = input.shortId ? sanitizeOscTitle(input.shortId) : "";
  if (cleanLabel && cleanTag) {
    const maxLabel = Math.max(8, MAX_TAB_TITLE_CHARS - cleanTag.length - 3);
    const trimmed = cleanLabel.length > maxLabel
      ? `${cleanLabel.slice(0, maxLabel - 1).trimEnd()}…`
      : cleanLabel;
    return `${trimmed} · ${cleanTag}`;
  }
  if (cleanTag) return `scout · ${cleanTag}`;
  if (cleanLabel) {
    return cleanLabel.length > MAX_TAB_TITLE_CHARS
      ? `${cleanLabel.slice(0, MAX_TAB_TITLE_CHARS - 1).trimEnd()}…`
      : cleanLabel;
  }
  return "scout";
}

export function buildOsc2TitleSequence(title: string): string {
  return `\u001b]2;${sanitizeOscTitle(title)}\u0007`;
}

function formatSessionRouteRef(harness: string | null | undefined, sessionId: string): string {
  const trimmed = sessionId.trim();
  if (/^session:[^:]+:/iu.test(trimmed)) return trimmed;
  const normalizedHarness = harness?.trim().toLowerCase();
  return normalizedHarness ? `session:${normalizedHarness}:${trimmed}` : trimmed;
}

function resolveScoutWebOrigin(env: NodeJS.ProcessEnv): string {
  const configured = env.OPENSCOUT_WEB_URL?.trim() || env.SCOUT_WEB_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/u, "");
  }
  return DEFAULT_SCOUT_WEB_URL;
}

function parseHereOptions(
  args: string[],
  defaultDirectory: string,
): {
  currentDirectory: string;
  applyTitle: boolean;
  openBrowser: boolean;
  labelOverride: string | null;
} {
  let currentDirectory = defaultDirectory;
  let applyTitle = false;
  let openBrowser = false;
  let labelOverride: string | null = null;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--title" || arg === "-t") {
      applyTitle = true;
      continue;
    }
    if (arg === "--open" || arg === "-o") {
      openBrowser = true;
      continue;
    }
    if (arg === "--context-root" || arg.startsWith("--context-root=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index];
      if (!value?.trim()) {
        throw new ScoutCliError("--context-root requires a path");
      }
      currentDirectory = resolve(value.trim());
      continue;
    }
    if (arg === "--label" || arg.startsWith("--label=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index];
      if (!value?.trim()) {
        throw new ScoutCliError("--label requires a non-empty value");
      }
      labelOverride = value.trim();
      continue;
    }
    if (arg === "--json") {
      continue;
    }
    throw new ScoutCliError(`unknown option for here: ${arg}`);
  }

  return { currentDirectory, applyTitle, openBrowser, labelOverride };
}

async function execQuiet(file: string, args: string[], timeoutMs = 2_500): Promise<string> {
  return await new Promise<string>((resolvePromise) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolvePromise("");
      return;
    }
    let stdout = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      resolvePromise("");
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolvePromise(stdout);
    });
  });
}

async function defaultReadProcessTable(): Promise<string> {
  return await execQuiet("ps", ["-axo", "pid=,ppid=,tty=,command="], 2_500);
}

async function defaultReadTmuxPane(pane: string): Promise<{ tty: string; session: string } | null> {
  const stdout = await execQuiet(
    "tmux",
    ["display-message", "-p", "-t", pane, "#{pane_tty}|#{session_name}"],
    1_500,
  );
  const line = stdout.trim();
  const split = line.indexOf("|");
  if (split <= 0 || split === line.length - 1) return null;
  return { tty: normalizeTty(line.slice(0, split)), session: line.slice(split + 1) };
}

async function defaultReadRadar(brokerUrl: string): Promise<ObservedSessionRadar | null> {
  try {
    return await requestScoutBrokerJson<ObservedSessionRadar>(
      brokerUrl,
      "/v1/observed-sessions/radar?all=true&limit=100",
      {
        socketPath: resolveBrokerRequestSocketPath(brokerUrl),
        signal: AbortSignal.timeout(2_000),
      },
    );
  } catch {
    return null;
  }
}

async function defaultApplyOscTitle(
  sequence: string,
  input: { tty: string | null; tmuxPane: string | null; title: string; isTty: boolean },
): Promise<boolean> {
  let applied = false;
  if (input.tty) {
    try {
      await writeFile(`/dev/${normalizeTty(input.tty)}`, sequence);
      applied = true;
    } catch {
      // fall through to /dev/tty or stdout
    }
  }
  if (!applied) {
    try {
      await writeFile("/dev/tty", sequence);
      applied = true;
    } catch {
      if (input.isTty) {
        process.stderr.write(sequence);
        applied = true;
      }
    }
  }
  if (input.tmuxPane) {
    await execQuiet("tmux", ["select-pane", "-t", input.tmuxPane, "-T", sanitizeOscTitle(input.title)], 1_500);
    applied = true;
  }
  return applied;
}

async function defaultOpenUrl(url: string): Promise<boolean> {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const openerArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  return await new Promise<boolean>((resolvePromise) => {
    const child = spawn(opener, openerArgs, { stdio: "ignore", detached: true });
    child.on("error", () => resolvePromise(false));
    child.unref();
    resolvePromise(true);
  });
}

function readCleanTty(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value || value === "?" || value === "??" || value === "not a tty") return null;
  return normalizeTty(value);
}

function readEndpointNativeSessionId(endpoint: ScoutBrokerSnapshot["endpoints"][string]): string | null {
  const metadata = endpoint.metadata as Record<string, unknown> | undefined;
  const candidates = [
    metadata?.nativeSessionId,
    metadata?.externalSessionId,
    metadata?.threadId,
    endpoint.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function findMatchingEndpoint(
  snapshot: ScoutBrokerSnapshot,
  input: {
    sessionId: string | null;
    pid: number | null;
    tty: string | null;
    tmuxPane: string | null;
    rexBlock: string | null;
    envAgent: string | null;
  },
): ScoutBrokerSnapshot["endpoints"][string] | null {
  const endpoints = Object.values(snapshot.endpoints);
  const { sessionId } = input;
  if (sessionId) {
    const bySession = endpoints.find((endpoint) =>
      endpointMatchesTargetSessionAddress(snapshot, endpoint, sessionId)
      || readEndpointNativeSessionId(endpoint) === sessionId,
    );
    if (bySession) return bySession;
  }
  if (input.pid !== null) {
    const byPid = endpoints.find((endpoint) => Number(endpoint.metadata?.livePid) === input.pid);
    if (byPid) return byPid;
  }
  if (input.tmuxPane) {
    const byPane = endpoints.find((endpoint) => endpoint.pane === input.tmuxPane);
    if (byPane) return byPane;
  }
  if (input.rexBlock) {
    const byRex = endpoints.find((endpoint) =>
      endpoint.transport === "rex" && endpoint.sessionId === input.rexBlock,
    );
    if (byRex) return byRex;
  }
  if (input.tty) {
    const normalized = normalizeTty(input.tty);
    const byTty = endpoints.find((endpoint) => {
      const liveTty = typeof endpoint.metadata?.liveTty === "string" ? normalizeTty(endpoint.metadata.liveTty) : null;
      return liveTty === normalized;
    });
    if (byTty) return byTty;
  }
  if (input.envAgent) {
    const byAgent = endpoints.find((endpoint) => endpoint.agentId === input.envAgent);
    if (byAgent) return byAgent;
  }
  return null;
}

function findActiveFlight(
  snapshot: ScoutBrokerSnapshot,
  agentId: string | null,
): HereActiveFlightInfo | null {
  if (!agentId) return null;
  const flights = Object.values(snapshot.flights ?? {})
    .filter((flight) =>
      flight.targetAgentId === agentId
      && (flight.state === "running" || flight.state === "queued" || flight.state === "waking" || flight.state === "waiting"),
    )
    .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0));
  const latest = flights[0];
  if (!latest) return null;
  return {
    flightId: latest.id,
    state: latest.state,
    summary: latest.summary?.trim() || null,
  };
}

function findRadarMatch(
  radar: ObservedSessionRadar | null,
  input: {
    sessionId: string | null;
    harness: string | null;
    currentDirectory: string;
    projectRoot: string | null;
  },
): { row: ObservedSessionRadarRow | null; ambiguousCwdCount: number } {
  const rows = radar?.sessions ?? [];
  if (rows.length === 0) return { row: null, ambiguousCwdCount: 0 };

  if (input.sessionId) {
    const exact = rows.find((row) =>
      row.identity.nativeSessionId === input.sessionId
      && (!input.harness || row.identity.harness.toLowerCase() === input.harness.toLowerCase()),
    ) ?? rows.find((row) => row.identity.nativeSessionId === input.sessionId);
    if (exact) return { row: exact, ambiguousCwdCount: 0 };
  }

  const normalizedDirs = new Set(
    [input.currentDirectory, input.projectRoot]
      .filter((value): value is string => Boolean(value))
      .map((value) => resolve(value)),
  );
  const cwdActive = rows.filter((row) => {
    if (!row.cwd) return false;
    const rowDir = resolve(row.cwd);
    const active = row.activity.state === "working" || row.activity.state === "waiting_for_approval";
    return active && normalizedDirs.has(rowDir);
  });
  if (cwdActive.length === 1) {
    return { row: cwdActive[0], ambiguousCwdCount: 0 };
  }
  if (cwdActive.length > 1) {
    return { row: null, ambiguousCwdCount: cwdActive.length };
  }
  return { row: null, ambiguousCwdCount: 0 };
}

export async function loadScoutHereReport(
  context: ScoutCommandContext,
  options: {
    currentDirectory: string;
    applyTitle: boolean;
    openBrowser: boolean;
    labelOverride: string | null;
  },
  deps: HereCommandDeps = {},
): Promise<ScoutHereReport> {
  const env = context.env;
  const currentDirectory = options.currentDirectory;
  const projectRoot = await findNearestProjectRoot(currentDirectory);
  const senderId = await resolveScoutSenderId(null, currentDirectory, env);
  const brokerUrl = resolveScoutBrokerUrl();
  const webOrigin = resolveScoutWebOrigin(env);
  const pid = deps.pid ?? process.pid;

  // 1. Inspect terminal surface and ancestor harness process.
  const processTable = await (deps.readProcessTable ?? defaultReadProcessTable)();
  const rows = parseProcessRows(processTable);
  const selfRow = rows.get(pid);
  const ancestor = findHarnessAncestor(rows, pid);
  const tmuxPane = env.TMUX_PANE?.trim() || null;
  const tmuxInfo = tmuxPane ? await (deps.readTmuxPane ?? defaultReadTmuxPane)(tmuxPane) : null;
  const tty = readCleanTty(ancestor?.tty) ?? readCleanTty(tmuxInfo?.tty) ?? readCleanTty(selfRow?.tty);
  const app = normalizeTerminalAppName(env.TERM_PROGRAM, env);
  const rexBlock = env.REX_BLOCK?.trim() || null;
  const rexWindow = env.REX_WINDOW?.trim() || null;
  const herdrSession = env.HERDR_SESSION?.trim() || resolveHerdrAgentName(env);
  const herdrPane = env.HERDR_PANE_ID?.trim() || env.HERDR_PANE?.trim() || null;

  const terminalBase: Omit<HereTerminalInfo, "badge"> = {
    app,
    tty,
    tmuxPane,
    tmuxSession: tmuxInfo?.session ?? null,
    rexBlock,
    rexWindow,
    herdrSession,
    herdrPane,
    harnessProcess: ancestor
      ? { harness: ancestor.harness, pid: ancestor.pid, tty: readCleanTty(ancestor.tty) }
      : null,
  };
  const terminal: HereTerminalInfo = {
    ...terminalBase,
    badge: formatTerminalBadge(terminalBase),
  };

  // 2. Resolve direct session identity from env or live harness process registry.
  let matchedBy: HereMatchSource = "unmatched";
  let sessionId: string | null = null;
  let harness: string | null = ancestor?.harness ?? detectCodingAgentHost(env)?.harness ?? null;
  if ((!harness || harness === "scout") && env.REX_BLOCK?.trim()) {
    const rexHost = await detectRexBlockHarness(env);
    if (rexHost) harness = rexHost.harness;
  }

  const directReturn = currentSessionReturnAddress(env);
  if (directReturn) {
    sessionId = directReturn.sessionId;
    harness = directReturn.harness;
    matchedBy = "env";
  } else {
    const envSessionId = env.CLAUDE_SESSION_ID?.trim() || env.OPENSCOUT_SESSION_ID?.trim() || null;
    if (envSessionId) {
      sessionId = envSessionId;
      matchedBy = "env";
    }
  }

  if (!sessionId && ancestor) {
    const liveProcess = await (deps.resolveHarnessProcess ?? resolveLiveHarnessProcess)(ancestor.pid, { env });
    if (liveProcess.ok) {
      sessionId = liveProcess.process.sessionId;
      harness = liveProcess.process.harness;
      matchedBy = "process";
    }
  }

  // 3. Query local broker snapshot + observed radar (both best-effort, non-fatal).
  const [snapshotResult, radar] = await Promise.all([
    (deps.readSnapshot ?? readScoutBrokerSnapshotResult)(brokerUrl),
    (deps.readRadar ?? defaultReadRadar)(brokerUrl),
  ]);

  const snapshot = snapshotResult.ok ? snapshotResult.snapshot : null;
  const envAgent = env.OPENSCOUT_AGENT?.trim() || null;
  const matchedEndpoint = snapshot
    ? findMatchingEndpoint(snapshot, {
        sessionId,
        pid: ancestor?.pid ?? null,
        tty,
        tmuxPane,
        rexBlock,
        envAgent,
      })
    : null;

  if (!sessionId && matchedEndpoint) {
    const endpointSessionId = readEndpointNativeSessionId(matchedEndpoint);
    if (endpointSessionId) {
      sessionId = endpointSessionId;
      harness = matchedEndpoint.harness ?? harness;
      matchedBy = "endpoint";
    }
  }

  const addressEntry = snapshot && matchedEndpoint
    ? runtimeSessionAddressEntries(snapshot, [matchedEndpoint])[0] ?? null
    : null;
  const activeFlight = snapshot
    ? findActiveFlight(snapshot, matchedEndpoint?.agentId ?? envAgent)
    : null;

  const radarMatch = findRadarMatch(radar, {
    sessionId,
    harness,
    currentDirectory,
    projectRoot,
  });

  if (!sessionId && radarMatch.row) {
    sessionId = radarMatch.row.identity.nativeSessionId;
    harness = radarMatch.row.identity.harness;
    matchedBy = "cwd";
  }

  const matched = Boolean(sessionId);
  const shortId = shortSessionTag(sessionId);
  const sessionRef = sessionId ? formatSessionRouteRef(harness, sessionId) : null;
  const sessionTitle = radarMatch.row?.title?.trim()
    || radarMatch.row?.headline?.trim()
    || (projectRoot ? basename(projectRoot) : basename(currentDirectory));

  const session: HereSessionInfo | null = sessionId && sessionRef && shortId
    ? {
        sessionId,
        sessionRef,
        shortId,
        harness,
        title: sessionTitle || null,
        state: radarMatch.row?.activity.state ?? (matchedEndpoint?.state ?? null),
        branch: radarMatch.row?.branch ?? null,
        agentId: matchedEndpoint?.agentId ?? envAgent,
        address: addressEntry?.address ?? null,
        reachability: addressEntry?.reachability ?? null,
      }
    : null;

  const tabLabel = options.labelOverride
    || radarMatch.row?.title?.trim()
    || (projectRoot ? basename(projectRoot) : basename(currentDirectory));
  const tabTitle = formatTerminalTabTitle({ label: tabLabel, shortId });
  const oscTitleSequence = buildOsc2TitleSequence(tabTitle);
  const webUrl = sessionRef
    ? `${webOrigin}/sessions/${encodeURIComponent(sessionRef)}`
    : `${webOrigin}/sessions`;

  const titleApplied = options.applyTitle
    ? await (deps.applyOscTitle ?? defaultApplyOscTitle)(oscTitleSequence, {
        tty,
        tmuxPane,
        title: tabTitle,
        isTty: context.isTty,
      })
    : false;

  const opened = options.openBrowser
    ? await (deps.openUrl ?? defaultOpenUrl)(webUrl)
    : false;

  let note: string | null = null;
  if (!matched) {
    if (radarMatch.ambiguousCwdCount > 1) {
      note = `${radarMatch.ambiguousCwdCount} active sessions share this directory. Run \`scout radar --active --project ${currentDirectory}\` to inspect them.`;
    } else if (!snapshotResult.ok) {
      note = "Local Scout runtime was unreachable; showing terminal and environment identity only.";
    } else {
      note = "No bound Scout session detected in this terminal yet. Run inside an agent session or attach with `scout session intake`.";
    }
  }

  return {
    matched,
    matchedBy,
    shortId,
    tabTitle,
    oscTitleSequence,
    titleApplied,
    opened,
    webUrl,
    terminal,
    session,
    activeFlight,
    senderId,
    currentDirectory,
    projectRoot,
    brokerUrl,
    ambiguousCwdSessions: radarMatch.ambiguousCwdCount,
    note,
  };
}

export function renderScoutHereReport(report: ScoutHereReport): string {
  const lines: string[] = [];

  if (report.session) {
    const metaParts = [
      report.session.harness,
      report.session.state,
      `matched via ${report.matchedBy}`,
    ].filter(Boolean);
    const label = report.session.title || report.session.sessionId;
    lines.push(`Session:  ${label} · ${report.session.shortId}  (${metaParts.join(" · ")})`);
    lines.push(`ID:       ${report.session.sessionId}`);
  } else {
    lines.push(`Session:  unmatched  (sender ${report.senderId})`);
  }

  lines.push(`Terminal: ${report.terminal.badge}`);

  if (report.session?.address) {
    const reach = report.session.reachability ? `  (${report.session.reachability})` : "";
    lines.push(`Address:  ${report.session.address}${reach}`);
  }

  if (report.activeFlight) {
    const summary = report.activeFlight.summary ? ` — ${report.activeFlight.summary}` : "";
    lines.push(`Flight:   ${report.activeFlight.flightId}  (${report.activeFlight.state})${summary}`);
  }

  lines.push(`Web:      ${report.webUrl}${report.opened ? "  (opened)" : ""}`);
  lines.push(
    report.titleApplied
      ? `Tab:      ${report.tabTitle}  (title synced)`
      : `Tab:      ${report.tabTitle}  (run \`scout here --title\` to sync tab title)`,
  );

  if (report.note) {
    lines.push("");
    lines.push(report.note);
  }

  return lines.join("\n");
}

export function renderHereCommandHelp(): string {
  return [
    "Usage: scout here [--title] [--open] [--label <text>] [--context-root <path>] [--json]",
    "",
    "Match the current terminal to its Scout session.",
    "",
    "Shows the bound session name and short tag (#xxxxxx), live terminal surface",
    "(Ghostty, Rex, tmux, herdr, or tty), copyable sess.<token>@<host> address,",
    "active flight, and direct Scout Web session URL.",
    "",
    "Options:",
    "  --title, -t           Sync the terminal tab title (OSC 2 / tmux pane) to match Scout",
    "  --open, -o            Open the matched session in Scout Web",
    "  --label <text>        Override the label prefix used in the synced tab title",
    "  --context-root <path> Inspect a specific working directory",
    "  --json                Emit machine-readable JSON",
    "",
    "Examples:",
    "  scout here",
    "  scout here --title",
    "  scout here --open",
    "  scout here --json",
  ].join("\n");
}

export async function runHereCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: HereCommandDeps = {},
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderHereCommandHelp());
    return;
  }

  const options = parseHereOptions(args, defaultScoutContextDirectory(context));
  const report = await loadScoutHereReport(context, options, deps);
  context.output.writeValue(report, renderScoutHereReport);
}
