/**
 * Scout Computer runtime bridge: resolves the local ScoutComputer helper app,
 * maintains a persistent JSON-RPC WebSocket connection to its supervision agent
 * (for drive leases and HUD notes), manages the off-screen virtual agent layer
 * + PiP viewer, and executes native macOS desktop commands (windows, screenshots,
 * focus, Accessibility inspection, blink/foreground input, OCR) behind structured
 * ComputerReceipts.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import {
  readComputerRuntimeCapabilities,
  requestComputerRuntime,
  type ComputerRuntimeAnswer,
  type ComputerRuntimeCapabilities,
  type ComputerRuntimeRequest,
} from "./runtime-route.js";
import type {
  ComputerActKind,
  ComputerLayerBounds,
  ComputerLayerStatus,
  ComputerReceipt,
  ComputerStatus,
} from "@openscout/protocol";

export type { ComputerRuntimeAnswer, ComputerRuntimeCapabilities, ComputerRuntimeRequest } from "./runtime-route.js";

const execFileAsync = promisify(execFile);

const DEFAULT_AGENT_PORT = 4319;
/** Protocol version that ScoutComputerAgent requires alongside `authToken`. */
const AGENT_AUTH_PROTOCOL_VERSION = "2";
const HOST_COMMAND_TIMEOUT_MS = 20_000;
const LAYER_STATE_WAIT_MS = 3_000;
const LAYER_CLOSE_WAIT_MS = 3_000;
const LAYER_CONTROL_WAIT_MS = 1_500;
const LAYER_POLL_MS = 40;

export type ScoutComputerAgentRpc = (
  method: string,
  params?: Record<string, string>,
) => Promise<{ ok: boolean; result?: Record<string, string>; error?: string }>;

export type ScoutComputerOptions = {
  binaryPath?: string;
  agentPort?: number;
  agentLayerRoot?: string;
  execImpl?: (file: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
  agentRpcImpl?: ScoutComputerAgentRpc;
  /**
   * Path to the agent's capability token. The default agent RPC reads it on
   * every request and sends it as `authToken`. Ignored when `agentRpcImpl` is set.
   */
  agentCapabilityTokenPath?: string;
  isAliveImpl?: (pid: number) => boolean;
  signalImpl?: (pid: number, signal: NodeJS.Signals) => void;
  /** Require an approved Scout Computer lease for live foreground input when the agent is reachable (default: true). */
  requireDriveLease?: boolean;
  /**
   * One request to the runtime's /v1/host-agent/computer routes. An operation
   * goes that way when the runtime says the agent has its method; otherwise it
   * takes the older path (the agent directly, or the Scout Computer binary).
   * Defaults to the local runtime, except when `agentRpcImpl`, `execImpl` or
   * `agentPort` is set: the runtime talks to its own agent, not to one the
   * caller chose, so it is then not asked unless this is set too.
   */
  runtimeRequestImpl?: ComputerRuntimeRequest;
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

export const DRIVE_CONSENT_PENDING_NEXT = "The operator has been asked at the host. Retry the act; it answers pending until they decide.";

export type ComputerDriveLeaseSummary = {
  leaseId: string;
  agent?: string;
  task?: string;
  mode?: string;
  status?: string;
  pointerControl?: boolean;
  /** Set on a lease the operator was asked about: what it may touch, and whether they have answered. */
  targets?: string[] | string;
  consent?: string;
};

export type ComputerTargetSelector = {
  bundleId?: string;
  app?: string;
  pid?: number;
};

export type ComputerLayerOpenOptions = {
  bundleId?: string;
  pid?: number;
  width?: number;
  height?: number;
  pip?: boolean;
  windowId?: number;
  windowTitle?: string;
  owner?: "caller" | "detached";
};

function agentUrlFor(port: number): string {
  return `ws://127.0.0.1:${port}`;
}

export function defaultAgentCapabilityTokenPath(): string {
  return resolvePath(homedir(), "Library/Application Support/Computer/runtime/agent/capability-token");
}

/**
 * Reads the agent's capability token. The agent rewrites the file each time it
 * starts, so callers read it per request instead of caching it. Returns
 * undefined when the file is missing, unreadable, or empty (for example, on a
 * host without Scout Computer).
 */
export async function readAgentCapabilityToken(path: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path, "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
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

export function defaultAgentLayerStateDir(): string {
  return resolvePath(homedir(), "Library/Application Support/Computer/agent-screen");
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function defaultSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function discoverRunningBinary(
  execImpl: (file: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>,
): Promise<string | null> {
  try {
    const { stdout } = await execImpl("/bin/ps", ["-axo", "command="], { timeout: 2_000 });
    for (const rawLine of stdout.split(/\r?\n/)) {
      const match = /^(\/[^\n]*?\/ScoutComputer\.app\/Contents\/MacOS\/ScoutComputer)(?:\s|$)/.exec(rawLine.trim());
      if (match?.[1] && existsSync(match[1])) {
        return match[1];
      }
    }
  } catch {
    // ignore ps failures
  }
  return null;
}

export async function resolveScoutComputerBinary(
  options: ScoutComputerOptions = {},
): Promise<string | null> {
  const execImpl = options.execImpl ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, maxBuffer: 8 * 1024 * 1024 }));
  const direct = [
    options.binaryPath,
    process.env.SCOUT_COMPUTER_BIN,
    "/Applications/ScoutComputer.app/Contents/MacOS/ScoutComputer",
    join(homedir(), "Applications/ScoutComputer.app/Contents/MacOS/ScoutComputer"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of direct) {
    if (existsSync(candidate)) return candidate;
  }
  return discoverRunningBinary(execImpl);
}

function parseJsonOrText(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

interface WindowOrderEntry {
  owner?: string;
  bundleId?: string;
  pid?: number;
  title?: string;
}

interface RawLayerStateFile {
  pid: number;
  displayId?: number;
  bounds?: ComputerLayerBounds;
  pip?: boolean;
  paused?: boolean;
  takenOver?: boolean;
  windows?: Array<{
    windowId?: number;
    pid?: number;
    bundleId?: string;
    title?: string;
    frame?: ComputerLayerBounds;
    originalFrame?: ComputerLayerBounds;
  }>;
}

interface RawLayerRequestFile {
  owner?: "caller" | "detached";
  ownerPid?: number;
  subject?: { bundleId?: string; pid?: number };
  pid?: number;
}

async function resolveTarget(
  target: ComputerTargetSelector | undefined,
  runWindowOrder: () => Promise<WindowOrderEntry[]>,
): Promise<{ pid?: number; bundleId?: string } | { error: string }> {
  if (!target) return {};
  if (target.pid !== undefined) return { pid: target.pid, bundleId: target.bundleId };
  if (target.bundleId) return { bundleId: target.bundleId };
  if (!target.app) return {};

  const needle = target.app.trim().toLowerCase();
  const windows = await runWindowOrder();
  const exact = windows.filter((w) => w.owner?.trim().toLowerCase() === needle);
  const matches = exact.length > 0
    ? exact
    : windows.filter((w) => w.owner?.trim().toLowerCase().includes(needle));

  const first = matches[0];
  if (!first) {
    return {
      error: `No running app window matched '${target.app}'. Call scout_computer_windows to see running apps or pass bundleId/pid.`,
    };
  }
  // Prefer pid when multiple distinct pids share the same bundleId so ScoutComputer never fails with ambiguousApplication.
  const distinctPids = new Set(matches.map((m) => m.pid).filter((p): p is number => typeof p === "number"));
  if (first.bundleId && distinctPids.size <= 1) {
    return { bundleId: first.bundleId, pid: first.pid };
  }
  if (typeof first.pid === "number") {
    return { pid: first.pid, bundleId: first.bundleId };
  }
  return { bundleId: first.bundleId };
}

function appendResolvedTargetArgs(args: string[], resolved: { pid?: number; bundleId?: string }): void {
  if (resolved.pid !== undefined && !resolved.bundleId) {
    args.push("--pid", String(resolved.pid));
  } else if (resolved.bundleId) {
    args.push("--bundle-id", resolved.bundleId);
  } else if (resolved.pid !== undefined) {
    args.push("--pid", String(resolved.pid));
  }
}

function pointInBounds(x: number, y: number, bounds: ComputerLayerBounds | undefined): boolean {
  if (!bounds) return true;
  return x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height;
}

function layerSubjectFromStatus(status: ComputerLayerStatus): { bundleId?: string; pid?: number } | undefined {
  if (status.subject?.bundleId || status.subject?.pid !== undefined) {
    return status.subject;
  }
  const first = status.layer?.windows?.[0];
  if (!first) return undefined;
  return first.bundleId ? { bundleId: first.bundleId } : first.pid !== undefined ? { pid: first.pid } : undefined;
}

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
  status(): Promise<ComputerStatus>;
  driveStatus(): Promise<{ connected: boolean; state: string; leases: ComputerDriveLeaseSummary[] }>;
  driveBegin(options: {
    task: string;
    mode?: "background" | "attention";
    agent?: string;
    sessionId?: string;
    project?: string;
    watchBundleId?: string;
    attentionApproval?: string;
    showSupervisionLabel?: boolean;
    pointerControl?: boolean;
    /**
     * Join another agent's screen instead of opening one: the screen's id and
     * the role, both or neither. Needs a scoped lease whose targets name
     * agent-screen (and never any-app), with the read or act tier to watch and
     * the act tier to act.
     */
    joinScreen?: string;
    joinRole?: ComputerScreenJoinRole;
  } & ComputerDriveScope): Promise<ComputerReceipt>;
  driveRelease(options: { leaseId: string; outcome?: "done" | "failed" | "cancelled" | string; summary?: string; driveToken?: string }): Promise<ComputerReceipt>;
  driveNote(options: { line: string } & ComputerLeaseRef): Promise<ComputerReceipt>;
  layerStatus(options?: ComputerLayerRef): Promise<ComputerLayerStatus>;
  /**
   * Under a runtime lease, `apps` (or `bundleId`) names up to four apps whose open windows move to
   * the agent's own screen; they go back when the run ends. Each must be named on the lease.
   */
  layerOpen(options?: ComputerLayerOpenOptions & ComputerLayerRef & { apps?: string[]; sharing?: ComputerScreenSharing }): Promise<ComputerReceipt>;
  /** Changes who else may use the agent screen this lease opened. Only under a runtime lease, and only for the opener. */
  layerShare(options: { sharing: ComputerScreenSharing } & ComputerLayerRef): Promise<ComputerReceipt>;
  /** Moves the named apps' open windows onto the lease's agent screen. Only under a runtime lease. */
  layerPlace(options: { apps: string[] } & ComputerLayerRef): Promise<ComputerReceipt>;
  layerClose(options?: ComputerLayerRef): Promise<ComputerReceipt>;
  layerSnapshot(options?: { windowId?: number; full?: boolean; out?: string } & ComputerLayerRef): Promise<ComputerReceipt>;
  layerPip(options?: ComputerLayerRef): Promise<ComputerReceipt>;
  listWindows(options?: ComputerTargetSelector & ComputerLeaseRef & { raise?: boolean }): Promise<ComputerReceipt>;
  screenshot(options?: ComputerTargetSelector & ComputerLeaseRef & {
    windowId?: number;
    region?: { x: number; y: number; width: number; height: number };
    outputPath?: string;
  }): Promise<ComputerReceipt>;
  focus(options: ComputerTargetSelector & ComputerLeaseRef & { title?: string; launch?: boolean }): Promise<ComputerReceipt>;
  inspect(options: ComputerTargetSelector & ComputerLeaseRef): Promise<ComputerReceipt>;
  act(options: {
    kind: ComputerActKind;
    target?: ComputerTargetSelector;
    leaseId?: string;
    driveToken?: string;
    x?: number;
    y?: number;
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
    imagePath?: string;
  }): Promise<ComputerReceipt>;
  close?(): void;
  /**
   * True while a drive lease begun on this client's own agent socket is still
   * held by it. The agent ends such a lease when that socket closes, so an
   * owner that wants the lease to last must not close the client. Always false
   * for leases begun through the runtime: the runtime holds those.
   */
  holdsOwnSocketLease?(): boolean;
}

const LIVE_INPUT_KINDS = new Set<ComputerActKind>(["click", "type", "key", "scroll", "drag"]);

function parseDriveSnapshot(raw: string | undefined): { state: string; leases: ComputerDriveLeaseSummary[] } {
  if (!raw) return { state: "idle", leases: [] };
  try {
    const parsed = JSON.parse(raw) as { state?: string; leases?: ComputerDriveLeaseSummary[] };
    return {
      state: typeof parsed.state === "string" ? parsed.state : "idle",
      leases: Array.isArray(parsed.leases) ? parsed.leases : [],
    };
  } catch {
    return { state: "idle", leases: [] };
  }
}

/**
 * A lease the operator was asked about: it names targets or carries a consent
 * state. Such a lease is used only through the runtime, with its drive token.
 */
export function isConsentLease(lease: { targets?: unknown; consent?: unknown } | null | undefined): boolean {
  if (!lease) return false;
  const { targets, consent } = lease;
  if (Array.isArray(targets) ? targets.length > 0 : targets !== undefined && targets !== null && targets !== "") return true;
  return consent !== undefined && consent !== null && consent !== "";
}

/**
 * The lease that lets an act run on the older path. A consent lease never
 * does: it was accepted for one caller and one set of apps, and this path
 * checks neither, so another agent's act must not ride it.
 */
function findActiveLease(
  leases: ComputerDriveLeaseSummary[],
  requestedLeaseId?: string,
  requireAttention = false,
): ComputerDriveLeaseSummary | null {
  const active = leases.filter((lease) => {
    if (lease.status !== "driving") return false;
    if (isConsentLease(lease)) return false;
    if (!requireAttention) return true;
    return lease.mode === "attention" || lease.pointerControl === true;
  });
  if (requestedLeaseId) {
    return active.find((lease) => lease.leaseId === requestedLeaseId) ?? null;
  }
  return active[0] ?? null;
}

/**
 * Persistent WebSocket RPC client for ScoutComputerAgent.
 * Keeping the socket open for the client lifetime keeps active drive leases
 * alive until explicitly released or the MCP process exits.
 */
class PersistentAgentRpc {
  private socket?: WebSocket;
  private connectPromise?: Promise<WebSocket | null>;
  private readonly pending = new Map<string, {
    resolve: (value: { ok: boolean; result?: Record<string, string>; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    private readonly port: number,
    private readonly capabilityTokenPath: string,
  ) {}

  async call(
    method: string,
    params: Record<string, string> = {},
  ): Promise<{ ok: boolean; result?: Record<string, string>; error?: string }> {
    const socket = await this.ensureConnected();
    if (!socket) {
      return { ok: false, error: `Scout Computer agent is not reachable at ${agentUrlFor(this.port)}.` };
    }
    // Read the token per request: the agent rewrites it on every start.
    const token = await readAgentCapabilityToken(this.capabilityTokenPath);
    const requestParams = withAgentCapabilityToken(params, token);
    const id = `scout-${Date.now()}-${randomUUID().slice(0, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: `Scout Computer agent at ${agentUrlFor(this.port)} timed out on ${method}.` });
      }, 2_500);
      this.pending.set(id, { resolve, timer });
      try {
        socket.send(JSON.stringify({ id, method, params: requestParams }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: (err as Error).message });
      }
    });
  }

  /** True while this client's socket to the agent is open. */
  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  close(): void {
    try {
      this.socket?.close(1000, "Scout Computer client closed");
    } catch {
      // ignore
    }
    this.socket = undefined;
    this.failPending("Scout Computer agent connection closed.");
  }

  private async ensureConnected(): Promise<WebSocket | null> {
    if (this.socket?.readyState === WebSocket.OPEN) return this.socket;
    if (!this.connectPromise) {
      this.connectPromise = this.connectOnce().finally(() => {
        this.connectPromise = undefined;
      });
    }
    return this.connectPromise;
  }

  private connectOnce(): Promise<WebSocket | null> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (socket: WebSocket | null) => {
        if (settled) return;
        settled = true;
        resolve(socket);
      };
      try {
        const socket = new WebSocket(agentUrlFor(this.port));
        const timer = setTimeout(() => {
          try { socket.close(); } catch {}
          done(null);
        }, 1_000);
        socket.addEventListener("open", () => {
          clearTimeout(timer);
          this.installSocket(socket);
          done(socket);
        }, { once: true });
        socket.addEventListener("error", () => {
          clearTimeout(timer);
          done(null);
        }, { once: true });
      } catch {
        done(null);
      }
    });
  }

  private installSocket(socket: WebSocket): void {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as {
          id?: string;
          ok?: boolean;
          result?: Record<string, string>;
          error?: string;
        };
        if (!payload.id) return;
        const waiter = this.pending.get(payload.id);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        this.pending.delete(payload.id);
        waiter.resolve({
          ok: Boolean(payload.ok),
          result: payload.result,
          error: payload.error,
        });
      } catch {
        // ignore non-matching frames
      }
    });
    socket.addEventListener("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.failPending("Scout Computer agent connection closed.");
    });
  }

  private failPending(error: string): void {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error });
    }
    this.pending.clear();
  }
}

export type ComputerAgentReply = { ok: boolean; result?: Record<string, string>; error?: string };
export type ComputerAgentCall = (
  method: string,
  params?: Record<string, string>,
  options?: { timeoutMs?: number },
) => Promise<ComputerAgentReply>;

/**
 * One request to the Scout Computer agent on its own connection, with the
 * capability token. In-place delivery uses it: its calls are rare, and some
 * (finding a composer in an Electron app) take longer than the persistent
 * client's timeout. Never throws; an unreachable agent is `ok: false`.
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
  const agentPort = options.agentPort ?? Number(process.env.SCOUT_COMPUTER_PORT ?? DEFAULT_AGENT_PORT);
  const requireDriveLease = options.requireDriveLease ?? true;
  const layerRoot = options.agentLayerRoot ?? defaultAgentLayerStateDir();
  const execImpl = options.execImpl
    ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, maxBuffer: 8 * 1024 * 1024 }));
  const isAlive = options.isAliveImpl ?? defaultIsAlive;
  const signalProcess = options.signalImpl ?? defaultSignal;

  const persistentRpc = options.agentRpcImpl ? null : new PersistentAgentRpc(
    agentPort,
    options.agentCapabilityTokenPath ?? defaultAgentCapabilityTokenPath(),
  );
  const agentRpc: ScoutComputerAgentRpc = options.agentRpcImpl
    ?? ((method, params) => persistentRpc!.call(method, params));
  // Leases begun on this client's own socket, not through the runtime. The
  // agent ends them when that socket closes.
  const ownSocketLeases = new Set<string>();

  function layerPaths() {
    return {
      stop: resolvePath(layerRoot, "layer.stop"),
      state: resolvePath(layerRoot, "state.json"),
      request: resolvePath(layerRoot, "request.json"),
      log: resolvePath(layerRoot, "layer.log"),
      controlRequest: resolvePath(layerRoot, "control.request.json"),
      controlReply: resolvePath(layerRoot, "control.reply.json"),
      handoff: resolvePath(layerRoot, "handoff.json"),
    };
  }

  async function clearLayerFiles(): Promise<void> {
    const paths = layerPaths();
    await Promise.all([
      rm(paths.state, { force: true }),
      rm(paths.request, { force: true }),
      rm(paths.stop, { force: true }),
      rm(paths.controlRequest, { force: true }),
      rm(paths.controlReply, { force: true }),
    ]);
  }

  async function readLayerStatus(): Promise<ComputerLayerStatus> {
    const paths = layerPaths();
    const [request, state, handoff] = await Promise.all([
      readJsonFile<RawLayerRequestFile>(paths.request),
      readJsonFile<RawLayerStateFile>(paths.state),
      readJsonFile<Record<string, unknown>>(paths.handoff),
    ]);
    const owner = request?.owner ?? "caller";
    const pid = state?.pid ?? request?.pid;
    if (!pid) {
      if (state || request) await clearLayerFiles();
      return { active: false, owner, ...(handoff ? { handoff } : {}) };
    }
    if (!isAlive(pid)) {
      await clearLayerFiles();
      return { active: false, owner, ...(handoff ? { handoff } : {}) };
    }
    return {
      active: true,
      owner,
      pid,
      ...(request?.subject ? { subject: request.subject } : {}),
      ...(state ? { layer: state } : {}),
      ...(handoff ? { handoff } : {}),
    };
  }

  async function waitForLayerExit(pid: number, budgetMs: number): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if (!isAlive(pid)) return true;
      await sleep(LAYER_POLL_MS);
    }
    return !isAlive(pid);
  }

  async function closeLayerInternal(): Promise<ComputerLayerStatus> {
    const paths = layerPaths();
    await rm(paths.handoff, { force: true });
    const [request, state] = await Promise.all([
      readJsonFile<RawLayerRequestFile>(paths.request),
      readJsonFile<RawLayerStateFile>(paths.state),
    ]);
    const pid = state?.pid ?? request?.pid;
    const owner = request?.owner ?? "caller";
    if (!pid && !state && !request) {
      return { active: false, owner };
    }
    await mkdir(layerRoot, { recursive: true });
    await writeFile(paths.stop, "stop\n");
    let gone = pid ? await waitForLayerExit(pid, LAYER_CLOSE_WAIT_MS) : true;
    if (!gone && pid) {
      signalProcess(pid, "SIGTERM");
      gone = await waitForLayerExit(pid, 1_500);
    }
    if (gone) {
      await clearLayerFiles();
    }
    return {
      active: !gone,
      owner,
      ...(request?.subject ? { subject: request.subject } : {}),
      ...(gone ? {} : { pid }),
    };
  }

  async function readDriveStatus(): Promise<{ connected: boolean; state: string; leases: ComputerDriveLeaseSummary[] }> {
    const res = await agentRpc("drive.status", {});
    if (!res.ok) {
      return { connected: false, state: "disconnected", leases: [] };
    }
    const snapshot = parseDriveSnapshot(res.result?.snapshot);
    return { connected: true, ...snapshot };
  }

  async function runHost(action: string, subcommand: string, args: string[], leaseId?: string): Promise<ComputerReceipt> {
    const at = Date.now();
    if (process.platform !== "darwin") {
      return {
        source: "scout-computer",
        ok: false,
        action,
        error: "Scout Computer native desktop automation is currently available on macOS.",
        at,
      };
    }
    const bin = await resolveScoutComputerBinary({ ...options, execImpl });
    if (!bin) {
      return {
        source: "scout-computer",
        ok: false,
        action,
        error: "ScoutComputer.app was not found. Start ScoutComputer.app or set SCOUT_COMPUTER_BIN.",
        at,
      };
    }
    try {
      const { stdout } = await execImpl(bin, [subcommand, ...args], { timeout: HOST_COMMAND_TIMEOUT_MS });
      const parsed = parseJsonOrText(stdout);
      const outputPath = typeof (parsed as { outputPath?: unknown })?.outputPath === "string"
        ? (parsed as { outputPath: string }).outputPath
        : undefined;
      return {
        source: "scout-computer",
        ok: true,
        action,
        ...(leaseId ? { leaseId } : {}),
        ...(outputPath ? { outputPath } : {}),
        data: parsed,
        at,
      };
    } catch (error) {
      const err = error as { stderr?: string; stdout?: string; message?: string };
      const detail = err.stderr?.trim() || err.stdout?.trim() || err.message || `ScoutComputer ${subcommand} failed`;
      return {
        source: "scout-computer",
        ok: false,
        action,
        ...(leaseId ? { leaseId } : {}),
        error: detail,
        at,
      };
    }
  }

  async function queryWindowOrder(): Promise<WindowOrderEntry[]> {
    const receipt = await runHost("windows", "window-order", []);
    if (!receipt.ok || !receipt.data || typeof receipt.data !== "object") return [];
    const list = (receipt.data as { windows?: unknown }).windows;
    return Array.isArray(list) ? (list as WindowOrderEntry[]) : [];
  }

  async function resolveSelectorOrError(
    action: string,
    selector?: ComputerTargetSelector,
  ): Promise<{ resolved: { pid?: number; bundleId?: string } } | { receipt: ComputerReceipt }> {
    const resolved = await resolveTarget(selector, queryWindowOrder);
    if ("error" in resolved) {
      return { receipt: { source: "scout-computer", ok: false, action, error: resolved.error, at: Date.now() } };
    }
    return { resolved };
  }

  async function verifyFrontmostTarget(
    action: string,
    resolved: { pid?: number; bundleId?: string },
  ): Promise<ComputerReceipt | null> {
    if (resolved.pid === undefined && !resolved.bundleId) return null;
    const windows = await queryWindowOrder();
    if (!windows.length) return null;
    const frontmost = windows[0]!;
    if (resolved.pid !== undefined && frontmost.pid !== undefined && frontmost.pid !== resolved.pid) {
      return {
        source: "scout-computer",
        ok: false,
        action,
        error: `Scout Computer refused ${action}: target pid ${resolved.pid} is not frontmost (active window is ${frontmost.owner ?? "unknown"} pid ${frontmost.pid}). Focus the target window or open an agent layer with scout_computer_layer_open before sending input.`,
        at: Date.now(),
      };
    }
    if (
      resolved.pid === undefined &&
      resolved.bundleId &&
      frontmost.bundleId &&
      frontmost.bundleId !== resolved.bundleId
    ) {
      return {
        source: "scout-computer",
        ok: false,
        action,
        error: `Scout Computer refused ${action}: target ${resolved.bundleId} is not frontmost (active window is ${frontmost.owner ?? frontmost.bundleId}). Focus the target window or open an agent layer with scout_computer_layer_open before sending input.`,
        at: Date.now(),
      };
    }
    return null;
  }

  // --- Through the runtime -------------------------------------------------
  // The runtime holds the agent connection and each lease's secret. A call
  // goes this way only when the runtime says the agent has the method; any
  // other answer (no runtime, an older runtime, an older agent) leaves the
  // call on the path above, unchanged. The order is fixed: the runtime route,
  // else the Scout Computer binary run by this process. Nothing here calls an
  // act or capture method on the agent directly: without a lease the agent
  // refuses those.
  const runtimeRequest: ComputerRuntimeRequest | null = options.runtimeRequestImpl
    ?? (options.agentRpcImpl || options.execImpl || options.agentPort !== undefined ? null : requestComputerRuntime);
  const RUNTIME_CAPABILITY_TTL_MS = 5_000;
  let runtimeCapability: { at: number; value: ComputerRuntimeCapabilities | null } | undefined;
  /** Leases this client began through the runtime. Only ids: the runtime keeps the secrets. */
  // The runtime gives a drive token with each lease it begins, and asks for it
  // with every later call under that lease. It is kept here, in this process's
  // memory, and is never put in a receipt unless the caller asked for it
  // (the CLI, which is one process per command and has to hand it on).
  const runtimeDriveTokens = new Map<string, string>();
  let lastRuntimeLeaseId: string | undefined;

  // Leases that ended while this process was using them, with the reason.
  // An ended lease is never a reason to try the older path: the operator
  // pressed Stop or No, and a plain retry must get that answer again, not a
  // second way in. The reason is given for the lease id, and for any call
  // without a lease id until a new drive begin.
  const endedRuntimeLeases = new Map<string, { code: string; detail: string }>();
  let endedWithoutSuccessor: string | undefined;
  const ENDED_LEASES_KEPT = 256;

  /** A token the caller passed for a lease begun by another process (the CLI's --drive-token). */
  function rememberDriveToken(opts: { leaseId?: string; driveToken?: string } | undefined): void {
    if (opts?.leaseId && opts.driveToken && !runtimeDriveTokens.has(opts.leaseId) && !endedRuntimeLeases.has(opts.leaseId)) {
      runtimeDriveTokens.set(opts.leaseId, opts.driveToken);
    }
  }

  function endRuntimeLease(leaseId: string, code: string, detail: string, released = false): void {
    runtimeDriveTokens.delete(leaseId);
    runtimeScreens.delete(leaseId);
    pendingJoins.delete(leaseId);
    endedRuntimeLeases.delete(leaseId);
    endedRuntimeLeases.set(leaseId, { code, detail });
    if (endedRuntimeLeases.size > ENDED_LEASES_KEPT) endedRuntimeLeases.delete(endedRuntimeLeases.keys().next().value!);
    if (lastRuntimeLeaseId === leaseId) {
      lastRuntimeLeaseId = undefined;
      // After its own release a caller has no lease in play. After a stop or a refusal it has an answer to hear.
      if (!released) endedWithoutSuccessor = leaseId;
    }
  }

  function endedReceipt(action: string, leaseId: string): ComputerReceipt {
    const ended = endedRuntimeLeases.get(leaseId)!;
    return {
      source: "scout-computer", ok: false, action, leaseId, at: Date.now(),
      error: `Lease ${leaseId} is over: ${ended.detail} (${ended.code}) Nothing was run, and nothing runs in its place. `
        + "If the work should continue, begin a new lease with drive begin.",
      data: { code: ended.code, via: "runtime", ended: true },
    };
  }

  function refusedUnderLease(action: string, leaseId: string, code: string, why: string): ComputerReceipt {
    return {
      source: "scout-computer", ok: false, action, leaseId, at: Date.now(),
      error: `${why} Nothing was run. (${code})`,
      data: { code, via: "runtime" },
    };
  }

  /** Under a runtime lease a call that the leased method cannot take is refused, never run another way. */
  const incomplete = (action: string, leaseId: string, what: string): ComputerReceipt =>
    refusedUnderLease(action, leaseId, "invalid_params", `Under lease ${leaseId} every ${action} goes through the Scout runtime, and this one cannot: ${what}`);

  /** The call through the runtime under a lease this process has the token for; refused when the agent lacks the method. */
  async function underLease(action: string, method: string, path: string, leaseId: string, body: Record<string, unknown>): Promise<ComputerReceipt> {
    if (!(await runtimeCan(method))) {
      return refusedUnderLease(action, leaseId, "host_agent_unsupported", `This host's Scout Computer does not serve ${method} under a lease, and under lease ${leaseId} nothing takes another path.`);
    }
    return runtimeLeased(action, path, leaseId, body);
  }

  type LeaseGate = { use: "older" } | { use: "runtime"; leaseId: string } | { use: "refuse"; receipt: ComputerReceipt };

  /**
   * Which path a call may take.
   *  - runtime: a lease this process holds the drive token for (passed, or the last one begun here).
   *  - refuse: the lease is over; or the runtime holds it for another process; or it is not a lease
   *    this process can show to be a legacy one.
   *  - older: no lease is in play, or the lease named is a legacy lease: active, with no targets and
   *    no consent state, so the operator was never asked about it and the runtime has no part in it.
   */
  async function leaseGate(action: string, passedLeaseId: string | undefined): Promise<LeaseGate> {
    if (!runtimeRequest) return { use: "older" };
    if (passedLeaseId && endedRuntimeLeases.has(passedLeaseId)) return { use: "refuse", receipt: endedReceipt(action, passedLeaseId) };
    const leaseId = passedLeaseId ?? lastRuntimeLeaseId;
    if (!leaseId) {
      return endedWithoutSuccessor && endedRuntimeLeases.has(endedWithoutSuccessor)
        ? { use: "refuse", receipt: endedReceipt(action, endedWithoutSuccessor) }
        : { use: "older" };
    }
    if (runtimeDriveTokens.has(leaseId)) return { use: "runtime", leaseId };
    // A lease id this process never began and has no token for.
    const capabilities = await runtimeCapabilities();
    if (!capabilities?.leased) return { use: "older" }; // This host has no scoped leases at all.
    const answer = await runtimeRequest("GET", "/drive/status").catch(() => null);
    const leases = answer?.status === 200 ? (answer.body as { leases?: unknown } | null)?.leases : undefined;
    if (!Array.isArray(leases)) {
      return { use: "refuse", receipt: refusedUnderLease(action, leaseId, "lease_unverified", `The Scout runtime did not say what lease ${leaseId} is, so it cannot be used.`) };
    }
    const lease = leases.find((entry) => (entry as { leaseId?: unknown } | null)?.leaseId === leaseId) as
      | { held?: unknown; status?: unknown; targets?: unknown; consent?: unknown } | undefined;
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
    if (lease && lease.status === "driving" && !isConsentLease(lease)) return { use: "older" };
    return {
      use: "refuse",
      receipt: refusedUnderLease(action, leaseId, "lease_not_usable",
        `Lease ${leaseId} is not one this process can use: it is not an active lease of the older kind, and this process did not begin it. Begin a lease with drive begin.`),
    };
  }

  async function runtimeCapabilities(): Promise<ComputerRuntimeCapabilities | null> {
    if (!runtimeRequest) return null;
    if (runtimeCapability && Date.now() - runtimeCapability.at < RUNTIME_CAPABILITY_TTL_MS) return runtimeCapability.value;
    const value = await readComputerRuntimeCapabilities(runtimeRequest);
    runtimeCapability = { at: Date.now(), value };
    return value;
  }

  /** Whether the agent serves leased computer use and has one of `methods`. */
  async function runtimeCan(...methods: string[]): Promise<boolean> {
    const capabilities = await runtimeCapabilities();
    return Boolean(capabilities?.leased && methods.some((method) => capabilities.methods.has(method)));
  }

  const runtimeErrorCode = (answer: ComputerRuntimeAnswer | null): string | undefined => {
    const code = answer && answer.status !== 200 ? (answer.body as { error?: unknown } | null)?.error : undefined;
    return typeof code === "string" ? code : undefined;
  };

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
    if (["lease_unknown", "lease_refused", "lease_ended", "lease_stopped", "drive_token_mismatch"].includes(code) && leaseId) endRuntimeLease(leaseId, code, detail);
    return {
      ...base,
      ok: false,
      error: code === "lease_pending" ? `${DRIVE_CONSENT_PENDING_NEXT} (lease_pending)` : `${detail} (${code})`,
      data: { code, status: answer.status, via: "runtime", ...(code === "lease_pending" ? { consent: "pending", next: DRIVE_CONSENT_PENDING_NEXT } : {}) },
    };
  }

  /** One leased call through the runtime. The gate has already found this process's token for the lease. */
  async function runtimeLeased(action: string, path: string, leaseId: string, body: Record<string, unknown>): Promise<ComputerReceipt> {
    const driveToken = runtimeDriveTokens.get(leaseId);
    if (!driveToken) return refusedUnderLease(action, leaseId, "drive_token_required", `This process has no drive token for lease ${leaseId}.`);
    const answer = await runtimeRequest!("POST", path, { ...body, leaseId, driveToken }).catch(() => null);
    return runtimeReceipt(action, answer, leaseId);
  }

  // The agent screen each runtime lease opened from this process, or joined.
  const runtimeScreens = new Map<string, string>();
  // Leases begun here with a join the operator has not answered yet. The
  // screen is remembered for the lease only once the host says the join is active.
  const pendingJoins = new Set<string>();

  const SCREEN_SHARING_LEVELS: readonly string[] = ["private", "watch", "act"];
  const SHARED_SCREEN_METHOD = "screen.share";
  const NEEDS_SCOPED_LEASE = "works only under a scoped lease. Begin one with drive begin, with targets that name agent-screen.";

  /** The screen a lease joined, read from an answer that says the join is active. */
  function rememberJoinedScreen(leaseId: string, said: { screenId?: unknown; joinRole?: unknown } | null | undefined): void {
    if (typeof said?.screenId !== "string" || !said.screenId || (said.joinRole !== "watch" && said.joinRole !== "act")) return;
    runtimeScreens.set(leaseId, said.screenId);
    pendingJoins.delete(leaseId);
  }

  /** Reads drive status through the runtime; a join that was pending and is now active gets its screen remembered. */
  async function runtimeDriveStatus(): Promise<{ state: string; leases: ComputerDriveLeaseSummary[] } | null> {
    if (!runtimeRequest || !(await runtimeCan("drive.status"))) return null;
    const answer = await runtimeRequest("GET", "/drive/status").catch(() => null);
    const body = answer?.status === 200 ? answer.body as { state?: unknown; leases?: unknown } | null : null;
    if (!body || !Array.isArray(body.leases)) return null;
    for (const lease of body.leases as Array<{ leaseId?: unknown; screenId?: unknown; joinRole?: unknown } | null>) {
      if (typeof lease?.leaseId === "string" && pendingJoins.has(lease.leaseId)) rememberJoinedScreen(lease.leaseId, lease);
    }
    return { state: typeof body.state === "string" ? body.state : "idle", leases: body.leases as ComputerDriveLeaseSummary[] };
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

  const targetBody = (target: { bundleId?: string; pid?: number }): Record<string, unknown> => ({
    ...(target.bundleId ? { bundleId: target.bundleId } : {}),
    ...(target.pid !== undefined ? { pid: target.pid } : {}),
  });

  type ActOptions = Parameters<ScoutComputerClient["act"]>[0];

  const NO_TARGET = "pass target with a bundleId, an app name or a pid, so the host can check it against the lease.";

  /** An act under a runtime lease. It goes through the runtime or it is refused; it never takes the older path. */
  async function actUnderLease(opts: ActOptions, leaseId: string): Promise<ComputerReceipt> {
    const { x, y } = opts;
    const pointed = x !== undefined && y !== undefined;
    const targeted = async (): Promise<Record<string, unknown> | ComputerReceipt> => {
      if (!opts.target?.bundleId && !opts.target?.app && opts.target?.pid === undefined) return incomplete(opts.kind, leaseId, NO_TARGET);
      const res = await resolveSelectorOrError(opts.kind, opts.target);
      if ("receipt" in res) return res.receipt;
      return res.resolved.bundleId || res.resolved.pid !== undefined ? targetBody(res.resolved) : incomplete(opts.kind, leaseId, NO_TARGET);
    };
    const isReceipt = (value: Record<string, unknown> | ComputerReceipt): value is ComputerReceipt => "action" in value && "ok" in value;
    switch (opts.kind) {
      case "click":
        if (!pointed) return incomplete("click", leaseId, "pass x and y.");
        return underLease("click", "pointer.click", "/click", leaseId, { x, y });
      case "scroll":
        if (!pointed) return incomplete("scroll", leaseId, "pass x and y, the point to scroll at.");
        return underLease("scroll", "pointer.scroll", "/scroll", leaseId, {
          x, y,
          ...(opts.deltaX !== undefined ? { deltaX: opts.deltaX } : {}),
          ...(opts.deltaY !== undefined ? { deltaY: opts.deltaY } : {}),
        });
      case "drag":
        if (!pointed || opts.toX === undefined || opts.toY === undefined) return incomplete("drag", leaseId, "pass x, y, toX and toY.");
        return underLease("drag", "pointer.drag", "/drag", leaseId, { fromX: x, fromY: y, toX: opts.toX, toY: opts.toY });
      case "key": {
        if (!opts.key) return incomplete("key", leaseId, "pass key.");
        const target = await targeted();
        if (isReceipt(target)) return target;
        return underLease("key", "input.key", "/key", leaseId, { ...target, key: opts.key, ...(opts.modifiers?.length ? { modifiers: opts.modifiers } : {}) });
      }
      case "type": {
        if (opts.text === undefined) return incomplete("type", leaseId, "pass text.");
        const target = await targeted();
        if (isReceipt(target)) return target;
        return underLease("type", "input.text", "/text", leaseId, { ...target, text: opts.text });
      }
      case "ax_press":
      case "ax_set": {
        const set = opts.kind === "ax_set";
        if (!opts.title || (set && opts.value === undefined)) return incomplete(opts.kind, leaseId, set ? "pass title and value." : "pass title.");
        const target = await targeted();
        if (isReceipt(target)) return target;
        return underLease(opts.kind, set ? "ui.setValue" : "ui.press", set ? "/set-value" : "/press", leaseId, {
          ...target,
          label: opts.title,
          ...(opts.role ? { role: opts.role } : {}),
          ...(set ? { value: opts.value } : {}),
        });
      }
      default:
        return incomplete(opts.kind, leaseId, "the host has no leased form of it.");
    }
  }

  return {
    close() {
      persistentRpc?.close();
      ownSocketLeases.clear();
    },

    holdsOwnSocketLease() {
      return ownSocketLeases.size > 0 && persistentRpc?.connected === true;
    },

    async status(): Promise<ComputerStatus> {
      const agentUrl = agentUrlFor(agentPort);
      const [binaryPath, drive, layer] = await Promise.all([
        resolveScoutComputerBinary({ ...options, execImpl }),
        readDriveStatus(),
        readLayerStatus(),
      ]);
      const activeLease = findActiveLease(drive.leases);
      if (!binaryPath) {
        return {
          source: "scout-computer",
          available: false,
          binaryPath: null,
          agentUrl,
          agentConnected: drive.connected,
          driveState: drive.state,
          activeLeaseId: activeLease?.leaseId ?? null,
          layer,
          reason: "ScoutComputer.app was not found. Launch ScoutComputer.app or set SCOUT_COMPUTER_BIN.",
        };
      }
      // The agent holds the grants, so its own report is the one that counts.
      // Running the host binary from here would report the runtime's
      // permissions instead (a child inherits its parent's), which reads as
      // "denied" even when Scout Computer has the grant.
      let permissions: ComputerStatus["permissions"];
      if (drive.connected) {
        const snapshot = await agentRpc("permissions.snapshot", {});
        if (snapshot.ok && snapshot.result) {
          permissions = {
            accessibility: snapshot.result.accessibility,
            screenRecording: snapshot.result.screenRecording,
            notes: [
              "source=agent",
              ...(snapshot.result.bundleId ? [`bundleId=${snapshot.result.bundleId}`] : []),
              ...(snapshot.result.bundlePath ? [`bundlePath=${snapshot.result.bundlePath}`] : []),
            ],
          };
        }
      }
      if (!permissions) {
        const permReceipt = await runHost("status", "status", []);
        permissions = permReceipt.ok && permReceipt.data && typeof permReceipt.data === "object"
          ? (permReceipt.data as ComputerStatus["permissions"])
          : undefined;
      }
      return {
        source: "scout-computer",
        available: true,
        binaryPath,
        agentUrl,
        agentConnected: drive.connected,
        driveState: drive.state,
        activeLeaseId: activeLease?.leaseId ?? null,
        layer,
        permissions,
        reason: drive.connected ? undefined : "ScoutComputer binary found; background agent is not listening on port 4319 yet.",
      };
    },

    async driveStatus() {
      const viaRuntime = await runtimeDriveStatus();
      if (viaRuntime) return { connected: true, ...viaRuntime };
      return readDriveStatus();
    },

    async driveBegin(opts): Promise<ComputerReceipt> {
      const at = Date.now();
      const scoped = Boolean(opts.targets?.length);
      const joinScreen = opts.joinScreen?.trim() || undefined;
      const joinRole = opts.joinRole;
      const joining = joinScreen !== undefined || joinRole !== undefined;
      if (joining) {
        const refuse = (error: string, code: string): ComputerReceipt =>
          ({ source: "scout-computer", ok: false, action: "drive_begin", error: `${error} No lease was begun. (${code})`, data: { code }, at });
        if (!joinScreen || (joinRole !== "watch" && joinRole !== "act")) {
          return refuse("Joining an agent screen takes joinScreen (the screen id) and joinRole (watch or act) together.", "invalid_params");
        }
        // A join is never begun on the older path: that path has no screens to share.
        if (!scoped || !runtimeRequest || !(await runtimeCan("drive.begin"))) {
          return refuse(`Joining an agent screen ${NEEDS_SCOPED_LEASE}`, "scoped_lease_required");
        }
        if (!(await runtimeCan(SHARED_SCREEN_METHOD))) {
          return refuse("This host's Scout Computer does not serve shared agent screens, and a join is never run another way.", "host_agent_unsupported");
        }
      }
      if (scoped && runtimeRequest && await runtimeCan("drive.begin")) {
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
          if (joinScreen) {
            // Remembered for the lease only when the host says the join is active.
            if (pending) pendingJoins.add(leaseId);
            else rememberJoinedScreen(leaseId, shown as { screenId?: unknown; joinRole?: unknown });
          }
          receipt.data = {
            ...shown,
            // Only for a caller that must hand the token to another process.
            ...(opts.revealDriveToken && typeof driveToken === "string" ? { driveToken } : {}),
            next: pending ? DRIVE_CONSENT_PENDING_NEXT : "The lease is active. Pass leaseId with each call.",
          };
        }
        return receipt;
      }
      const params: Record<string, string> = {
        agent: opts.agent?.trim() || process.env.OPENSCOUT_AGENT?.trim() || "scout",
        task: opts.task.trim(),
        mode: opts.mode ?? "background",
        showSupervisionLabel: opts.showSupervisionLabel === false ? "false" : "true",
      };
      if (opts.sessionId) params.sessionId = opts.sessionId;
      if (opts.project) params.project = opts.project;
      if (opts.watchBundleId) params.watchBundleId = opts.watchBundleId;
      if (opts.attentionApproval) params.attentionApproval = opts.attentionApproval;
      if (opts.pointerControl) params.pointerControl = "true";
      // targets, tiers and screen are not sent on this path: a scoped lease's
      // secret must stay in the runtime, and this path has no runtime.
      const res = await agentRpc("drive.begin", params);
      if (!res.ok) {
        return {
          source: "scout-computer",
          ok: false,
          action: "drive_begin",
          error: res.error ?? "Scout Computer rejected drive.begin.",
          at,
        };
      }
      const lease = res.result?.lease ? (parseJsonOrText(res.result.lease) as ComputerDriveLeaseSummary) : undefined;
      if (typeof lease?.leaseId === "string" && lease.leaseId) ownSocketLeases.add(lease.leaseId);
      // A new lease on this path: no runtime lease is in play any more, ended or not.
      lastRuntimeLeaseId = undefined;
      endedWithoutSuccessor = undefined;
      return {
        source: "scout-computer",
        ok: true,
        action: "drive_begin",
        ...(lease?.leaseId ? { leaseId: lease.leaseId } : {}),
        data: {
          status: res.result?.status,
          lease,
          reason: res.result?.reason,
          ...(scoped
            ? { note: "This host's Scout Computer or runtime predates scoped leases: targets, tiers and screen were not applied, and the operator was not asked." }
            : {}),
        },
        at,
      };
    },

    async driveRelease(opts): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const releaseGate = await leaseGate("drive_release", opts.leaseId);
      if (releaseGate.use === "refuse") return releaseGate.receipt;
      if (releaseGate.use === "runtime") {
        const outcome = opts.outcome === "done" || opts.outcome === "failed" || opts.outcome === "cancelled" ? opts.outcome : undefined;
        const receipt = await underLease("drive_release", "drive.release", "/drive/release", opts.leaseId, {
          ...(outcome ? { outcome } : {}),
          ...(opts.summary ? { summary: opts.summary.slice(0, 500) } : {}),
        });
        if (receipt.ok) endRuntimeLease(opts.leaseId, "lease_released", "it was released.", true);
        return receipt;
      }
      const params: Record<string, string> = { leaseId: opts.leaseId };
      if (opts.outcome) params.outcome = opts.outcome;
      if (opts.summary) params.summary = opts.summary;
      const res = await agentRpc("drive.release", params);
      if (!res.ok) {
        return {
          source: "scout-computer",
          ok: false,
          action: "drive_release",
          leaseId: opts.leaseId,
          error: res.error ?? "Scout Computer failed to release drive lease.",
          at,
        };
      }
      ownSocketLeases.delete(opts.leaseId);
      return {
        source: "scout-computer",
        ok: true,
        action: "drive_release",
        leaseId: opts.leaseId,
        data: res.result,
        at,
      };
    },

    async driveNote(opts): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const note = normalizeDriveNoteLine(opts.line);
      if (!note.line) {
        return { source: "scout-computer", ok: false, action: "drive_note", error: "drive_note requires a non-empty line.", at };
      }
      const noteGate = await leaseGate("drive_note", opts.leaseId);
      if (noteGate.use === "refuse") return noteGate.receipt;
      if (noteGate.use === "runtime") {
        const receipt = await underLease("drive_note", "drive.touch", "/drive/touch", noteGate.leaseId, { note: note.line });
        if (receipt.ok && (receipt.data as { status?: unknown }).status !== "driving") {
          return {
            source: "scout-computer", ok: false, action: "drive_note", leaseId: noteGate.leaseId, at,
            error: "Scout Computer did not store the note: the lease is not active. It may still be waiting for the operator, or it has ended.",
          };
        }
        return receipt;
      }
      // The host agent has no drive.note method. A note is the lease's activity
      // line, which drive.touch stores. Only leaseId and watchActivity are sent:
      // the agent leaves the tier and watch target alone when they are omitted.
      const params: Record<string, string> = { watchActivity: note.line };
      if (opts.leaseId) params.leaseId = opts.leaseId;
      const res = await agentRpc("drive.touch", params);
      if (!res.ok) {
        return {
          source: "scout-computer",
          ok: false,
          action: "drive_note",
          ...(opts.leaseId ? { leaseId: opts.leaseId } : {}),
          error: res.error ?? "Scout Computer rejected the drive note.",
          at,
        };
      }
      const lease = res.result?.lease ? (parseJsonOrText(res.result.lease) as ComputerDriveLeaseSummary) : undefined;
      if (res.result?.status !== "driving") {
        // drive.touch answers { status: "idle" } when no active lease matched, so nothing was stored.
        return {
          source: "scout-computer",
          ok: false,
          action: "drive_note",
          ...(opts.leaseId ? { leaseId: opts.leaseId } : {}),
          error: "Scout Computer has no active drive lease for this note; call scout_computer_drive_begin first.",
          at,
        };
      }
      const leaseId = opts.leaseId ?? lease?.leaseId;
      return {
        source: "scout-computer",
        ok: true,
        action: "drive_note",
        ...(leaseId ? { leaseId } : {}),
        data: { line: note.line, truncated: note.truncated, status: res.result.status },
        at,
      };
    },

    async layerStatus(opts: ComputerLayerRef = {}): Promise<ComputerLayerStatus> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_status", opts.leaseId);
      if (gate.use === "older") return readLayerStatus();
      // Under a runtime lease the agent screen is the host's, not a process this client started.
      const said = (receipt: ComputerReceipt): ComputerLayerStatus => {
        const data = (receipt.data ?? {}) as Record<string, unknown>;
        if (receipt.ok) return { active: data.status !== "closed", owner: "detached", handoff: { ...data, leaseId: receipt.leaseId } };
        if (data.code === "screen_not_open") return { active: false, owner: "detached", handoff: { via: "runtime", leaseId: receipt.leaseId } };
        return { active: false, handoff: { via: "runtime", leaseId: receipt.leaseId, error: receipt.error, code: data.code } };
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
      if (gate.use === "older") {
        return {
          source: "scout-computer", ok: false, action: "layer_place", at: Date.now(),
          error: "layer place works only under a scoped lease. Begin one with drive begin, with targets that name agent-screen and each app, and tiers that include act. "
            + "Without a lease, layer open takes the app.",
        };
      }
      const apps = (opts.apps ?? []).map((app) => app.trim()).filter(Boolean);
      if (!apps.length || apps.length > 4) return incomplete("layer_place", gate.leaseId, "pass apps: 1 to 4 bundle ids, each named on the lease.");
      const screenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      return underLease("layer_place", "screen.place", "/screen/place", gate.leaseId, { apps, ...(screenId ? { screenId } : {}) });
    },

    async layerShare(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_share", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "older") {
        return { source: "scout-computer", ok: false, action: "layer_share", at: Date.now(), error: `layer share ${NEEDS_SCOPED_LEASE}` };
      }
      if (!SCREEN_SHARING_LEVELS.includes(opts.sharing)) return incomplete("layer_share", gate.leaseId, "pass sharing: private, watch or act.");
      const screenId = opts.screenId?.trim() || runtimeScreens.get(gate.leaseId);
      return underLease("layer_share", SHARED_SCREEN_METHOD, "/screen/share", gate.leaseId, { sharing: opts.sharing, ...(screenId ? { screenId } : {}) });
    },

    async layerOpen(opts: ComputerLayerOpenOptions & ComputerLayerRef & { apps?: string[]; sharing?: ComputerScreenSharing } = {}): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_open", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "older" && opts.sharing !== undefined) {
        return { source: "scout-computer", ok: false, action: "layer_open", at, error: `layer open with sharing ${NEEDS_SCOPED_LEASE} Nothing was opened.` };
      }
      if (gate.use === "runtime") {
        if (opts.sharing !== undefined && !SCREEN_SHARING_LEVELS.includes(opts.sharing)) {
          return incomplete("layer_open", gate.leaseId, "sharing is private, watch or act.");
        }
        if (opts.sharing !== undefined && opts.sharing !== "private" && !(await runtimeCan(SHARED_SCREEN_METHOD))) {
          return refusedUnderLease("layer_open", gate.leaseId, "host_agent_unsupported",
            `This host's Scout Computer does not serve shared agent screens, so a screen cannot be opened for ${opts.sharing}.`);
        }
        if (opts.pid !== undefined || opts.windowId !== undefined || opts.windowTitle) {
          return incomplete("layer_open", gate.leaseId,
            "under a lease an app is named by bundle id and all its open windows move. Pass apps (or bundleId); leave pid, windowId and windowTitle out.");
        }
        const apps = [...(opts.apps ?? []), ...(opts.bundleId ? [opts.bundleId] : [])].map((app) => app.trim()).filter((app, index, all) => app && all.indexOf(app) === index);
        if (apps.length > 4) return incomplete("layer_open", gate.leaseId, "pass at most 4 apps.");
        if ((opts.width === undefined) !== (opts.height === undefined)) {
          return incomplete("layer_open", gate.leaseId, "pass width and height together, or neither.");
        }
        // The named apps' open windows move to the agent's own screen and go back when the run ends.
        const receipt = await underLease("layer_open", "screen.open", "/screen/open", gate.leaseId, {
          ...(opts.width !== undefined ? { width: opts.width, height: opts.height } : {}),
          ...(opts.pip !== undefined ? { pip: opts.pip } : {}),
          ...(apps.length ? { apps } : {}),
          ...(opts.sharing !== undefined ? { sharing: opts.sharing } : {}),
        });
        const screenId = receipt.ok ? (receipt.data as { screenId?: unknown }).screenId : undefined;
        if (typeof screenId === "string" && screenId) runtimeScreens.set(gate.leaseId, screenId);
        return receipt;
      }
      if (opts.bundleId && opts.pid !== undefined) {
        return { source: "scout-computer", ok: false, action: "layer_open", error: "Pass bundleId or pid, not both.", at };
      }
      if ((opts.width === undefined) !== (opts.height === undefined)) {
        return { source: "scout-computer", ok: false, action: "layer_open", error: "width and height must be provided together.", at };
      }
      const owner = opts.owner ?? "caller";
      const closed = await closeLayerInternal();
      if (closed.active) {
        return {
          source: "scout-computer",
          ok: false,
          action: "layer_open",
          error: `Previous agent layer (pid ${closed.pid}) did not exit; refusing to open another.`,
          at,
        };
      }

      const paths = layerPaths();
      await mkdir(layerRoot, { recursive: true });
      await Promise.all([
        rm(paths.stop, { force: true }),
        rm(paths.state, { force: true }),
        rm(paths.log, { force: true }),
      ]);

      const args = ["--stop-file", paths.stop, "--state-file", paths.state, "--debug-log", paths.log];
      if (owner === "caller") {
        args.push("--parent-pid", String(process.pid));
      }
      if (opts.bundleId) {
        args.push("--bundle-id", opts.bundleId);
      } else if (opts.pid !== undefined) {
        args.push("--pid", String(opts.pid));
      }
      if (opts.width !== undefined && opts.height !== undefined) {
        args.push("--width", String(opts.width), "--height", String(opts.height));
      }
      if (opts.pip !== undefined) {
        args.push("--pip", opts.pip ? "on" : "off");
      }
      if (opts.windowId !== undefined) {
        args.push("--window-id", String(opts.windowId));
      }
      if (opts.windowTitle) {
        args.push("--window-title", opts.windowTitle);
      }

      const launchReceipt = await runHost("layer_open", "agent-screen", args);
      if (!launchReceipt.ok) return launchReceipt;

      const reply = (launchReceipt.data ?? {}) as { status?: string; detail?: string };
      if (reply.status !== "agent-screen-running") {
        return {
          source: "scout-computer",
          ok: false,
          action: "layer_open",
          error: `agent-screen did not start: ${reply.detail ?? reply.status ?? "no reply"}`,
          at,
        };
      }
      const parsedPid = reply.detail ? Number(reply.detail) : Number.NaN;
      const replyPid = Number.isFinite(parsedPid) && parsedPid > 0 ? parsedPid : undefined;
      const subject = opts.bundleId
        ? { bundleId: opts.bundleId }
        : opts.pid !== undefined
          ? { pid: opts.pid }
          : undefined;
      const sidecar: RawLayerRequestFile = {
        owner,
        ...(owner === "caller" ? { ownerPid: process.pid } : {}),
        ...(subject ? { subject } : {}),
        ...(replyPid ? { pid: replyPid } : {}),
      };
      await writeFile(paths.request, `${JSON.stringify(sidecar, null, 2)}\n`);

      const deadline = Date.now() + LAYER_STATE_WAIT_MS;
      let state: RawLayerStateFile | null = null;
      while (Date.now() < deadline) {
        state = await readJsonFile<RawLayerStateFile>(paths.state);
        if (state && typeof state.pid === "number") break;
        await sleep(LAYER_POLL_MS);
      }
      if (!state) {
        await closeLayerInternal();
        return {
          source: "scout-computer",
          ok: false,
          action: "layer_open",
          error: "agent-screen replied but never wrote its state file.",
          at,
        };
      }
      if (!sidecar.pid) {
        sidecar.pid = state.pid;
        await writeFile(paths.request, `${JSON.stringify(sidecar, null, 2)}\n`);
      }

      return {
        source: "scout-computer",
        ok: true,
        action: "layer_open",
        data: {
          active: true,
          owner,
          pid: state.pid,
          ...(subject ? { subject } : {}),
          layer: state,
        },
        at,
      };
    },

    async layerClose(opts: ComputerLayerRef = {}): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_close", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime") {
        await settleJoin(gate.leaseId, opts.screenId);
        const screen = leasedScreen("layer_close", gate.leaseId, opts.screenId);
        if ("receipt" in screen) return screen.receipt;
        const receipt = await underLease("layer_close", "screen.close", "/screen/close", gate.leaseId, { screenId: screen.screenId });
        if (receipt.ok && runtimeScreens.get(gate.leaseId) === screen.screenId) runtimeScreens.delete(gate.leaseId);
        return receipt;
      }
      const status = await closeLayerInternal();
      return {
        source: "scout-computer",
        ok: !status.active,
        action: "layer_close",
        data: status,
        ...(status.active ? { error: `Agent layer (pid ${status.pid}) is still active.` } : {}),
        at,
      };
    },

    async layerSnapshot(opts = {}): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_snapshot", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime") {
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
          if (wanted && written && resolvePath(wanted) !== written) {
            try {
              await copyFile(written, resolvePath(wanted));
              receipt.outputPath = resolvePath(wanted);
            } catch (error) {
              receipt.data = { ...(receipt.data as Record<string, unknown>), copyError: (error as Error).message };
            }
          }
        }
        return receipt;
      }
      const status = await readLayerStatus();
      if (!status.active || !status.layer) {
        return { source: "scout-computer", ok: false, action: "layer_snapshot", error: "No agent layer is up.", at };
      }
      const paths = layerPaths();
      const out = resolvePath(opts.out ?? resolvePath(layerRoot, "snapshots", `layer-${Date.now()}.png`));
      const id = randomUUID();
      await rm(paths.controlReply, { force: true });
      await writeFile(
        paths.controlRequest,
        `${JSON.stringify({
          id,
          op: "snapshot",
          out,
          ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          full: opts.full === true,
        })}\n`,
      );
      signalProcess(status.layer.pid, "SIGUSR2");

      const deadline = Date.now() + LAYER_CONTROL_WAIT_MS;
      while (Date.now() < deadline) {
        const reply = await readJsonFile<{ id?: string; ok?: boolean; path?: string; detail?: string } & Record<string, unknown>>(
          paths.controlReply,
        );
        if (reply?.id === id) {
          const { id: _id, ...result } = reply;
          if (!result.ok) {
            return {
              source: "scout-computer",
              ok: false,
              action: "layer_snapshot",
              error: `agent-screen snapshot failed: ${result.detail ?? "no detail"}`,
              at,
            };
          }
          return {
            source: "scout-computer",
            ok: true,
            action: "layer_snapshot",
            outputPath: typeof result.path === "string" ? result.path : out,
            data: result,
            at,
          };
        }
        await sleep(10);
      }
      return { source: "scout-computer", ok: false, action: "layer_snapshot", error: "agent-screen did not answer snapshot.", at };
    },

    async layerPip(opts: ComputerLayerRef = {}): Promise<ComputerReceipt> {
      const at = Date.now();
      rememberDriveToken(opts);
      const gate = await leaseGate("layer_pip", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime") {
        await settleJoin(gate.leaseId, opts.screenId);
        const screen = leasedScreen("layer_pip", gate.leaseId, opts.screenId);
        if ("receipt" in screen) return screen.receipt;
        return underLease("layer_pip", "screen.pip", "/screen/pip", gate.leaseId, { screenId: screen.screenId });
      }
      const status = await readLayerStatus();
      if (!status.active || !status.layer) {
        return { source: "scout-computer", ok: false, action: "layer_pip", error: "No agent layer is up.", at };
      }
      if (!status.layer.pip) {
        signalProcess(status.layer.pid, "SIGUSR1");
        const deadline = Date.now() + 1_000;
        while (Date.now() < deadline) {
          await sleep(50);
          const next = await readLayerStatus();
          if (next.layer?.pip) {
            return { source: "scout-computer", ok: true, action: "layer_pip", data: next, at };
          }
        }
      }
      return { source: "scout-computer", ok: true, action: "layer_pip", data: await readLayerStatus(), at };
    },

    async listWindows(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      if (!opts.bundleId && !opts.app && opts.pid === undefined) {
        if (runtimeRequest && await runtimeCan("windows.order")) {
          // Observe tier: needs no lease, and the agent sends no titles.
          return runtimeReceipt("windows", await runtimeRequest("POST", "/windows/order", {}).catch(() => null));
        }
        return runHost("windows", "window-order", []);
      }
      const gate = await leaseGate("windows", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime" && opts.raise) {
        return incomplete("windows", gate.leaseId, "raise is not part of a leased window list. List without raise; to bring the app forward, use focus.");
      }
      const res = await resolveSelectorOrError("windows", opts);
      if ("receipt" in res) return res.receipt;
      if (gate.use === "runtime") return underLease("windows", "windows.list", "/windows/list", gate.leaseId, targetBody(res.resolved));
      const args: string[] = [];
      appendResolvedTargetArgs(args, res.resolved);
      if (opts.raise) args.push("--raise", "true");
      return runHost("windows", "list-app-windows", args);
    },

    async screenshot(opts = {}): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const outputPath = opts.outputPath?.trim() || join(tmpdir(), `scout-computer-${Date.now()}.png`);
      const gate = await leaseGate("screenshot", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime" && (opts.region || !(opts.bundleId || opts.app || opts.pid !== undefined))) {
        return incomplete("screenshot", gate.leaseId,
          "a leased capture is of one app's window. Pass bundleId, app or pid (and windowId for one window); a region or the whole screen cannot be captured under a lease.");
      }
      if (opts.region) {
        return runHost("screenshot", "screenshot-region", [
          "--x", String(opts.region.x),
          "--y", String(opts.region.y),
          "--width", String(opts.region.width),
          "--height", String(opts.region.height),
          "--output", outputPath,
        ]);
      }
      if (opts.bundleId || opts.app || opts.pid !== undefined) {
        const res = await resolveSelectorOrError("screenshot", opts);
        if ("receipt" in res) return res.receipt;
        if (gate.use === "runtime") {
          // The runtime picks where the agent writes; a path the caller asked for is filled by a copy made here.
          const receipt = await underLease("screenshot", "capture.screenshotAppWindow", "/screenshot", gate.leaseId, {
            ...targetBody(res.resolved),
            ...(opts.windowId !== undefined ? { windowId: opts.windowId } : {}),
          });
          const wanted = opts.outputPath?.trim();
          if (receipt.ok && wanted && receipt.outputPath && receipt.outputPath !== wanted) {
            try {
              await copyFile(receipt.outputPath, wanted);
              receipt.outputPath = wanted;
            } catch (error) {
              receipt.data = { ...(receipt.data as Record<string, unknown>), copyError: (error as Error).message };
            }
          }
          return receipt;
        }
        const args: string[] = [];
        appendResolvedTargetArgs(args, res.resolved);
        if (opts.windowId !== undefined) args.push("--window-id", String(opts.windowId));
        args.push("--output", outputPath);
        return runHost("screenshot", "screenshot-app-window", args);
      }
      return runHost("screenshot", "screenshot-screen", ["--output", outputPath]);
    },

    async focus(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("focus", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      if (gate.use === "runtime") {
        if (opts.title) {
          return incomplete("focus", gate.leaseId, "a leased focus brings an app forward, not one window by title. Leave title out.");
        }
        if (opts.launch && opts.bundleId) return underLease("focus", "app.launch", "/launch", gate.leaseId, { bundleId: opts.bundleId });
        const res = await resolveSelectorOrError("focus", opts);
        if ("receipt" in res) return res.receipt;
        if (!res.resolved.bundleId && res.resolved.pid === undefined) return incomplete("focus", gate.leaseId, "pass bundleId, app or pid.");
        // Bringing an app forward is an act on the live screen, so it needs a lease that covers it.
        return underLease("focus", "app.activate", "/activate", gate.leaseId, targetBody(res.resolved));
      }
      if (opts.launch && opts.bundleId) {
        return runHost("focus", "launch-app", ["--bundle-id", opts.bundleId]);
      }
      const res = await resolveSelectorOrError("focus", opts);
      if ("receipt" in res) return res.receipt;
      const args: string[] = [];
      appendResolvedTargetArgs(args, res.resolved);
      if (opts.title) {
        args.push("--title", opts.title);
        return runHost("focus", "focus-window", args);
      }
      return runHost("focus", "activate-app", args);
    },

    async inspect(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      const gate = await leaseGate("inspect", opts.leaseId);
      if (gate.use === "refuse") return gate.receipt;
      const res = await resolveSelectorOrError("inspect", opts);
      if ("receipt" in res) return res.receipt;
      if (gate.use === "runtime") {
        if (!res.resolved.bundleId && res.resolved.pid === undefined) return incomplete("inspect", gate.leaseId, "pass bundleId, app or pid.");
        return underLease("inspect", "ui.inspect", "/inspect", gate.leaseId, targetBody(res.resolved));
      }
      const args: string[] = [];
      appendResolvedTargetArgs(args, res.resolved);
      return runHost("inspect", "inspect-app-ui", args);
    },

    async act(opts): Promise<ComputerReceipt> {
      rememberDriveToken(opts);
      // ocr here reads an image file the caller names; it touches no app and needs no lease.
      if (opts.kind !== "ocr") {
        const gate = await leaseGate(opts.kind, opts.leaseId);
        if (gate.use === "refuse") return gate.receipt;
        if (gate.use === "runtime") return actUnderLease(opts, gate.leaseId);
      }
      const args: string[] = [];
      let activeLeaseId: string | undefined;

      // Check whether this act routes as an off-screen blink act on the active agent layer.
      const layerStatus = await readLayerStatus();
      const layerSubject = layerStatus.active ? layerSubjectFromStatus(layerStatus) : undefined;
      const canBlinkClick = Boolean(
        layerStatus.active
          && opts.kind === "click"
          && opts.x !== undefined
          && opts.y !== undefined
          && pointInBounds(opts.x, opts.y, layerStatus.layer?.bounds),
      );
      const explicitTarget = opts.target?.bundleId || opts.target?.pid !== undefined || opts.target?.app;
      const matchesLayerSubject = Boolean(
        layerSubject
          && (!explicitTarget
            || (opts.target?.bundleId && opts.target.bundleId === layerSubject.bundleId)
            || (opts.target?.pid !== undefined && opts.target.pid === layerSubject.pid)),
      );
      const canBlinkKeyboard = Boolean(
        layerStatus.active
          && (opts.kind === "type" || opts.kind === "key")
          && matchesLayerSubject
          && (opts.target?.bundleId || opts.target?.pid !== undefined || layerSubject?.bundleId || layerSubject?.pid !== undefined),
      );
      const isBlinkAct = canBlinkClick || canBlinkKeyboard;

      if (isBlinkAct && layerStatus.layer?.paused) {
        return {
          source: "scout-computer",
          ok: false,
          action: opts.kind,
          error: "Scout Computer agent layer is paused by the operator; wait until resumed before acting.",
          at: Date.now(),
        };
      }
      if (isBlinkAct && layerStatus.layer?.takenOver) {
        return {
          source: "scout-computer",
          ok: false,
          action: opts.kind,
          error: "Operator took over the Scout Computer agent layer; stop and call scout_computer_layer_close to acknowledge.",
          at: Date.now(),
        };
      }

      // Require an approved Scout Computer lease before live input:
      // - Blink acts on the agent layer are allowed under any active lease (background or attention).
      // - Foreground acts on the user's live desktop require an approved attention/pointerControl lease.
      if (LIVE_INPUT_KINDS.has(opts.kind) && requireDriveLease) {
        const drive = await readDriveStatus();
        if (drive.connected) {
          const lease = findActiveLease(drive.leases, opts.leaseId, !isBlinkAct);
          if (!lease) {
            return {
              source: "scout-computer",
              ok: false,
              action: opts.kind,
              error: isBlinkAct
                ? `Scout Computer blocked ${opts.kind}: call scout_computer_drive_begin first to hold an active drive lease.`
                : `Scout Computer blocked ${opts.kind}: foreground desktop input requires an approved Scout Computer attention lease (or move the app off-screen with scout_computer_layer_open).`,
              at: Date.now(),
            };
          }
          activeLeaseId = lease.leaseId;
          await agentRpc("drive.touch", {
            leaseId: lease.leaseId,
            axTier: isBlinkAct ? "blink" : "attention",
            ...(opts.target?.bundleId ? { watchBundleId: opts.target.bundleId } : {}),
            watchActivity: `Scout Computer · ${opts.kind}`,
          });
        }
      }

      switch (opts.kind) {
        case "click": {
          if (opts.x === undefined || opts.y === undefined) {
            return { source: "scout-computer", ok: false, action: "click", error: "click requires x and y coordinates.", at: Date.now() };
          }
          if (canBlinkClick) {
            return runHost("click", "blink-click", ["--x", String(opts.x), "--y", String(opts.y)], activeLeaseId);
          }
          if (opts.target) {
            const res = await resolveSelectorOrError("click", opts.target);
            if ("receipt" in res) return res.receipt;
            const mismatch = await verifyFrontmostTarget("click", res.resolved);
            if (mismatch) return mismatch;
          }
          return runHost("click", "click-point", ["--x", String(opts.x), "--y", String(opts.y)], activeLeaseId);
        }
        case "type": {
          if (opts.text === undefined) {
            return { source: "scout-computer", ok: false, action: "type", error: "type requires text.", at: Date.now() };
          }
          if (canBlinkKeyboard) {
            const blinkTarget = opts.target?.bundleId || opts.target?.pid !== undefined
              ? { bundleId: opts.target.bundleId, pid: opts.target.pid }
              : layerSubject!;
            const targetArgs: string[] = [];
            appendResolvedTargetArgs(targetArgs, blinkTarget);
            return runHost("type", "blink-type", [...targetArgs, "--text", opts.text], activeLeaseId);
          }
          if (!opts.target?.bundleId && !opts.target?.app && opts.target?.pid === undefined) {
            return {
              source: "scout-computer",
              ok: false,
              action: "type",
              error: "Scout Computer refused type: pass target (app, bundleId, or pid) so text cannot land in the wrong window.",
              at: Date.now(),
            };
          }
          const res = await resolveSelectorOrError("type", opts.target);
          if ("receipt" in res) return res.receipt;
          const mismatch = await verifyFrontmostTarget("type", res.resolved);
          if (mismatch) return mismatch;
          const targetArgs: string[] = [];
          appendResolvedTargetArgs(targetArgs, res.resolved);
          return runHost("type", "type-app-text", [...targetArgs, "--text", opts.text], activeLeaseId);
        }
        case "key": {
          if (!opts.key) {
            return { source: "scout-computer", ok: false, action: "key", error: "key requires a key name.", at: Date.now() };
          }
          if (opts.modifiers?.length) args.push("--modifiers", opts.modifiers.join(","));
          if (canBlinkKeyboard) {
            const blinkTarget = opts.target?.bundleId || opts.target?.pid !== undefined
              ? { bundleId: opts.target.bundleId, pid: opts.target.pid }
              : layerSubject!;
            const targetArgs: string[] = [];
            appendResolvedTargetArgs(targetArgs, blinkTarget);
            return runHost("key", "blink-key", [...targetArgs, "--key", opts.key, ...args], activeLeaseId);
          }
          if (!opts.target?.bundleId && !opts.target?.app && opts.target?.pid === undefined) {
            return {
              source: "scout-computer",
              ok: false,
              action: "key",
              error: "Scout Computer refused key: pass target (app, bundleId, or pid) so keystrokes cannot land in the wrong window.",
              at: Date.now(),
            };
          }
          const res = await resolveSelectorOrError("key", opts.target);
          if ("receipt" in res) return res.receipt;
          const mismatch = await verifyFrontmostTarget("key", res.resolved);
          if (mismatch) return mismatch;
          const targetArgs: string[] = [];
          appendResolvedTargetArgs(targetArgs, res.resolved);
          return runHost("key", "press-app-key", [...targetArgs, "--key", opts.key, ...args], activeLeaseId);
        }
        case "scroll": {
          if (opts.target) {
            const res = await resolveSelectorOrError("scroll", opts.target);
            if ("receipt" in res) return res.receipt;
            const mismatch = await verifyFrontmostTarget("scroll", res.resolved);
            if (mismatch) return mismatch;
          }
          if (opts.deltaY !== undefined) args.push("--delta-y", String(opts.deltaY));
          if (opts.deltaX !== undefined) args.push("--delta-x", String(opts.deltaX));
          if (opts.x !== undefined) args.push("--x", String(opts.x));
          if (opts.y !== undefined) args.push("--y", String(opts.y));
          return runHost("scroll", "scroll", args, activeLeaseId);
        }
        case "drag": {
          if (opts.x === undefined || opts.y === undefined || opts.toX === undefined || opts.toY === undefined) {
            return { source: "scout-computer", ok: false, action: "drag", error: "drag requires x, y, toX, and toY.", at: Date.now() };
          }
          if (opts.target) {
            const res = await resolveSelectorOrError("drag", opts.target);
            if ("receipt" in res) return res.receipt;
            const mismatch = await verifyFrontmostTarget("drag", res.resolved);
            if (mismatch) return mismatch;
          }
          return runHost("drag", "drag", [
            "--from-x", String(opts.x),
            "--from-y", String(opts.y),
            "--to-x", String(opts.toX),
            "--to-y", String(opts.toY),
          ], activeLeaseId);
        }
        case "ax_press": {
          const res = await resolveSelectorOrError("ax_press", opts.target);
          if ("receipt" in res) return res.receipt;
          if (!res.resolved.bundleId && res.resolved.pid === undefined) {
            return { source: "scout-computer", ok: false, action: "ax_press", error: "ax_press requires bundleId, pid, or a running app name.", at: Date.now() };
          }
          appendResolvedTargetArgs(args, res.resolved);
          if (opts.title) args.push("--label", opts.title);
          if (opts.role) args.push("--role", opts.role);
          return runHost("ax_press", "press-accessibility-element", args, activeLeaseId);
        }
        case "ax_set": {
          const res = await resolveSelectorOrError("ax_set", opts.target);
          if ("receipt" in res) return res.receipt;
          if (!res.resolved.bundleId && res.resolved.pid === undefined) {
            return { source: "scout-computer", ok: false, action: "ax_set", error: "ax_set requires bundleId, pid, or a running app name.", at: Date.now() };
          }
          appendResolvedTargetArgs(args, res.resolved);
          if (opts.title) args.push("--label", opts.title);
          if (opts.role) args.push("--role", opts.role);
          if (opts.value !== undefined) args.push("--value", opts.value);
          return runHost("ax_set", "set-accessibility-value", args, activeLeaseId);
        }
        case "ocr":
          if (!opts.imagePath) {
            return { source: "scout-computer", ok: false, action: "ocr", error: "ocr requires imagePath.", at: Date.now() };
          }
          return runHost("ocr", "ocr-screenshot", ["--input", opts.imagePath]);
      }
    },
  };
}
