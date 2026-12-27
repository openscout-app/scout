import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HeldComputerAgentConnection, type HeldAgentCall } from "../computer-use/agent-connection.js";
import { callComputerAgent, type ComputerAgentCall } from "../computer-use/index.js";

// In-place delivery through the Scout Computer agent, which holds the
// Accessibility and Apple Events grants. The runtime never runs the
// ScoutComputer binary itself for this: a child process would act with the
// runtime's own permissions, not the agent's.

export const CODEX_APP_BUNDLE_ID = "com.openai.codex";
export const COMPOSER_METHODS = ["composer.focus", "composer.submit"] as const;
/** What a thread-bound Codex delivery needs: read the composer, then submit exact text. */
export const COMPOSER_BOUND_METHODS = ["composer.inspect", ...COMPOSER_METHODS] as const;
const SEND_METHODS = ["composer.inspect", "composer.send"] as const;
export const COMPOSER_V2_METHODS = [...SEND_METHODS, "composer.interrupt"] as const;

interface ComputerAgentCapabilities {
  methods: ReadonlySet<string>;
  composerSendVersion: number;
  composerSendMaxLength: number;
}

/** Earlier agents exposed send without verifying focus or reading back the draft. */
export function codexComposerStrategy(agent: ComputerAgentCapabilities | null) {
  if (!agent) return null;
  const { methods, composerSendVersion } = agent;
  if (composerSendVersion >= 2 && SEND_METHODS.every(m => methods.has(m))) return "send";
  if (COMPOSER_BOUND_METHODS.every(m => methods.has(m))) return "bound";
  return COMPOSER_METHODS.every(m => methods.has(m)) ? "legacy" : null;
}

/** Match Swift String.count (graphemes, not UTF-16 units) after normalizing keyboard input. */
function exceedsComposerLimit(text: string, limit: number): boolean {
  const normalized = text.replace(/\r\n?/gu, "\n").replaceAll("\t", "    ");
  if (normalized.length <= limit) return false;
  let count = 0;
  for (const _ of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(normalized)) {
    if (++count > limit) return true;
  }
  return false;
}

export function preflightCodexComposer(
  agent: ComputerAgentCapabilities | null,
  text: string,
  { steer, needsCommand }: { steer: boolean; needsCommand: boolean },
) {
  const strategy = codexComposerStrategy(agent);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) {
    return { refusal: "Codex desktop input cannot contain control characters other than tabs and newlines. Nothing was sent." };
  }
  // The bound fallback can only press plain Return on an idle thread.
  const canBound = !steer && !needsCommand && agent !== null && COMPOSER_BOUND_METHODS.every(m => agent.methods.has(m));
  if (strategy === "send" && agent && exceedsComposerLimit(text, agent.composerSendMaxLength)) {
    if (canBound) return { strategy: "bound" as const, canBound };
    return { refusal: `Scout Computer accepts at most ${agent.composerSendMaxLength} characters after tab expansion. Nothing was sent.` };
  }
  return { strategy, canBound };
}

export const TERMINAL_METHODS = ["terminal.typeText"] as const;

export interface CodexDesktopConfig {
  followUpQueueMode: "steer" | "queue" | "unknown";
  composerEnterBehavior: "enter" | "cmdIfMultiline" | "cmdAlways" | "unknown";
}

/**
 * Read Codex desktop composer settings from `~/.codex/config.toml` so
 * mid-turn GUI sends honor `composerEnterBehavior` and accurately report
 * whether Codex Desktop steers or queues follow-ups.
 */
export async function readCodexDesktopConfig(
  codexHomeDir = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
): Promise<CodexDesktopConfig> {
  const raw = await readFile(join(codexHomeDir, "config.toml"), "utf8").catch(() => "");
  const followMatch = /^\s*followUpQueueMode\s*=\s*"([^"]+)"/mu.exec(raw);
  const enterMatch = /^\s*composerEnterBehavior\s*=\s*"([^"]+)"/mu.exec(raw);
  const follow = followMatch?.[1];
  const enter = enterMatch?.[1];
  return {
    followUpQueueMode: follow === "steer" || follow === "queue" ? follow : "unknown",
    composerEnterBehavior: enter === "enter" || enter === "cmdIfMultiline" || enter === "cmdAlways" ? enter : "unknown",
  };
}

export interface ComputerComposerInspection {
  ok: boolean;
  empty?: boolean;
  draftLength?: number;
  /** Text inputs that could be the composer; 0 means none was found. */
  composerCount?: number;
  hasStopButton?: boolean;
  hasSendButton?: boolean;
  modalBlocked?: boolean;
  windowCount?: number;
  activeWindowTitle?: string;
  pid?: string;
  error?: string;
}

function parseLeaseId(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { leaseId?: unknown; id?: unknown };
    const candidate = typeof parsed?.leaseId === "string"
      ? parsed.leaseId
      : typeof parsed?.id === "string"
        ? parsed.id
        : null;
    return candidate && candidate.trim() ? candidate.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Execute one or more `.leased` composer calls (`composer.inspect`,
 * `composer.send`, `composer.interrupt`) against Scout Computer.
 *
 * When a custom `call` override is injected (unit tests), invokes it directly.
 * Against the real host agent, acquires a scoped `drive.begin` lease on a held
 * socket connection (auto-approved when the operator has a persistent
 * allowance for `com.openai.codex` / `com.anthropic.claudefordesktop`) and
 * releases it cleanly in `finally`.
 */
export async function withLeasedComposerCall<T>(
  options: {
    bundleId: string;
    tiers: "read" | "read,act";
    task: string;
    call?: ComputerAgentCall;
    openAgentConnection?: () => { call: HeldAgentCall; close(): void };
  },
  run: (call: ComputerAgentCall) => Promise<T>,
): Promise<T> {
  if (options.call && !options.openAgentConnection) {
    return run(options.call);
  }
  const connection = options.openAgentConnection?.() ?? new HeldComputerAgentConnection();
  let leaseIdToRelease: string | null = null;
  let outcome: "done" | "failed" | "cancelled" = "failed";
  try {
    const begun = await connection.call("drive.begin", {
      task: options.task,
      agent: "scout-delivery",
      mode: "background",
      targets: options.bundleId,
      tiers: options.tiers,
      screen: "live",
    }, { timeoutMs: 10_000 });
    const leaseId = begun.ok ? parseLeaseId(begun.result?.lease) : null;
    const leaseSecret = begun.ok ? begun.result?.leaseSecret : undefined;
    if (leaseId) {
      leaseIdToRelease = leaseId;
    }
    if (!begun.ok || !leaseId || !leaseSecret) {
      throw new Error(begun.error ?? `Scout Computer refused drive lease for ${options.bundleId}.`);
    }
    if (begun.result?.consent !== "active") {
      outcome = "cancelled";
      throw new Error(`Operator consent or allowance is required to drive ${options.bundleId}; nothing was sent.`);
    }
    const lease = { leaseId, leaseSecret };
    const leasedCall: ComputerAgentCall = (method, params = {}, callOpts) =>
      connection.call(method, { ...params, ...lease }, callOpts);
    const result = await run(leasedCall);
    outcome = "done";
    return result;
  } finally {
    if (leaseIdToRelease) {
      await connection.call("drive.release", {
        leaseId: leaseIdToRelease,
        outcome,
      }, { timeoutMs: 3_000 }).catch(() => undefined);
    }
    connection.close();
  }
}

export async function inspectComputerAgentComposer(
  params: { bundleId: string; sessionId?: string },
  call?: ComputerAgentCall,
): Promise<ComputerComposerInspection> {
  const reply = await withLeasedComposerCall({
    bundleId: params.bundleId,
    tiers: "read",
    task: `Inspect composer state in ${params.bundleId}`,
    call,
  }, (invoke) => invoke("composer.inspect", {
    bundleId: params.bundleId,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  }, { timeoutMs: 8_000 })).catch((error): { ok: false; error: string; result?: Record<string, string> } => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  if (!reply.ok) return { ok: false, error: reply.error ?? "composer.inspect failed" };
  const result = reply.result ?? {};
  const draftLength = result.draftLength !== undefined ? Number.parseInt(result.draftLength, 10) : undefined;
  const composerCount = result.composerCount !== undefined ? Number.parseInt(result.composerCount, 10) : undefined;
  const windowCount = result.windowCount !== undefined ? Number.parseInt(result.windowCount, 10) : undefined;
  return {
    ok: true,
    empty: result.empty === "true",
    ...(Number.isFinite(draftLength) ? { draftLength } : {}),
    ...(Number.isFinite(composerCount) ? { composerCount } : {}),
    hasStopButton: result.hasStopButton === "true",
    hasSendButton: result.hasSendButton === "true",
    modalBlocked: result.modalBlocked === "true",
    ...(Number.isFinite(windowCount) ? { windowCount } : {}),
    ...(result.activeWindowTitle ? { activeWindowTitle: result.activeWindowTitle } : {}),
    ...(result.pid ? { pid: result.pid } : {}),
  };
}

// The agent sends "[code] message" on the wire. Only recognize known guards;
// focus loss and text mismatch can leave a partial draft, and a timeout can
// follow submission. Never infer a safe retry from a generic failure.
const COMPOSER_REFUSALS = new Set([
  "invalid_params", "user_draft_present", "composer_busy", "composer_not_found", "composer_focus_failed", "session_blocked",
  "wrong_thread", "wrong_window", "ambiguous_window", "ambiguous_composer",
]);

export async function sendComputerAgentComposer(
  params: {
    bundleId: string;
    text: string;
    steer: boolean;
    enterBehavior: CodexDesktopConfig["composerEnterBehavior"];
    expectedThreadTitle: string;
  },
  call?: ComputerAgentCall,
): Promise<
  | { ok: true; submitMethod?: string; mode: string }
  | { ok: false; code: string; detail: string; nothingSent: boolean }
> {
  const mode = params.steer ? "steer" : "submit";
  let invoked = false;
  try {
    const reply = await withLeasedComposerCall({
      bundleId: params.bundleId, tiers: "read,act", task: `Send in ${params.bundleId}`, call,
    }, (invoke) => {
      invoked = true;
      return invoke("composer.send", {
        bundleId: params.bundleId, text: params.text, allowBusy: String(params.steer),
        mode, enterBehavior: params.enterBehavior,
        expectedThreadTitle: params.expectedThreadTitle,
      }, { timeoutMs: 15_000 });
    });
    const result = reply.result;
    if (!reply.ok) {
      const detail = reply.error?.trim() || "Scout Computer did not confirm submission.";
      const code = /^\[([a-z_]+)\]/u.exec(detail)?.[1] ?? "composer_send_failed";
      return {
        ok: false, code, detail,
        nothingSent: COMPOSER_REFUSALS.has(code) && !/draft\s+may\s+remain|after\s+typing|typing\s+(?:has\s+)?(?:started|began)/iu.test(detail),
      };
    }
    return { ok: true, submitMethod: result?.submitMethod, mode: result?.mode ?? mode };
  } catch (error) {
    // Consent failure is definitive; a lost socket after dispatch is not.
    return { ok: false, code: "composer_send_failed", detail: error instanceof Error ? error.message : String(error), nothingSent: !invoked };
  }
}

export async function interruptComputerAgentComposer(
  params: {
    bundleId: string;
    sessionId: string;
    harness: string;
    surface: string;
    expectedThreadTitle?: string;
  },
  call?: ComputerAgentCall,
): Promise<{ ok: boolean; method?: string; detail?: string }> {
  const reply = await withLeasedComposerCall({
    bundleId: params.bundleId,
    tiers: "read,act",
    task: `Interrupt active turn in ${params.bundleId}`,
    call,
  }, (invoke) => invoke("composer.interrupt", {
    bundleId: params.bundleId,
    sessionId: params.sessionId,
    harness: params.harness,
    surface: params.surface,
    ...(params.expectedThreadTitle ? { expectedThreadTitle: params.expectedThreadTitle } : {}),
  }, { timeoutMs: 10_000 })).catch((error): { ok: false; error: string; result?: Record<string, string> } => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  if (!reply.ok) {
    return { ok: false, detail: reply.error ?? "composer.interrupt failed" };
  }
  return {
    ok: true,
    method: reply.result?.method,
    ...(reply.result?.detail ? { detail: reply.result.detail } : {}),
  };
}

/**
 * The methods and guarded send limits the running agent advertises in `ping` (which needs no
 * token). Null when the agent isn't reachable. An agent built before these
 * methods existed lists none, so callers fall back instead of failing.
 */
export async function computerAgentCapabilities(call: ComputerAgentCall = callComputerAgent): Promise<ComputerAgentCapabilities | null> {
  const reply = await call("ping", {}, { timeoutMs: 3_000 }).catch(() => null);
  if (!reply?.ok) return null;
  return {
    methods: new Set((reply.result?.methods ?? "").split(",").map((name) => name.trim()).filter(Boolean)),
    composerSendVersion: wholeNumber(reply.result?.composerSendVersion) ?? 0,
    composerSendMaxLength: wholeNumber(reply.result?.composerSendMaxLength) || 4_000,
  };
}

export async function computerAgentMethods(call: ComputerAgentCall = callComputerAgent): Promise<ReadonlySet<string> | null> {
  return (await computerAgentCapabilities(call))?.methods ?? null;
}

/** Whether the agent is reachable and has every one of `methods`. */
export async function computerAgentCan(methods: readonly string[], call: ComputerAgentCall = callComputerAgent): Promise<boolean> {
  const have = await computerAgentMethods(call);
  return have !== null && methods.every((method) => have.has(method));
}

/**
 * Submits a reply already sitting in the app's composer. The agent focuses
 * the one text element whose whole value is the reply (never a Send label or
 * a coordinate), `beforeSubmit` rechecks the thread, and the agent checks
 * again that the focused element still holds the reply before it presses
 * Return in that process only.
 */
export async function submitComputerAgentComposer(
  text: string,
  beforeSubmit: () => Promise<void>,
  call: ComputerAgentCall = callComputerAgent,
  bundleId: string = CODEX_APP_BUNDLE_ID,
): Promise<void> {
  // Finding the composer can mean waiting for an Electron app to publish its
  // accessibility tree.
  const focused = await call("composer.focus", { bundleId, text }, { timeoutMs: 15_000 });
  const pid = focused.ok ? focused.result?.pid : undefined;
  if (!pid) throw new Error(`Scout Computer could not focus the exact composer; nothing submitted. Use draft mode. ${focused.error ?? ""}`.trim());
  await beforeSubmit();
  const sent = await call("composer.submit", { bundleId, text, pid }, { timeoutMs: 5_000 });
  if (!sent.ok) {
    // The agent refuses before pressing anything when the composer changed.
    // A timeout leaves it unknown, so the transcript decides.
    throw new Error(sent.error?.includes("nothing was submitted")
      ? `${sent.error} Use draft mode.`
      : "Scout Computer did not confirm the Return action; check the transcript before retrying.");
  }
}

/** Types into the terminal tab that owns `tty` and presses Return. */
export async function typeIntoTtyWithComputerAgent(
  tty: string,
  body: string,
  call: ComputerAgentCall = callComputerAgent,
): Promise<void> {
  const reply = await call("terminal.typeText", { tty, text: body, enter: "true" }, { timeoutMs: 15_000 });
  if (!reply.ok) throw new Error(reply.error ?? `Scout Computer could not type into ${tty}.`);
}

// Terminal tabs: which ones exist, and bringing one to the front. Neither
// types anything.

export const TERMINAL_FOCUS_METHODS = ["window.focus"] as const;
export const TERMINAL_LIST_METHODS = ["terminals.list"] as const;

/** Bounds on what the agent's answers may carry into the runtime. */
export const HOST_AGENT_TERMINAL_LIMITS = Object.freeze({ entries: 256, stringLength: 512, payloadLength: 1024 * 1024 });

/**
 * One Terminal or iTerm2 tab. `windowTitle` and `tabTitle` are whatever the
 * program running in the tab last set: opaque display text, never an input to
 * routing or to any decision.
 */
export type HostAgentTerminal = {
  /** Bundle id of the terminal app. */
  app: string;
  /** Device name as `ps` prints it: `ttys003`, with no `/dev/`. */
  tty: string;
  windowTitle: string;
  tabTitle: string;
  windowIndex: number;
  isFrontTab: boolean;
  pid?: number;
  windowId?: number;
};

export type HostAgentFocusedTerminal = Omit<HostAgentTerminal, "app" | "windowIndex"> & { bundleId: string };

export type HostAgentFailure =
  /** No agent answered `ping`. */
  | { kind: "unreachable" }
  /** The agent answered, and it predates `method`. */
  | { kind: "unsupported"; method: string }
  /** The agent refused or failed; `message` is its own wording, capped. */
  | { kind: "agent_error"; message: string };

export type HostAgentTerminalsResult =
  | { kind: "ok"; terminals: HostAgentTerminal[]; count: number; truncated: boolean }
  | HostAgentFailure;

export type HostAgentFocusResult =
  | { kind: "ok"; focused: HostAgentFocusedTerminal }
  | { kind: "invalid_tty" }
  | { kind: "not_found"; message: string }
  | HostAgentFailure;

const TTY_NAME = /^ttys?[0-9]{1,4}$/;

/** `ttys003` from `ttys003` or `/dev/ttys003`; null for anything else. */
export function normalizeTtyName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.startsWith("/dev/") ? value.slice("/dev/".length) : value;
  return TTY_NAME.test(name) ? name : null;
}

const capped = (value: unknown): string => (typeof value === "string" ? value.slice(0, HOST_AGENT_TERMINAL_LIMITS.stringLength) : "");

function wholeNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && /^[0-9]{1,10}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function terminalEntry(value: unknown): HostAgentTerminal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const tty = normalizeTtyName(raw.tty);
  if (!tty || typeof raw.app !== "string" || !raw.app || raw.app.length > HOST_AGENT_TERMINAL_LIMITS.stringLength) return null;
  const pid = wholeNumber(raw.pid), windowId = wholeNumber(raw.windowId);
  return {
    app: raw.app,
    tty,
    windowTitle: capped(raw.windowTitle),
    tabTitle: capped(raw.tabTitle),
    windowIndex: wholeNumber(raw.windowIndex) ?? 0,
    isFrontTab: raw.isFrontTab === true || raw.isFrontTab === "true",
    ...(pid !== undefined ? { pid } : {}),
    ...(windowId !== undefined ? { windowId } : {}),
  };
}

/** Why `method` can't be called, or null when the agent has it. */
async function hostAgentMissing(method: string, call: ComputerAgentCall): Promise<HostAgentFailure | null> {
  const have = await computerAgentMethods(call);
  if (have === null) return { kind: "unreachable" };
  return have.has(method) ? null : { kind: "unsupported", method };
}

const agentError = (error: string | undefined, fallback: string): HostAgentFailure =>
  ({ kind: "agent_error", message: capped(error) || fallback });

/**
 * The tabs of Terminal and iTerm2, as the agent reports them. Entries without
 * a usable `app` and `tty` are dropped, strings are capped, and the list is
 * cut at `HOST_AGENT_TERMINAL_LIMITS.entries` (`truncated` says so).
 */
export async function listTerminalsWithComputerAgent(call: ComputerAgentCall = callComputerAgent): Promise<HostAgentTerminalsResult> {
  const method = TERMINAL_LIST_METHODS[0];
  const missing = await hostAgentMissing(method, call);
  if (missing) return missing;
  const reply = await call(method, {}, { timeoutMs: 10_000 }).catch(() => null);
  if (!reply?.ok) return agentError(reply?.error, "Scout Computer could not list terminals.");
  const payload = reply.result?.terminals;
  if (reply.result?.status !== "terminals" || typeof payload !== "string" || payload.length > HOST_AGENT_TERMINAL_LIMITS.payloadLength) {
    return agentError(undefined, "Scout Computer sent an unreadable terminal list.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { parsed = null; }
  if (!Array.isArray(parsed)) return agentError(undefined, "Scout Computer sent an unreadable terminal list.");
  const terminals: HostAgentTerminal[] = [];
  let truncated = false;
  for (const value of parsed) {
    const entry = terminalEntry(value);
    if (!entry) continue;
    if (terminals.length >= HOST_AGENT_TERMINAL_LIMITS.entries) { truncated = true; break; }
    terminals.push(entry);
  }
  return { kind: "ok", terminals, count: terminals.length, truncated };
}

/**
 * Selects the Terminal or iTerm2 tab that owns `tty`, fronts its window and
 * activates the app. Only the tty form of `window.focus` is sent: the tty is
 * checked here first, and no bundle id or title ever goes with it.
 */
export async function focusTtyWithComputerAgent(tty: string, call: ComputerAgentCall = callComputerAgent): Promise<HostAgentFocusResult> {
  const name = normalizeTtyName(tty);
  if (!name) return { kind: "invalid_tty" };
  const method = TERMINAL_FOCUS_METHODS[0];
  const missing = await hostAgentMissing(method, call);
  if (missing) return missing;
  const reply = await call(method, { tty: name }, { timeoutMs: 10_000 }).catch(() => null);
  if (!reply?.ok) {
    const failure = agentError(reply?.error, `Scout Computer could not focus ${name}.`) as { kind: "agent_error"; message: string };
    // The agent's two refusals that are about the tty itself, in its wording.
    if (/^No Terminal or iTerm2 tab owns /.test(failure.message)) return { kind: "not_found", message: failure.message };
    if (/ isn't a terminal device name\.$/.test(failure.message)) return { kind: "invalid_tty" };
    return failure;
  }
  const result = reply.result ?? {};
  const focusedTty = normalizeTtyName(result.tty);
  if (result.status !== "focused" || result.target !== "terminal" || !focusedTty || !result.bundleId) {
    return agentError(undefined, "Scout Computer sent an unreadable focus result.");
  }
  const pid = wholeNumber(result.pid), windowId = wholeNumber(result.windowId);
  return {
    kind: "ok",
    focused: {
      bundleId: capped(result.bundleId),
      tty: focusedTty,
      windowTitle: capped(result.windowTitle),
      tabTitle: capped(result.tabTitle),
      isFrontTab: result.isFrontTab === "true",
      ...(pid !== undefined ? { pid } : {}),
      ...(windowId !== undefined ? { windowId } : {}),
    },
  };
}
