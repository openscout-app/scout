// A Claude Code session open in the Claude desktop app's Code tab.
//
// The app runs the session's `claude` process itself, over stream-json, so
// there is no terminal, pane or channel to type into, and Scout must never
// resume a copy beside it. The app offers no way to hand a session a prompt,
// so Scout does what a person does, through the Scout Computer agent under a
// lease the operator can see and stop:
//
//   1. The app's own link (`claude://code/continue?session=local_…`) brings
//      the exact session forward in its main window. The window title then
//      reads "<session title> — Claude", which is checked before any key.
//   2. The words are typed into the app's focused composer, posted to the
//      app's process; nothing is brought to the front, so the operator's
//      own window keeps the keyboard.
//   3. The agent checks that exactly one text element holds exactly the
//      words. An unsent draft, or a lost key, fails that check, and nothing
//      is sent.
//   4. Return, after the window and the session's activity are read again.
//   5. Delivered means the session's transcript recorded the turn.
//
// A file a message carries reaches the session as its local path in the
// words, which the session reads with its own tools.

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { execSystemFile } from "../system-probes/exec.js";
import { HeldComputerAgentConnection, type HeldAgentCall } from "../computer-use/agent-connection.js";
import { callComputerAgent, type ComputerAgentCall } from "../computer-use/index.js";
import type { ClaudeSessionRecord } from "../claude-session-records.js";
import { COMPOSER_METHODS, computerAgentCan } from "./computer-agent-composer.js";
import { waitForBlindUserMessage } from "./session-input-port.js";

export const CLAUDE_APP_BUNDLE_ID = "com.anthropic.claudefordesktop";
export const CLAUDE_APP_LOCATION = "the Claude desktop app";

/** What the route needs from Scout Computer, besides the composer check. */
export const CLAUDE_APP_LEASED_METHODS = ["drive.begin", "drive.status", "drive.release", "windows.list", "input.text", "input.key"] as const;

const DESKTOP_SESSION_ID = /^local_[A-Za-z0-9-]{1,64}$/u;
/** The agent's limit for one input.text call. */
const TEXT_PIECE = 4_000;
const LEASE_WAIT_MS = 30_000;
const WINDOW_WAIT_MS = 8_000;
const COMPOSER_READY_WAIT_MS = 3_000;
const COMPOSER_SETTLE_MS = 1_500;
const SUBMIT_CHECK_MS = 600;
const POLL_MS = 250;
const TRANSCRIPT_CONFIRM_MS = 10_000;
/**
 * Scout Computer focuses the one element holding the words, then reads the
 * app's focused element back. An app in the background reports none, so this
 * answer means "found exactly one, focused it, could not read focus back":
 * the check that matters here, one element holding exactly the words, passed.
 */
const FOCUS_UNREADABLE = "The composer changed or lost focus; nothing was submitted.";

/** A Claude session the desktop app runs: its record names the app and the app's own session id. */
export function claudeDesktopSessionId(record: Pick<ClaudeSessionRecord, "entrypoint" | "hostSessionId"> | null | undefined): string | null {
  if (record?.entrypoint !== "claude-desktop") return null;
  const id = record.hostSessionId?.trim() ?? "";
  return DESKTOP_SESSION_ID.test(id) ? id : null;
}

export type ClaudeDesktopSessionEntry = { sessionId: string; cliSessionId: string | null; title: string | null; archived: boolean };

export type ClaudeDesktopDeps = {
  /** Token-only agent calls: capabilities and the composer check. */
  computerAgentCall?: ComputerAgentCall;
  /** One held agent connection for the lease; the agent ends a lease when its connection closes. */
  openAgentConnection?: () => { call: HeldAgentCall; close(): void };
  /** The app's session records. */
  readDesktopSessions?: () => Promise<ClaudeDesktopSessionEntry[]>;
  openLink?: (url: string) => Promise<void>;
  /** The live record's status, read again before Return. */
  claudeStatus?: () => Promise<ClaudeSessionRecord["status"] | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  transcriptConfirmMs?: number;
};

export class ClaudeDesktopDeliveryError extends Error {
  constructor(message: string, readonly nothingSent: boolean) {
    super(message);
  }
}

const refuse = (message: string) => new ClaudeDesktopDeliveryError(message, true);

/** Whether this host's Scout Computer can carry the whole route. Never throws. */
export async function claudeDesktopRouteAvailable(call?: ComputerAgentCall): Promise<boolean> {
  return computerAgentCan([...COMPOSER_METHODS, ...CLAUDE_APP_LEASED_METHODS], call);
}

/**
 * The desktop app's records of its Code sessions, under
 * `~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`.
 */
export async function readClaudeDesktopSessions(
  root = join(homedir(), "Library", "Application Support", "Claude", "claude-code-sessions"),
): Promise<ClaudeDesktopSessionEntry[]> {
  const entries: ClaudeDesktopSessionEntry[] = [];
  for (const account of await readdir(root).catch(() => [] as string[])) {
    for (const org of await readdir(join(root, account)).catch(() => [] as string[])) {
      const dir = join(root, account, org);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!/^local_[A-Za-z0-9-]{1,64}\.json$/u.test(name)) continue;
        const raw = await readFile(join(dir, name), "utf8").catch(() => null);
        const entry = raw ? parseClaudeDesktopSession(raw) : null;
        if (entry) entries.push(entry);
      }
    }
  }
  return entries;
}

export function parseClaudeDesktopSession(raw: string): ClaudeDesktopSessionEntry | null {
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    record = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
  if (!DESKTOP_SESSION_ID.test(sessionId)) return null;
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
  return { sessionId, cliSessionId: text(record.cliSessionId), title: text(record.title), archived: record.isArchived === true };
}

/** The main window's title while it shows a session. */
export function claudeWindowTitle(sessionTitle: string): string {
  return `${sessionTitle} — Claude`;
}

type ListedWindow = { title?: string | null; role?: string | null; subrole?: string | null };

/**
 * The app's main windows: accessible windows titled "Claude" or "… — Claude".
 * The session must be the only thing they show, so the keys land in it. The
 * app also keeps hidden windows, some titled "Claude", that Accessibility
 * does not show and no key reaches; those are not counted.
 */
export function claudeMainWindowTitles(windows: ListedWindow[]): string[] {
  return windows
    .filter((window) => window.role === "AXWindow")
    .map((window) => window.title?.trim() ?? "")
    .filter((title) => title === "Claude" || title.endsWith(" — Claude"));
}

/** Splits the words into what input.text takes and the line breaks between them (Shift-Return in the composer). */
export function composerKeystrokes(body: string): Array<{ text: string } | { lineBreak: true }> {
  const steps: Array<{ text: string } | { lineBreak: true }> = [];
  body.replace(/\r\n?/gu, "\n").split("\n").forEach((line, index) => {
    if (index > 0) steps.push({ lineBreak: true });
    // Tabs would move focus out of the composer.
    const words = line.replace(/\t/gu, "  ");
    for (let at = 0; at < words.length; at += TEXT_PIECE) steps.push({ text: words.slice(at, at + TEXT_PIECE) });
  });
  return steps;
}

const INLINE_ITALIC = /(?<=^|[\s([{"'])(\*|_)(?=\S)([^\n]*?\S)\1(?=$|[\s)\]}.,;:!?"'])/gmu;
const INLINE_BOLD_UNDERSCORE = /(?<=^|[\s([{"'])__(?=\S)([^\n]*?\S)__(?=$|[\s)\]}.,;:!?"'])/gmu;

function stripInlineMarkdown(input: string, codeFenceMode: "keep" | "keepLang" | "stripAll"): string {
  let text = input;
  if (codeFenceMode === "keepLang") {
    text = text.replace(/^[ \t]*```([A-Za-z0-9_+-]*)[ \t]*$/gmu, "$1");
  } else if (codeFenceMode === "stripAll") {
    text = text.replace(/^[ \t]*```[^\n]*$/gmu, "");
  }
  // Mask inline code spans first so globs/underscores inside backticks (e.g.
  // `ls *.ts` or `route_path`) are never parsed as emphasis delimiters.
  const codeSpans: string[] = [];
  text = text.replace(/`([^`\n]+)`/gu, (_, code: string) => {
    const id = codeSpans.push(code) - 1;
    return `\u0000CODE${id}\u0000`;
  });
  text = text
    .replace(/\*\*([^*\n]+)\*\*/gu, "$1")
    .replace(INLINE_BOLD_UNDERSCORE, "$1")
    .replace(/~~([^~\n]+)~~/gu, "$1")
    .replace(INLINE_ITALIC, "$2");
  return text.replace(/\u0000CODE(\d+)\u0000/gu, (_, idx: string) => codeSpans[Number(idx)] ?? "");
}

// composer.focus is an exact-match oracle, not a composer read. Only try
// complete renderings; never search for a substring or remove arbitrary punctuation.
export function composerRenderings(body: string): string[] {
  const lines = body.replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ");
  const hasFences = /^[ \t]*```/mu.test(lines);
  const inlineBases = [
    lines,
    stripInlineMarkdown(lines, hasFences ? "keepLang" : "keep"),
    ...(hasFences ? [stripInlineMarkdown(lines, "stripAll")] : []),
  ];
  const bases = new Set<string>(inlineBases);
  for (const candidate of inlineBases) {
    if (candidate.includes("--") || candidate.includes("...")) {
      bases.add(candidate.replace(/---/gu, "—").replace(/--/gu, "—").replace(/\.\.\./gu, "…"));
    }
  }

  const variants = new Set<string>([body]);
  const addForms = (rendered: string) => {
    variants.add(rendered);
    variants.add(rendered.split("\n").map((line) => line.trim()).filter(Boolean).join("\n"));
    variants.add(rendered.trim().replace(/\s+/gu, " "));
  };

  for (const text of bases) {
    addForms(text);
    // Unordered & task lists (- item, * item, + item, - [ ] item)
    for (const marker of ["• ", ""]) {
      addForms(text.replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?(?=\S)/gmu, marker));
    }
    // Ordered lists (1. item, 1) item)
    for (const marker of ["", "$1. ", "$1."]) {
      addForms(text.replace(/^[ \t]*(\d+)[.)][ \t]+(?=\S)/gmu, marker));
    }
    // Headings (# .. ######) and blockquotes (>)
    addForms(text.replace(/^[ \t]*(?:(?:#{1,6}|>)[ \t]+)+(?=\S)/gmu, ""));
    // Mixed rich documents combining headings, blockquotes, numbered lists, and bullets
    addForms(text.replace(/^[ \t]*(?:(?:#{1,6}|>|[-*+](?:[ \t]+\[[ xX]\])?|\d+[.)])[ \t]+)+(?=\S)/gmu, ""));
    addForms(
      text
        .replace(/^[ \t]*(?:(?:#{1,6}|>|\d+[.)])[ \t]+)+(?=\S)/gmu, "")
        .replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?(?=\S)/gmu, "• "),
    );
  }
  return [...variants].filter((text) => text.trim());
}

async function openClaudeLink(url: string): Promise<void> {
  // `-g` leaves the app where it is; `-u` keeps `open` a plain URL open.
  await execSystemFile("open", ["-g", "-u", url], { timeoutMs: 5_000 });
}

/**
 * Types `body` into the desktop app's session `desktopSessionId` and sends it.
 * Throws `ClaudeDesktopDeliveryError`; `nothingSent` says Return was never pressed.
 */
export async function deliverToClaudeDesktop(
  input: { desktopSessionId: string; transcriptPath: string | null; body: string; allowBusy?: boolean },
  deps: ClaudeDesktopDeps = {},
): Promise<void> {
  const { desktopSessionId, body, allowBusy } = input;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  if (!DESKTOP_SESSION_ID.test(desktopSessionId)) throw refuse(`${desktopSessionId} is not a Claude desktop session id; nothing was typed.`);
  if (!body.trim()) throw refuse("The message is empty; nothing was typed.");
  if (!input.transcriptPath) throw refuse("Cannot find the session's transcript to confirm the turn; nothing was typed.");
  const transcriptPath = input.transcriptPath;

  // The title is how the window says which session it shows, so it must name only this one.
  const sessions = await (deps.readDesktopSessions ?? readClaudeDesktopSessions)();
  const session = sessions.find((entry) => entry.sessionId === desktopSessionId);
  if (!session) throw refuse(`The Claude desktop app has no record of session ${desktopSessionId}; nothing was typed.`);
  if (session.archived) throw refuse(`Session ${desktopSessionId} is archived in the Claude desktop app; nothing was typed.`);
  if (!session.title) throw refuse(`Session ${desktopSessionId} has no title yet, so Scout can't confirm the app shows it; nothing was typed.`);
  const title = session.title;
  if (sessions.some((entry) => entry.sessionId !== desktopSessionId && !entry.archived && entry.title === title)) {
    throw refuse(`Another open Claude desktop session is also titled "${title}", so Scout can't confirm which one the app shows; rename one. Nothing was typed.`);
  }

  const requireIdle = async () => {
    const status = await deps.claudeStatus?.();
    if (status === "waiting") throw refuse("The session is waiting on a question or permission; nothing was sent.");
    if (!allowBusy && status === "busy") throw refuse("The session started a turn; nothing was sent.");
  };
  await requireIdle();

  const permissions = await (deps.computerAgentCall ?? callComputerAgent)(
    "permissions.snapshot", {}, { timeoutMs: 5_000 },
  ).catch(() => null);
  if (permissions?.ok && permissions.result?.accessibility === "denied") {
    const bundleNote = permissions.result.bundlePath ? ` (${permissions.result.bundlePath})` : "";
    throw refuse(
      `Scout Computer does not have macOS Accessibility permission${bundleNote}, so it cannot drive the Claude app `
      + `(scout-computer://setup?need=accessibility). Grant Accessibility to Scout Computer in System Settings and retry; nothing was typed.`,
    );
  }

  const offset = (await stat(transcriptPath)).size;
  const connection = deps.openAgentConnection?.() ?? new HeldComputerAgentConnection();
  let lease: { leaseId: string; leaseSecret: string } | null = null;
  let outcome: "done" | "failed" | "cancelled" = "cancelled";
  let sent = false;
  let verified: string | undefined;
  try {
    const begun = await connection.call("drive.begin", {
      task: `Send a Scout message to the Claude session "${title}"`,
      agent: "scout-delivery",
      mode: "background",
      targets: CLAUDE_APP_BUNDLE_ID,
      tiers: "read,act",
      screen: "live",
    }, { timeoutMs: 10_000 });
    if (!begun.ok) throw refuse(`Scout Computer refused to drive the Claude app: ${begun.error ?? "no reason given"}. Nothing was typed.`);
    const leaseId = leaseIdOf(begun.result?.lease);
    const leaseSecret = begun.result?.leaseSecret;
    if (!leaseId || !leaseSecret) throw refuse("Scout Computer began a lease without its id or secret; nothing was typed.");
    lease = { leaseId, leaseSecret };
    if (begun.result?.consent !== "active") await waitForConsent(connection.call, leaseId, now, sleep);

    const leased = async (method: string, params: Record<string, string>, failure: string) => {
      const reply = await connection.call(method, { ...params, ...lease!, bundleId: CLAUDE_APP_BUNDLE_ID }, { timeoutMs: 15_000 });
      if (!reply.ok) throw new ClaudeDesktopDeliveryError(`${failure}: ${reply.error ?? "no reason given"}`, !sent);
      return reply.result ?? {};
    };
    const shownTitles = async () => {
      const result = await leased("windows.list", {}, "Scout Computer could not list the Claude app's windows");
      let windows: ListedWindow[] = [];
      try { windows = JSON.parse(result.windows ?? "[]") as ListedWindow[]; } catch { windows = []; }
      return claudeMainWindowTitles(Array.isArray(windows) ? windows : []);
    };
    const expected = claudeWindowTitle(title);
    const requireShown = async () => {
      const titles = await shownTitles();
      if (titles.length > 1) throw refuse("The Claude app has more than one main window, so Scout can't tell which one takes the keys; close the extra window. Nothing was sent.");
      if (titles[0] !== expected) throw refuse(`The Claude app isn't showing "${title}"; nothing was sent.`);
    };
    const tokenCall = deps.computerAgentCall ?? callComputerAgent;
    const renderings = composerRenderings(body);
    const matchRenderedComposer = async (): Promise<{ matched?: string; failure?: string }> => {
      let failure: string | undefined;
      for (const text of renderings) {
        const anchored = await tokenCall(
          "composer.focus", { bundleId: CLAUDE_APP_BUNDLE_ID, text }, { timeoutMs: 15_000 },
        );
        if (anchored.ok || anchored.error === FOCUS_UNREADABLE) {
          return { matched: text };
        }
        failure = anchored.error;
        if (failure !== "No text element holds that text.") break;
      }
      return { failure };
    };
    const inspectComposer = async (): Promise<
      | { supported: true; empty: boolean; draftLength: number; composerCount: number; hasStopButton: boolean; modalBlocked: boolean }
      | { supported: false }
    > => {
      const reply = await connection.call(
        "composer.inspect",
        { ...lease!, bundleId: CLAUDE_APP_BUNDLE_ID },
        { timeoutMs: 8_000 },
      ).catch(() => null);
      if (!reply) return { supported: false };
      if (!reply.ok) {
        const err = reply.error ?? "";
        if (/unsupported method|unknown method|unexpected composer\.inspect/iu.test(err)) {
          return { supported: false };
        }
        const code = /^\[([a-z_]+)\]/u.exec(err)?.[1];
        if (code === "target_not_found") return { supported: false };
        throw new ClaudeDesktopDeliveryError(`Scout Computer could not inspect the Claude composer: ${err || "no reason given"}`, !sent);
      }
      const res = reply.result ?? {};
      const parsedCount = Number.parseInt(res.composerCount ?? "1", 10);
      return {
        supported: true,
        empty: res.empty !== "false",
        draftLength: Number.parseInt(res.draftLength ?? "0", 10) || 0,
        composerCount: Number.isFinite(parsedCount) ? parsedCount : 1,
        hasStopButton: res.hasStopButton === "true",
        modalBlocked: res.modalBlocked === "true",
      };
    };

    // 1. The session forward, by the app's own link.
    const titles = await shownTitles();
    if (titles.length === 0) throw refuse("The Claude app has no main window open; open it and retry. Nothing was typed.");
    if (titles.length > 1) throw refuse("The Claude app has more than one main window, so Scout can't tell which one takes the keys; close the extra window. Nothing was typed.");
    if (titles[0] !== expected) {
      await (deps.openLink ?? openClaudeLink)(`claude://code/continue?session=${encodeURIComponent(desktopSessionId)}&source=desktop_action`);
      const deadline = now() + WINDOW_WAIT_MS;
      for (;;) {
        await sleep(POLL_MS);
        const shown = await shownTitles();
        if (shown.length === 1 && shown[0] === expected) break;
        if (now() >= deadline) {
          throw refuse(`The Claude app didn't switch to "${title}". Its Code links may be off in its settings. Nothing was typed.`);
        }
      }
      // The composer takes focus once the session has drawn.
      await sleep(500);
    }

    // 1b. Preflight the composer before typing so we never overwrite a person's
    // draft or drop keys before Electron mounts the input. If an earlier
    // delivery left this exact prompt unsubmitted in this session's composer,
    // adopt and submit it without typing a duplicate copy.
    let inspected = await inspectComposer();
    if (inspected.supported && inspected.composerCount === 0 && !inspected.modalBlocked) {
      const readyDeadline = now() + COMPOSER_READY_WAIT_MS;
      while (inspected.supported && inspected.composerCount === 0 && !inspected.modalBlocked && now() < readyDeadline) {
        await sleep(POLL_MS);
        inspected = await inspectComposer();
      }
    }
    if (inspected.supported) {
      if (inspected.modalBlocked) {
        throw refuse("The Claude app is blocked on a dialog or permission prompt; answer it first. Nothing was typed.");
      }
      if (!allowBusy && inspected.hasStopButton) {
        throw refuse("The session started a turn; nothing was sent.");
      }
      if (inspected.composerCount === 0) {
        throw refuse("No composer input was found in the Claude app; nothing was typed.");
      }
      if (inspected.composerCount > 1) {
        throw refuse("The Claude app shows more than one text composer, so Scout won't guess where to type. Nothing was typed.");
      }
      if (!inspected.empty) {
        const existing = await matchRenderedComposer();
        if (existing.matched) {
          verified = existing.matched;
        } else {
          throw refuse(
            `The Claude composer already contains unsent text (${inspected.draftLength} characters); send or clear that draft first. Nothing was typed.`,
          );
        }
      }
    }

    // 2. The words, posted to the app's process; nothing comes to the front.
    if (!verified) {
      for (const step of composerKeystrokes(body)) {
        if ("text" in step) await leased("input.text", { text: step.text }, "Scout Computer could not type into the Claude app");
        else await leased("input.key", { key: "return", modifiers: "shift" }, "Scout Computer could not type into the Claude app");
      }
      await sleep(300);

      // 3. Exactly one element holds exactly the words: no draft beside them,
      // no key lost. Retry briefly while Electron's AX tree flushes async keys.
      const settleDeadline = now() + COMPOSER_SETTLE_MS;
      let failure: string | undefined;
      for (;;) {
        const check = await matchRenderedComposer();
        if (check.matched) {
          verified = check.matched;
          break;
        }
        failure = check.failure;
        if (failure !== "No text element holds that text." || now() >= settleDeadline) break;
        await sleep(POLL_MS);
      }
      if (!verified) {
        throw new ClaudeDesktopDeliveryError(
          `The Claude composer doesn't hold exactly the message (${failure ?? "no reason given"}). It may have held unsent text, or a key was lost. The words may be in the composer; nothing was sent.`,
          true,
        );
      }
    }

    // 4. Return, once the window and the session are read again. If plain
    // Return stays inside a fenced code block (composer still non-empty and
    // transcript unchanged), follow up once with Cmd-Return.
    await requireShown();
    await requireIdle();
    sent = true;
    await leased("input.key", { key: "return" }, "Scout Computer could not press Return in the Claude app");
    if (inspected.supported) {
      await sleep(SUBMIT_CHECK_MS);
      const currentSize = await stat(transcriptPath).then((info) => info.size, () => offset + 1);
      if (currentSize === offset) {
        const afterReturn = await inspectComposer();
        if (afterReturn.supported && !afterReturn.empty && !afterReturn.hasStopButton && !afterReturn.modalBlocked) {
          await requireShown();
          await requireIdle();
          await leased("input.key", { key: "return", modifiers: "command" }, "Scout Computer could not submit the Claude composer");
        }
      }
    }
    outcome = "done";
  } catch (error) {
    outcome = sent ? "failed" : "cancelled";
    throw error instanceof ClaudeDesktopDeliveryError ? error : new ClaudeDesktopDeliveryError(String((error as Error)?.message ?? error), !sent);
  } finally {
    if (lease) {
      await connection.call("drive.release", { ...lease, outcome }, { timeoutMs: 5_000 }).catch(() => null);
    }
    connection.close();
  }

  // 5. Delivered means the session recorded the turn.
  const recorded = await waitForBlindUserMessage({
    transcriptPath,
    afterByteOffset: offset,
    expectedBody: body,
    alternateBody: verified,
    adapterType: "claude-code",
    timeoutMs: deps.transcriptConfirmMs ?? TRANSCRIPT_CONFIRM_MS,
  });
  if (!recorded) {
    throw new ClaudeDesktopDeliveryError("Return was pressed in the Claude app, but the session didn't record the message; check the session before retrying, to avoid sending it twice.", false);
  }
}

function leaseIdOf(raw: string | undefined): string | null {
  try {
    const lease = JSON.parse(raw ?? "null") as { leaseId?: unknown } | null;
    return typeof lease?.leaseId === "string" && lease.leaseId ? lease.leaseId : null;
  } catch {
    return null;
  }
}

/** A pending lease waits for the operator at the host. Never approves one. */
async function waitForConsent(call: HeldAgentCall, leaseId: string, now: () => number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const deadline = now() + LEASE_WAIT_MS;
  while (now() < deadline) {
    await sleep(POLL_MS);
    const reply = await call("drive.status", {}, { timeoutMs: 5_000 });
    if (!reply.ok) continue;
    let leases: Array<{ leaseId?: unknown; status?: unknown }> = [];
    try {
      const snapshot = JSON.parse(reply.result?.snapshot ?? "null") as { leases?: unknown } | null;
      leases = Array.isArray(snapshot?.leases) ? snapshot.leases as typeof leases : [];
    } catch {
      leases = [];
    }
    const match = leases.find((lease) => lease.leaseId === leaseId);
    if (!match) throw refuse("The lease to drive the Claude app was refused at the host; nothing was typed.");
    if (match.status === "driving") return;
    if (match.status !== "pending") throw refuse(`The lease to drive the Claude app ended (${String(match.status)}); nothing was typed.`);
  }
  throw refuse("Nobody allowed Scout to drive the Claude app in time; approve the Scout Computer prompt and retry. Nothing was typed.");
}
