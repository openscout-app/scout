/**
 * Scout Computer client: computer use on this host, through the Scout runtime.
 * Every call that reads or acts on another app is one request to the runtime's
 * /v1/host-agent/computer routes, under a lease the runtime holds. The runtime
 * keeps the connection to the Scout Computer agent and each lease's secret.
 * Nothing here starts a process, and a call that has no lease is refused.
 */
import { randomUUID } from "node:crypto";
import { resolveBrowserProfileProcess, type BrowserProfileProcess } from "../browser-use/scout-native.js";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  createComputerRuntimeRequest,
  HOSTS_COMPUTER_RPC_ROUTE,
  readComputerRuntimeCapabilitiesDetailed,
  requestComputerRuntime,
  type ComputerRuntimeAnswer,
  type ComputerRuntimeCapabilities,
  type ComputerRuntimeCapabilitiesResult,
  type ComputerRuntimeRequest,
  type ComputerRuntimeRequestOptions,
} from "./runtime-route.js";
import { describeComputerLeaseEnding, readComputerLease, type ComputerLeaseEnding } from "./lease-state.js";
import type {
  ComputerActKind,
  ComputerBuildInfo,
  ComputerClickOptions,
  ComputerLayerStatus,
  ComputerReceipt,
  ComputerStatus,
} from "@openscout/protocol";

export { createComputerRuntimeRequest, HOSTS_COMPUTER_RPC_ROUTE };
export * from "./lease-state.js";
export type {
  ComputerRuntimeAnswer,
  ComputerRuntimeCapabilities,
  ComputerRuntimeCapabilitiesResult,
  ComputerRuntimeRequest,
  ComputerRuntimeRequestOptions,
} from "./runtime-route.js";

const DEFAULT_AGENT_PORT = 4319;
/** Protocol version that ScoutComputerAgent requires alongside `authToken`. */
const AGENT_AUTH_PROTOCOL_VERSION = "2";

export type ScoutComputerOptions = {
  /** Mesh host name or node id. When set, calls route transparently through local POST /v1/hosts/computer/rpc. */
  host?: string;
  /** One request to the runtime's /v1/host-agent/computer routes. Defaults to the runtime on this machine (or /v1/hosts/computer/rpc when `host` is set). */
  runtimeRequestImpl?: ComputerRuntimeRequest;
  /**
   * The one token-only read `status` makes of the agent: `permissions.snapshot`.
   * Defaults to one request on its own connection, closed after the answer.
   */
  agentCallImpl?: ComputerAgentCall;
  /**
   * The running browser behind a Scout browser profile. Defaults to the managed
   * Chrome adapter's own lookup (the profile's SingletonLock).
   */
  browserProfileImpl?: (profile: string) => Promise<BrowserProfileProcess | null>;
  /** Clock, for tests. */
  now?: () => number;
  /** Sleep hook, for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Stat helper returning file mtime in ms, for build-drift checks and tests. */
  statMtimeMs?: (path: string) => Promise<number | null>;
  /**
   * How often the client looks at the leases it began to keep them alive
   * (see `renewLeases`). 0 turns the timer off. Default one minute; the timer
   * never keeps the process running.
   */
  keepAliveIntervalMs?: number;
};

/** What this process knows of a lease it began: what it names and how much time it has left. */
export type ComputerMissingPermission = "accessibility" | "screen_recording";

/**
 * Compact floating setup card URL understood by ScoutComputer (`ComputerSetupDeepLink.swift`).
 */
export function buildComputerSetupUrl(
  missing: readonly ComputerMissingPermission[],
  reason?: string,
): string {
  const unique = [...new Set(missing)];
  const params = new URLSearchParams();
  if (unique.length > 0) params.set("need", unique.join(","));
  const trimmed = reason?.trim().replace(/\s+/g, " ").slice(0, 140);
  if (trimmed) params.set("reason", trimmed);
  const query = params.toString();
  return query ? `scout-computer://setup?${query}` : "scout-computer://setup";
}

export type ComputerLeaseInfo = {
  leaseId: string;
  targets: string[];
  tiers: string[];
  /** The operator had not accepted the lease the last time this process heard. */
  pending: boolean;
  /** The agent screen this process opened or joined under the lease, if any. */
  screenId?: string;
  /** The agent-screen recording this process started under the lease and has not stopped. */
  recording?: { path?: string; screenId?: string; startedAt: number };
};

/**
 * Time left on a lease, as reported in each leased receipt (`data.leaseTime`).
 * Estimated here from Scout Computer's own limits (LEASE_LIMITS_SECONDS) and
 * the calls this process made: the host does not report them.
 */
export type ComputerLeaseTime = {
  /** Seconds until the idle limit ends the lease, without another read or act. */
  idleSecondsLeft: number;
  /** Seconds until the lease's maximum duration ends it, whatever is done. */
  maximumSecondsLeft: number;
  /** Whether this process keeps the lease alive by itself, and why: a recording runs, or the session is using it. */
  keptAlive: "recording" | "in_use" | false;
};

/** What a drive lease may touch. Bundle ids, or "agent-screen" for the agent's own screen. */
export type ComputerDriveScope = {
  targets?: string[];
  /** "read" (windows, UI tree, screenshots) and "act" (pointer, keys, text). Defaults to read. */
  tiers?: Array<"read" | "act">;
  /** "agent": the agent's own off-screen display (default). "live": the operator's screen. */
  screen?: "agent" | "live";
  /**
   * Put the runtime's drive token in the receipt. Only for a caller that must
   * hand it to another process (the CLI). The MCP tools never set this: the
   * token stays in the server's memory.
   */
  revealDriveToken?: boolean;
};

/** Who else may use an agent screen: nobody, watchers, or watchers and actors. */
export type ComputerScreenSharing = "private" | "watch" | "act";
/** What a second agent asks for on another agent's screen. */
export type ComputerScreenJoinRole = "watch" | "act";

/** A lease, and the drive token for it when the lease was begun through the runtime by another process. */
export type ComputerLeaseRef = { leaseId?: string; driveToken?: string };
/** The agent screen of a runtime lease. screenId is needed only by a process that did not open the screen itself. */
export type ComputerLayerRef = ComputerLeaseRef & { screenId?: string };

export const DRIVE_CONSENT_PENDING_NEXT = "The operator has been asked at the host. Wait for their answer on this lease with scua_drive_wait (CLI: scout computer drive wait --lease-id <id>), and do not begin another.";

export type ComputerDriveLeaseSummary = {
  leaseId: string;
  agent?: string;
  task?: string;
  mode?: string;
  status?: string;
  pointerControl?: boolean;
  /** Set on a lease the operator was asked about: what it may touch, and whether they have answered. */
  targets?: string[] | string;
  /** Kept as it was when the lease ends. Read a lease with `readComputerLease`, never by this alone. */
  consent?: string;
  /** Why the lease ended, as the host recorded it. */
  endReason?: string;
  outcome?: string;
  summary?: string;
  releasedAt?: string;
};

export type ComputerDriveStatus = {
  state: string;
  leases: ComputerDriveLeaseSummary[];
  /** The host has more leases than `leases` lists. A lease that is not listed is then unknown, not gone. */
  incomplete?: boolean;
  /** How many leases were left out. */
  omitted?: number;
  /** Leases the runtime held that ended and that the host no longer lists, with why. */
  recentlyEnded?: Array<{ leaseId: string } & ComputerLeaseEnding>;
};

/** An app, by bundle id or by pid. A display name is not taken: it is refused by name. */
export type ComputerTargetSelector = {
  bundleId?: string;
  pid?: number;
};

export const COMPUTER_RECORDING_CODECS = ["h264", "hevc", "prores"] as const;
export type ComputerRecordingCodec = (typeof COMPUTER_RECORDING_CODECS)[number];

export const COMPUTER_RECORDING_FPS = [24, 25, 30, 50, 60] as const;
export type ComputerRecordingFps = (typeof COMPUTER_RECORDING_FPS)[number];

export const COMPUTER_RECORDING_FIDELITIES = ["compact", "balanced", "studio", "master"] as const;
export type ComputerRecordingFidelity = (typeof COMPUTER_RECORDING_FIDELITIES)[number];

export type ComputerRecordingFidelityPreset = {
  readonly codec: ComputerRecordingCodec;
  readonly fps: ComputerRecordingFps;
  readonly width: number;
  readonly height: number;
  readonly label: string;
};

/**
 * Memory-aware recording presets for the off-screen Agent Screen.
 * Explicit `codec`, `fps`, `width`, or `height` passed by a caller overrides the preset field.
 */
export const COMPUTER_RECORDING_FIDELITY_PRESETS: Readonly<Record<ComputerRecordingFidelity, ComputerRecordingFidelityPreset>> = Object.freeze({
  compact: { codec: "hevc", fps: 24, width: 1024, height: 640, label: "Compact (memory-aware)" },
  balanced: { codec: "hevc", fps: 30, width: 1440, height: 900, label: "Balanced" },
  studio: { codec: "h264", fps: 60, width: 1440, height: 900, label: "Studio" },
  master: { codec: "prores", fps: 60, width: 1440, height: 900, label: "Master" },
});

export type ComputerRecordingOptions = {
  fidelity?: ComputerRecordingFidelity;
  codec?: ComputerRecordingCodec;
  fps?: ComputerRecordingFps;
};

export function resolveComputerRecordingOptions(
  opts: ComputerRecordingOptions & { width?: number; height?: number },
  includeSize: boolean,
): { codec?: ComputerRecordingCodec; fps?: ComputerRecordingFps; width?: number; height?: number } {
  const preset = opts.fidelity ? COMPUTER_RECORDING_FIDELITY_PRESETS[opts.fidelity] : undefined;
  const codec = opts.codec ?? preset?.codec;
  const fps = opts.fps ?? preset?.fps;
  const hasExplicitSize = opts.width !== undefined || opts.height !== undefined;
  const width = hasExplicitSize ? opts.width : includeSize ? preset?.width : undefined;
  const height = hasExplicitSize ? opts.height : includeSize ? preset?.height : undefined;
  return {
    ...(codec !== undefined ? { codec } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** How layer open names apps. `pid`, `windowId` and `windowTitle` are refused: an app is named by bundle id and all its open windows move. */
export type ComputerLayerOpenOptions = {
  bundleId?: string;
  pid?: number;
  width?: number;
  height?: number;
  pip?: boolean;
  windowId?: number;
  windowTitle?: string;
};

function agentUrlFor(port: number): string {
  return `ws://127.0.0.1:${port}`;
}

export const COMPUTER_PROGRAMMATIC_DIR = ".openscout/computer";
export const COMPUTER_USER_DIR = "Library/Application Support/Scout Computer";
const LEGACY_COMPUTER_DIR = "Library/Application Support/Computer";

export function computerProgrammaticRoot(env: NodeJS.ProcessEnv = process.env): string {
  const openscoutHome = env.OPENSCOUT_HOME?.trim() || env.SCOUT_HOME?.trim();
  if (openscoutHome) return resolvePath(openscoutHome, "computer");
  return resolvePath(homedir(), COMPUTER_PROGRAMMATIC_DIR);
}

export function defaultAgentCapabilityTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolvePath(computerProgrammaticRoot(env), "runtime/agent/capability-token");
}

function legacyAgentCapabilityTokenPath(): string {
  return resolvePath(homedir(), LEGACY_COMPUTER_DIR, "runtime/agent/capability-token");
}

/** Copy a capture to the path a caller asked for, making that path's folder first. */
async function copyCapture(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

async function readTrimmedToken(path: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path, "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the agent's capability token. The agent rewrites the file each time it
 * starts, so callers read it per request instead of caching it. Returns
 * undefined when the file is missing, unreadable, or empty (for example, on a
 * host without Scout Computer).
 */
export async function readAgentCapabilityToken(path: string): Promise<string | undefined> {
  const primary = await readTrimmedToken(path);
  if (primary) return primary;
  if (path === defaultAgentCapabilityTokenPath()) {
    return readTrimmedToken(legacyAgentCapabilityTokenPath());
  }
  return undefined;
}

/**
 * Adds `authToken` and `protocolVersion` to agent RPC params. Values that the
 * caller already set are kept. Without a token, params are returned unchanged.
 */
export function withAgentCapabilityToken(
  params: Record<string, string>,
  token: string | undefined,
): Record<string, string> {
  if (!token) return params;
  return {
    ...params,
    authToken: params.authToken ?? token,
    protocolVersion: params.protocolVersion ?? AGENT_AUTH_PROTOCOL_VERSION,
  };
}

/**
 * Scout Computer's own lease limits (ComputerDriveLeaseStore), in seconds. The
 * runtime does not enforce them; it uses them to explain an ended lease, and
 * clients use them to report time left and to keep a recording lease alive.
 *  - idle: a lease with no authorized read or act for this long ends. A
 *    drive touch (note) does not count.
 *  - maximum: a lease ends this long after it began, however much it is used.
 *  - pendingConsent: a lease the operator has not accepted in this time ends.
 *  - endedKept: an ended lease is forgotten this long after it ends.
 */
export const LEASE_LIMITS_SECONDS = Object.freeze({ idle: 600, maximum: 4 * 60 * 60, pendingConsent: 120, endedKept: 8 });

/** The host agent keeps at most this many characters of a lease's activity line. */
export const DRIVE_NOTE_MAX_CHARACTERS = 200;

/**
 * Makes a drive note safe for the one-line supervision HUD: control characters
 * and line breaks become spaces, runs of whitespace collapse, and the line is
 * cut to the length the host agent stores.
 */
export function normalizeDriveNoteLine(raw: string): { line: string; truncated: boolean } {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(cleaned), (part) => part.segment);
  if (characters.length <= DRIVE_NOTE_MAX_CHARACTERS) return { line: cleaned, truncated: false };
  return { line: characters.slice(0, DRIVE_NOTE_MAX_CHARACTERS).join("").trimEnd(), truncated: true };
}

export interface ScoutComputerClient {
  /** Remote capture paths belong to this host, not the caller's filesystem. */
  readonly remoteHost?: string;
  /** Restart verification must observe the current agent, even within the capability cache lifetime. */
  status(options?: { forceRefresh?: boolean }): Promise<ComputerStatus>;
  /** Ask the runtime to start Scout Computer on demand (subject to computer policy). */
  start?(options?: { wait?: boolean; timeoutMs?: number; agent?: string }): Promise<ComputerReceipt>;
  driveStatus(): Promise<{ connected: boolean } & ComputerDriveStatus>;
  /**
   * Begins a scoped lease through the runtime. `targets` is required: without
   * it the call is refused with `scoped_lease_required`.
   */
  driveBegin(options: {
    task: string;
    mode?: "background" | "attention";
    agent?: string;
    sessionId?: string;
    project?: string;
    watchBundleId?: string;
    /**
     * Join another agent's screen instead of opening one: the screen's id and
     * the role, both or neither. The lease's targets must name agent-screen
     * (and never any-app), with the read or act tier to watch and the act tier
     * to act.
     */
    joinScreen?: string;
    joinRole?: ComputerScreenJoinRole;
  } & ComputerDriveScope): Promise<ComputerReceipt>;
  driveRelease(options: { leaseId: string; outcome?: "done" | "failed" | "cancelled" | string; summary?: string; driveToken?: string }): Promise<ComputerReceipt>;
  /**
   * Waits (bounded) for a pending drive lease to be accepted or refused by the
   * operator at the host. Never approves or renews a lease.
   */
  driveWait?(options?: { timeoutMs?: number; pollIntervalMs?: number } & ComputerLeaseRef): Promise<ComputerReceipt>;
  driveNote(options: { line: string } & ComputerLeaseRef): Promise<ComputerReceipt>;
  /** Runtime-owned browser supervision lease keyed by (driverId, profile) with idle/max TTL and parallel cap. */
  browserLeaseAcquire?(options: {
    driverId: string;
    profile?: string;
    targetBundleId?: string;
    note: string;
    pip?: boolean;
    consentWaitMs?: number;
  }): Promise<{
    ok: boolean;
    unsupported?: boolean;
    reused?: boolean;
    leaseId?: string;
    screenId?: string;
    pip?: boolean;
    windowBounds?: { x: number; y: number; width: number; height: number };
    consent?: string;
    code?: string;
    error?: string;
    retryable?: boolean;
    next?: string;
    expiresAt?: number;
    idleExpiresAt?: number;
  }>;
  browserLeaseNote?(options: { driverId: string; profile?: string; note: string }): Promise<{ ok: boolean; unsupported?: boolean }>;
  browserLeaseRelease?(options: { driverId: string; profile?: string; outcome?: "done" | "failed" | "cancelled"; summary?: string }): Promise<{ ok: boolean; unsupported?: boolean }>;
  layerStatus(options?: ComputerLayerRef): Promise<ComputerLayerStatus>;
  /**
   * Opens the lease's own agent screen. `apps` (or `bundleId`) names up to four apps whose open windows
   * move there; they go back when the run ends. Each must be named on the lease.
   */
  layerOpen(options?: ComputerLayerOpenOptions & ComputerLayerRef & ComputerRecordingOptions & { apps?: string[]; profile?: string; sharing?: ComputerScreenSharing; record?: boolean }): Promise<ComputerReceipt>;
  /**
   * Starts or stops recording the lease's agent screen. Start answers with the
   * path the movie is written to; stop waits for the movie to be finished and
   * answers with its path, copied to `out` when given. The lease is kept alive
   * while the recording runs.
   */
  layerRecord(options: { action: "start" | "stop"; out?: string } & ComputerRecordingOptions & ComputerLayerRef): Promise<ComputerReceipt>;
  /** The lease this process would use for a call without a leaseId, or null. */
  currentLease?(): ComputerLeaseInfo | null;
  /**
   * Keeps alive the leases this process began that are in use: a recording
   * runs under them, or this process used them within the idle limit. A lease
   * is renewed by one authorized read (the agent screen's status, or the
   * window list of an app the lease names) once half its idle limit has gone
   * by. The maximum duration is never extended. Runs on a timer; tests call it.
   */
  renewLeases?(): Promise<Array<{ leaseId: string; renewed: boolean; code?: string }>>;
  /** Changes who else may use the agent screen this lease opened. Only for the opener. */
  layerShare(options: { sharing: ComputerScreenSharing } & ComputerLayerRef): Promise<ComputerReceipt>;
  /** Moves the named apps' open windows onto the lease's agent screen. */
  /** `profile` names Scout's own browser: only that browser process moves, never another instance of its app. */
  layerPlace(options: { apps?: string[]; profile?: string } & ComputerLayerRef): Promise<ComputerReceipt>;
  layerClose(options?: ComputerLayerRef): Promise<ComputerReceipt>;
  layerSnapshot(options?: { windowId?: number; full?: boolean; out?: string } & ComputerLayerRef): Promise<ComputerReceipt>;
  layerPip(options?: ComputerLayerRef): Promise<ComputerReceipt>;
  /** With no target: the host's window order, which needs no lease. With a target: that app's windows, under a lease. `raise` is refused. */
  listWindows(options?: ComputerTargetSelector & ComputerLeaseRef & { raise?: boolean }): Promise<ComputerReceipt>;
  /** One app's window, under a lease. A `region`, or a call with no app, is refused: no lease covers them. */
  screenshot(options?: ComputerTargetSelector & ComputerLeaseRef & {
    windowId?: number;
    region?: { x: number; y: number; width: number; height: number };
    outputPath?: string;
  }): Promise<ComputerReceipt>;
  /** Launches or brings forward an app (or a specific existing window by windowId), under a lease. `title` is refused. */
  focus(options: ComputerTargetSelector & ComputerLeaseRef & { windowId?: number; title?: string; launch?: boolean }): Promise<ComputerReceipt>;
  inspect(options: ComputerTargetSelector & ComputerLeaseRef & { windowId?: number }): Promise<ComputerReceipt>;
  /** Every kind runs under a lease. `ocr` reads the target app's window. */
  act(options: ComputerClickOptions & {
    kind: ComputerActKind;
    target?: ComputerTargetSelector;
    windowId?: number;
    leaseId?: string;
    driveToken?: string;
    x?: number;
    y?: number;
    coordinateSpace?: "global" | "windowLocal";
    toX?: number;
    toY?: number;
    deltaX?: number;
    deltaY?: number;
    text?: string;
    key?: string;
    modifiers?: string[];
    title?: string;
    role?: string;
    value?: string;
  }): Promise<ComputerReceipt>;
  /**
   * Releases whatever the client holds open. The built-in client holds nothing
   * between calls, so it has none; a command that made its own client calls
   * this when it ends.
   */
  close?(): void;
}

export type ComputerAgentReply = { ok: boolean; result?: Record<string, string>; error?: string };
export type ComputerAgentCall = (
  method: string,
  params?: Record<string, string>,
  options?: { timeoutMs?: number },
) => Promise<ComputerAgentReply>;

/**
 * One request to the Scout Computer agent on its own connection, with the
 * capability token, closed after the answer. In-place delivery uses it, and
 * `status` uses it for the one read of the agent's permissions. Never throws;
 * an unreachable agent is `ok: false`.
 */
export const callComputerAgent: ComputerAgentCall = async (method, params = {}, options = {}) => {
  const port = Number(process.env.SCOUT_COMPUTER_PORT ?? DEFAULT_AGENT_PORT);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const token = await readAgentCapabilityToken(defaultAgentCapabilityTokenPath());
  const requestParams = withAgentCapabilityToken(params, token);
  const id = `scout-${Date.now()}-${randomUUID().slice(0, 8)}`;
  return new Promise<ComputerAgentReply>((resolve) => {
    let socket: WebSocket | undefined;
    let settled = false;
    const finish = (reply: ComputerAgentReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close(1000); } catch {}
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `Scout Computer agent at ${agentUrlFor(port)} timed out on ${method}.` }), timeoutMs);
    try {
      socket = new WebSocket(agentUrlFor(port));
    } catch (err) {
      finish({ ok: false, error: (err as Error).message });
      return;
    }
    socket.addEventListener("open", () => {
      try { socket!.send(JSON.stringify({ id, method, params: requestParams })); }
      catch (err) { finish({ ok: false, error: (err as Error).message }); }
    }, { once: true });
    socket.addEventListener("message", (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as { id?: string; ok?: boolean; result?: Record<string, string>; error?: string };
        if (payload.id !== id) return;
        finish({ ok: payload.ok === true, result: payload.result, error: payload.error });
      } catch {
        finish({ ok: false, error: "Scout Computer agent sent an unreadable reply." });
      }
    });
    socket.addEventListener("error", () => finish({ ok: false, error: `Scout Computer agent is not reachable at ${agentUrlFor(port)}.` }), { once: true });
    socket.addEventListener("close", () => finish({ ok: false, error: `Scout Computer agent closed the connection before answering ${method}.` }), { once: true });
  });
};

export function createScoutComputerClient(options: ScoutComputerOptions = {}): ScoutComputerClient {
  // The runtime holds the agent connection and each lease's secret. A call
  // that reads or acts on an app goes through the runtime under a lease, or it
  // is refused. There is no second way to reach an app from here.
  const remoteHost = options.host?.trim() || undefined;
  const runtimeRequest: ComputerRuntimeRequest = options.runtimeRequestImpl
    ?? (remoteHost ? createComputerRuntimeRequest({ host: remoteHost }) : requestComputerRuntime);
  const agentCall: ComputerAgentCall = options.agentCallImpl
    ?? (remoteHost
      ? async () => ({ ok: false, error: `Direct local agent WebSocket is skipped for remote host ${remoteHost}.` })
      : callComputerAgent);
  const RUNTIME_CAPABILITY_TTL_MS = 5_000;
  let runtimeCapability: { at: number; result: Extract<ComputerRuntimeCapabilitiesResult, { ok: true }> } | undefined;
  let inFlightCapabilityProbe: Promise<ComputerRuntimeCapabilitiesResult> | null = null;
  // The runtime gives a drive token with each lease it begins, and asks for it
  // with every later call under that lease. It is kept here, in this process's
  // memory, and is never put in a receipt unless the caller asked for it
  // (the CLI, which is one process per command and has to hand it on).
  const runtimeDriveTokens = new Map<string, string>();
  let lastRuntimeLeaseId: string | undefined;
  const browserProfile = options.browserProfileImpl ?? ((profile: string) => resolveBrowserProfileProcess(profile));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const statMtimeMs = options.statMtimeMs ?? (async (path: string) => {
    try {
      const info = await stat(path);
      return info.mtimeMs;
    } catch {
      return null;
    }
  });

  // Per lease begun here: what it names, when it was begun, the last call
  // that renewed its idle limit, the last call this process made under it,
  // and a recording running under it. See renewLeases.
  type LeaseClock = ComputerLeaseInfo & { screen: "agent" | "live"; begunAt: number; lastAuthorizedAt: number; lastUsedAt: number };
  const leaseClocks = new Map<string, LeaseClock>();
  const IDLE_MS = LEASE_LIMITS_SECONDS.idle * 1000;
  const MAXIMUM_MS = LEASE_LIMITS_SECONDS.maximum * 1000;
  /** Renew once half the idle limit has gone by, so one missed tick still leaves time. */
  const RENEW_AFTER_MS = IDLE_MS / 2;
  // Methods that do not renew a lease's idle limit at Scout Computer: a touch
  // (drive note) moves only its activity line, and a release ends it.
  const NOT_RENEWING = new Set(["drive.touch", "drive.release"]);

  function keptAlive(clock: LeaseClock, at: number): ComputerLeaseTime["keptAlive"] {
    if (at - clock.begunAt >= MAXIMUM_MS) return false;
    if (clock.recording) return "recording";
    return at - clock.lastUsedAt < IDLE_MS ? "in_use" : false;
  }

  function leaseTime(leaseId: string): ComputerLeaseTime | undefined {
    const clock = leaseClocks.get(leaseId);
    if (!clock || clock.pending) return undefined;
    const at = now();
    const maximumSecondsLeft = Math.max(0, Math.round((clock.begunAt + MAXIMUM_MS - at) / 1000));
    const idleSecondsLeft = Math.min(maximumSecondsLeft, Math.max(0, Math.round((clock.lastAuthorizedAt + IDLE_MS - at) / 1000)));
    return { idleSecondsLeft, maximumSecondsLeft, keptAlive: keptAlive(clock, at) };
  }

  function withLeaseTime(receipt: ComputerReceipt, leaseId: string): ComputerReceipt {
    const time = leaseTime(leaseId);
    if (!time || !receipt.data || typeof receipt.data !== "object") return receipt;
    receipt.data = { ...(receipt.data as Record<string, unknown>), leaseTime: time };
    return receipt;
  }

  /** The movie path in a screen answer: `path` from record start or stop, `recording` from open. */
  function recordingPath(data: unknown, ...keys: string[]): string | undefined {
    const fields = data && typeof data === "object" ? data as Record<string, unknown> : {};
    for (const key of keys) if (typeof fields[key] === "string" && (fields[key] as string).trim()) return (fields[key] as string).trim();
    return undefined;
  }

  /**
   * Scout's own browser, named by profile: its app's bundle id and the one pid
   * that may move. The operator's own instance of the same app stays where it is.
   */
  async function profileTarget(tool: string, leaseId: string, profile: string | undefined):
    Promise<{ target?: BrowserProfileProcess; receipt?: ComputerReceipt }> {
    if (profile === undefined) return {};
    const name = profile.trim();
    if (!name) return { receipt: incomplete(tool, leaseId, "profile names a Scout browser profile, such as agent-browser.") };
    const target = await browserProfile(name);
    if (!target) {
      return { receipt: incomplete(tool, leaseId,
        `Scout's browser for profile ${name} is not running. Open a page in it first (scua_browser_open with profile ${name}), then place it.`) };
    }
    return { target };
  }

  // Leases that ended while this process was using them, with the reason. The
  // operator pressed Stop or No, and a plain retry must get that answer again.
  // The reason is given for the lease id, and for any call without a lease id
  // until a new drive begin.
  const endedRuntimeLeases = new Map<string, { code: string; detail: string; recording?: string; ended?: unknown; hint?: string; next?: string }>();
  let endedWithoutSuccessor: string | undefined;
  const ENDED_LEASES_KEPT = 256;

  // The agent screen each lease opened from this process, or joined.
  const runtimeScreens = new Map<string, string>();
  // Leases begun here with a join the operator has not answered yet. The
  // screen is remembered for the lease only once the host says the join is active.
  const pendingJoins = new Set<string>();

  const SCREEN_SHARING_LEVELS: readonly string[] = ["private", "watch", "act"];
  const SHARED_SCREEN_METHOD = "screen.share";
  const NO_LEASE = "Scout Computer reads and acts on an app only under a scoped lease: begin one with drive begin, naming targets (app bundle ids, or agent-screen), and pass its leaseId.";
  const NO_LEASED_HOST = "This host's Scout Computer does not serve leases, so it cannot be used from here.";
  const NO_HOST = "The Scout runtime did not report a reachable Scout Computer on this host.";
  const NO_TARGET = "pass target with a bundleId or a pid, so the host can check it against the lease.";
  const APP_BY_NAME = "app is not taken: an app is named by its bundle id, not its display name. Pass bundleId; scout computer windows with no target lists the bundle ids.";

  /** A token the caller passed for a lease begun by another process (the CLI's --drive-token). */
  function rememberDriveToken(opts: { leaseId?: string; driveToken?: string } | undefined): void {
    if (opts?.leaseId && opts.driveToken && !runtimeDriveTokens.has(opts.leaseId) && !endedRuntimeLeases.has(opts.leaseId)) {
      runtimeDriveTokens.set(opts.leaseId, opts.driveToken);
    }
  }

  function endRuntimeLease(leaseId: string, code: string, detail: string, released = false, extra: { ended?: unknown; hint?: string; next?: string } = {}): void {
    const recording = leaseClocks.get(leaseId)?.recording;
    leaseClocks.delete(leaseId);
    runtimeDriveTokens.delete(leaseId);
    runtimeScreens.delete(leaseId);
    pendingJoins.delete(leaseId);
    endedRuntimeLeases.delete(leaseId);
    endedRuntimeLeases.set(leaseId, {
      code, detail,
      ...(recording ? { recording: recording.path ?? "" } : {}),
      ...(extra.ended !== undefined ? { ended: extra.ended } : {}),
      ...(extra.hint ? { hint: extra.hint } : {}),
      ...(extra.next ? { next: extra.next } : {}),
    });
    if (endedRuntimeLeases.size > ENDED_LEASES_KEPT) endedRuntimeLeases.delete(endedRuntimeLeases.keys().next().value!);
    if (lastRuntimeLeaseId === leaseId) {
      lastRuntimeLeaseId = undefined;
      // After its own release a caller has no lease in play. After a stop or a refusal it has an answer to hear.
      if (!released) endedWithoutSuccessor = leaseId;
    }
  }

  function endedReceipt(action: string, leaseId: string): ComputerReceipt {
    const ended = endedRuntimeLeases.get(leaseId)!;
    const recording = ended.recording !== undefined
      ? ` A recording of the agent screen was running under it and stopped with it${ended.recording ? `; the movie is at ${ended.recording}` : ""}.`
      : "";
    return {
      source: "scout-computer", ok: false, action, leaseId, at: Date.now(),
      error: `Lease ${leaseId} is over: ${ended.detail} (${ended.code})${ended.hint ? ` ${ended.hint}` : ""}${recording} Nothing was run, and nothing runs in its place. `
        + (ended.next ?? "If the work should continue, begin a new lease with drive begin."),
      data: {
        code: ended.code, via: "runtime", ended: true, retryable: false,
        ...(ended.next ? { next: ended.next } : {}),
        ...(ended.ended !== undefined ? { endedAs: ended.ended } : {}),
        ...(ended.recording !== undefined ? { recording: { path: ended.recording || undefined, stoppedWithLease: true } } : {}),
      },
    };
  }

  const RETRYABLE_CODES = new Set([
    "runtime_timeout",
    "host_agent_starting",
    "host_agent_timeout",
    "host_agent_busy",
    "host_agent_closed",
    "host_agent_unavailable",
    "lease_pending",
  ]);

  /** The next step after a call answered that its lease is over. The code says how when the host gave no reason. */
  function nextAfterEnding(code: string, ended: unknown): string | undefined {
    if (ended && typeof ended === "object" && !Array.isArray(ended)) {
      const reading = readComputerLease({ status: "ended", ...ended });
      if (reading.state === "ended") return reading.next;
    }
    if (code === "lease_stopped") return describeComputerLeaseEnding({ endReason: "operator_stop" }).next;
    if (code === "lease_refused") return describeComputerLeaseEnding({ endReason: "consent_refused" }).next;
    return code === "lease_ended" || code === "lease_unknown" ? describeComputerLeaseEnding({}).next : undefined;
  }

  /** A call that was not sent. `why` is one plain sentence. */
  function refused(
    action: string,
    leaseId: string | undefined,
    code: string,
    why: string,
    extra?: { retryable?: boolean; next?: string },
  ): ComputerReceipt {
    const retryable = extra?.retryable ?? RETRYABLE_CODES.has(code);
    return {
      source: "scout-computer", ok: false, action, ...(leaseId ? { leaseId } : {}), at: Date.now(),
      error: `${why} Nothing was run. (${code})`,
      data: { code, via: "runtime", retryable, ...(extra?.next ? { next: extra.next } : {}) },
    };
  }

  /** A call the leased method cannot take as asked. */
  const incomplete = (action: string, leaseId: string | undefined, what: string): ComputerReceipt =>
    refused(action, leaseId, "invalid_params", `Every ${action} goes through the Scout runtime under a lease, and this one cannot: ${what}`);

  async function runtimeCapabilitiesDetailed(
    options: { autoStart?: boolean; agent?: string; forceRefresh?: boolean } = {},
  ): Promise<ComputerRuntimeCapabilitiesResult & { fromCache?: boolean }> {
    let result: ComputerRuntimeCapabilitiesResult;
    let fromCache = false;
    if (!options.forceRefresh && runtimeCapability && now() - runtimeCapability.at < RUNTIME_CAPABILITY_TTL_MS) {
      result = runtimeCapability.result;
      fromCache = true;
    } else {
      if (!inFlightCapabilityProbe || options.forceRefresh) {
        const probe = readComputerRuntimeCapabilitiesDetailed(runtimeRequest).then((probed) => {
          if (probed.ok) runtimeCapability = { at: now(), result: probed };
          else runtimeCapability = undefined;
          return probed;
        });
        inFlightCapabilityProbe = probe;
        probe.finally(() => {
          if (inFlightCapabilityProbe === probe) inFlightCapabilityProbe = null;
        });
      }
      result = await inFlightCapabilityProbe;
    }
    if (!result.ok && options.autoStart && result.runtimeReached && result.code === "host_agent_unavailable") {
      const startAnswer = await runtimeRequest("POST", "/start", {
        wait: true,
        timeoutMs: 6_000,
        ...(options.agent?.trim() ? { agent: options.agent.trim() } : {}),
      }).catch(() => null);
      if (startAnswer && startAnswer.status === 200) {
        runtimeCapability = undefined;
        result = await readComputerRuntimeCapabilitiesDetailed(runtimeRequest);
        if (result.ok) runtimeCapability = { at: now(), result };
      } else if (startAnswer && startAnswer.status !== 404) {
        const body = startAnswer.body && typeof startAnswer.body === "object" && !Array.isArray(startAnswer.body)
          ? startAnswer.body as Record<string, unknown>
          : {};
        const code = typeof body.error === "string" && body.error ? body.error : result.code;
        const detail = typeof body.detail === "string" && body.detail ? body.detail : result.detail;
        const retryable = typeof body.retryable === "boolean" ? body.retryable : undefined;
        const next = typeof body.next === "string" && body.next ? body.next : undefined;
        result = { ok: false, code, detail, runtimeReached: true, ...(retryable !== undefined ? { retryable } : {}), ...(next ? { next } : {}) };
      }
    }
    return fromCache ? { ...result, fromCache: true } : result;
  }

  async function runtimeCapabilities(): Promise<ComputerRuntimeCapabilities | null> {
    const detailed = await runtimeCapabilitiesDetailed();
    return detailed.ok ? detailed.capabilities : null;
  }

  /** Whether the agent serves leased computer use and has one of `methods`. */
  async function runtimeCan(...methods: string[]): Promise<boolean> {
    const capabilities = await runtimeCapabilities();
    return Boolean(capabilities?.leased && methods.some((method) => capabilities.methods.has(method)));
  }

  type LeaseGate = { use: "runtime"; leaseId: string } | { use: "refuse"; receipt: ComputerReceipt };

  /**
   * Whether a call may be sent.
   *  - runtime: a lease this process holds the drive token for (passed, or the last one begun here).
   *  - refuse: everything else. The lease is over; or the host's Scout Computer serves no leases;
   *    or no lease is in play; or the runtime holds the lease for another process; or the lease
   *    named is not one the runtime holds.
   */
  async function leaseGate(action: string, passedLeaseId: string | undefined): Promise<LeaseGate> {
    if (passedLeaseId && endedRuntimeLeases.has(passedLeaseId)) return { use: "refuse", receipt: endedReceipt(action, passedLeaseId) };
    const leaseId = passedLeaseId ?? lastRuntimeLeaseId;
    if (leaseId && runtimeDriveTokens.has(leaseId)) return { use: "runtime", leaseId };
    if (!leaseId && endedWithoutSuccessor && endedRuntimeLeases.has(endedWithoutSuccessor)) {
      return { use: "refuse", receipt: endedReceipt(action, endedWithoutSuccessor) };
    }
    const capabilities = await runtimeCapabilities();
    if (capabilities && !capabilities.leased) return { use: "refuse", receipt: refused(action, leaseId, "host_agent_unsupported", NO_LEASED_HOST) };
    if (!leaseId) return { use: "refuse", receipt: refused(action, undefined, "scoped_lease_required", NO_LEASE) };
    // A lease id this process never began and has no token for.
    const answer = await runtimeRequest("GET", "/drive/status").catch(() => null);
    const leases = answer?.status === 200 ? (answer.body as { leases?: unknown } | null)?.leases : undefined;
    if (!Array.isArray(leases)) {
      return { use: "refuse", receipt: refused(action, leaseId, "lease_unverified", `The Scout runtime did not say what lease ${leaseId} is, so it cannot be used.`) };
    }
    const lease = leases.find((entry) => (entry as { leaseId?: unknown } | null)?.leaseId === leaseId) as { held?: unknown } | undefined;
    if (lease?.held === true) {
      return {
        use: "refuse",
        receipt: {
          source: "scout-computer", ok: false, action, leaseId, at: Date.now(),
          error: `Lease ${leaseId} was begun through the Scout runtime by another process, and this one does not have its drive token. `
            + "With the CLI, pass the token that drive begin printed: --drive-token <token>, or set SCOUT_DRIVE_TOKEN. "
            + "An MCP session can use only the leases it began itself. (drive_token_required)",
          data: { code: "drive_token_required", via: "runtime" },
        },
      };
    }
    const recentlyEnded = (answer!.body as { recentlyEnded?: unknown }).recentlyEnded;
    const over = lease ?? (Array.isArray(recentlyEnded) ? recentlyEnded.find((entry) => (entry as { leaseId?: unknown } | null)?.leaseId === leaseId) : undefined);
    const reading = over ? readComputerLease(over) : undefined;
    if (reading?.state === "ended") {
      return { use: "refuse", receipt: refused(action, leaseId, reading.code, `Lease ${leaseId} is over: ${reading.detail}`, { retryable: false, next: reading.next }) };
    }
    return {
      use: "refuse",
      receipt: refused(action, leaseId, "scoped_lease_required",
        `Lease ${leaseId} is not a lease the Scout runtime holds: begin a scoped lease with drive begin, naming targets (app bundle ids, or agent-screen).`),
    };
  }

  function runtimeReceipt(action: string, answer: ComputerRuntimeAnswer | null, leaseId?: string): ComputerReceipt {
    const at = Date.now();
    const base = { source: "scout-computer" as const, action, ...(leaseId ? { leaseId } : {}), at };
    if (!answer) {
      return { ...base, ok: false, error: "The Scout runtime did not answer. Whether the call took effect is unknown; check before retrying.", data: { via: "runtime" } };
    }
    const body = answer.body && typeof answer.body === "object" && !Array.isArray(answer.body) ? answer.body as Record<string, unknown> : {};
    if (answer.status === 200) {
      return { ...base, ok: true, ...(typeof body.outputPath === "string" ? { outputPath: body.outputPath } : {}), data: { ...body, via: "runtime" } };
    }
    const code = typeof body.error === "string" ? body.error : `http_${answer.status}`;
    const detail = typeof body.detail === "string" && body.detail ? body.detail : "The host refused the call.";
    const retryable = typeof body.retryable === "boolean" ? body.retryable : RETRYABLE_CODES.has(code);
    const leaseOver = ["lease_unknown", "lease_refused", "lease_ended", "lease_stopped", "drive_token_mismatch", "secret_mismatch"].includes(code);
    const next = code === "lease_pending"
      ? DRIVE_CONSENT_PENDING_NEXT
      : (typeof body.next === "string" && body.next ? body.next : leaseOver ? nextAfterEnding(code, body.ended) : undefined);
    const recordingStopped = leaseOver && leaseId ? leaseClocks.get(leaseId)?.recording : undefined;
    if (leaseOver && leaseId) {
      endRuntimeLease(leaseId, code, detail, false, {
        ...(body.ended !== undefined ? { ended: body.ended } : {}),
        ...(typeof body.hint === "string" ? { hint: body.hint } : {}),
        ...(next ? { next } : {}),
      });
    }
    return {
      ...base,
      ok: false,
      error: code === "lease_pending" ? `${DRIVE_CONSENT_PENDING_NEXT} (lease_pending)` : `${detail} (${code})`,
      data: {
        code,
        status: answer.status,
        via: "runtime",
        retryable,
        ...(code === "lease_pending" ? { consent: "pending" } : {}),
        ...(next ? { next } : {}),
        ...(typeof body.proposalId === "string" && body.proposalId ? { proposalId: body.proposalId } : {}),
        ...(typeof body.proposalState === "string" && body.proposalState ? { proposalState: body.proposalState } : {}),
        ...(typeof body.setupUrl === "string" && body.setupUrl ? { setupUrl: body.setupUrl } : {}),
        ...(Array.isArray(body.missingPermissions) && body.missingPermissions.length ? { missingPermissions: body.missingPermissions } : {}),
        ...(typeof body.setupPrompted === "boolean" ? { setupPrompted: body.setupPrompted } : {}),
        ...(body.ended !== undefined ? { endedAs: body.ended } : {}),
        ...(typeof body.hint === "string" ? { hint: body.hint } : {}),
        ...(typeof body.begunSecondsAgo === "number" ? { begunSecondsAgo: body.begunSecondsAgo } : {}),
        ...(recordingStopped ? { recording: { path: recordingStopped.path, stoppedWithLease: true } } : {}),
      },
    };
  }

  function withAgentScreenGuidance(receipt: ComputerReceipt, leaseId: string): ComputerReceipt {
    if (receipt.ok || !receipt.data || typeof receipt.data !== "object") return receipt;
    const data = receipt.data as Record<string, unknown>;
    if (data.code !== "target_not_covered") return receipt;
    const clock = leaseClocks.get(leaseId);
    if (!clock || clock.screen !== "agent" || runtimeScreens.has(leaseId) || pendingJoins.has(leaseId)) return receipt;
    const next = "No agent screen is open for this lease yet. Call scua_layer_open (with apps) first to move target apps onto the Agent Screen, then retry.";
    return {
      ...receipt,
      data: {
        ...data,
        agentScreenReady: false,
        next,
      },
    };
  }

  /** One leased call through the runtime; distinguishes transient outages from genuinely unsupported methods. */
  async function underLease(action: string, method: string, path: string, leaseId: string, body: Record<string, unknown>): Promise<ComputerReceipt> {
    let detailed = await runtimeCapabilitiesDetailed();
    if (detailed.ok && (!detailed.capabilities.leased || !detailed.capabilities.methods.has(method)) && detailed.fromCache) {
      runtimeCapability = undefined;
      detailed = await runtimeCapabilitiesDetailed({ forceRefresh: true });
    }
    if (!detailed.ok) {
      return refused(action, leaseId, detailed.code, detailed.detail, { retryable: detailed.retryable, next: detailed.next });
    }
    if (!detailed.capabilities.leased || !detailed.capabilities.methods.has(method)) {
      return refused(action, leaseId, "host_agent_unsupported", `This host's Scout Computer does not serve ${method} under a lease.`);
    }
    const driveToken = runtimeDriveTokens.get(leaseId);
    if (!driveToken) return refused(action, leaseId, "drive_token_required", `This process has no drive token for lease ${leaseId}.`);
    const answer = await runtimeRequest("POST", path, { ...body, leaseId, driveToken }).catch(() => null);
    const clock = leaseClocks.get(leaseId);
    if (clock && action !== "lease_keepalive") clock.lastUsedAt = now();
    const receipt = runtimeReceipt(action, answer, leaseId);
    if (receipt.ok && clock && leaseClocks.get(leaseId) === clock) {
      clock.pending = false;
      if (!NOT_RENEWING.has(method)) clock.lastAuthorizedAt = now();
    }
    return withLeaseTime(receipt, leaseId);
  }

  /** The host's window order. It needs no lease: the agent asks for the token only, which the runtime holds. */
  async function windowOrder(action: string): Promise<ComputerReceipt> {
    const detailed = await runtimeCapabilitiesDetailed({ autoStart: true });
    if (!detailed.ok) return refused(action, undefined, detailed.code, detailed.detail, { retryable: detailed.retryable, next: detailed.next });
    const capabilities = detailed.capabilities;
    if (!capabilities.leased || !capabilities.methods.has("windows.order")) {
      return refused(action, undefined, "host_agent_unsupported", "This host's Scout Computer does not serve windows.order.");
    }
    return runtimeReceipt(action, await runtimeRequest("POST", "/windows/order", {}).catch(() => null));
  }

  /** A call that names an app by display name is refused before anything is asked. */
  function namedByDisplayName(action: string, target: ComputerTargetSelector | undefined, leaseId: string | undefined): ComputerReceipt | null {
    const app = (target as { app?: unknown } | undefined)?.app;
    return app === undefined || app === null || app === "" ? null : refused(action, leaseId, "invalid_params", APP_BY_NAME);
  }

  /** The app a leased call names, as the runtime takes it: a bundle id, a pid, or both. */
  function leasedTarget(action: string, leaseId: string, target: ComputerTargetSelector | undefined): { body: Record<string, unknown> } | { receipt: ComputerReceipt } {
    if (!target?.bundleId && target?.pid === undefined) return { receipt: incomplete(action, leaseId, NO_TARGET) };
    return {
      body: {
        ...(target.bundleId ? { bundleId: target.bundleId } : {}),
        ...(target.pid !== undefined ? { pid: target.pid } : {}),
      },
    };
  }

  /** The screen a lease joined, read from an answer that says the join is active. */
  function rememberJoinedScreen(leaseId: string, said: { screenId?: unknown; joinRole?: unknown } | null | undefined): void {
    if (typeof said?.screenId !== "string" || !said.screenId || (said.joinRole !== "watch" && said.joinRole !== "act")) return;
    runtimeScreens.set(leaseId, said.screenId);
    pendingJoins.delete(leaseId);
  }

  /** Reads drive status through the runtime; a join that was pending and is now active gets its screen remembered. */
  async function runtimeDriveStatus(): Promise<ComputerDriveStatus | null> {
    if (!(await runtimeCan("drive.status"))) return null;
    const answer = await runtimeRequest("GET", "/drive/status").catch(() => null);
    const body = answer?.status === 200 ? answer.body as { state?: unknown; leases?: unknown; incomplete?: unknown; omitted?: unknown; recentlyEnded?: unknown } | null : null;
    if (!body || !Array.isArray(body.leases)) return null;
    for (const lease of body.leases as Array<{ leaseId?: unknown; screenId?: unknown; joinRole?: unknown } | null>) {
      if (typeof lease?.leaseId === "string" && pendingJoins.has(lease.leaseId)) rememberJoinedScreen(lease.leaseId, lease);
    }
    return {
      state: typeof body.state === "string" ? body.state : "idle",
      leases: body.leases as ComputerDriveLeaseSummary[],
      ...(body.incomplete === true ? { incomplete: true } : {}),
      ...(typeof body.omitted === "number" ? { omitted: body.omitted } : {}),
      ...(Array.isArray(body.recentlyEnded) ? { recentlyEnded: body.recentlyEnded as ComputerDriveStatus["recentlyEnded"] } : {}),
    };
  }

  /** Before a screen call that needs the id: a join still pending here may have been accepted since. */
  async function settleJoin(leaseId: string, passed: string | undefined): Promise<void> {
    if (!passed?.trim() && pendingJoins.has(leaseId)) await runtimeDriveStatus();
  }

  /** The screen id for a leased screen call: passed, or the one this process opened under the lease. */
  function leasedScreen(action: string, leaseId: string, passed: string | undefined): { screenId: string } | { receipt: ComputerReceipt } {
    const screenId = passed?.trim() || runtimeScreens.get(leaseId);
    if (screenId) return { screenId };
    return {
      receipt: incomplete(action, leaseId,
        "this process has not opened or joined an agent screen under the lease. Open one with layer open, or pass the screenId that layer open returned."),
    };
  }

  type ActOptions = Parameters<ScoutComputerClient["act"]>[0];

  /** An act under a lease: sent through the runtime, or refused. */
  async function actUnderLease(opts: ActOptions, leaseId: string): Promise<ComputerReceipt> {
    const { x, y } = opts;
    const pointed = x !== undefined && y !== undefined;
    const targeted = () => leasedTarget(opts.kind, leaseId, opts.target);
    switch (opts.kind) {
      case "click":
        if (!pointed) return incomplete("click", leaseId, "pass x and y.");
        if (opts.coordinateSpace === "windowLocal" && opts.windowId === undefined) {
          return incomplete("click", leaseId, "pass windowId when coordinateSpace is windowLocal.");
        }
        return withAgentScreenGuidance(await underLease("click", "pointer.click", "/click", leaseId, {
          x, y,
          ...(opts.clickCount !== undefined ? { clickCount: opts.clickCount } : {}),
          ...(opts.button !== undefined ? { button: opts.button } : {}),
          ...(opts.coordinateSpace ? { coordinateSpace: opts.coordinateSpace } : {}),
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
        }), leaseId);
      case "scroll":
        if (!pointed) return incomplete("scroll", leaseId, "pass x and y, the point to scroll at.");
        if (opts.coordinateSpace === "windowLocal" && opts.windowId === undefined) {
          return incomplete("scroll", leaseId, "pass windowId when coordinateSpace is windowLocal.");
        }
        return underLease("scroll", "pointer.scroll", "/scroll", leaseId, {
          x, y,
          ...(opts.coordinateSpace ? { coordinateSpace: opts.coordinateSpace } : {}),
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          ...(opts.deltaX !== undefined ? { deltaX: opts.deltaX } : {}),
          ...(opts.deltaY !== undefined ? { deltaY: opts.deltaY } : {}),
        });
      case "drag":
        if (!pointed || opts.toX === undefined || opts.toY === undefined) return incomplete("drag", leaseId, "pass x, y, toX and toY.");
        return underLease("drag", "pointer.drag", "/drag", leaseId, { fromX: x, fromY: y, toX: opts.toX, toY: opts.toY });
      case "key": {
        if (!opts.key) return incomplete("key", leaseId, "pass key.");
        const target = targeted();
        if ("receipt" in target) return target.receipt;
        return underLease("key", "input.key", "/key", leaseId, {
          ...target.body,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          key: opts.key,
          ...(opts.modifiers?.length ? { modifiers: opts.modifiers } : {}),
        });
      }
      case "type": {
        if (opts.text === undefined) return incomplete("type", leaseId, "pass text.");
        const target = targeted();
        if ("receipt" in target) return target.receipt;
        return underLease("type", "input.text", "/text", leaseId, {
          ...target.body,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          text: opts.text,
        });
      }
      case "ax_press":
      case "ax_set": {
        const set = opts.kind === "ax_set";
        if (!opts.title || (set && opts.value === undefined)) return incomplete(opts.kind, leaseId, set ? "pass title and value." : "pass title.");
        const target = targeted();
        if ("receipt" in target) return target.receipt;
        return underLease(opts.kind, set ? "ui.setValue" : "ui.press", set ? "/set-value" : "/press", leaseId, {
          ...target.body,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          label: opts.title,
          ...(opts.role ? { role: opts.role } : {}),
          ...(set ? { value: opts.value } : {}),
        });
      }
      case "ocr": {
        // The text in one app's window. The app is named so the host can check it against the lease.
        const target = targeted();
        if ("receipt" in target) return target.receipt;
        return underLease("ocr", "capture.ocr", "/ocr", leaseId, {
          ...target.body,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
        });
      }
      default:
        return incomplete(opts.kind, leaseId, "the host has no leased form of it.");
    }
  }

  /** See ScoutComputerClient.renewLeases. */
  async function renewLeases(): Promise<Array<{ leaseId: string; renewed: boolean; code?: string }>> {
    const results: Array<{ leaseId: string; renewed: boolean; code?: string }> = [];
    for (const clock of [...leaseClocks.values()]) {
      const at = now();
      if (!runtimeDriveTokens.has(clock.leaseId) || !keptAlive(clock, at)) continue;
      if (at - clock.lastAuthorizedAt < RENEW_AFTER_MS) continue;
      // One authorized read the lease covers: its agent screen's status, or the window list of an app it names.
      const screenId = runtimeScreens.get(clock.leaseId) ?? clock.recording?.screenId;
      const app = clock.targets.find((target) => target !== "agent-screen" && target !== "any-app");
      const receipt = screenId && clock.targets.includes("agent-screen")
        ? await underLease("lease_keepalive", "screen.status", "/screen/status", clock.leaseId, { screenId })
        : app
          ? await underLease("lease_keepalive", "windows.list", "/windows/list", clock.leaseId, { bundleId: app })
          : null;
      if (!receipt) { results.push({ leaseId: clock.leaseId, renewed: false, code: "no_renewing_read" }); continue; }
      const code = (receipt.data as { code?: unknown } | undefined)?.code;
      results.push({ leaseId: clock.leaseId, renewed: receipt.ok, ...(typeof code === "string" ? { code } : {}) });
    }
    return results;
  }

  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? 60_000;
  if (keepAliveIntervalMs > 0) {
    let renewing = false;
    const timer = setInterval(() => {
      if (renewing || leaseClocks.size === 0) return;
      renewing = true;
      renewLeases().catch(() => []).finally(() => { renewing = false; });
    }, keepAliveIntervalMs);
    (timer as { unref?: () => void }).unref?.();
  }

  return {
    ...(remoteHost ? { remoteHost } : {}),
    async status({ forceRefresh } = {}): Promise<ComputerStatus> {
      const detailed = await runtimeCapabilitiesDetailed({ forceRefresh });
      if (!detailed.ok) {
        const reason = detailed.code === "host_agent_unavailable"
          ? detailed.detail
          : `${detailed.detail} (${detailed.code})`;
        return { source: "scout-computer", available: false, agentConnected: false, driveState: "disconnected", activeLeaseId: null, reason };
      }
      const capabilities = detailed.capabilities;
      // The agent holds the grants, so its own report is the one that counts.
      // One token-only read on its own connection, closed after the answer.
      const [drive, snapshot] = await Promise.all([
        runtimeDriveStatus(),
        agentCall("permissions.snapshot", {}).catch(() => ({ ok: false as const, result: undefined })),
      ]);
      const missingPermissions: ComputerMissingPermission[] = [];
      if (snapshot.ok && snapshot.result) {
        if (snapshot.result.accessibility === "denied") missingPermissions.push("accessibility");
        if (snapshot.result.screenRecording === "denied") missingPermissions.push("screen_recording");
      }
      const permissions: ComputerStatus["permissions"] = snapshot.ok && snapshot.result
        ? {
            ...(typeof snapshot.result.accessibility === "string" ? { accessibility: snapshot.result.accessibility } : {}),
            ...(typeof snapshot.result.screenRecording === "string" ? { screenRecording: snapshot.result.screenRecording } : {}),
            ...(missingPermissions.length > 0
              ? { missing: missingPermissions, setupUrl: buildComputerSetupUrl(missingPermissions) }
              : {}),
            notes: [
              "source=agent",
              ...(typeof snapshot.result.bundleId === "string" && snapshot.result.bundleId ? [`bundleId=${snapshot.result.bundleId}`] : []),
              ...(typeof snapshot.result.bundlePath === "string" && snapshot.result.bundlePath ? [`bundlePath=${snapshot.result.bundlePath}`] : []),
            ],
          }
        : undefined;
      const driving = drive?.leases.find((lease) => lease?.status === "driving" && typeof lease.leaseId === "string");
      let build: ComputerBuildInfo | undefined;
      if (capabilities.agentBuild) {
        const reportedBundle = capabilities.agentBuild.bundlePath
          ?? (typeof snapshot.result?.bundlePath === "string" && snapshot.result.bundlePath.trim() ? snapshot.result.bundlePath.trim() : undefined);
        const runningMtimeMs = capabilities.agentBuild.binaryMtimeMs;
        build = {
          ...(reportedBundle ? { bundlePath: reportedBundle } : {}),
          ...(runningMtimeMs ? { binaryMtimeMs: runningMtimeMs } : {}),
          ...(capabilities.agentBuild.pid ? { pid: capabilities.agentBuild.pid } : {}),
          ...(capabilities.agentBuild.version ? { version: capabilities.agentBuild.version } : {}),
        };
        if (reportedBundle && runningMtimeMs && (!remoteHost || options.statMtimeMs)) {
          const candidates = reportedBundle.endsWith("ScoutComputerAgent.app")
            ? [join(reportedBundle, "Contents", "MacOS", "ScoutComputerAgent")]
            : [
                join(reportedBundle, "Contents", "MacOS", "ScoutComputerAgent"),
                join(reportedBundle, "Contents", "MacOS", "ScoutComputer"),
              ];
          let installedMtimeMs: number | null = null;
          for (const candidate of candidates) {
            installedMtimeMs = await statMtimeMs(candidate);
            if (installedMtimeMs !== null) break;
          }
          if (installedMtimeMs !== null) {
            build.installedMtimeMs = installedMtimeMs;
            if (installedMtimeMs > runningMtimeMs + 1_000) {
              build.mismatch = true;
              build.detail = "Running Scout Computer agent predates the installed app bundle on disk; restart Scout Computer to apply the updated build and permissions.";
            } else {
              build.mismatch = false;
            }
          }
        }
      }
      return {
        source: "scout-computer",
        available: capabilities.leased,
        agentConnected: true,
        ...(drive ? { driveState: drive.state } : {}),
        activeLeaseId: driving?.leaseId ?? null,
        ...(permissions ? { permissions } : {}),
        ...(build ? { build } : {}),
        ...(capabilities.leased ? {} : { reason: `${NO_LEASED_HOST} (host_agent_unsupported)` }),
      };
    },

    async start(opts = {}): Promise<ComputerReceipt> {
      runtimeCapability = undefined;
      const answer = await runtimeRequest("POST", "/start", {
        ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.agent?.trim() ? { agent: opts.agent.trim() } : {}),
      }).catch(() => null);
      const receipt = runtimeReceipt("start", answer);
      if (receipt.ok) runtimeCapability = undefined;
      return receipt;
    },

    async driveStatus() {
      const viaRuntime = await runtimeDriveStatus();
      return viaRuntime ? { connected: true, ...viaRuntime } : { connected: false, state: "disconnected", leases: [] };
    },

    async driveBegin(opts): Promise<ComputerReceipt> {
      const at = Date.now();
      const refuse = (error: string, code: string, extra?: { retryable?: boolean; next?: string }): ComputerReceipt => ({
        source: "scout-computer",
        ok: false,
        action: "drive_begin",
        error: `${error} No lease was begun. (${code})`,
        data: {
          code,
          via: "runtime",
          retryable: extra?.retryable ?? RETRYABLE_CODES.has(code),
          ...(extra?.next ? { next: extra.next } : {}),
        },
        at,
      });
      const joinScreen = opts.joinScreen?.trim() || undefined;
      const joinRole = opts.joinRole;
      const joining = joinScreen !== undefined || joinRole !== undefined;
      if (joining && (!joinScreen || (joinRole !== "watch" && joinRole !== "act"))) {
        return refuse("Joining an agent screen takes joinScreen (the screen id) and joinRole (watch or act) together.", "invalid_params");
      }
      const agent = opts.agent?.trim() || process.env.OPENSCOUT_AGENT?.trim() || "scout";
      const detailed = await runtimeCapabilitiesDetailed({ autoStart: Boolean(opts.targets?.length), agent });
      if (detailed.ok && !detailed.capabilities.leased) return refuse(NO_LEASED_HOST, "host_agent_unsupported");
      if (!opts.targets?.length) {
        return refuse("Every lease is scoped: pass targets, the app bundle ids the run may touch (such as com.apple.Safari), or agent-screen for the agent's own screen.", "scoped_lease_required");
      }
      if (!detailed.ok) return refuse(detailed.detail, detailed.code, { retryable: detailed.retryable, next: detailed.next });
      const capabilities = detailed.capabilities;
      if (!capabilities.methods.has("drive.begin")) return refuse("This host's Scout Computer does not serve drive.begin under a lease.", "host_agent_unsupported");
      if (joining && !capabilities.methods.has(SHARED_SCREEN_METHOD)) {
        return refuse("This host's Scout Computer does not serve shared agent screens, so a screen cannot be joined.", "host_agent_unsupported");
      }
      // The runtime begins the lease on its own connection and keeps the secret.
      const answer = await runtimeRequest("POST", "/drive/begin", {
        task: opts.task.trim(),
        agent: opts.agent?.trim() || process.env.OPENSCOUT_AGENT?.trim() || "scout",
        ...(opts.mode ? { mode: opts.mode } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.project ? { project: opts.project } : {}),
        ...(opts.watchBundleId ? { watchBundleId: opts.watchBundleId } : {}),
        targets: opts.targets,
        tiers: opts.tiers?.length ? opts.tiers : ["read"],
        screen: opts.screen ?? "agent",
        ...(joinScreen && joinRole ? { joinScreen, joinRole } : {}),
      }).catch(() => null);
      const body = answer?.status === 200 ? answer.body as { leaseId?: unknown; consent?: unknown; driveToken?: unknown } | null : null;
      const leaseId = typeof body?.leaseId === "string" ? body.leaseId : undefined;
      const receipt = runtimeReceipt("drive_begin", answer, leaseId);
      if (receipt.ok && leaseId) {
        const { driveToken, ...shown } = receipt.data as Record<string, unknown>;
        if (typeof driveToken === "string") runtimeDriveTokens.set(leaseId, driveToken);
        lastRuntimeLeaseId = leaseId;
        endedWithoutSuccessor = undefined;
        const pending = body?.consent === "pending";
        const begunAt = now();
        const listed = (value: unknown, fallback: string[]) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : fallback;
        const boundScreen = (opts.screen ?? "agent") === "live" ? "live" : "agent";
        const resolvedTargets = listed((shown as { targets?: unknown }).targets, opts.targets ?? []);
        leaseClocks.set(leaseId, {
          leaseId,
          screen: boundScreen,
          targets: resolvedTargets,
          tiers: listed((shown as { tiers?: unknown }).tiers, opts.tiers?.length ? opts.tiers : ["read"]),
          pending,
          begunAt,
          lastAuthorizedAt: begunAt,
          lastUsedAt: begunAt,
        });
        if (joinScreen) {
          // Remembered for the lease only when the host says the join is active.
          if (pending) pendingJoins.add(leaseId);
          else rememberJoinedScreen(leaseId, shown as { screenId?: unknown; joinRole?: unknown });
        }
        const activeNext = !joinScreen && boundScreen === "agent" && resolvedTargets.includes("agent-screen")
          ? "The lease is active. Call scua_layer_open (with apps) to move target apps onto the Agent Screen before inspecting or acting on them, and pass leaseId with each call."
          : "The lease is active. Pass leaseId with each call.";
        receipt.data = {
          ...shown,
          // Only for a caller that must hand the token to another process.
          ...(opts.revealDriveToken && typeof driveToken === "string" ? { driveToken } : {}),
          next: pending ? DRIVE_CONSENT_PENDING_NEXT : activeNext,
        };
        if (!pending) withLeaseTime(receipt, leaseId);
      }
      return receipt;
    },

    async driveWait(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("drive_wait", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const leaseId = gate.leaseId;
      const timeoutMs = Math.max(250, Math.min(opts.timeoutMs ?? 30_000, 90_000));
      const pollIntervalMs = Math.max(100, Math.min(opts.pollIntervalMs ?? 500, 2_000));
      const deadline = now() + timeoutMs;
      while (true) {
        const status = await runtimeDriveStatus();
        if (!status) {
          return refused("drive_wait", leaseId, "host_agent_unavailable", `${NO_HOST} Whether the operator has answered is not known.`, {
            retryable: true,
            next: "Call scua_drive_wait again with this leaseId once the host answers.",
          });
        }
        const lease = status.leases.find((entry) => entry?.leaseId === leaseId);
        const row = lease ?? status.recentlyEnded?.find((entry) => entry?.leaseId === leaseId);
        if (!row && status.incomplete) {
          return refused("drive_wait", leaseId, "lease_unverified", `The host has more leases than its list shows, and lease ${leaseId} is not in the part shown, so its state is not known.`, {
            retryable: true,
            next: "Call scua_drive_wait again with this leaseId. Do not begin another lease for the same work.",
          });
        }
        if (!row) {
          const next = describeComputerLeaseEnding({}).next;
          endRuntimeLease(leaseId, "lease_unknown", "the lease is no longer present on the host.", false, { next });
          return refused("drive_wait", leaseId, "lease_unknown", `Lease ${leaseId} is no longer present on the host, and how it ended is not known.`, { retryable: false, next });
        }
        const reading = readComputerLease(row);
        if (reading.state === "ended") {
          const { code, detail, next, ending } = reading;
          endRuntimeLease(leaseId, code, detail, false, { ended: ending, next });
          const receipt = refused("drive_wait", leaseId, code, `Lease ${leaseId} is over: ${detail}`, { retryable: false, next });
          receipt.data = { ...(receipt.data as Record<string, unknown>), ended: true, ...(ending.endReason ? { endReason: ending.endReason } : {}), endedAs: ending };
          return receipt;
        }
        if (reading.state === "unclear") {
          return refused("drive_wait", leaseId, "lease_unverified", reading.detail, {
            retryable: false,
            next: "Check scua_drive_status, and do not act under this lease until it is active.",
          });
        }
        if (reading.state === "live") {
          const clock = leaseClocks.get(leaseId);
          if (clock) clock.pending = false;
          const screenId = runtimeScreens.get(leaseId);
          const next = clock?.screen === "agent" && !screenId && clock.targets.includes("agent-screen")
            ? "The lease is active. Call scua_layer_open (with apps) to move target apps onto the Agent Screen."
            : "The lease is active. Pass leaseId with each call.";
          return withLeaseTime({
            source: "scout-computer",
            ok: true,
            action: "drive_wait",
            leaseId,
            at: now(),
            data: {
              leaseId,
              consent: "active",
              status: "driving",
              ...(screenId ? { screenId } : {}),
              lease,
              via: "runtime",
              next,
            },
          }, leaseId);
        }
        if (now() >= deadline) {
          return {
            source: "scout-computer",
            ok: false,
            action: "drive_wait",
            leaseId,
            at: now(),
            error: `${DRIVE_CONSENT_PENDING_NEXT} (lease_pending)`,
            data: {
              code: "lease_pending",
              consent: "pending",
              status: "pending",
              retryable: true,
              via: "runtime",
              next: "Call scua_drive_wait again with this leaseId, or tell the operator the request is waiting at the host.",
            },
          };
        }
        await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
      }
    },

    async driveRelease(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("drive_release", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const outcome = opts.outcome === "done" || opts.outcome === "failed" || opts.outcome === "cancelled" ? opts.outcome : undefined;
      const receipt = await underLease("drive_release", "drive.release", "/drive/release", gate.leaseId, {
        ...(outcome ? { outcome } : {}),
        ...(opts.summary ? { summary: opts.summary.slice(0, 500) } : {}),
      });
      if (receipt.ok) {
        endRuntimeLease(gate.leaseId, "lease_released", "it was released.", true);
        // The lease is over: time left on it no longer means anything.
        if (receipt.data && typeof receipt.data === "object") delete (receipt.data as Record<string, unknown>).leaseTime;
      }
      return receipt;
    },

    async driveNote(opts): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const note = normalizeDriveNoteLine(opts.line);
      if (!note.line) {
        return { source: "scout-computer", ok: false, action: "drive_note", error: "drive_note requires a non-empty line.", at };
      }
      const gate = await leaseGate("drive_note", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const receipt = await underLease("drive_note", "drive.touch", "/drive/touch", gate.leaseId, { note: note.line });
      if (receipt.ok && (receipt.data as { status?: unknown }).status !== "driving") {
        return {
          source: "scout-computer", ok: false, action: "drive_note", leaseId: gate.leaseId, at,
          error: "Scout Computer did not store the note: the lease is not active. It may still be waiting for the operator, or it has ended.",
        };
      }
      return receipt;
    },

    async layerStatus(opts: ComputerLayerRef = {}): Promise<ComputerLayerStatus> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_status", opts.leaseId);
      // The agent screen is the host's. What the host said, or why the call was refused, is under handoff.
      const said = (receipt: ComputerReceipt): ComputerLayerStatus => {
        const data = (receipt.data ?? {}) as Record<string, unknown>;
        if (receipt.ok) return { active: data.status !== "closed", owner: "detached", handoff: { ...data, leaseId: receipt.leaseId } };
        if (data.code === "screen_not_open") return { active: false, owner: "detached", handoff: { via: "runtime", leaseId: receipt.leaseId } };
        return { active: false, handoff: { via: "runtime", ...(receipt.leaseId ? { leaseId: receipt.leaseId } : {}), error: receipt.error, code: data.code } };
      };
      if (gate.use === "refuse") return said(gate.receipt);
      await settleJoin(gate.leaseId, opts.screenId);
      const screen = leasedScreen("layer_status", gate.leaseId, opts.screenId);
      if ("receipt" in screen) {
        // No screen opened here and none named: for this process there is none.
        return !opts.leaseId
          ? { active: false, owner: "detached", handoff: { via: "runtime", leaseId: gate.leaseId } }
          : said(screen.receipt);
      }
      return said(await underLease("layer_status", "screen.status", "/screen/status", gate.leaseId, { screenId: screen.screenId }));
    },

    async layerPlace(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_place", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const browser = await profileTarget("layer_place", gate.leaseId, opts.profile);
      if (browser.receipt) return browser.receipt;
      const apps = [...(opts.apps ?? []), ...(browser.target ? [browser.target.bundleId] : [])]
        .map((app) => app.trim()).filter((app, index, all) => app && all.indexOf(app) === index);
      if (!apps.length || apps.length > 4) return incomplete("layer_place", gate.leaseId, "pass apps: 1 to 4 bundle ids, each named on the lease, or profile.");
      const screenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      return underLease("layer_place", "screen.place", "/screen/place", gate.leaseId, {
        apps,
        ...(browser.target ? { pids: [browser.target.pid] } : {}),
        ...(screenId ? { screenId } : {}),
      });
    },

    async layerShare(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_share", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (!SCREEN_SHARING_LEVELS.includes(opts.sharing)) return incomplete("layer_share", gate.leaseId, "pass sharing: private, watch or act.");
      const screenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      return underLease("layer_share", SHARED_SCREEN_METHOD, "/screen/share", gate.leaseId, { sharing: opts.sharing, ...(screenId ? { screenId } : {}) });
    },

    async layerOpen(opts: ComputerLayerOpenOptions & ComputerLayerRef & ComputerRecordingOptions & { apps?: string[]; profile?: string; sharing?: ComputerScreenSharing; record?: boolean } = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_open", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (opts.sharing !== undefined && !SCREEN_SHARING_LEVELS.includes(opts.sharing)) {
        return incomplete("layer_open", gate.leaseId, "sharing is private, watch or act.");
      }
      if (opts.sharing !== undefined && opts.sharing !== "private" && !(await runtimeCan(SHARED_SCREEN_METHOD))) {
        return refused("layer_open", gate.leaseId, "host_agent_unsupported",
          `This host's Scout Computer does not serve shared agent screens, so a screen cannot be opened for ${opts.sharing}.`);
      }
      if (opts.pid !== undefined || opts.windowId !== undefined || opts.windowTitle) {
        return incomplete("layer_open", gate.leaseId,
          "an app is named by bundle id and all its open windows move. Pass apps (or bundleId); leave pid, windowId and windowTitle out.");
      }
      const browser = await profileTarget("layer_open", gate.leaseId, opts.profile);
      if (browser.receipt) return browser.receipt;
      const apps = [...(opts.apps ?? []), ...(opts.bundleId ? [opts.bundleId] : []), ...(browser.target ? [browser.target.bundleId] : [])]
        .map((app) => app.trim()).filter((app, index, all) => app && all.indexOf(app) === index);
      if (apps.length > 4) return incomplete("layer_open", gate.leaseId, "pass at most 4 apps.");
      if ((opts.width === undefined) !== (opts.height === undefined)) {
        return incomplete("layer_open", gate.leaseId, "pass width and height together, or neither.");
      }
      // The named apps' open windows move to the agent's own screen and go back when the run ends.
      const hasRecordingFormat = opts.fidelity !== undefined || opts.codec !== undefined || opts.fps !== undefined;
      if (hasRecordingFormat && !opts.record) {
        return incomplete("layer_open", gate.leaseId, "fidelity, codec, and fps on layer open require record: true.");
      }
      const resolvedRecording = opts.record
        ? resolveComputerRecordingOptions(opts, true)
        : resolveComputerRecordingOptions({ width: opts.width, height: opts.height }, false);
      const receipt = await underLease("layer_open", "screen.open", "/screen/open", gate.leaseId, {
        ...(resolvedRecording.width !== undefined ? { width: resolvedRecording.width, height: resolvedRecording.height } : {}),
        ...(opts.pip !== undefined ? { pip: opts.pip } : {}),
        ...(apps.length ? { apps } : {}),
        // Scout's own browser moves alone: the agent takes only this process of its app.
        ...(browser.target ? { pids: [browser.target.pid] } : {}),
        ...(opts.sharing !== undefined ? { sharing: opts.sharing } : {}),
        ...(opts.record ? { record: true } : {}),
        ...(opts.record && resolvedRecording.codec !== undefined ? { codec: resolvedRecording.codec } : {}),
        ...(opts.record && resolvedRecording.fps !== undefined ? { fps: resolvedRecording.fps } : {}),
      });
      const screenId = receipt.ok ? (receipt.data as { screenId?: unknown }).screenId : undefined;
      if (typeof screenId === "string" && screenId) runtimeScreens.set(gate.leaseId, screenId);
      if (receipt.ok && opts.record) {
        const path = recordingPath(receipt.data, "recording", "path");
        const clock = leaseClocks.get(gate.leaseId);
        if (clock) clock.recording = { ...(path ? { path } : {}), ...(typeof screenId === "string" ? { screenId } : {}), startedAt: now() };
        if (path) receipt.data = { ...(receipt.data as Record<string, unknown>), recording: path, recordingPath: path };
        withLeaseTime(receipt, gate.leaseId);
      }
      return receipt;
    },

    async layerClose(opts: ComputerLayerRef = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_close", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      await settleJoin(gate.leaseId, opts.screenId);
      const screen = leasedScreen("layer_close", gate.leaseId, opts.screenId);
      if ("receipt" in screen) return screen.receipt;
      const recording = leaseClocks.get(gate.leaseId)?.recording;
      const receipt = await underLease("layer_close", "screen.close", "/screen/close", gate.leaseId, { screenId: screen.screenId });
      if (receipt.ok && runtimeScreens.get(gate.leaseId) === screen.screenId) runtimeScreens.delete(gate.leaseId);
      if (receipt.ok && recording) {
        // Closing the screen ends its recording; the movie stays where it was written.
        const clock = leaseClocks.get(gate.leaseId);
        if (clock) delete clock.recording;
        const path = recordingPath(receipt.data, "path", "recording") ?? recording.path;
        receipt.data = { ...(receipt.data as Record<string, unknown>), recording: { ...(path ? { path } : {}), stoppedWithScreen: true } };
      }
      return receipt;
    },

    async layerSnapshot(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_snapshot", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      // A lease has one agent screen, so the id may be left out.
      const snapshotScreenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      // The agent writes where it chooses; a path the caller asked for is filled by a copy made here.
      const receipt = await underLease("layer_snapshot", "screen.snapshot", "/screen/snapshot", gate.leaseId, {
        ...(snapshotScreenId ? { screenId: snapshotScreenId } : {}),
        ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
        ...(opts.full === true ? { full: true } : {}),
      });
      if (receipt.ok) {
        const data = receipt.data as { outputPath?: unknown; path?: unknown };
        const written = typeof data.outputPath === "string" ? data.outputPath : typeof data.path === "string" ? data.path : undefined;
        if (written) receipt.outputPath = written;
        const wanted = opts.out?.trim();
        if (!remoteHost && wanted && written && resolvePath(wanted) !== written) {
          try {
            await copyCapture(written, resolvePath(wanted));
            receipt.outputPath = resolvePath(wanted);
          } catch (error) {
            receipt.data = { ...(receipt.data as Record<string, unknown>), copyError: (error as Error).message };
          }
        }
      }
      return receipt;
    },

    async layerRecord(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const action = opts.action === "stop" ? "layer_record_stop" : "layer_record_start";
      const gate = await leaseGate(action, opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (opts.action !== "start" && opts.action !== "stop") return incomplete(action, gate.leaseId, "pass action: start or stop.");
      await settleJoin(gate.leaseId, opts.screenId);
      // A lease has one agent screen, so the id may be left out: the host records the lease's own.
      const screenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      const clock = leaseClocks.get(gate.leaseId);
      if (opts.action === "start") {
        const resolvedRecording = resolveComputerRecordingOptions(opts, false);
        const receipt = await underLease(action, "screen.record.start", "/screen/record/start", gate.leaseId, {
          ...(screenId ? { screenId } : {}),
          ...(resolvedRecording.codec !== undefined ? { codec: resolvedRecording.codec } : {}),
          ...(resolvedRecording.fps !== undefined ? { fps: resolvedRecording.fps } : {}),
        });
        if (receipt.ok) {
          const path = recordingPath(receipt.data, "path", "recording", "outputPath");
          if (clock) clock.recording = { ...(path ? { path } : {}), ...(screenId ? { screenId } : {}), startedAt: now() };
          receipt.data = {
            ...(receipt.data as Record<string, unknown>),
            ...(path ? { recordingPath: path } : {}),
            next: "The recording runs until layer record stop, layer close, or the end of the lease. This process keeps the lease alive while it runs.",
          };
          withLeaseTime(receipt, gate.leaseId);
        }
        return receipt;
      }
      const started = clock?.recording;
      const receipt = await underLease(action, "screen.record.stop", "/screen/record/stop", gate.leaseId, screenId ? { screenId } : {});
      if (receipt.ok) {
        if (clock) delete clock.recording;
        const written = recordingPath(receipt.data, "path", "recording", "outputPath") ?? started?.path;
        if (written) {
          receipt.outputPath = written;
          receipt.data = { ...(receipt.data as Record<string, unknown>), recordingPath: written };
        }
        const wanted = opts.out?.trim();
        if (!remoteHost && wanted && written && resolvePath(wanted) !== written) {
          try {
            await copyCapture(written, resolvePath(wanted));
            receipt.outputPath = resolvePath(wanted);
            receipt.data = { ...(receipt.data as Record<string, unknown>), recordingPath: resolvePath(wanted), writtenAt: written };
          } catch (error) {
            receipt.data = { ...(receipt.data as Record<string, unknown>), copyError: (error as Error).message };
          }
        }
        withLeaseTime(receipt, gate.leaseId);
      }
      return receipt;
    },

    currentLease(): ComputerLeaseInfo | null {
      if (!lastRuntimeLeaseId || !runtimeDriveTokens.has(lastRuntimeLeaseId)) return null;
      const clock = leaseClocks.get(lastRuntimeLeaseId);
      if (!clock) return null;
      const screenId = runtimeScreens.get(lastRuntimeLeaseId);
      return {
        leaseId: clock.leaseId,
        targets: [...clock.targets],
        tiers: [...clock.tiers],
        pending: clock.pending,
        ...(screenId ? { screenId } : {}),
        ...(clock.recording ? { recording: { ...clock.recording } } : {}),
      };
    },

    renewLeases,

    async layerPip(opts: ComputerLayerRef = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_pip", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      await settleJoin(gate.leaseId, opts.screenId);
      const screen = leasedScreen("layer_pip", gate.leaseId, opts.screenId);
      if ("receipt" in screen) return screen.receipt;
      return underLease("layer_pip", "screen.pip", "/screen/pip", gate.leaseId, { screenId: screen.screenId });
    },

    async listWindows(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const byName = namedByDisplayName("windows", opts, opts.leaseId);
      if (byName) return byName;
      const raised = "raise is not part of a window list. List without raise; to bring the app forward, use focus.";
      if (!opts.bundleId && opts.pid === undefined) {
        if (opts.raise) return incomplete("windows", undefined, raised);
        // The window order needs no lease, and the agent sends no titles.
        return windowOrder("windows");
      }
      const gate = await leaseGate("windows", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (opts.raise) return incomplete("windows", gate.leaseId, raised);
      const target = leasedTarget("windows", gate.leaseId, opts);
      if ("receipt" in target) return target.receipt;
      return underLease("windows", "windows.list", "/windows/list", gate.leaseId, target.body);
    },

    async screenshot(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const byName = namedByDisplayName("screenshot", opts, opts.leaseId);
      if (byName) return byName;
      const gate = await leaseGate("screenshot", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (opts.region || !(opts.bundleId || opts.pid !== undefined)) {
        return incomplete("screenshot", gate.leaseId,
          "a capture is of one app's window. Pass bundleId or pid (and windowId for one window); no lease covers a region or the whole screen.");
      }
      const target = leasedTarget("screenshot", gate.leaseId, opts);
      if ("receipt" in target) return target.receipt;
      // The runtime picks where the agent writes; a path the caller asked for is filled by a copy made here.
      const receipt = await underLease("screenshot", "capture.screenshotAppWindow", "/screenshot", gate.leaseId, {
        ...target.body,
        ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
      });
      const wanted = opts.outputPath?.trim();
      if (!remoteHost && receipt.ok && wanted && receipt.outputPath && receipt.outputPath !== wanted) {
        try {
          await copyCapture(receipt.outputPath, wanted);
          receipt.outputPath = wanted;
        } catch (error) {
          receipt.data = { ...(receipt.data as Record<string, unknown>), copyError: (error as Error).message };
        }
      }
      return receipt;
    },

    async focus(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const byName = namedByDisplayName("focus", opts, opts.leaseId);
      if (byName) return byName;
      const gate = await leaseGate("focus", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (opts.title) {
        return incomplete("focus", gate.leaseId, "a focus brings an app forward, not one window by title. Leave title out.");
      }
      if (opts.launch && opts.bundleId) return underLease("focus", "app.launch", "/launch", gate.leaseId, { bundleId: opts.bundleId });
      const target = leasedTarget("focus", gate.leaseId, opts);
      if ("receipt" in target) return target.receipt;
      const openScreenId = runtimeScreens.get(gate.leaseId);
      if (openScreenId && await runtimeCan("screen.focus")) {
        return underLease("focus", "screen.focus", "/screen/focus", gate.leaseId, {
          screenId: openScreenId,
          ...target.body,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
        });
      }
      // Bringing an app (or one existing window by windowId) forward on the live screen (or Agent Screen when screenId is accepted).
      return withAgentScreenGuidance(await underLease("focus", "app.activate", "/activate", gate.leaseId, {
        ...target.body,
        ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
        ...(openScreenId ? { screenId: openScreenId } : {}),
      }), gate.leaseId);
    },

    async inspect(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const byName = namedByDisplayName("inspect", opts, opts.leaseId);
      if (byName) return byName;
      const gate = await leaseGate("inspect", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const target = leasedTarget("inspect", gate.leaseId, opts);
      if ("receipt" in target) return target.receipt;
      return withAgentScreenGuidance(await underLease("inspect", "ui.inspect", "/inspect", gate.leaseId, {
        ...target.body,
        ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
      }), gate.leaseId);
    },

    async act(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const byName = namedByDisplayName(opts.kind, opts.target, opts.leaseId);
      if (byName) return byName;
      const gate = await leaseGate(opts.kind, opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      return actUnderLease(opts, gate.leaseId);
    },

    async browserLeaseAcquire(opts) {
      const answer = await runtimeRequest("POST", "/browser-lease/acquire", {
        driverId: opts.driverId,
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(opts.targetBundleId ? { targetBundleId: opts.targetBundleId } : {}),
        note: opts.note,
        ...(opts.pip !== undefined ? { pip: opts.pip } : {}),
        ...(opts.consentWaitMs !== undefined ? { consentWaitMs: opts.consentWaitMs } : {}),
      }).catch(() => null);
      if (!answer) {
        return { ok: false, code: "host_agent_unavailable", error: "Scout runtime is not reachable." };
      }
      if (answer.status === 404) {
        return { ok: false, unsupported: true, code: "not_found" };
      }
      const body = (answer.body && typeof answer.body === "object" ? answer.body : {}) as Record<string, unknown>;
      if (answer.status >= 200 && answer.status < 300 && body.ok === true) {
        const rawBounds = body.windowBounds && typeof body.windowBounds === "object"
          ? body.windowBounds as Record<string, unknown>
          : undefined;
        const windowBounds = rawBounds
          && typeof rawBounds.x === "number"
          && typeof rawBounds.y === "number"
          && typeof rawBounds.width === "number"
          && typeof rawBounds.height === "number"
          ? { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height }
          : undefined;
        return {
          ok: true,
          reused: body.reused === true,
          leaseId: typeof body.leaseId === "string" ? body.leaseId : undefined,
          screenId: typeof body.screenId === "string" ? body.screenId : undefined,
          pip: typeof body.pip === "boolean" ? body.pip : undefined,
          windowBounds,
          expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : undefined,
          idleExpiresAt: typeof body.idleExpiresAt === "number" ? body.idleExpiresAt : undefined,
        };
      }
      return {
        ok: false,
        code: typeof body.error === "string" ? body.error : undefined,
        consent: typeof body.consent === "string" ? body.consent : undefined,
        leaseId: typeof body.leaseId === "string" ? body.leaseId : undefined,
        retryable: typeof body.retryable === "boolean" ? body.retryable : undefined,
        next: typeof body.next === "string" && body.next ? body.next : undefined,
        error: typeof body.detail === "string" ? body.detail : (typeof body.error === "string" ? body.error : "Browser lease request failed."),
      };
    },

    async browserLeaseNote(opts) {
      const answer = await runtimeRequest("POST", "/browser-lease/note", {
        driverId: opts.driverId,
        ...(opts.profile ? { profile: opts.profile } : {}),
        note: opts.note,
      }).catch(() => null);
      if (!answer) return { ok: false };
      if (answer.status === 404) return { ok: false, unsupported: true };
      return { ok: answer.status >= 200 && answer.status < 300 };
    },

    async browserLeaseRelease(opts) {
      const answer = await runtimeRequest("POST", "/browser-lease/release", {
        driverId: opts.driverId,
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(opts.outcome ? { outcome: opts.outcome } : {}),
        ...(opts.summary ? { summary: opts.summary } : {}),
      }).catch(() => null);
      if (!answer) return { ok: false };
      if (answer.status === 404) return { ok: false, unsupported: true };
      return { ok: answer.status >= 200 && answer.status < 300 };
    },
  };
}

/**
 * Local-only descriptor of the active virtual agent screen's hardware H.264
 * WebSocket stream. `videoToken` must never be forwarded to browser clients;
 * the trusted local server authenticates upstream on the viewer's behalf.
 */
export type LocalAgentScreenVideo = {
  active: true;
  screenId: string;
  agent?: string;
  displayId?: number;
  width?: number;
  height?: number;
  originX?: number;
  originY?: number;
  pip?: boolean;
  videoPort?: number;
  videoToken?: string;
};

export async function resolveLocalAgentScreenVideo(
  agentCall: ComputerAgentCall = callComputerAgent,
): Promise<LocalAgentScreenVideo | null> {
  const reply = await agentCall("drive.status", {}, { timeoutMs: 3_000 }).catch(() => null);
  if (!reply?.ok) return null;
  const raw = reply.result?.liveScreen;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.active !== true || typeof parsed.screenId !== "string" || !parsed.screenId) {
      return null;
    }
    return {
      active: true,
      screenId: parsed.screenId,
      ...(typeof parsed.agent === "string" ? { agent: parsed.agent } : {}),
      ...(typeof parsed.displayId === "number" ? { displayId: parsed.displayId } : {}),
      ...(typeof parsed.width === "number" ? { width: parsed.width } : {}),
      ...(typeof parsed.height === "number" ? { height: parsed.height } : {}),
      ...(typeof parsed.originX === "number" ? { originX: parsed.originX } : {}),
      ...(typeof parsed.originY === "number" ? { originY: parsed.originY } : {}),
      ...(typeof parsed.pip === "boolean" ? { pip: parsed.pip } : {}),
      ...(typeof parsed.videoPort === "number" && parsed.videoPort > 0 ? { videoPort: parsed.videoPort } : {}),
      ...(typeof parsed.videoToken === "string" && parsed.videoToken.length > 0 ? { videoToken: parsed.videoToken } : {}),
    };
  } catch {
    return null;
  }
}
