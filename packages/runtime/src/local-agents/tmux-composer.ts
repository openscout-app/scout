import { FailedRunError } from "../failed-run-error.js";
import { hasManagedPermissionContext, type ManagedPermissionPrompt } from "../managed-permission.js";
import { parseTmuxPermission, tmuxPermissionPrompt, waitForTmuxPermission } from "../tmux-permission.js";
import type { AgentHarness } from "@openscout/protocol";
import {
  captureTmuxPane,
  execSystemFile,
  readTmuxSessionExists,
  readTmuxSessionExistsSnapshot,
} from "../system-probes/index.js";
import { parsePositiveInteger, parseNonNegativeInteger } from "./agent-records.js";

export function isLocalAgentSessionAlive(sessionName: string): boolean {
  return readTmuxSessionExistsSnapshot(sessionName);
}

export async function isLocalAgentSessionAliveAsync(sessionName: string): Promise<boolean> {
  return readTmuxSessionExists(sessionName, { maxAgeMs: 0 });
}

function paceMsFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Shortest time between two asks typed into one session. */
export const TMUX_PACE_GAP_MS = paceMsFromEnv("OPENSCOUT_TMUX_PACE_GAP_MS", 20_000);

/** How long the screen must stay still and idle before Scout types. */
export const TMUX_PACE_QUIET_MS = paceMsFromEnv("OPENSCOUT_TMUX_PACE_QUIET_MS", 5_000);

/** A screen that never settles (a clock, a live status line) does not hold an ask forever. */
const TMUX_PACE_MAX_WAIT_MS = 120_000;

const tmuxPaceChains = new Map<string, Promise<unknown>>();
const tmuxLastSubmitAt = new Map<string, number>();

/**
 * Scout-managed agents get asks the way a person would send them: one at a
 * time, never in a burst, and not the instant a turn ends. Asks for one
 * session queue behind each other; each waits out the gap since the last one,
 * then for the screen to sit still and idle before anything is typed.
 */
export function pacedTmuxDelivery<T>(
  sessionName: string,
  deliver: () => Promise<T>,
  options: {
    gapMs?: number; quietMs?: number; maxWaitMs?: number;
    capture?: () => Promise<string>; isIdle?: (paneTail: string) => boolean;
    sleep?: (ms: number) => Promise<void>; now?: () => number;
  } = {},
): Promise<T> {
  const gapMs = options.gapMs ?? TMUX_PACE_GAP_MS;
  const quietMs = options.quietMs ?? TMUX_PACE_QUIET_MS;
  const maxWaitMs = options.maxWaitMs ?? TMUX_PACE_MAX_WAIT_MS;
  const capture = options.capture ?? (() => captureTmuxPaneTail(sessionName, TMUX_CAPTURE_TAIL_LINES));
  const isIdle = options.isIdle ?? ((tail: string) => !tmuxPaneTailShowsHarnessActivity(tail));
  const sleep = options.sleep ?? tmuxDispatchSleep;
  const now = options.now ?? Date.now;
  const run = async () => {
    const last = tmuxLastSubmitAt.get(sessionName);
    if (last !== undefined && gapMs > 0) {
      const wait = last + gapMs - now();
      if (wait > 0) await sleep(wait);
    }
    if (quietMs > 0) {
      const deadline = now() + maxWaitMs;
      // Idle in two samples a quiet period apart. Not "identical screens":
      // harnesses redraw idle screens on their own (agy rotates tips).
      let idleBefore = isIdle(await capture());
      while (now() < deadline) {
        await sleep(quietMs);
        const idleNow = isIdle(await capture());
        if (idleBefore && idleNow) break;
        idleBefore = idleNow;
      }
    }
    try {
      return await deliver();
    } finally {
      tmuxLastSubmitAt.set(sessionName, now());
    }
  };
  const queued = (tmuxPaceChains.get(sessionName) ?? Promise.resolve()).catch(() => undefined).then(run);
  const tail = queued.catch(() => undefined);
  tmuxPaceChains.set(sessionName, tail);
  void tail.then(() => { if (tmuxPaceChains.get(sessionName) === tail) tmuxPaceChains.delete(sessionName); });
  return queued;
}

export const TMUX_PASTE_DRAIN_MS = 150;
export const TMUX_VERIFY_FIRST_SAMPLE_MS = 250;
export const TMUX_VERIFY_SECOND_SAMPLE_MS = 750;
export const TMUX_VERIFY_RETRY_SAMPLE_MS = 400;
export const TMUX_VERIFY_POLL_MS = 250;
// After the submit + retry samples (~1.4s) we keep sampling to a deadline rather
// than declaring a stall. A harness that is mid-turn drains its composer only
// once the turn yields — it is busy redrawing a live transcript — so a working
// agent routinely needs more than 1.4s to acknowledge a pasted prompt. The old
// fixed-sample budget reported those agents as stalled, which then latched their
// endpoint offline and failed every queued delivery as `agent_offline`.
//
// Both deadlines are env-tunable so this stays a VARIANT, not a one-way door:
// setting either to 0 disables the extra sampling for that case and restores the
// exact pre-fix budget, which is the escape hatch if a real stall ever needs to
// surface faster than the grace period allows.
const TMUX_VERIFY_IDLE_DEADLINE_MS = parseNonNegativeInteger(
  process.env.OPENSCOUT_TMUX_VERIFY_IDLE_DEADLINE_MS,
  4_000,
);
const TMUX_VERIFY_BUSY_DEADLINE_MS = parseNonNegativeInteger(
  process.env.OPENSCOUT_TMUX_VERIFY_BUSY_DEADLINE_MS,
  15_000,
);
export const TMUX_CAPTURE_TAIL_LINES = 20;
export const TMUX_DEFAULT_COLUMNS = parsePositiveInteger(process.env.OPENSCOUT_LOCAL_AGENT_TMUX_COLUMNS, 160);
export const TMUX_DEFAULT_ROWS = parsePositiveInteger(process.env.OPENSCOUT_LOCAL_AGENT_TMUX_ROWS, 48);
// Env-tunable like the TMUX_VERIFY_* deadlines above — VARIANTS, not one-way
// doors. The initial deadline was 20 s; measured `claude` boots on the
// reporting box took 14–20 s, so the floor is 45 s. A pane that keeps
// redrawing is still booting, not hung: each changed tail pushes the deadline
// out by TMUX_READY_GRACE_MS, capped by the absolute ceiling (default 120 s).
export const TMUX_READY_TIMEOUT_MS = parseNonNegativeInteger(
  process.env.OPENSCOUT_TMUX_READY_TIMEOUT_MS,
  45_000,
);
export const TMUX_READY_GRACE_MS = 10_000;
export const TMUX_READY_CEILING_MS = parseNonNegativeInteger(
  process.env.OPENSCOUT_TMUX_READY_CEILING_MS,
  120_000,
);
const TMUX_READY_POLL_MS = 250;
export const TMUX_READY_TAIL_LINES = 80;

export interface TmuxPromptDispatchResult {
  submitted: boolean;
  retries: number;
}

/**
 * Per-harness recipe for delivering a prompt over tmux. `pre` runs before the
 * paste (e.g. to clear a stale composer); `submit` is the post-paste chord;
 * `verify` inspects a tail of the pane and returns true if the prompt appears
 * to have been submitted (composer cleared).
 */
export interface TmuxDispatchStrategy {
  harness?: AgentHarness;
  pre?: string[];
  submit: string[];
  verify: (paneTail: string) => boolean;
}

export function buildTmuxPasteBufferArgs(bufferName: string, sessionName: string): string[] {
  return ["paste-buffer", "-dpr", "-b", bufferName, "-t", sessionName];
}

export function tmuxDispatchSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function captureTmuxPaneTail(sessionName: string, lines: number, socketPath?: string): Promise<string> {
  return await captureTmuxPane(sessionName, {
    start: `-${lines}`,
    end: "-",
    joinWrapped: false,
    maxAgeMs: 0,
    socketPath,
  }) ?? "";
}

/**
 * Poll a pane tail until the harness composer shows ready. The deadline
 * extends while the pane is still changing — a booting harness redraws, a
 * hung one does not — but an absolute ceiling bounds the total wait so a
 * pane that never stops changing still fails.
 */
export async function waitForReadyComposer(options: {
  sessionName: string;
  harnessLabel: string;
  timeoutMs: number;
  graceMs: number;
  ceilingMs: number;
  pollMs?: number;
  isAlive: () => boolean;
  captureTail: () => Promise<string>;
  isReady: (paneTail: string) => boolean;
  /** Handles a declared live permission wait without spending the boot budget. */
  onBlockingDialog?: (paneTail: string) => Promise<boolean>;
  /** A dialog the harness will never leave on its own. */
  blockingDialog?: (paneTail: string) => string | null;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let ceiling = startedAt + options.ceilingMs;
  let deadline = Math.min(startedAt + options.timeoutMs, ceiling);
  let paneTail = "";
  let previousTail: string | undefined;
  while (now() < deadline) {
    if (!options.isAlive()) {
      throw new FailedRunError("harness_start", `tmux session ${options.sessionName} exited before ${options.harnessLabel} was ready.`);
    }

    paneTail = await options.captureTail();
    const blocked = options.blockingDialog?.(paneTail);
    if (blocked) {
      const pausedAt = now();
      if (await options.onBlockingDialog?.(paneTail)) {
        const pausedMs = now() - pausedAt;
        ceiling += pausedMs;
        deadline += pausedMs;
        previousTail = undefined;
        continue;
      }
      throw new Error(`tmux session ${options.sessionName}: ${blocked}`);
    }
    if (options.isReady(paneTail)) {
      return;
    }

    const normalizedTail = normalizeTmuxReadyTail(paneTail);
    if (previousTail !== undefined && normalizedTail !== previousTail) {
      // Grace follows the last change — a changed tail earns graceMs past its
      // observation, never deadline + graceMs, so a burst of redraws cannot
      // bank the whole ceiling.
      deadline = Math.min(ceiling, Math.max(deadline, now() + options.graceMs));
    }
    previousTail = normalizedTail;
    await options.sleep(options.pollMs ?? TMUX_READY_POLL_MS);
  }

  const elapsed = now() - startedAt;
  const tail = stripTerminalControlSequences(paneTail).trim().split(/\r?\n/).slice(-20).join("\n").trim();
  throw new FailedRunError("harness_start",
    `tmux session ${options.sessionName} did not show a ready ${options.harnessLabel} composer within ${elapsed}ms.`
      + (tail ? `\nRecent pane tail:\n${tail}` : ""),
  );
}

export async function handleManagedTmuxPermission(sessionId: string, projectRoot: string, text?: string): Promise<boolean> {
  if (!hasManagedPermissionContext()) return false;
  const observed = text ?? await captureTmuxPaneTail(sessionId, 80);
  if (!parseTmuxPermission(observed, projectRoot)) return false;
  const target = (await execSystemFile("tmux", ["display-message", "-p", "-t", sessionId, "#{pane_id}"], { timeoutMs: 2_000 })).stdout.trim();
  if (!/^%\d+$/.test(target)) throw new Error("Could not bind permission to a live tmux pane");
  const currentCwd = async () => (await execSystemFile("tmux", ["display-message", "-p", "-t", target, "#{pane_current_path}"], { timeoutMs: 2_000 })).stdout.trim();
  const cwd = await currentCwd();
  return waitForTmuxPermission({ sessionId, projectRoot, cwd, currentCwd,
    text: observed,
    capture: () => captureTmuxPaneTail(target, 80),
    alive: () => isLocalAgentSessionAliveAsync(sessionId),
    send: keys => execSystemFile("tmux", ["send-keys", "-t", target, ...keys], { timeoutMs: 2_000 }).then(() => undefined),
  });
}

/**
 * Rebinds a permission record whose waiter was lost to the pane that still
 * shows its prompt. The cursor may have moved; the prompt itself may not.
 */
export async function reattachTmuxPermission(request: { sessionId: string; projectRoot: string; text: string }): Promise<{ prompt?: ManagedPermissionPrompt; sessionOpen: boolean }> {
  const { sessionId, projectRoot } = request;
  if (!await isLocalAgentSessionAliveAsync(sessionId)) return { sessionOpen: false };
  const expected = parseTmuxPermission(request.text, projectRoot);
  if (!expected) return { sessionOpen: true };
  const target = (await execSystemFile("tmux", ["display-message", "-p", "-t", sessionId, "#{pane_id}"], { timeoutMs: 2_000 })).stdout.trim();
  if (!/^%\d+$/.test(target)) return { sessionOpen: true };
  const observed = await captureTmuxPaneTail(target, 80);
  if (parseTmuxPermission(observed, projectRoot)?.identity !== expected.identity) return { sessionOpen: true };
  const prompt = tmuxPermissionPrompt({ sessionId, projectRoot,
    text: observed,
    capture: () => captureTmuxPaneTail(target, 80),
    alive: () => isLocalAgentSessionAliveAsync(sessionId),
    send: keys => execSystemFile("tmux", ["send-keys", "-t", target, ...keys], { timeoutMs: 2_000 }).then(() => undefined),
  });
  return { prompt: prompt ?? undefined, sessionOpen: true };
}

export function tmuxPaneTailContainsPromptFragment(paneTail: string, prompt: string): boolean {
  const cleanedTail = stripTerminalControlSequences(paneTail);
  const composerText = extractActiveTmuxComposerText(cleanedTail);
  if (composerText !== null) {
    return textContainsPromptFragment(composerText, prompt);
  }
  if (tmuxPaneTailShowsHarnessActivity(cleanedTail)) {
    return false;
  }
  return textContainsPromptFragment(cleanedTail, prompt);
}

export function tmuxPaneTailShowsClaudePromptAccepted(paneTail: string): boolean {
  const cleanedTail = stripTerminalControlSequences(paneTail);
  const lines = cleanedTail.split(/\r?\n/);
  const anchor = findActiveTmuxComposerAnchor(lines);
  if (!anchor) {
    return tmuxPaneTailShowsHarnessActivity(cleanedTail);
  }

  // Claude keeps accepted steering/queued input visible in the composer while
  // the current turn is running. In that state a non-empty composer does not
  // mean Enter was swallowed. Match Claude's explicit interrupt affordance or
  // queued-message placeholder rather than generic activity or a token counter,
  // both of which can also appear in an idle pane.
  if (tmuxPaneTailShowsClaudeQueuedAcceptance(cleanedTail)) {
    return true;
  }

  const outputAfterPrompt = lines.slice(anchor.index + 1).join("\n");
  if (tmuxPaneTailShowsHarnessActivity(outputAfterPrompt)) {
    return true;
  }

  const composerText = anchor.kind === "inline"
    ? collectInlineComposerText(lines, anchor.index)
    : collectBoxedComposerText(lines, anchor.index);
  return composerText.length === 0;
}

function tmuxPaneTailShowsClaudeQueuedAcceptance(paneTail: string): boolean {
  return /\besc\s+to\s+interrupt\b/i.test(paneTail)
    || /(?:^|\n)\s*[❯›]\s*Press up to edit queued messages\s*$/im.test(paneTail);
}

function textContainsPromptFragment(haystack: string, prompt: string): boolean {
  const normalizedTail = haystack.replace(/\s+/g, " ").trim();
  if (!normalizedTail) return false;
  const normalizedPrompt = prompt.replace(/\s+/g, " ").trim();
  if (normalizedPrompt.length < 24) {
    return normalizedPrompt.length > 0 && normalizedTail.includes(normalizedPrompt);
  }
  const midpoint = Math.floor(normalizedPrompt.length / 2);
  const windows = [
    normalizedPrompt.slice(0, 40),
    normalizedPrompt.slice(Math.max(0, midpoint - 20), midpoint + 20),
    normalizedPrompt.slice(Math.max(0, normalizedPrompt.length - 40)),
  ];
  return windows.some((w) => w.length >= 24 && normalizedTail.includes(w));
}

export function stripTerminalControlSequences(value: string): string {
  return value.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
}

// Spinner frames, clocks, and elapsed/percent tokens redraw every poll
// without the harness making real progress — normalize them away so that
// noise alone never counts as a changed pane tail. Bare numbers and N/M
// progress counters are kept: they are real output.
function normalizeTmuxReadyTail(paneTail: string): string {
  return stripTerminalControlSequences(paneTail)
    .replace(/[⠁-⣿◐◓◑◒|\/\-\\]|\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d+(?:\.\d+)?\s?(?:ms|s|m|h)\b|\b\d+(?:\.\d+)?\s?%/g, "");
}

type TmuxComposerAnchor = {
  index: number;
  kind: "inline" | "boxed";
};

/**
 * Antigravity CLI's composer is a bare `>` directly under a full-width rule.
 * The rule is required so a quoted `>` line in a transcript never reads as one.
 */
function isRuledAngleComposerLine(lines: readonly string[], index: number): boolean {
  return /^>(?:\s|$)/.test(lines[index] ?? "") && /^\s*─{20,}\s*$/.test(lines[index - 1] ?? "");
}

export function findActiveTmuxComposerAnchor(lines: readonly string[]): TmuxComposerAnchor | null {
  let inlineComposerIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^\s*[❯›]\s*/.test(lines[index]!) || isRuledAngleComposerLine(lines, index)) {
      inlineComposerIndex = index;
      break;
    }
  }
  const boxedComposerIndex = findLastIndex(lines, (line) => /^\s*[│┃]\s*[>❯]\s*/.test(line));
  if (inlineComposerIndex < 0 && boxedComposerIndex < 0) {
    return null;
  }
  if (inlineComposerIndex > boxedComposerIndex) {
    return { index: inlineComposerIndex, kind: "inline" };
  }
  return { index: boxedComposerIndex, kind: "boxed" };
}

function extractActiveTmuxComposerText(paneTail: string): string | null {
  const lines = paneTail.split(/\r?\n/);
  const anchor = findActiveTmuxComposerAnchor(lines);
  if (!anchor) {
    return null;
  }
  return anchor.kind === "inline"
    ? collectInlineComposerText(lines, anchor.index)
    : collectBoxedComposerText(lines, anchor.index);
}

/**
 * Text drawn dim is the harness's own: Claude Code shows its prompt suggestion
 * and its placeholder that way. Typed text is never dim, so removing dim runs
 * leaves what a person wrote.
 */
export function stripDimTerminalRuns(value: string): string {
  let out = "";
  let dim = false;
  let last = 0;
  // tmux can reset dim at the start of the next row. Keep row breaks
  // so a separator never becomes part of the preceding composer text.
  const visible = (run: string) => dim ? run.replace(/[^\r\n]+/g, "") : run;
  const sgr = /\x1B\[([0-9;]*)m/g;
  for (let match = sgr.exec(value); match; match = sgr.exec(value)) {
    out += visible(value.slice(last, match.index));
    last = match.index + match[0].length;
    const params = match[1] ? match[1].split(";") : ["0"];
    for (let index = 0; index < params.length; index += 1) {
      const param = params[index];
      if (param === "38" || param === "48" || param === "58") {
        // An extended colour carries its own numbers, which are not attributes.
        index += params[index + 1] === "2" ? 4 : params[index + 1] === "5" ? 2 : 0;
      } else if (param === "2") {
        dim = true;
      } else if (param === "0" || param === "" || param === "22") {
        dim = false;
      }
    }
  }
  out += visible(value.slice(last));
  return out;
}

/**
 * What a person has typed into the composer and not sent, from a pane tail
 * captured with its escape sequences (`tmux capture-pane -e`). Null when the
 * composer is empty or no composer shows. A pane tail captured without escape
 * sequences cannot tell typed text from a suggestion and must not be used.
 */
export function tmuxPaneTailUnsentComposerText(paneTailWithEscapes: string): string | null {
  return tmuxPaneTailComposerState(paneTailWithEscapes) || null;
}

/** Undefined means no composer was observed; null means positively empty. */
export function tmuxPaneTailComposerState(paneTailWithEscapes: string): string | null | undefined {
  const text = extractActiveTmuxComposerText(stripTerminalControlSequences(stripDimTerminalRuns(paneTailWithEscapes)));
  return text === null ? undefined : text || null;
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) {
      return index;
    }
  }
  return -1;
}

function collectInlineComposerText(lines: readonly string[], startIndex: number): string {
  const collected = [lines[startIndex]!.replace(/^\s*[❯›]\s*/, "").replace(/^>(?:\s+|$)/, "")];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (isTmuxComposerBoundary(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join(" ").trim();
}

function collectBoxedComposerText(lines: readonly string[], startIndex: number): string {
  const collected: string[] = [];
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index > startIndex && isTmuxComposerBoundary(line)) {
      break;
    }
    if (!/^\s*[│┃]/.test(line)) {
      if (isTmuxComposerBoundary(line)) {
        break;
      }
      collected.push(line);
      continue;
    }
    const content = line
      .replace(/^\s*[│┃]\s*/, "")
      .replace(/\s*[│┃]\s*$/, "")
      .replace(index === startIndex ? /^[>❯]\s*/ : /^/, "");
    collected.push(content);
  }
  return collected.join(" ").trim();
}

export function isTmuxComposerBoundary(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }
  if (/^[─━═╭╮╰╯┌┐└┘╔╗╚╝╟╢╠╣╪╫╬╩╦╤╧╌╍╎╏\s]+$/.test(trimmed)) {
    return true;
  }
  return /^--\s*(?:INSERT|NORMAL)\s*--/.test(trimmed)
    || /^(?:Opus|Sonnet|Haiku|Claude|Codex|GPT|Grok)\b/.test(trimmed);
}

/**
 * How long to keep sampling for a submit acknowledgement before calling the
 * dispatch stalled. A pane that is visibly mid-turn is working, not wedged, so
 * it earns the long deadline; a quiet pane stays near the original budget so a
 * genuinely swallowed Enter still surfaces quickly.
 */
export function tmuxVerifyDeadlineMs(
  paneTail: string,
  deadlines: { idleMs?: number; busyMs?: number } = {},
): number {
  return tmuxPaneTailShowsHarnessActivity(paneTail)
    ? deadlines.busyMs ?? TMUX_VERIFY_BUSY_DEADLINE_MS
    : deadlines.idleMs ?? TMUX_VERIFY_IDLE_DEADLINE_MS;
}

export function tmuxPaneTailShowsHarnessActivity(paneTail: string): boolean {
  return /(?:^|\n)\s*(?:[⏺●✽✢✻⎿]|Bash\(|Read\(|Edit\(|Write\(|Grep\(|Glob\(|TodoWrite\()/.test(paneTail)
    || antigravityPaneTailShowsSpinner(paneTail);
}

/** Antigravity CLI's working line: a braille spinner and a verb, "⡿  Generating...". */
export function antigravityPaneTailShowsSpinner(paneTail: string): boolean {
  return /(?:^|\n)\s*[⠁-⣿]\s+\S[^\n]*\.\.\./.test(paneTail);
}
