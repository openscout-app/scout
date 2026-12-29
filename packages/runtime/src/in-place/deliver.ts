import {
  inspectLoadedCodexThread,
  ownsCodexThreadProcess,
  sendToLoadedCodexThreadDetailed,
  steerLoadedCodexThread,
  type LoadedCodexSendDetail,
  type LoadedCodexThread,
} from "@openscout/agent-sessions/local";
import { findClaudeBackground } from "./claude-attach.js";
import { resolveSessionDeliveryLadder } from "./ladder.js";
import {
  CODEX_APP_BUNDLE_ID,
  preflightCodexComposer,
  sendComputerAgentComposer,
  TERMINAL_METHODS,
  computerAgentCan,
  computerAgentCapabilities,
  inspectComputerAgentComposer,
  readCodexDesktopConfig,
  submitComputerAgentComposer,
  typeIntoTtyWithComputerAgent,
  type CodexDesktopConfig,
} from "./computer-agent-composer.js";
import { waitForBlindUserMessage } from "./session-input-port.js";
import { CLAUDE_APP_LOCATION, ClaudeDesktopDeliveryError, claudeDesktopRouteAvailable, claudeDesktopSessionId, deliverToClaudeDesktop, type ClaudeDesktopDeps } from "./claude-desktop.js";
import { callComputerAgent, type ComputerAgentCall } from "../computer-use/index.js";
// A reply to a session that is open somewhere goes INTO that session, where it
// runs — never to a background copy or a fork. The operator started it in a
// place; the words belong in that place.
//
// Finding the place:
//   - Herdr's own report. With its agent integration installed, Herdr names
//     the harness session each pane holds, so a session id finds its pane.
//   - The harness process. Claude Code records which process holds a session;
//     Codex locks the thread file. That process's environment names the pane
//     its terminal host spawned it in (HERDR_PANE_ID, ORCA_TERMINAL_HANDLE,
//     TMUX_PANE) — the same answer, with no integration needed.
//
// Getting in, in the order of `resolveInPlaceOrder()` (OPENSCOUT_IN_PLACE_ORDER
// overrides it):
//   herdr    — `herdr agent prompt`, which submits through Herdr's agent surface.
//   orca     — `orca terminal send --enter`, Orca's own terminal input.
//   tmux     — a bracketed paste and Enter, the dispatch Scout uses for its panes.
//   channel  — a Claude session running the Scout channel (claude-scout's
//              `scout channel` MCP server). The words go in as a channel
//              notification through the socket named by the session id
//              (claude-channel-socket.ts): no terminal, pane or composer, so a
//              session in a plain terminal tab or a background job is reached,
//              and nothing a person is typing can be overwritten.
//   terminal — a Claude session in a plain terminal tab, typed into by its tty
//              through the Scout Computer agent (Terminal and iTerm2). A Claude
//              session the Claude desktop app runs has no tab: the agent types
//              into the app's composer instead (claude-desktop.ts). A background
//              job without a channel can lend a temporary terminal to an
//              exact, idle session (claude-attach.ts).
// A Codex thread held by the ChatGPT app's Codex (its app-server is stdio-only,
// so no process can join it) uses Scout Computer. Prefer a guarded send after
// opening the thread by ID. Only older agents need a prompt link and Return.
//
// Hosts are exact, so a session normally matches one. The order decides only
// between two that both hold it — a Herdr pane inside a tmux session.
// When none finds the session live, the caller decides what happens next:
// the phone resumes the exact session, the CLI and MCP say so and stop.

import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { readHerdrSessions, readHerdrTopology } from "../system-probes/herdr.js";
import { execSystemFile } from "../system-probes/exec.js";
import { claudeTranscriptPathForSession, findLiveClaudeSession, type ClaudeSessionRecord } from "../claude-session-records.js";
import { flightSessionTrace } from "@openscout/protocol";
import { localEndpointProviderSessionId } from "../broker-local-endpoint-resolver.js";
import { endpointStronglyMatchesSession } from "../broker-endpoint-selection.js";
import type { RuntimeRegistrySnapshot } from "../registry.js";
import { parseContinuationDialog } from "../continuation/dialog.js";
import { SCOUT_LAUNCHED_TMUX_OPTION, buildTmuxDispatchStrategy, listScoutLaunchedTmuxSessions, sendTmuxPrompt, tmuxPaneTailBlockingHarnessDialog, tmuxPaneTailComposerState } from "../local-agents.js";

import { openLineTail, type LineTail } from "./line-tail.js";
import type { CodexQueueResult } from "../harness-adapter/codex-queue.js";
import { readOrcaAgents, sendOrcaPrompt, type OrcaAgent } from "./orca.js";
import {
  innermostProcessHost,
  processHostLocations,
  readProcessHostEnv,
  type ProcessHostEnv,
  type ProcessHostLocation,
} from "./process-host.js";
import { resolveRexBlockSurface, sendRexPrompt, type RexSurface } from "../rex-terminal.js";
import { askClaudeChannel, claudeChannelState, isClaudeChannelSessionId, type ClaudeChannelReply } from "./claude-channel-socket.js";
import { ANTIGRAVITY_HARNESS, isAntigravityHarness, isCodexHarness } from "../harness-adapter/runtime-descriptors.js";
import type {
  AntigravityAppReply,
  AntigravityAppRequest,
  AntigravitySessionLockOwnership,
} from "../harness-adapter/antigravity-app-socket.js";

const ANTIGRAVITY_APP_LOCATION = "Antigravity App";

async function loadAntigravitySocketModule() {
  return await import("../harness-adapter/antigravity-app-socket.js");
}

export type InPlaceHost = "herdr" | "orca" | "rex" | "tmux" | "t3" | "channel" | "terminal";
export type InPlaceVia = "codex-daemon" | "codex-queue" | "antigravity-app" | "herdr" | "orca" | "rex" | "tmux" | "t3" | "claude-channel" | "claude-attach" | "scout-computer" | "scout-app";

/**
 * The preferred order when more than one host holds a session. A T3 Code
 * thread and the channel come before the plain terminal: neither needs
 * keystrokes or a composer read.
 */
export const IN_PLACE_HOSTS: readonly InPlaceHost[] = ["herdr", "orca", "rex", "tmux", "t3", "channel", "terminal"];

export type InPlaceDelivery =
  | { ok: true; via: InPlaceVia; location: string; delivered?: "draft"; recordedAfter?: number }
  | { ok: false; code: "busy" | "activity_unknown"; via: InPlaceVia; location: string; detail: string; nothingSent?: boolean }
  | { ok: false; code: "draft_unsupported"; detail: string }
  /** The session is live but can't take words right now (e.g. a permission prompt is up). */
  | { ok: false; code: "session_blocked"; via: InPlaceVia; location: string; detail?: string; nothingSent?: true }
  /**
   * The session is live in a place Scout found but couldn't type into.
   * `nothingSent` is true only when Scout refused before typing;
   * otherwise the words may have reached the composer.
   */
  | { ok: false; code: "in_place_failed"; via: InPlaceVia; location: string; detail: string; nothingSent?: boolean; reason?: "no_active_turn" }
  /** No guarded desktop actuator answered; Scout.app diagnostics are retained for callers. */
  | { ok: false; code: "scout_app_unavailable" | "scout_app_accessibility"; via: InPlaceVia; location: string }
  /** No live place holds this session. */
  | { ok: false; code: "not_live" }
  /** Exact session identity could not be established before any input. */
  | { ok: false; code: "session_runtime_unobserved" | "session_ambiguous" };

export type HerdrPaneMatch = { session: string; paneId: string; status: string | null; harness?: string; sessionKind?: string };

export type DeliverInPlaceDeps = {
  /** Opt-in for direct sends and on-demand inspection, not legacy reply/resume probes. */
  managedTmuxContext?: () => Promise<{ nodeId: string; snapshot: Pick<RuntimeRegistrySnapshot, "endpoints" | "flights"> } | null>;
  ownSessionIds?: readonly string[];
  /**
   * The caller's own tmux pane, from the caller's TMUX and TMUX_PANE. A pane
   * ID is unique only within one tmux server, so the socket is part of it.
   */
  ownTmuxPane?: { target: string; socketPath: string | null } | null;
  managedTmuxPane?: (session: string, pane?: string) => Promise<{ target: string; socketPath: string } | null>;
  readTmuxTail?: (target: string, socketPath: string) => Promise<string>;

  findHerdrPane?: (sessionId: string, harness?: string | null) => Promise<HerdrPaneMatch | null>;
  /** Surface-bound composer read, immediately before input. Missing/failed reads refuse. */
  composerEmpty?: (place: { via: InPlaceVia; location: string }) => Promise<boolean>;
  promptHerdr?: (match: HerdrPaneMatch, body: string) => Promise<void>;
  resolveRexBlock?: (blockId: string) => Promise<RexSurface | null>;
  promptRex?: (surface: RexSurface, pid: number, harness: string, body: string) => Promise<void>;
  findClaudeBackground?: typeof findClaudeBackground;
  findClaudeRecord?: (sessionId: string) => Promise<ClaudeSessionRecord | null>;
  /** The tmux sessions Scout launched itself, by the mark it leaves on them. */
  scoutLaunchedTmuxSessions?: () => Promise<Set<string>>;
  /** Pids of processes holding a Codex thread, other than the ChatGPT app. */
  codexThreadPids?: (sessionId: string) => Promise<number[]>;
  /** The pane a process's terminal host spawned it in, if any. */
  locateProcess?: (pid: number) => Promise<ProcessHostLocation | null>;
  /** Panes the caller itself runs in; never typed into. Defaults to this process's environment. */
  self?: ProcessHostLocation[];
  /** The caller's own terminal, never typed into. Defaults to this process's tty. */
  selfTty?: () => Promise<string | null>;
  readOrcaAgents?: () => Promise<OrcaAgent[]>;
  promptOrca?: (terminalHandle: string, body: string) => Promise<void>;
  promptTmux?: (target: string, body: string) => Promise<void>;
  /** Sends a message to a T3 Code thread; a busy thread takes it as its next turn. */
  promptT3?: (threadId: string, body: string) => Promise<void>;
  /** Text a person typed into the pane's composer and has not sent, if any. */
  tmuxComposerDraft?: (target: string) => Promise<string | null | undefined>;
  ttyForPid?: (pid: number) => Promise<string | null>;
  typeIntoTty?: (tty: string, body: string) => Promise<void>;
  /** Whether the Codex desktop app holds this thread's writer lock. */
  codexHeldByApp?: (sessionId: string) => Promise<boolean>;
  /** Local Codex managed daemon inspection (strictly when loaded in app-server-control.sock). */
  inspectLoadedCodexThread?: (threadId: string) => Promise<LoadedCodexThread | null>;
  /** Strict turn/steer on the local Codex managed daemon (never promotes to turn/start). */
  steerLoadedCodexThread?: (threadId: string, expectedTurnId: string, text: string) => Promise<LoadedCodexSendDetail>;
  /** Send/start on the local Codex managed daemon. */
  sendToLoadedCodexThreadDetailed?: (threadId: string, expected: Exclude<LoadedCodexThread, { state: "blocked" }>, text: string) => Promise<LoadedCodexSendDetail>;
  /** Opens only the exact thread link; never submits. */
  draftCodexApp?: (sessionId: string, body: string) => Promise<void>;
  /** Protocol-tier `codex queue --thread <id> --message <text>` for app-held threads. */
  queueCodexThread?: (sessionId: string, body: string) => Promise<CodexQueueResult>;
  /** Brings the exact thread to the front without touching its composer. */
  openCodexThread?: (sessionId: string) => Promise<void>;
  codexThreadTitle?: (sessionId: string) => string | undefined;
  /** The operator's Codex app composer settings. */
  codexDesktopConfig?: () => Promise<CodexDesktopConfig>;
  /** How long the Codex app gets to follow a thread link; tests shorten it. */
  codexAppSettleMs?: number;
  codexConfirmMs?: number;
  /** What Scout knows about the one Codex app window; defaults to this process's. */
  codexAppState?: CodexAppState;
  findCodexTranscript?: (sessionId: string) => Promise<string | null>;
  codexActivity?: (sessionId: string) => Promise<"idle" | "busy" | "unknown">;
  /** The Scout Computer agent; injectable for tests. */
  computerAgentCall?: ComputerAgentCall;
  /** Codex submission override for tests; only used once the agent can submit. */
  typeIntoCodexApp?: (sessionId: string, body: string) => Promise<void>;
  /** Claude desktop submission override for tests. */
  typeIntoClaudeApp?: (input: { desktopSessionId: string; transcriptPath: string | null; body: string; allowBusy?: boolean }) => Promise<void>;
  /** Seams for the Claude desktop route. */
  claudeDesktop?: ClaudeDesktopDeps;
  /** Asks the session's Scout channel; injectable for tests. Never rejects. */
  askClaudeChannel?: (request: { op: "ping"; sessionId: string } | { op: "deliver"; sessionId: string; body: string; expectedHostPid?: number }) => Promise<ClaudeChannelReply>;
  /** Lock ownership for an Antigravity conversation (`presence/<id>.lock` via `lsof`). */
  antigravityLockOwner?: (sessionId: string) => Promise<AntigravitySessionLockOwnership>;
  /** On-disk activity projection for an Antigravity conversation (`conversation_summaries.db` + waiting marker). */
  antigravityActivity?: (sessionId: string) => Promise<"idle" | "busy" | "blocked" | "unknown">;
  /** Delivery-only Antigravity App sidecar socket client (`ping`, `deliver`, `create`). */
  askAntigravityApp?: (request: AntigravityAppRequest) => Promise<AntigravityAppReply>;
  /** Preferred host order; defaults to OPENSCOUT_IN_PLACE_ORDER, then the session ladder. */
  order?: readonly InPlaceHost[];
};

export type InPlaceReadDeps = Pick<DeliverInPlaceDeps,
  "ownSessionIds" | "findHerdrPane" | "findClaudeRecord" | "findClaudeBackground" | "scoutLaunchedTmuxSessions" |
  "codexThreadPids" | "locateProcess" | "self" | "selfTty" | "readOrcaAgents" |
  "tmuxComposerDraft" | "ttyForPid" | "codexHeldByApp" | "inspectLoadedCodexThread" | "findCodexTranscript" | "codexActivity" |
  "antigravityLockOwner" | "antigravityActivity" | "askAntigravityApp" |
  "managedTmuxContext" | "ownTmuxPane" | "managedTmuxPane" | "readTmuxTail" | "computerAgentCall"
> & {
  askClaudeChannel?: (request: { op: "ping"; sessionId: string }) => Promise<ClaudeChannelReply>;
};

const HERDR_TIMEOUT_MS = 4_000;

/**
 * The host order, from OPENSCOUT_IN_PLACE_ORDER ("orca,herdr,tmux,terminal")
 * when set. Hosts it leaves out keep their default order after the ones it
 * names, so a partial override never switches a host off.
 */
export function resolveInPlaceOrder(env: NodeJS.ProcessEnv = process.env): InPlaceHost[] {
  const named = (env.OPENSCOUT_IN_PLACE_ORDER ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    // "lattices" was the terminal host's old name.
    .map((entry) => (entry === "lattices" || entry === "scout-computer" ? "terminal" : entry))
    .filter((entry): entry is InPlaceHost => (IN_PLACE_HOSTS as readonly string[]).includes(entry));
  const unique = [...new Set(named)];
  const defaults = resolveSessionDeliveryLadder(null).flatMap(kind =>
    IN_PLACE_HOSTS.filter(host => kind === (host === "channel" || host === "t3" ? "protocol"
      : host === "terminal" ? "gui" : "terminal")));
  return [...unique, ...defaults.filter(host => !unique.includes(host))];
}

/**
 * Scout's own background continuations run in tmux sessions it names
 * `flat-<harness>-<id>`. They are copies, not the place the operator works,
 * so a reply never targets one.
 *
 * Where the process runs is the evidence. The `--name` Scout launches with is
 * not: Claude Code keeps a session's name when it is resumed, so a session
 * Scout once continued still carries that name in the pane where the operator
 * opens it later.
 */
export function isScoutBackgroundCopy(record: ClaudeSessionRecord): boolean {
  return (record.tmux?.session ?? "").startsWith("flat-");
}

/**
 * The Claude process that has a session open for a person, passing over the
 * copies Scout runs itself. Throws when the processes cannot be read: that is
 * not the same as finding none.
 */
export async function findClaudeSessionOutsideScout(
  sessionId: string,
  deps: Pick<DeliverInPlaceDeps, "scoutLaunchedTmuxSessions"> & {
    find?: (sessionId: string, options: { skip: (record: ClaudeSessionRecord) => boolean }) => Promise<ClaudeSessionRecord | null>;
  } = {},
): Promise<ClaudeSessionRecord | null> {
  const launched = await (deps.scoutLaunchedTmuxSessions ?? listScoutLaunchedTmuxSessions)().catch(() => new Set<string>());
  return (deps.find ?? findLiveClaudeSession)(sessionId, {
    skip: (candidate) => isScoutBackgroundCopy(candidate) || Boolean(candidate.tmux && launched.has(candidate.tmux.session)),
  });
}

/** Every place one session is held, gathered before any is tried. */
type Candidates = {
  herdr: HerdrPaneMatch | null;
  orca: { terminalHandle: string; paneKey: string | null } | null;
  tmux: { target: string; location: string } | null;
  /** The T3 Code thread whose harness holds the session. */
  t3: { threadId: string } | null;
  /** A Rex block holding the harness process. */
  rex: { blockId: string; sessionId: string | null; pid: number; harness: string } | null;
  /** A Scout channel answers for this exact session. */
  channel: boolean;
  /** The Claude process, for typing into a plain terminal tab. */
  terminalPid: number | null;
  /** Claude's own record of the live process, which carries its activity. */
  claude: ClaudeSessionRecord | null;
  /** Lock ownership for an Antigravity conversation (`language_server` vs `agy`). */
  antigravityLock: AntigravitySessionLockOwnership | null;
  /** A harness process other than Scout's own background copy has the session open. */
  held: boolean;
};

type GatheredCandidates =
  | { ok: true; candidates: Candidates }
  | { ok: false; code: "session_runtime_unobserved" | "session_ambiguous" };

/** Find every place that holds the session. Nothing is typed. */
async function gatherInPlaceCandidates(
  input: { sessionId: string; harness: string | null; requireExactHarness?: boolean },
  deps: InPlaceReadDeps,
): Promise<GatheredCandidates> {
  const { sessionId, harness } = input;
  const candidates: Candidates = {
    herdr: null,
    orca: null,
    rex: null,
    tmux: null,
    t3: null,
    channel: false,
    terminalPid: null,
    claude: null,
    antigravityLock: null,
    held: false,
  };

  // Herdr names the session itself when its integration is installed.
  if (input.requireExactHarness && !harness) return { ok: false, code: "session_runtime_unobserved" };
  try {
    candidates.herdr = await (deps.findHerdrPane ?? findHerdrPaneForSession)(sessionId, input.requireExactHarness ? harness : undefined);
  } catch (error) {
    if (input.requireExactHarness) return { ok: false, code: errorText(error).startsWith("session_ambiguous:") ? "session_ambiguous" : "session_runtime_unobserved" };
  }
  if (input.requireExactHarness && candidates.herdr
    && (candidates.herdr.harness !== harness || candidates.herdr.sessionKind !== "id")) {
    return { ok: false, code: "session_runtime_unobserved" };
  }

  // The process holding the session, and the panes its environment names.
  const pids: number[] = [];
  if (!harness || harness === "claude") {
    const launched = await (deps.scoutLaunchedTmuxSessions ?? listScoutLaunchedTmuxSessions)().catch(() => new Set<string>());
    const scoutCopy = (candidate: ClaudeSessionRecord) => isScoutBackgroundCopy(candidate)
      || Boolean(candidate.tmux && launched.has(candidate.tmux.session));
    // Scout's copy and the operator's pane can hold one session at once; the
    // operator's is the one to find.
    let record: ClaudeSessionRecord | null;
    try {
      record = await (deps.findClaudeRecord ?? ((id: string) => findLiveClaudeSession(id, { skip: scoutCopy })))(sessionId);
    } catch {
      // A read that failed (a tmux or ps timeout) does not say the session is
      // closed. A caller that must know says so, and nothing is resumed
      // beside a session that may be running.
      if (input.requireExactHarness) return { ok: false, code: "session_runtime_unobserved" };
      record = null;
    }
    if (record && !scoutCopy(record)) {
      pids.push(record.pid);
      candidates.claude = record;
      // A process whose pane could not be shown to hold it is open, but
      // neither that pane nor its terminal is a place to type. A background
      // job has no tab of its own: its tty belongs to Claude's job runner.
      if (!record.paneUnverified && record.kind !== "bg") candidates.terminalPid = record.pid;
      if (record.tmux && !record.paneUnverified) {
        candidates.tmux = {
          target: record.tmux.pane ?? record.tmux.session,
          location: `tmux ${record.tmux.session}${record.tmux.pane ? ` · ${record.tmux.pane}` : ""}`,
        };
      }
    }
  }
  if (!harness || harness === "codex") {
    try {
      pids.push(...await (deps.codexThreadPids ?? codexThreadHolderPids)(sessionId));
    } catch {
      if (input.requireExactHarness) return { ok: false, code: "session_runtime_unobserved" };
    }
  }
  if (!harness || isAntigravityHarness(harness)) {
    try {
      const lockFn = deps.antigravityLockOwner ?? (await loadAntigravitySocketModule()).antigravitySessionLockOwner;
      const lock = await lockFn(sessionId);
      candidates.antigravityLock = lock;
      if (lock.cliPids.length > 0) {
        pids.push(...lock.cliPids);
      }
    } catch {
      if (input.requireExactHarness) return { ok: false, code: "session_runtime_unobserved" };
    }
  }
  // A channel's answer counts only beside Claude's own record of the session:
  // the record must be live, not Scout's copy, and held by the very process
  // the channel runs in. A channel left naming a session its process has
  // moved on from (/clear, /resume), or running in Scout's background copy,
  // is never taken for the operator's session.
  if (candidates.claude && isClaudeChannelSessionId(sessionId)
    && !(deps.ownSessionIds ?? []).includes(sessionId)) {
    const ping = await (deps.askClaudeChannel ?? askClaudeChannel)({ op: "ping", sessionId }).catch(() => null);
    const state = claudeChannelState(ping, sessionId, candidates.claude.pid);
    if (state === "conflict") return { ok: false, code: "session_ambiguous" };
    candidates.channel = state === "verified";
  }
  candidates.held = pids.length > 0 || candidates.herdr !== null || Boolean(candidates.antigravityLock?.held);
  for (const pid of pids) {
    const location = await (deps.locateProcess ?? locateProcessHost)(pid).catch(() => null);
    if (location?.host === "herdr" && !candidates.herdr) {
      candidates.herdr = { session: location.session, paneId: location.paneId, status: null };
    } else if (location?.host === "orca" && !candidates.orca) {
      candidates.orca = { terminalHandle: location.terminalHandle, paneKey: location.paneKey };
    } else if (location?.host === "rex" && !candidates.rex) {
      candidates.rex = {
        blockId: location.blockId,
        sessionId: location.sessionId,
        pid,
        harness: harness ?? (candidates.claude?.pid === pid ? "claude" : "codex"),
      };
    } else if (location?.host === "t3" && !candidates.t3) {
      candidates.t3 = { threadId: location.threadId };
    }
    // TMUX_PANE is not used: a pane id like %12 is unique only within its
    // tmux server, and sending it to the default socket could type into a
    // stranger's pane. Claude's own record names the server and pane.
  }

  // Whatever the evidence, the caller's own pane is never a target: typing
  // there would hand the sender its own words as a new prompt.
  const self = deps.self ?? processHostLocations(process.env as ProcessHostEnv);
  if (candidates.herdr && self.some((own) => own.host === "herdr"
    && own.session === candidates.herdr?.session && own.paneId === candidates.herdr?.paneId)) {
    candidates.herdr = null;
  }
  if (candidates.orca && self.some((own) => own.host === "orca"
    && own.terminalHandle === candidates.orca?.terminalHandle)) {
    candidates.orca = null;
  }
  if (candidates.rex && self.some((own) => own.host === "rex"
    && own.blockId === candidates.rex?.blockId)) {
    candidates.rex = null;
  }
  if (candidates.t3) {
    // T3 runs the harness with no terminal, so there is no tab to type into.
    candidates.terminalPid = null;
    if (self.some((own) => own.host === "t3" && own.threadId === candidates.t3?.threadId)) candidates.t3 = null;
  }
  return { ok: true, candidates };
}

/**
 * `composing` is a free prompt with a person's unsent text in it: typing there
 * would send their draft along with the words.
 */
export type InPlaceActivity = "idle" | "busy" | "blocked" | "composing" | "unknown";

/** Where a session is open and whether it can take a new turn. Nothing is typed. */
export type InPlaceProbe =
  | { live: true; via: InPlaceVia; location: string; activity: InPlaceActivity; tmuxTarget?: string }
  /**
   * No place Scout can type into. `held` says a harness process still has the
   * session open, so it is running somewhere out of reach, not closed.
   */
  | { live: false; code: "not_live"; held: boolean; claudeDesktop?: true; antigravityDesktop?: true }
  /** The session's identity could not be established; nothing may be typed. */
  | { live: false; code: "session_runtime_unobserved" | "session_ambiguous" };

/**
 * Look for the place a session is open, in the same order `deliverInPlace`
 * would use, and report what that place or the harness says it is doing.
 * `unknown` means neither gave a signal.
 */
export async function probeInPlace(
  input: { sessionId: string; harness?: string | null; requireExactHarness?: boolean },
  deps: DeliverInPlaceDeps = {},
): Promise<InPlaceProbe> {
  const { sessionId } = input;
  const harness = input.harness?.trim().toLowerCase() || null;
  const gathered = await gatherInPlaceCandidates({ sessionId, harness, requireExactHarness: input.requireExactHarness }, deps);
  if (!gathered.ok) return { live: false, code: gathered.code };
  const { candidates } = gathered;

  const activity = inPlaceHarnessActivity(sessionId, harness, candidates, deps);
  if (harness === "codex" && !(deps.ownSessionIds ?? []).includes(sessionId)) {
    const loaded = await (deps.inspectLoadedCodexThread ?? inspectLoadedCodexThread)(sessionId).catch(() => null);
    if (loaded) {
      return {
        live: true,
        via: "codex-daemon",
        location: "Codex managed daemon",
        activity: loaded.state === "idle" ? "idle" : loaded.state === "active" ? "busy" : "blocked",
      };
    }
  }
  if (
    (!harness || isAntigravityHarness(harness))
    && candidates.antigravityLock?.heldByDesktopApp
    && !(deps.ownSessionIds ?? []).includes(sessionId)
  ) {
    const askFn = deps.askAntigravityApp ?? (await loadAntigravitySocketModule()).askAntigravityApp;
    const ping = await askFn({ op: "ping" }).catch(() => null);
    if (ping?.ok) {
      return {
        live: true,
        via: "antigravity-app",
        location: ANTIGRAVITY_APP_LOCATION,
        activity: await activity(),
      };
    }
  }
  const order = deps.order ?? resolveInPlaceOrder();
  for (const host of order) {
    if (host === "terminal") continue;
    const probe = await probeInPlaceHost(host, sessionId, candidates, deps, activity);
    if (probe) return probe;
  }

  if (harness === "codex") {
    let held: boolean;
    try {
      held = await (deps.codexHeldByApp ?? codexThreadHeldByChatGPTApp)(sessionId);
    } catch {
      return { live: false, code: "session_runtime_unobserved" };
    }
    if (held) return { live: true, via: "scout-app", location: "the ChatGPT app’s Codex", activity: await activity() };
  } else if (order.includes("terminal")) {
    const terminal = await probeInPlaceHost("terminal", sessionId, candidates, deps, activity);
    if (terminal) return terminal;
  }
  // Open in Antigravity App without a reachable Scout sidecar socket.
  if ((!harness || isAntigravityHarness(harness)) && candidates.antigravityLock?.heldByDesktopApp) {
    return { live: false, code: "not_live", held: true, antigravityDesktop: true };
  }
  // Open in the Claude desktop app, which Scout Computer can't drive right now.
  if (harness !== "codex" && claudeDesktopSessionId(candidates.claude)) return { live: false, code: "not_live", held: true, claudeDesktop: true };
  return { live: false, code: "not_live", held: candidates.held };
}

function inPlaceHarnessActivity(sessionId: string, harness: string | null, candidates: Candidates, deps: InPlaceReadDeps) {
  let reading: Promise<InPlaceActivity> | undefined;
  return () => reading ??= (async (): Promise<InPlaceActivity> => {
    if (harness === "codex") return await (deps.codexActivity ?? codexActivity)(sessionId).catch(() => "unknown" as const);
    if (isAntigravityHarness(harness) || (!harness && candidates.antigravityLock?.held)) {
      const actFn = deps.antigravityActivity ?? (await loadAntigravitySocketModule()).readAntigravityDiskActivity;
      return await actFn(sessionId).catch(() => "unknown" as const);
    }
    const status = candidates.claude?.status;
    // "shell" is a finished turn with a background shell still running.
    if (status === "idle" || status === "shell") return "idle";
    if (status === "busy") return "busy";
    if (status === "waiting") return "blocked";
    return "unknown";
  })();
}

type LiveInPlaceProbe = Extract<InPlaceProbe, { live: true }>;

async function backgroundJob(sessionId: string, candidates: Candidates, deps: InPlaceReadDeps) {
  const record = candidates.claude;
  if (record?.kind !== "bg" || record.sessionId !== sessionId || !record.jobId || candidates.channel
    || candidates.herdr || candidates.orca || candidates.rex || candidates.t3 || candidates.tmux
    || deps.ownSessionIds?.includes(sessionId)) return null;
  return (deps.findClaudeBackground ?? findClaudeBackground)(record);
}

async function probeInPlaceHost(
  host: InPlaceHost, sessionId: string, candidates: Candidates, deps: InPlaceReadDeps,
  harnessActivity: () => Promise<InPlaceActivity>, checkGate = false,
): Promise<LiveInPlaceProbe | null> {
  if (host === "herdr" && candidates.herdr) {
    const status = candidates.herdr.status;
    const activity = status === "blocked" ? "blocked" : status === "working" ? "busy"
      : status === "idle" || status === "done" ? "idle" : await harnessActivity();
    return { live: true, via: "herdr", location: herdrLocation(candidates.herdr), activity };
  }
  if (host === "orca" && candidates.orca) {
    const { location, agent } = await orcaPlace(candidates.orca, deps);
    const activity = agent?.state === "blocked" || agent?.state === "waiting" ? "blocked" : await harnessActivity();
    return { live: true, via: "orca", location, activity };
  }
  if (host === "rex" && candidates.rex) {
    return { live: true, via: "rex", location: `Rex ${candidates.rex.blockId}`, activity: await harnessActivity() };
  }
  if (host === "tmux" && candidates.tmux) {
    let activity = await harnessActivity();
    if (checkGate && !deps.tmuxComposerDraft) {
      const tail = await captureTmuxComposerTail(candidates.tmux.target).catch(() => null);
      if (tail && tmuxHasAnswerGate(tail)) activity = "blocked";
      else if (activity === "idle") activity = composerActivity(tail === null ? undefined : tmuxPaneTailComposerState(tail), activity);
    } else if (activity === "idle") {
      activity = composerActivity(await tmuxDraft(candidates.tmux.target, deps), activity);
    }
    return { live: true, via: "tmux", location: candidates.tmux.location, tmuxTarget: candidates.tmux.target, activity };
  }
  if (host === "t3" && candidates.t3) {
    return { live: true, via: "t3", location: t3Location(candidates.t3.threadId), activity: await harnessActivity() };
  }
  if (host === "channel" && candidates.channel) {
    return { live: true, via: "claude-channel", location: channelLocation(sessionId), activity: await harnessActivity() };
  }
  if (host === "terminal" && candidates.claude?.kind === "bg") {
    const job = await backgroundJob(sessionId, candidates, deps);
    if (!job) return null;
    const activity = await harnessActivity();
    return { live: true, via: "claude-attach", location: job.location, activity: activity === "idle" ? job.activity : activity };
  }
  if (host === "terminal" && claudeDesktopSessionId(candidates.claude)) {
    if (!await claudeDesktopRouteAvailable(deps.computerAgentCall)) return null;
    return { live: true, via: "scout-computer", location: CLAUDE_APP_LOCATION, activity: await harnessActivity() };
  }
  if (host === "terminal" && candidates.terminalPid !== null) {
    const tty = await (deps.ttyForPid ?? ttyForPid)(candidates.terminalPid).catch(() => null);
    const ownTty = tty && await (deps.selfTty ?? callerTty)().catch(() => null);
    if (tty && tty !== ownTty && await computerAgentCan(TERMINAL_METHODS, deps.computerAgentCall)) {
      return { live: true, via: "scout-computer", location: `terminal ${tty}`, activity: await harnessActivity() };
    }
  }
  return null;
}

/** @internal Exact read-only observations for the on-demand router. */
export async function probeSessionInputHosts(input: { sessionId: string; harness: string }, deps: InPlaceReadDeps) {
  const { sessionId, harness } = input;
  const gathered = await gatherInPlaceCandidates({ ...input, requireExactHarness: true }, deps);
  if (!gathered.ok) return gathered;
  const { candidates } = gathered;
  const activity = inPlaceHarnessActivity(sessionId, harness, candidates, deps);
  const hosts = await Promise.all(IN_PLACE_HOSTS.map(host => probeInPlaceHost(host, sessionId, candidates, deps, activity, true)));
  const channel = hosts.find(host => host?.via === "claude-channel") ?? null;
  const managed = await findManagedTmuxCandidate(input, deps);
  if (managed && !managed.ok && managed.code === "session_ambiguous") return { ok: false as const, code: managed.code };
  if (managed?.ok) {
    const { pane } = managed;
    const slot = IN_PLACE_HOSTS.indexOf("tmux");
    const composer = await readManagedTmuxComposer(pane, deps);
    if (!hosts[slot] || composer.blocked) hosts[slot] = {
      live: true, via: "tmux", location: pane.location,
      activity: composer.blocked ? "blocked" : composerActivity(composer.draft, pane.activity),
    };
  }
  const host = hosts.find(host => host && host.via !== "claude-channel") ?? null;
  let antigravityApp: LiveInPlaceProbe | null = null;
  if (
    isAntigravityHarness(harness)
    && candidates.antigravityLock?.heldByDesktopApp
    && !(deps.ownSessionIds ?? []).includes(sessionId)
  ) {
    const askFn = deps.askAntigravityApp ?? (await loadAntigravitySocketModule()).askAntigravityApp;
    const ping = await askFn({ op: "ping" }).catch(() => null);
    if (ping?.ok) {
      antigravityApp = {
        live: true,
        via: "antigravity-app",
        location: ANTIGRAVITY_APP_LOCATION,
        activity: await activity(),
      };
    }
  }
  const antigravityBlocked = isAntigravityHarness(harness) && (await activity()) === "blocked"
    ? { location: ANTIGRAVITY_APP_LOCATION }
    : null;
  const blocked = hosts.find(host => host?.activity === "blocked")
    ?? (antigravityApp?.activity === "blocked" ? antigravityApp : null)
    ?? antigravityBlocked
    ?? (candidates.claude?.status === "waiting" ? { location: "Claude Code" } : null);
  return { ok: true as const, held: candidates.held || managed !== null, host, channel, antigravityApp, blocked };
}

const PROBE_CONFIRM_READINGS = 3;
const PROBE_CONFIRM_MS = 500;

/**
 * `probeInPlace`, for a caller that acts on one answer. A single reading can
 * fail, or catch Claude's own record half written, and Claude Code has no
 * guard against a second copy resumed beside a live session. So a Claude
 * session reads as not open only on two readings in a row, and a reading that
 * could not see the session is taken again before it is reported.
 */
export async function probeInPlaceConfirmed(
  input: { sessionId: string; harness?: string | null; requireExactHarness?: boolean },
  deps: DeliverInPlaceDeps = {},
  options: { sleep?: (ms: number) => Promise<void>; probe?: typeof probeInPlace } = {},
): Promise<InPlaceProbe> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const probe = options.probe ?? probeInPlace;
  const claude = input.harness?.trim().toLowerCase() === "claude";
  let notOpen = 0;
  let last: InPlaceProbe | null = null;
  let failure: unknown = null;
  for (let reading = 0; reading < PROBE_CONFIRM_READINGS; reading += 1) {
    if (reading > 0) await sleep(PROBE_CONFIRM_MS);
    try {
      last = await probe(input, deps);
      failure = null;
    } catch (error) {
      failure = error;
      last = null;
      notOpen = 0;
      continue;
    }
    if (last.live) return last;
    if (last.code !== "not_live") {
      notOpen = 0;
      continue;
    }
    if (last.held || !claude) return last;
    notOpen += 1;
    if (notOpen >= 2) return last;
  }
  if (failure !== null) throw failure;
  // "Not open" seen once, after a reading that could not see: not established.
  if (last && !last.live && last.code === "not_live") return { live: false, code: "session_runtime_unobserved" };
  return last ?? { live: false, code: "session_runtime_unobserved" };
}

/** @internal Shared by delivery and route inspection. */
export const CODEX_APP_LOCATION = "the Codex desktop app";

function herdrLocation(pane: HerdrPaneMatch): string {
  return `Herdr ${pane.session} · ${pane.paneId}`;
}

async function orcaPlace(
  terminal: { terminalHandle: string; paneKey: string | null },
  deps: InPlaceReadDeps,
): Promise<{ location: string; agent: OrcaAgent | null }> {
  const agents = terminal.paneKey
    ? await (deps.readOrcaAgents ?? readOrcaAgents)().catch(() => [])
    : [];
  const agent = agents.find((entry) => entry.paneKey === terminal.paneKey) ?? null;
  const where = agent?.worktreePath?.split("/").filter(Boolean).slice(-2).join("/") ?? null;
  return { location: `Orca ${where ? `${where} · ` : ""}${terminal.terminalHandle}`, agent };
}

/** Called once every check has passed, immediately before the first keystroke. */
export type BeforeKeystroke = (place: { via: InPlaceVia; location: string }) => Promise<void> | void;

/**
 * The keystroke itself. `before` runs first and can refuse it: a caller that
 * must record "about to type" durably types nothing when that record fails.
 */
async function typeAt(
  place: { via: InPlaceVia; location: string },
  before: BeforeKeystroke | undefined,
  type: () => Promise<void>,
): Promise<InPlaceDelivery> {
  try {
    await before?.(place);
  } catch (error) {
    return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
  }
  try {
    await type();
    return { ok: true, ...place };
  } catch (error) {
    return { ok: false, code: "in_place_failed", ...place, detail: errorText(error) };
  }
}

/**
 * Idle activity is not evidence of an empty composer. Current Herdr, Orca and
 * plain-terminal actuators provide no such read, so refuse before checkpointing
 * or typing. Do not fall through to another actuator for the same live session.
 */
async function typeWithEmptyComposer(
  place: { via: InPlaceVia; location: string },
  deps: DeliverInPlaceDeps,
  before: BeforeKeystroke | undefined,
  type: () => Promise<void>,
): Promise<InPlaceDelivery> {
  const empty = await deps.composerEmpty?.(place).catch(() => false);
  if (empty !== true) return {
    ok: false, code: "in_place_failed", ...place, nothingSent: true,
    detail: "Cannot prove this surface's composer is empty; unsent text could be overwritten. Nothing was typed. Send manually or move the session to a supported surface.",
  };
  return typeAt(place, before, type);
}

async function findMarkedTmuxPane(session: string, pane?: string): Promise<{ target: string; socketPath: string } | null> {
  const { stdout } = await execSystemFile("tmux", [
    "list-panes", "-s", "-t", session, "-F",
    `#{session_name}|#{${SCOUT_LAUNCHED_TMUX_OPTION}}|#{pane_id}|#{pane_dead}|#{socket_path}`,
  ], { timeoutMs: 2_000, maxStdoutBytes: 64 * 1024 });
  const matches = stdout.trim().split("\n").map(line => line.split("|"))
    .filter(([name, marked, id, dead, socket]) => name === session && marked === "1"
      && dead === "0" && /^%\d+$/.test(id ?? "") && (!pane || pane === id) && socket?.startsWith("/"));
  const match = matches.length === 1 ? matches[0] : undefined;
  // Pane IDs are scoped to a server. The actuator may run in scoutd, which
  // does not inherit the caller's TMUX environment, so pass the observed socket.
  return match ? { target: match[2]!, socketPath: match[4]! } : null;
}

/** Without the caller's socket, a matching pane ID is treated as its own. */
async function isOwnTmuxPane(
  pane: { target: string; socketPath: string },
  own: DeliverInPlaceDeps["ownTmuxPane"],
): Promise<boolean> {
  if (!own || own.target !== pane.target) return false;
  if (!own.socketPath) return true;
  const canonical = (path: string) => realpath(path).catch(() => path);
  return (await canonical(own.socketPath)) === (await canonical(pane.socketPath));
}

type ManagedTmuxPane = {
  target: string; socketPath: string; location: string; harness: "claude" | "codex";
  activity: "busy" | "idle" | "blocked";
};

async function findManagedTmuxCandidate(
  input: { sessionId: string; harness: string | null },
  deps: InPlaceReadDeps,
): Promise<{ ok: true; pane: ManagedTmuxPane } | { ok: false; code: "not_live" | "session_ambiguous" } | null> {
  const context = await deps.managedTmuxContext?.().catch(() => null);
  if (!context) return null;
  const { sessionId, harness } = input;
  const { snapshot, nodeId } = context;
  const matches = Object.values(snapshot.endpoints).filter(endpoint => {
    if (endpoint.nodeId !== nodeId || endpoint.transport !== "tmux"
      || (endpoint.harness !== "claude" && endpoint.harness !== "codex")
      || (harness && harness !== endpoint.harness)
      || !["idle", "active", "working", "waiting"].includes(endpoint.state)) return false;
    // Do not accept a card ID as a session unless it is the endpoint's own session ID.
    if ((endpoint.agentId !== sessionId || endpoint.sessionId === sessionId || endpoint.metadata?.cardless === true)
      && endpointStronglyMatchesSession(endpoint, sessionId)) return true;
    // An active dispatch can observe the native ID before its endpoint alias
    // is refreshed. Tie that observation to both the endpoint and its session.
    if (localEndpointProviderSessionId(endpoint)) return false;
    return Object.values(snapshot.flights).some(flight => {
      if (flight.state !== "running" && flight.state !== "waiting") return false;
      const trace = flightSessionTrace(flight).at(-1);
      const ack = flight.metadata?.dispatchAck as { executionResolution?: { sessionId?: string } } | undefined;
      return trace?.endpointId === endpoint.id && trace.nodeId === nodeId
        && trace.harness === endpoint.harness && trace.sessionId === endpoint.sessionId
        && ack?.executionResolution?.sessionId === sessionId;
    });
  });
  if (matches.some(endpoint => deps.ownSessionIds?.some(id => endpointStronglyMatchesSession(endpoint, id)))) {
    return { ok: false, code: "not_live" };
  }
  const panes = new Map<string, ManagedTmuxPane>();
  for (const endpoint of matches) {
    const session = typeof endpoint.metadata?.tmuxSession === "string" ? endpoint.metadata.tmuxSession : endpoint.sessionId;
    if (!session || session.startsWith("flat-")) continue;
    const surface = await (deps.managedTmuxPane ?? findMarkedTmuxPane)(session, endpoint.pane).catch(() => null);
    if (!surface) continue;
    const key = JSON.stringify([surface.socketPath, surface.target]);
    const previous = panes.get(key);
    if (previous && previous.harness !== endpoint.harness) return { ok: false, code: "session_ambiguous" };
    panes.set(key, { ...surface, location: `tmux ${session} · ${surface.target}`,
      harness: endpoint.harness as "claude" | "codex",
      activity: endpoint.state === "waiting" || previous?.activity === "blocked" ? "blocked"
        : endpoint.state === "idle" && previous?.activity !== "busy" ? "idle" : "busy" });
  }
  if (panes.size > 1) return { ok: false, code: "session_ambiguous" };
  const pane = [...panes.values()][0];
  if (!pane) return null;
  if (await isOwnTmuxPane(pane, deps.ownTmuxPane)) return { ok: false, code: "not_live" };
  return { ok: true, pane };
}

function composerActivity(draft: string | null | undefined, activity: InPlaceActivity): InPlaceActivity {
  return draft === undefined ? "unknown" : draft ? "composing" : activity;
}

function tmuxHasAnswerGate(tail: string): boolean {
  return Boolean(parseContinuationDialog(tail).live || tmuxPaneTailBlockingHarnessDialog(tail));
}

async function readManagedTmuxComposer(pane: ManagedTmuxPane, deps: InPlaceReadDeps): Promise<
  { blocked: true } | { blocked: false; draft: string | null | undefined }
> {
  if (pane.activity === "blocked") return { blocked: true };
  const tail = await (deps.readTmuxTail ?? captureTmuxComposerTail)(pane.target, pane.socketPath).catch(() => null);
  if (tail && tmuxHasAnswerGate(tail)) return { blocked: true };
  return { blocked: false, draft: tail === null ? undefined : tmuxPaneTailComposerState(tail) };
}

async function deliverToManagedTmux(
  input: { sessionId: string; harness: string | null; body: string },
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery | null> {
  const found = await findManagedTmuxCandidate(input, deps);
  if (!found?.ok) return found;
  const { pane } = found;
  const { body } = input;
  const place = { via: "tmux" as const, location: pane.location };
  const composer = await readManagedTmuxComposer(pane, deps);
  if (composer.blocked) return { ok: false, code: "session_blocked", ...place };
  const { draft } = composer;
  if (draft === undefined) return { ok: false, code: "in_place_failed", ...place, nothingSent: true,
    detail: "Cannot observe the tmux composer; unsent text could be overwritten. Nothing was typed." };
  if (draft) return { ok: false, code: "busy", ...place, detail: "The composer holds unsent text. Nothing was typed." };
  return typeAt(place, before, async () => {
    if (deps.promptTmux) return deps.promptTmux(pane.target, body);
    const result = await sendTmuxPrompt(pane.target, body, buildTmuxDispatchStrategy(pane.harness, body), pane.socketPath);
    if (!result.submitted) throw new Error("the pane did not accept the prompt");
  });
}

export async function deliverInPlace(
  input: {
    sessionId: string;
    harness?: string | null;
    body: string;
    requireExactHarness?: boolean;
    mode?: "submit" | "steer" | "draft" | "queue";
    /** An explicit Codex submit may open a stopped thread in the desktop app. */
    openAppIfNeeded?: boolean;
    /** When false (e.g. protocol-only mesh peers), refuse desktop GUI and Scout Computer fallback. */
    allowGuiFallback?: boolean;
    beforeKeystroke?: BeforeKeystroke;
  },
  deps: DeliverInPlaceDeps = {},
): Promise<InPlaceDelivery> {
  const { sessionId, body } = input;
  const before = input.beforeKeystroke;
  const harness = input.harness?.trim().toLowerCase() || null;

  // Draft is deliberately handled before any terminal or Accessibility actuator.
  // A missing harness must not accidentally turn a draft into a submitted prompt.
  if (input.mode === "draft") {
    if (harness !== "codex") return { ok: false, code: "draft_unsupported", detail: "Draft mode requires --harness codex and an app-held thread; nothing was sent." };
    const held = await (deps.codexHeldByApp ?? codexThreadHeldByChatGPTApp)(sessionId).catch(() => false);
    if (!held) return { ok: false, code: "not_live" };
    try {
      await (deps.draftCodexApp ?? draftCodexApp)(sessionId, body);
      return { ok: true, delivered: "draft", via: "scout-app", location: "the ChatGPT app’s Codex composer (not sent)" };
    } catch (error) {
      return { ok: false, code: "in_place_failed", via: "scout-app", location: "the ChatGPT app’s Codex composer", detail: errorText(error) };
    }
  }

  // `codex queue` appends directly to `$CODEX_HOME/queue_1.sqlite` without GUI keystrokes
  // or Accessibility permission; the Codex / ChatGPT desktop app drains it when the thread idles.
  if (input.mode === "queue") {
    if (!isCodexHarness(harness)) {
      return {
        ok: false,
        code: "in_place_failed",
        via: "codex-queue",
        location: "Codex thread queue",
        nothingSent: true,
        detail: "Queue mode requires --harness codex; nothing was sent.",
      };
    }
    const place = { via: "codex-queue" as const, location: "Codex thread queue" };
    try {
      await before?.(place);
    } catch (error) {
      return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
    }
    const queueFn = deps.queueCodexThread ?? (await import("../harness-adapter/codex-queue.js")).queueCodexThreadMessage;
    const queued = await queueFn(sessionId, body);
    if (queued.ok) {
      return { ok: true, ...place };
    }
    return {
      ok: false,
      code: "in_place_failed",
      ...place,
      nothingSent: queued.code !== "queue_failed",
      detail: queued.message,
    };
  }

  const openCodex = input.openAppIfNeeded === true && harness === "codex";
  if (harness === "codex" && !(deps.ownSessionIds ?? []).includes(sessionId)) {
    const loaded = await (deps.inspectLoadedCodexThread ?? inspectLoadedCodexThread)(sessionId).catch(() => null);
    if (loaded) {
      const place = { via: "codex-daemon" as const, location: "Codex managed daemon" };
      if (loaded.state === "blocked") return { ok: false, code: "session_blocked", ...place };
      if (input.mode === "steer") {
        if (loaded.state !== "active") {
          return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: "No active turn to steer in Codex managed daemon." };
        }
        try {
          await before?.(place);
        } catch (error) {
          return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
        }
        const steered = await (deps.steerLoadedCodexThread ?? steerLoadedCodexThread)(sessionId, loaded.turnId, body);
        if (steered.status === "accepted") return { ok: true, ...place };
        return {
          ok: false,
          code: "in_place_failed",
          ...place,
          detail: steered.detail ?? `Codex managed daemon steer returned ${steered.status}.`,
          ...(steered.status === "changed" || steered.status === "refused" ? { nothingSent: true as const } : {}),
        };
      }
      try {
        await before?.(place);
      } catch (error) {
        return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
      }
      const sent = await (deps.sendToLoadedCodexThreadDetailed ?? sendToLoadedCodexThreadDetailed)(sessionId, loaded, body);
      if (sent.status === "accepted") return { ok: true, ...place };
      return {
        ok: false,
        code: "in_place_failed",
        ...place,
        detail: sent.detail ?? `Codex managed daemon send returned ${sent.status}.`,
        ...(sent.status === "changed" || sent.status === "refused" ? { nothingSent: true as const } : {}),
      };
    }
  }
  const gathered = await gatherInPlaceCandidates({
    sessionId, harness, requireExactHarness: input.requireExactHarness || openCodex,
  }, deps);
  if (!gathered.ok) return { ok: false, code: gathered.code };
  const { candidates } = gathered;

  if (
    (!harness || isAntigravityHarness(harness))
    && candidates.antigravityLock?.heldByDesktopApp
    && !(deps.ownSessionIds ?? []).includes(sessionId)
  ) {
    const askFn = deps.askAntigravityApp ?? (await loadAntigravitySocketModule()).askAntigravityApp;
    const ping = await askFn({ op: "ping" }).catch(() => null);
    if (ping?.ok) {
      return deliverToAntigravityApp(sessionId, body, candidates, deps, before);
    }
    return {
      ok: false,
      code: "in_place_failed",
      via: "antigravity-app",
      location: ANTIGRAVITY_APP_LOCATION,
      nothingSent: true,
      detail: "This conversation is open in Antigravity App. Enable the Scout plugin in Antigravity App to message it in place, or close it there to resume headlessly.",
    };
  }

  for (const host of deps.order ?? resolveInPlaceOrder()) {
    if (host === "herdr" && candidates.herdr) return promptHerdrCandidate(candidates.herdr, body, deps, before);
    if (host === "orca" && candidates.orca) return promptOrcaCandidate(candidates.orca, body, deps, before);
    if (host === "rex" && candidates.rex) return promptRexCandidate(candidates.rex, body, deps, before);
    if (host === "tmux" && candidates.tmux) {
      const { target, location } = candidates.tmux;
      // Checked again here, just before the paste: a person may have started
      // typing since the probe.
      const draft = await tmuxDraft(target, deps);
      if (draft === undefined) return {
        ok: false, code: "in_place_failed", via: "tmux", location, nothingSent: true,
        detail: "Cannot observe the tmux composer; unsent text could be overwritten. Nothing was typed.",
      };
      if (draft) {
        return { ok: false, code: "busy", via: "tmux", location, detail: "The composer holds unsent text. Nothing was typed." };
      }
      return typeAt({ via: "tmux", location }, before, () => (deps.promptTmux ?? promptTmuxPane)(target, body));
    }
    if (host === "t3" && candidates.t3) return deliverToT3Thread(candidates.t3.threadId, body, candidates, deps, before);
    if (host === "channel" && candidates.channel) return deliverToClaudeChannel(sessionId, body, candidates, deps, before);
  }

  const managed = await deliverToManagedTmux({ sessionId, harness, body }, deps, before);
  if (managed) return managed;

  // The Codex desktop app shows one thread at a time, so text typed into its
  // composer goes to whichever thread is open. `deliverToCodexApp` opens the
  // exact thread by id and never types into an unidentified composer.
  if (harness === "codex") {
    const held = await (deps.codexHeldByApp ?? codexThreadHeldByChatGPTApp)(sessionId).catch(() => null);
    if (held === null && (input.requireExactHarness || openCodex)) return { ok: false, code: "session_runtime_unobserved" };
    if (!held && (!openCodex || candidates.held)) return { ok: false, code: "not_live" };
    const location = CODEX_APP_LOCATION;
    const via = "scout-computer" as const;
    if (input.allowGuiFallback === false) {
      return {
        ok: false,
        code: "in_place_failed",
        via,
        location,
        nothingSent: true,
        detail: "ui_policy_denied: In-place desktop GUI fallback is forbidden for this authority tier. Nothing was sent.",
      };
    }
    const activity = await (deps.codexActivity ?? codexActivity)(sessionId).catch(() => "unknown" as const);
    const isSteer = input.mode === "steer";
    if (activity === "unknown") {
      return { ok: false, code: "activity_unknown", via, location, detail: "Nothing submitted. Open the thread to reply manually, or queue with ask." };
    }
    if (!isSteer && activity !== "idle") {
      return { ok: false, code: "busy", via, location, detail: "Nothing submitted. Open the thread to reply manually, or queue with ask." };
    }
    const agent = await computerAgentCapabilities(deps.computerAgentCall);
    if (isSteer && activity !== "busy") return { ok: false, code: "in_place_failed", via, location, nothingSent: true, reason: "no_active_turn", detail: "The Codex thread has no active turn to steer. Nothing was sent." };
    const config = await (deps.codexDesktopConfig ?? readCodexDesktopConfig)();
    const enterBehavior = config.composerEnterBehavior;
    const needsCommand = enterBehavior === "cmdAlways" || (enterBehavior === "cmdIfMultiline" && body.includes("\n"));
    const plan = preflightCodexComposer(agent, body, { steer: isSteer, needsCommand });
    if (plan.refusal !== undefined) return { ok: false, code: "in_place_failed", via, location, nothingSent: true, detail: plan.refusal };
    const { strategy } = plan;
    if (strategy && strategy !== "send" && needsCommand) {
      return {
        ok: false, code: "in_place_failed", via, location, nothingSent: true,
        detail: "The Codex app is set to send with Cmd+Return, which this build cannot press. Update Scout Computer or send manually. Nothing was sent.",
      };
    }
    if (strategy === "send" || (strategy === "bound" && !deps.typeIntoCodexApp)) {
      if (isSteer && config.followUpQueueMode === "queue") {
        return {
          ok: false, code: "in_place_failed", via, location, nothingSent: true,
          detail: "The Codex app is set to queue follow-ups, so this would wait for the turn to end. Nothing was sent. Queue it with ask, or set follow-ups to steer in Codex settings.",
        };
      }
      return deliverToCodexApp({ sessionId, body, strategy, canBound: plan.canBound, enterBehavior, steer: isSteer, opening: !held }, { via, location }, deps, before);
    }
    if (isSteer) {
      if (deps.typeIntoCodexApp) {
        return typeAt({ via, location }, before, () => deps.typeIntoCodexApp!(sessionId, body));
      }
      return {
        ok: false,
        code: "in_place_failed",
        via,
        location,
        nothingSent: true,
        detail: "Mid-turn Codex desktop steering requires a Scout Computer with guarded composer support. Update Scout Computer. Nothing was sent.",
      };
    }
    if (strategy) return typeAt({ via, location }, before, () =>
      (deps.typeIntoCodexApp ?? ((id, words) => typeIntoCodexAppWithComputerAgent(id, words, deps, !held)))(sessionId, body));
    return { ok: false, code: "in_place_failed", via, location, nothingSent: true, detail: "Scout Computer isn't running, or this build can't submit a Codex composer. Nothing opened or submitted. Use draft mode, or send manually." };
  }

  // A plain terminal tab: only Claude Code records the process to type into.
  const order = deps.order ?? resolveInPlaceOrder();
  if (order.includes("terminal") && candidates.claude?.kind === "bg") {
    const job = await backgroundJob(sessionId, candidates, deps);
    if (!job) return { ok: false, code: "not_live" };
    const activity = await inPlaceHarnessActivity(sessionId, harness, candidates, deps)();
    const place = { via: "claude-attach" as const, location: job.location };
    if (activity === "blocked") return { ok: false, code: "session_blocked", ...place };
    if (activity !== "idle") return { ok: false, code: "busy", ...place, detail: "Claude is not idle." };
    return job.submit(body, before);
  }
  const desktopSessionId = order.includes("terminal") ? claudeDesktopSessionId(candidates.claude) : null;
  if (desktopSessionId && candidates.claude) {
    if (input.allowGuiFallback === false) {
      return {
        ok: false,
        code: "in_place_failed",
        via: "scout-computer",
        location: CLAUDE_APP_LOCATION,
        nothingSent: true,
        detail: "ui_policy_denied: In-place desktop GUI fallback is forbidden for this authority tier. Nothing was sent.",
      };
    }
    return deliverToClaudeApp(desktopSessionId, candidates.claude, body, deps, before, input.mode === "steer");
  }
  if (!order.includes("terminal") || candidates.terminalPid === null) return { ok: false, code: "not_live" };
  if (input.allowGuiFallback === false) {
    return {
      ok: false,
      code: "in_place_failed",
      via: "scout-computer",
      location: "terminal",
      nothingSent: true,
      detail: "ui_policy_denied: In-place desktop GUI fallback is forbidden for this authority tier. Nothing was sent.",
    };
  }
  const tty = await (deps.ttyForPid ?? ttyForPid)(candidates.terminalPid).catch(() => null);
  if (!tty) return { ok: false, code: "not_live" };
  // The sender's own tab: typing there would feed it its own words.
  const ownTty = await (deps.selfTty ?? callerTty)().catch(() => null);
  if (tty === ownTty) return { ok: false, code: "not_live" };
  // Without an agent that can type into the tab, the tab isn't reachable.
  if (!deps.typeIntoTty && !await computerAgentCan(TERMINAL_METHODS, deps.computerAgentCall)) return { ok: false, code: "not_live" };
  return typeWithEmptyComposer({ via: "scout-computer", location: `terminal ${tty}` }, deps, before, () =>
    (deps.typeIntoTty ?? ((target, words) => typeIntoTtyWithComputerAgent(target, words, deps.computerAgentCall)))(tty, body));
}

/**
 * A Claude session the desktop app runs. The app holds the process, so a copy
 * is never resumed beside it; Scout Computer types into the app's composer.
 */
async function deliverToClaudeApp(
  desktopSessionId: string,
  record: ClaudeSessionRecord,
  body: string,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
  allowBusy = false,
): Promise<InPlaceDelivery> {
  const place = { via: "scout-computer" as const, location: CLAUDE_APP_LOCATION };
  if (record.status === "waiting") return { ok: false, code: "session_blocked", ...place };
  if (!allowBusy && record.status === "busy") return { ok: false, code: "busy", ...place, detail: "The session is in a turn. Nothing was typed; send again when it finishes." };
  if (!deps.typeIntoClaudeApp && !await claudeDesktopRouteAvailable(deps.computerAgentCall)) {
    return { ok: false, code: "in_place_failed", ...place, nothingSent: true,
      detail: "Scout Computer isn't running, or this build can't drive the Claude app. Nothing was typed. Start Scout Computer, or send from the app." };
  }
  const transcriptPath = record.cwd ? claudeTranscriptPathForSession(record.cwd, record.sessionId) : null;
  try {
    await before?.(place);
  } catch (error) {
    return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
  }
  try {
    const input = { desktopSessionId, transcriptPath, body, ...(allowBusy ? { allowBusy: true } : {}) };
    if (deps.typeIntoClaudeApp) await deps.typeIntoClaudeApp(input);
    else await deliverToClaudeDesktop(input, {
      computerAgentCall: deps.computerAgentCall,
      claudeStatus: async () => (await (deps.findClaudeRecord ?? findLiveClaudeSession)(record.sessionId).catch(() => null))?.status,
      ...deps.claudeDesktop,
    });
    return { ok: true, ...place };
  } catch (error) {
    return {
      ok: false, code: "in_place_failed", ...place, detail: errorText(error),
      ...(error instanceof ClaudeDesktopDeliveryError && error.nothingSent ? { nothingSent: true as const } : {}),
    };
  }
}

function t3Location(threadId: string): string {
  return `T3 Code thread ${threadId.replace(/^mcp:/u, "").slice(0, 8)}`;
}

/**
 * `t3 thread send` adds the words to the thread as the operator's next
 * message: T3 shows them in the thread, and a busy thread takes them as its
 * next turn without interrupting. No composer is touched. A thread waiting on
 * a permission or a question is refused, as with the channel: the operator
 * answers that in T3 first.
 */
async function deliverToT3Thread(
  threadId: string,
  body: string,
  candidates: Candidates,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const place = { via: "t3" as const, location: t3Location(threadId) };
  if (candidates.claude?.status === "waiting") return { ok: false, code: "session_blocked", ...place };
  return typeAt(place, before, () => (deps.promptT3 ?? promptT3Thread)(threadId, body));
}

/** The installer's default place, unless OPENSCOUT_T3_BIN names another. */
function t3Binary(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.OPENSCOUT_T3_BIN?.trim();
  if (named) return named;
  const installed = env.HOME ? `${env.HOME}/.local/bin/t3` : null;
  return installed && existsSync(installed) ? installed : "t3";
}

async function promptT3Thread(threadId: string, body: string): Promise<void> {
  await execSystemFile(t3Binary(), ["thread", "send", threadId, body], {
    timeoutMs: 15_000,
    maxStdoutBytes: 64 * 1024,
  });
}

function channelLocation(sessionId: string): string {
  return `Claude channel ${sessionId.slice(0, 8)}`;
}

/**
 * The channel puts the words beside the conversation, not in the composer, so
 * no composer read is needed and a busy turn takes them at its next step. A
 * session sitting at a permission prompt or a question is still refused: the
 * operator answers that first.
 */
async function deliverToClaudeChannel(
  sessionId: string,
  body: string,
  candidates: Candidates,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const place = { via: "claude-channel" as const, location: channelLocation(sessionId) };
  if (candidates.claude?.status === "waiting") return { ok: false, code: "session_blocked", ...place };
  try {
    await before?.(place);
  } catch (error) {
    return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
  }
  const reply = await claudeChannel(deps)({ op: "deliver", sessionId, body, expectedHostPid: candidates.claude?.pid })
    .catch((error): ClaudeChannelReply => ({ ok: false, code: "channel_no_answer", message: errorText(error) }));
  if (reply.ok) {
    if (reply.sessionId !== sessionId || reply.hostPid !== candidates.claude?.pid) {
      return { ok: false, code: "in_place_failed", ...place, detail: "The channel owner changed. Verify delivery before retrying." };
    }
    return { ok: true, ...place };
  }
  return {
    ok: false,
    code: "in_place_failed",
    ...place,
    detail: reply.message,
    // Only silence after the words were written leaves them possibly delivered.
    ...(reply.code === "channel_no_answer" ? {} : { nothingSent: true as const }),
  };
}

function claudeChannel(deps: DeliverInPlaceDeps): NonNullable<DeliverInPlaceDeps["askClaudeChannel"]> {
  return deps.askClaudeChannel ?? ((request) => askClaudeChannel(request));
}

async function deliverToAntigravityApp(
  sessionId: string,
  body: string,
  candidates: Candidates,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const place = { via: "antigravity-app" as const, location: ANTIGRAVITY_APP_LOCATION };
  const act = await inPlaceHarnessActivity(sessionId, ANTIGRAVITY_HARNESS, candidates, deps)();
  if (act === "blocked") {
    return {
      ok: false,
      code: "session_blocked",
      ...place,
      nothingSent: true,
      detail: "This conversation is waiting on a question or step confirmation in Antigravity App.",
    };
  }
  try {
    await before?.(place);
  } catch (error) {
    return { ok: false, code: "in_place_failed", ...place, nothingSent: true, detail: errorText(error) };
  }
  // Default is always immediate steer (`--as-user`) into the open Desktop conversation.
  const askFn = deps.askAntigravityApp ?? (await loadAntigravitySocketModule()).askAntigravityApp;
  const reply = await askFn({
    op: "deliver",
    sessionId,
    body,
    asUser: true,
  }).catch((error): AntigravityAppReply => ({
    ok: false,
    code: "bridge_no_answer",
    message: errorText(error),
  }));
  if (reply.ok) {
    return { ok: true, ...place };
  }
  return {
    ok: false,
    code: "in_place_failed",
    ...place,
    detail: reply.message,
    ...(reply.code === "bridge_no_answer" ? {} : { nothingSent: true as const }),
  };
}

async function promptHerdrCandidate(
  pane: HerdrPaneMatch,
  body: string,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const location = `Herdr ${pane.session} · ${pane.paneId}`;
  if (pane.status === "blocked") return { ok: false, code: "session_blocked", via: "herdr", location };
  return typeWithEmptyComposer({ via: "herdr", location }, deps, before, () => (deps.promptHerdr ?? promptHerdrPane)(pane, body));
}

async function promptOrcaCandidate(
  terminal: { terminalHandle: string; paneKey: string | null },
  body: string,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const agents = terminal.paneKey
    ? await (deps.readOrcaAgents ?? readOrcaAgents)().catch(() => [])
    : [];
  const agent = agents.find((entry) => entry.paneKey === terminal.paneKey) ?? null;
  const where = agent?.worktreePath?.split("/").filter(Boolean).slice(-2).join("/") ?? null;
  const location = `Orca ${where ? `${where} · ` : ""}${terminal.terminalHandle}`;
  // blocked is a permission prompt; waiting is the agent asking a question.
  // Either way the composer isn't taking a new turn.
  if (agent?.state === "blocked" || agent?.state === "waiting") {
    return { ok: false, code: "session_blocked", via: "orca", location };
  }
  return typeWithEmptyComposer({ via: "orca", location }, deps, before, () => (deps.promptOrca ?? sendOrcaPrompt)(terminal.terminalHandle, body));
}

async function promptRexCandidate(
  rex: { blockId: string; sessionId: string | null; pid: number; harness: string },
  body: string,
  deps: DeliverInPlaceDeps,
  before?: BeforeKeystroke,
): Promise<InPlaceDelivery> {
  const location = `Rex ${rex.blockId}`;
  const surface = await (deps.resolveRexBlock ?? resolveRexBlockSurface)(rex.blockId).catch(() => null);
  if (!surface) {
    return {
      ok: false,
      code: "in_place_failed",
      via: "rex",
      location,
      nothingSent: true,
      detail: "Could not resolve the Rex block surface. Nothing was typed.",
    };
  }
  return typeAt({ via: "rex", location }, before, () =>
    (deps.promptRex ?? sendRexPrompt)(surface, rex.pid, rex.harness, body));
}

export async function findHerdrPaneForSession(sessionId: string, harness?: string | null): Promise<HerdrPaneMatch | null> {
  const matches: HerdrPaneMatch[] = [];
  const sessions = await readHerdrSessions({ maxAgeMs: 0 });
  for (const session of sessions) {
    if (!session.running) continue;
    const topology = await readHerdrTopology(session.name).catch(() => null);
    if (!topology?.running) continue;
    for (const workspace of topology.workspaces) {
      for (const tab of workspace.tabs) {
        for (const pane of tab.panes) {
          if (pane.agentSession?.value === sessionId) {
            const match = { session: session.name, paneId: pane.paneId, status: pane.agentStatus ?? null,
              harness: pane.agentSession.agent, sessionKind: pane.agentSession.kind };
            if (!harness) return match;
            matches.push(match);
          }
        }
      }
    }
  }
  const exact = matches.filter(match => match.harness === harness && match.sessionKind === "id");
  if (exact.length > 1) throw new Error("session_ambiguous: multiple Herdr panes report this native session and harness");
  // Return an unmatched observation for strict callers to refuse; absence of
  // matching identity must not be confused with proof that nothing is live.
  return exact[0] ?? matches[0] ?? null;
}

async function locateProcessHost(pid: number): Promise<ProcessHostLocation | null> {
  return innermostProcessHost(await readProcessHostEnv(pid));
}

async function promptHerdrPane(match: HerdrPaneMatch, body: string): Promise<void> {
  // `agent prompt` honors the pane's bracketed-paste mode and sends Enter as
  // one ordered submission; it refuses a pane sitting at an approval dialog.
  await execSystemFile("herdr", ["--session", match.session, "agent", "prompt", match.paneId, body], {
    timeoutMs: HERDR_TIMEOUT_MS,
    maxStdoutBytes: 64 * 1024,
  });
}

async function promptTmuxPane(target: string, body: string): Promise<void> {
  const result = await sendTmuxPrompt(target, body);
  if (!result.submitted) throw new Error("the pane did not accept the prompt");
}

const TMUX_COMPOSER_TAIL_LINES = 40;

/** A failed capture cannot establish an empty composer. */
async function tmuxDraft(target: string, deps: InPlaceReadDeps): Promise<string | null | undefined> {
  return await (deps.tmuxComposerDraft ?? readTmuxComposerDraft)(target).catch(() => undefined);
}

export async function readTmuxComposerDraft(target: string): Promise<string | null | undefined> {
  return tmuxPaneTailComposerState(await captureTmuxComposerTail(target));
}

async function captureTmuxComposerTail(target: string, socketPath?: string): Promise<string> {
  // `-e` keeps the escape sequences, which tell typed text from a suggestion.
  const { stdout } = await execSystemFile("tmux", [
    ...(socketPath ? ["-S", socketPath] : []),
    "capture-pane", "-p", "-e", "-t", target, "-S", `-${TMUX_COMPOSER_TAIL_LINES}`,
  ], { timeoutMs: 2_000, maxStdoutBytes: 256 * 1024 });
  return stdout;
}

/**
 * The terminal the caller runs in. A harness's tool commands and MCP servers
 * often have no tty of their own, so walk up to the first ancestor that does
 * — the agent process sitting in the tab.
 */
async function callerTty(): Promise<string | null> {
  let pid = process.pid;
  for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
    const { stdout } = await execSystemFile("ps", ["-p", String(pid), "-o", "ppid=,tty="], { timeoutMs: 2_000, maxStdoutBytes: 1024 });
    const [ppid, tty] = stdout.trim().split(/\s+/u);
    if (tty && tty !== "??" && tty !== "?") return tty.startsWith("tty") ? tty : `tty${tty}`;
    pid = Number(ppid);
    if (!Number.isInteger(pid)) return null;
  }
  return null;
}

async function ttyForPid(pid: number): Promise<string | null> {
  const { stdout } = await execSystemFile("ps", ["-p", String(pid), "-o", "tty="], { timeoutMs: 2_000, maxStdoutBytes: 1024 });
  const tty = stdout.trim();
  if (!tty || tty === "??") return null;
  return tty.startsWith("tty") ? tty : `tty${tty}`;
}

const CODEX_DESKTOP_PROCESS = /(?:^|\/)(?:Codex|ChatGPT)\.app\//u;
const CODEX_LOCK_CANDIDATE_PROCESS = /(?:codex|chatgpt)/iu;
const CODEX_APP_OPEN_SETTLE_MS = 1_200;
const CODEX_APP_OPEN_TIMEOUT_MS = 8_000;

function codexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

/** Filters `ps -Ao pid=,command=` output to processes that can hold a Codex thread writer lock. */
export function parseCodexLockCandidates(psOutput: string): Map<number, string> {
  const candidates = new Map<number, string>();
  for (const line of psOutput.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2]!.trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!CODEX_LOCK_CANDIDATE_PROCESS.test(command)) continue;
    candidates.set(pid, command);
  }
  return candidates;
}

/**
 * Codex takes a per-thread writer lock under ~/.codex/thread-writer-locks.
 * Each holder is a process with the thread open, with its command line.
 */
export async function codexThreadLockHolders(sessionId: string): Promise<Array<{ pid: number; command: string }>> {
  if (!/^[0-9a-f-]{16,}$/iu.test(sessionId)) return [];
  const lock = join(codexHome(), "thread-writer-locks", `${sessionId}.lock`);
  try { await stat(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  // Scope lsof to Codex/ChatGPT processes: scanning every open descriptor on macOS takes ~2s per call.
  // Electron/Chromium renderer command lines easily exceed 512 KiB in aggregate, so budget 4 MiB.
  let candidates: Map<number, string> | null = null;
  try {
    const { stdout } = await execSystemFile("ps", ["-Ao", "pid=,command="], { timeoutMs: 4_000, maxStdoutBytes: 4 * 1024 * 1024 });
    candidates = parseCodexLockCandidates(stdout);
    if (candidates.size === 0) return [];
  } catch {
    candidates = null;
  }

  const lsofArgs = candidates
    ? ["-nP", "-a", "-p", [...candidates.keys()].join(","), "-t", lock]
    : ["-nP", "-t", lock];
  let pids: string[] = [];
  try {
    const { stdout } = await execSystemFile("lsof", lsofArgs, { timeoutMs: 3_000, maxStdoutBytes: 4 * 1024 });
    pids = stdout.split(/\s+/u).filter(Boolean);
  } catch (error) {
    const failure = error as { exitCode?: number; stderr?: string };
    if (failure.exitCode === 1 && !failure.stderr?.trim()) return [];
    throw error;
  }
  const holders: Array<{ pid: number; command: string }> = [];
  for (const pidStr of pids) {
    const pid = Number(pidStr);
    const knownCommand = candidates?.get(pid);
    if (knownCommand !== undefined) {
      holders.push({ pid, command: knownCommand });
      continue;
    }
    const { stdout } = await execSystemFile("ps", ["-p", pidStr, "-o", "command="], { timeoutMs: 2_000, maxStdoutBytes: 16 * 1024 });
    const command = stdout.trim();
    if (!command) {
      throw new Error(`Could not observe command line for Codex lock holder pid ${pidStr}.`);
    }
    holders.push({ pid, command });
  }
  return holders;
}

/** A Scout-owned writer belongs to normal broker delivery. Classify each
 * holder separately so a different process can still own a visible surface. */
export function codexLockHost(sessionId: string, holder: { pid: number; command: string }): "scout" | "desktop" | "terminal" | "unknown" {
  if (ownsCodexThreadProcess(sessionId, holder.pid)) return "scout";
  if (!holder.command.trim()) return "unknown";
  return CODEX_DESKTOP_PROCESS.test(holder.command) ? "desktop" : "terminal";
}

/** Codex processes with the thread open in a terminal, not in the ChatGPT app. */
export async function codexThreadHolderPids(sessionId: string): Promise<number[]> {
  return (await codexThreadLockHolders(sessionId))
    .filter((holder) => codexLockHost(sessionId, holder) === "terminal" && Number.isInteger(holder.pid))
    .map((holder) => holder.pid);
}

/** ChatGPT.app and Codex.app are both desktop holders; the export keeps its old name. */
export async function codexThreadHeldByChatGPTApp(sessionId: string): Promise<boolean> {
  return (await codexThreadLockHolders(sessionId)).some((holder) => codexLockHost(sessionId, holder) === "desktop");
}

/** The URL handler fills the composer; no Accessibility grant or Return key. */
async function draftCodexApp(sessionId: string, body: string): Promise<void> {
  const link = `codex://threads/${encodeURIComponent(sessionId)}?prompt=${encodeURIComponent(body)}`;
  await execSystemFile("open", ["-u", link], { timeoutMs: 5_000, maxStdoutBytes: 4 * 1024 });
}

/** Opens the thread by id. Without a prompt the link leaves the composer alone. */
async function openCodexThread(sessionId: string): Promise<void> {
  await execSystemFile("open", ["-u", `codex://threads/${encodeURIComponent(sessionId)}`], { timeoutMs: 5_000, maxStdoutBytes: 4 * 1024 });
}

/** How long a held ask is retried; `invoke.ts` gives up after the same time. */
const CODEX_APP_RETRY_MS = 30 * 60_000;

/** After a refusal on the opened thread, how long before Scout may bring it forward again. */
const CODEX_APP_REOPEN_COOLDOWN_MS = 5 * 60_000;

export type CodexAppState = {
  /** The last delivery's hold on the app. There is one window, so they take turns. */
  turn: Promise<unknown>;
  /** Text Scout put in a thread's composer and did not submit, by thread, with the transcript's size at the time.
   * `retryUntil` is set when the caller will try the same message again; only then does a copy a person sent count as it. */
  unsent: Map<string, { body: string; offset: number; retryUntil: number }>;
  /** Threads that were opened and refused, with the refusal and when to try again. */
  refused: Map<string, { until: number; refusal: InPlaceDelivery }>;
};

export const newCodexAppState = (): CodexAppState => ({ turn: Promise.resolve(), unsent: new Map(), refused: new Map() });
const sharedCodexAppState = newCodexAppState();

type CodexAppSubmission = {
  sessionId: string;
  body: string;
  steer: boolean;
  opening: boolean;
  strategy: "send" | "bound";
  canBound: boolean;
  enterBehavior: CodexDesktopConfig["composerEnterBehavior"];
};

/** Serialize composer checks, navigation and submission, but not transcript confirmation. */
async function deliverToCodexApp(
  input: CodexAppSubmission,
  place: { via: "scout-computer"; location: string },
  deps: DeliverInPlaceDeps,
  before: BeforeKeystroke | undefined,
): Promise<InPlaceDelivery> {
  const { sessionId, body, steer } = input;
  const state = deps.codexAppState ?? sharedCodexAppState;
  const refuse = (detail: string): InPlaceDelivery => ({ ok: false, code: "in_place_failed", ...place, nothingSent: true, detail });

  const transcript = await (deps.findCodexTranscript ?? findCodexTranscript)(sessionId).catch(() => null);
  if (!transcript) return refuse("Cannot find the thread's transcript, so a delivery could not be confirmed. Nothing was sent.");

  const submitting = state.turn.then(() => submitInCodexApp({ ...input, transcript }, place, deps, state, before));
  state.turn = submitting.catch(() => undefined);
  const submitted = await submitting;
  if (!("offset" in submitted)) return submitted;

  if (!await waitForBlindUserMessage({
    transcriptPath: transcript, afterByteOffset: submitted.offset, expectedBody: body, adapterType: "codex", timeoutMs: deps.codexConfirmMs ?? TRANSCRIPT_CONFIRM_MS,
  })) return {
    ok: false, code: "in_place_failed", ...place,
    nothingSent: false,
    detail: steer
      ? "The thread has not recorded the message yet. Codex may record a steer only when its current step ends. Check the thread before sending it again."
      : "The thread did not record the message. Check the thread before retrying.",
  };
  return { ok: true, ...place };
}

async function submitInCodexApp(
  input: CodexAppSubmission & { transcript: string },
  place: { via: "scout-computer"; location: string },
  deps: DeliverInPlaceDeps,
  state: CodexAppState,
  before: BeforeKeystroke | undefined,
): Promise<InPlaceDelivery | { offset: number }> {
  const { sessionId, body, steer, opening } = input;
  const refuse = (detail: string): InPlaceDelivery => ({ ok: false, code: "in_place_failed", ...place, nothingSent: true, detail });
  const settle = () => new Promise((resolve) => setTimeout(resolve, deps.codexAppSettleMs ?? CODEX_APP_OPEN_SETTLE_MS));
  const heldByApp = () => (deps.codexHeldByApp ?? codexThreadHeldByChatGPTApp)(sessionId);

  const wrongWindow = refuse("The active Codex window does not match the target thread (wrong_window). Nothing was sent.");
  // Null when the composer is free. Matching text is Scout's own only when it
  // was left in this thread and nowhere else; otherwise it is a person's draft.
  const occupied = async (targetTitle?: string): Promise<InPlaceDelivery | null> => {
    const seen = await inspectComputerAgentComposer({ bundleId: CODEX_APP_BUNDLE_ID, sessionId }, deps.computerAgentCall);
    if (!seen.ok) return refuse(`Cannot read the Codex composer, so unsent text could be lost. Nothing was sent. ${seen.error ?? ""}`.trim());
    if (seen.modalBlocked) return { ok: false, code: "session_blocked", ...place, nothingSent: true };
    if (seen.windowCount !== 1) return refuse(`${seen.windowCount ? "Multiple Codex windows are open" : "No Codex window is showing"} (ambiguous_window). Nothing was sent.`);
    if (!seen.composerCount) return refuse("No Codex composer is showing (composer_not_found). Nothing was sent.");
    if (seen.empty) {
      const title = seen.activeWindowTitle?.trim();
      if (targetTitle && (!title || /^(?:Codex|ChatGPT)$/iu.test(title) || !title.toLowerCase().includes(targetTitle.toLowerCase()))) {
        return wrongWindow;
      }
      return null;
    }
    const left = state.unsent.get(sessionId);
    const ours = !expectedThreadTitle && left && [...state.unsent.values()].filter((other) => other.body === left.body).length === 1
      && (await (deps.computerAgentCall ?? callComputerAgent)("composer.focus", { bundleId: CODEX_APP_BUNDLE_ID, text: left.body }, { timeoutMs: 15_000 }).catch(() => null))?.ok;
    return ours ? null : { ok: false, code: "busy", ...place, nothingSent: true, detail: "The Codex composer holds unsent text (user_draft_present). Nothing was sent." };
  };
  // Null while this thread is still the app's and in the state asked for.
  const moved = async (): Promise<InPlaceDelivery | null> => {
    if (!await heldByApp().catch(() => false)) return refuse("The Codex app no longer holds the thread. Nothing was sent.");
    const activity = await (deps.codexActivity ?? codexActivity)(sessionId).catch(() => "unknown" as const);
    if (activity === (steer ? "busy" : "idle")) return null;
    if (activity === "unknown") return { ok: false, code: "activity_unknown", ...place, nothingSent: true, detail: "Cannot tell whether the thread is mid-turn. Nothing was sent." };
    return steer
      ? { ok: false, code: "in_place_failed", ...place, nothingSent: true, reason: "no_active_turn", detail: "The Codex thread has no active turn to steer. Nothing was sent." }
      : { ok: false, code: "busy", ...place, nothingSent: true, detail: "The thread started a turn. Nothing was sent." };
  };

  // Someone in the thread may have sent the text Scout left there. That is the
  // delivery; typing it again would send it twice.
  const left = state.unsent.get(sessionId);
  if (left?.body === body && left.retryUntil > Date.now() && await waitForBlindUserMessage({
    transcriptPath: input.transcript, afterByteOffset: left.offset, expectedBody: body, adapterType: "codex", timeoutMs: 0,
  })) {
    state.unsent.delete(sessionId);
    return { ok: true, ...place, recordedAfter: left.offset };
  }

  // A waiting ask looks again every few seconds. Without this it would take
  // the app away from whoever is using it each time.
  const earlier = state.refused.get(sessionId);
  if (earlier && earlier.until > Date.now()) return earlier.refusal;
  state.refused.delete(sessionId);

  let offset: number;
  let expectedThreadTitle: string | undefined;
  try {
    if (input.strategy === "send") {
      // Resolve the title before navigation. Without it only the exact-text
      // prompt link can bind delivery to the requested thread.
      expectedThreadTitle = (deps.codexThreadTitle
        ? deps.codexThreadTitle(sessionId)
        : (await import("../tail/codex-source.js")).codexThreadTitle(codexHome(), sessionId))?.trim();
      if (!expectedThreadTitle && !input.canBound) {
        return refuse("Codex thread has no title to verify the target window; refusing guarded submission. Nothing was sent.");
      }
    }
    if (opening) {
      if ((await (deps.codexThreadPids ?? codexThreadHolderPids)(sessionId)).length > 0) return refuse("The thread acquired another writer. Nothing was opened.");
    } else {
      const typing = await occupied() ?? await moved();
      if (typing) return typing;
    }
    await (deps.openCodexThread ?? openCodexThread)(sessionId);
    const deadline = Date.now() + CODEX_APP_OPEN_TIMEOUT_MS;
    await settle();
    while (opening && Date.now() < deadline && !await heldByApp()) await new Promise((resolve) => setTimeout(resolve, 250));
    // A thread link can resolve before Electron updates the title. Only retry
    // an otherwise safe, empty composer, never a draft, modal or failed read.
    const titleDeadline = Date.now() + 2_000;
    let refusal = await occupied(expectedThreadTitle);
    for (let attempt = 0; refusal === wrongWindow && attempt < 10 && Date.now() < titleDeadline; attempt++) {
      await new Promise(resolve => setTimeout(resolve, Math.min(200, deps.codexAppSettleMs ?? 200)));
      refusal = await occupied(expectedThreadTitle);
    }
    if (refusal) {
      const until = Date.now() + CODEX_APP_REOPEN_COOLDOWN_MS;
      const wait = `Scout will not open this thread again before ${new Date(until).toLocaleTimeString()}.`;
      state.refused.set(sessionId, { until, refusal: "detail" in refusal ? { ...refusal, detail: `${refusal.detail} ${wait}` } : refusal });
      return refusal;
    }
    offset = (await stat(input.transcript)).size;
    const changed = await moved();
    if (changed) return changed;
    await before?.(place);
  } catch (error) {
    return refuse(errorText(error));
  }

  if (expectedThreadTitle) {
    const sent = await sendComputerAgentComposer({
      bundleId: CODEX_APP_BUNDLE_ID, text: body, steer, enterBehavior: input.enterBehavior, expectedThreadTitle,
    }, deps.computerAgentCall);
    if (sent.ok) return { offset };
    // Only clean refusals may enter the retryable busy/session_blocked paths.
    if (!sent.nothingSent) return {
      ok: false, code: "in_place_failed", ...place, nothingSent: false,
      detail: `${sent.detail} Check the thread before retrying.`,
    };
    if (sent.code === "user_draft_present" || sent.code === "composer_busy") {
      return { ok: false, code: "busy", ...place, nothingSent: true, detail: sent.detail };
    }
    if (sent.code === "session_blocked") return { ok: false, code: "session_blocked", ...place, nothingSent: true, detail: sent.detail };
    return refuse(sent.detail);
  }

  let stopped: InPlaceDelivery | null = null;
  try {
    state.unsent.set(sessionId, { body, offset: left?.body === body && left.retryUntil > Date.now() ? left.offset : offset, retryUntil: 0 });
    await (deps.draftCodexApp ?? draftCodexApp)(sessionId, body);
    await settle();
    await submitComputerAgentComposer(body, async () => {
      stopped = await moved();
      if (stopped) throw new Error("The thread changed before Return.");
      // From here Return may be pressed, so the text can no longer be claimed.
      state.unsent.delete(sessionId);
    }, deps.computerAgentCall);
    return { offset };
  } catch (error) {
    let refusal = stopped as InPlaceDelivery | null;
    const kept = state.unsent.get(sessionId);
    if (refusal && !refusal.ok && (refusal.code === "busy" || refusal.code === "activity_unknown")) {
      if (kept && !steer) kept.retryUntil = Date.now() + CODEX_APP_RETRY_MS;
      // The prompt link already wrote the draft. The ledger must not reclaim it as untouched.
      refusal = { ...refusal, nothingSent: false };
    }
    if (refusal && "detail" in refusal) return { ...refusal, detail: `${refusal.detail} The text is still in the thread's composer.` };
    return { ok: false, code: "in_place_failed", ...place, detail: errorText(error) };
  }
}

/** For a Scout Computer that cannot read a composer; it cannot detect a draft. */
async function typeIntoCodexAppWithComputerAgent(
  sessionId: string,
  body: string,
  deps: DeliverInPlaceDeps,
  opening: boolean,
): Promise<void> {
  // The bridge holds no Accessibility grant. The link and the transcript need
  // none; focus and Return use the Scout Computer agent's grant.
  const transcript = await (deps.findCodexTranscript ?? findCodexTranscript)(sessionId);
  if (!transcript) throw new Error("Cannot verify the target transcript; use draft mode instead.");
  const offset = (await stat(transcript)).size;

  // 1. The app's own thread link picks the thread by id and fills its
  //    composer. `-u` keeps `open` a plain URL open; a lone argument is
  //    rerouted to scoutd's file-reveal verb, which refuses URLs.
  if (opening && (await (deps.codexThreadPids ?? codexThreadHolderPids)(sessionId)).length > 0) {
    throw new Error("The thread acquired another writer; nothing opened. Reply from that session instead.");
  }
  await (deps.draftCodexApp ?? draftCodexApp)(sessionId, body);
  const deadline = Date.now() + CODEX_APP_OPEN_TIMEOUT_MS;
  await new Promise((resolve) => setTimeout(resolve, CODEX_APP_OPEN_SETTLE_MS));

  const heldByApp = () => (deps.codexHeldByApp ?? codexThreadHeldByChatGPTApp)(sessionId);
  const threadNotOpen = () => new Error("Codex did not open the target thread; nothing submitted. Check the app before retrying.");
  // Launching a cold app can take longer than switching an already open thread.
  while (!await heldByApp()) {
    if (!opening || Date.now() >= deadline) throw threadNotOpen();
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  // 2. The Scout Computer agent anchors on content and verifies it after focus;
  //    the runtime checks ownership and activity; the agent checks the composer
  //    once more just before Return. Scout.app's unguarded operation is never used.
  const requireIdle = async () => {
    if (await (deps.codexActivity ?? codexActivity)(sessionId) !== "idle") throw new Error("Thread is busy or activity is unknown; nothing submitted. Use draft mode or queue with ask.");
  };
  const beforeSubmit = async () => {
    if (!await heldByApp()) throw threadNotOpen();
    await requireIdle();
  };
  await requireIdle();
  await submitComputerAgentComposer(body, beforeSubmit, deps.computerAgentCall);

  // 3. Delivered means the thread recorded it, not that a key was pressed.
  if (!(await waitForBlindUserMessage({
    transcriptPath: transcript,
    afterByteOffset: offset,
    expectedBody: body,
    adapterType: "codex",
    timeoutMs: TRANSCRIPT_CONFIRM_MS,
  }))) {
    throw new Error("Return was pressed, but the thread didn't record the reply; inspect the transcript before retrying to avoid duplicates, or use draft mode");
  }
}

type CodexActivity = "idle" | "busy" | "unknown";

/** What one rollout line says about the turn: it began, it ended, nothing, or the line cannot be read. */
function codexLifecycle(line: string): "busy" | "idle" | "unreadable" | null {
  if (!line.trim()) return null;
  try {
    const row = JSON.parse(line);
    if (row.type !== "event_msg") return null;
    if (row.payload?.type === "task_started") return "busy";
    return ["task_complete", "turn_aborted"].includes(row.payload?.type) ? "idle" : null;
  } catch {
    return "unreadable";
  }
}

/** No heuristic based on assistant prose: only harness lifecycle events establish activity. */
export function codexActivityFromTranscript(text: string): CodexActivity {
  let state: CodexActivity = "unknown";
  for (const line of text.split("\n")) {
    const said = codexLifecycle(line);
    if (said === "unreadable") return "unknown"; // An incomplete append cannot establish idle.
    if (said) state = said;
  }
  return state;
}

const CODEX_ACTIVITY_TAILS = 16;
/** Each rollout's state so far, so a probe reads only what was appended since the last one. */
const codexActivityTails = new Map<string, { tail: LineTail; state: CodexActivity }>();

export async function codexActivityFromRollout(path: string): Promise<CodexActivity> {
  let entry = codexActivityTails.get(path);
  if (!entry) {
    if (codexActivityTails.size >= CODEX_ACTIVITY_TAILS) {
      codexActivityTails.delete(codexActivityTails.keys().next().value as string);
    }
    const fresh: { tail: LineTail; state: CodexActivity } = {
      // A rollout that was replaced is read again from its start.
      tail: openLineTail(path, 0, { onReplaced: () => { fresh.state = "unknown"; } }),
      state: "unknown",
    };
    entry = fresh;
    codexActivityTails.set(path, entry);
  }
  const reading = entry;
  const read = await reading.tail.read((line) => {
    const said = codexLifecycle(line);
    if (said) reading.state = said === "unreadable" ? "unknown" : said;
  });
  if (!read) {
    codexActivityTails.delete(path);
    return "unknown";
  }
  // A line still being written may be the start of a turn.
  return reading.state === "idle" && reading.tail.unfinished() ? "unknown" : reading.state;
}

/** @internal Shared by delivery and route inspection. */
export async function codexActivity(sessionId: string): Promise<CodexActivity> {
  const path = await findCodexTranscript(sessionId);
  return path ? codexActivityFromRollout(path) : "unknown";
}

const TRANSCRIPT_CONFIRM_MS = 8_000;

export async function findCodexTranscript(sessionId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{16,}$/iu.test(sessionId)) return null;
  const sessions = join(codexHome(), "sessions");
  const { stdout } = await execSystemFile("find", [sessions, "-name", `rollout-*-${sessionId}.jsonl`, "-print", "-quit"], {
    timeoutMs: 5_000,
    maxStdoutBytes: 4 * 1024,
  }).catch(() => ({ stdout: "" }));
  return stdout.trim() || null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
