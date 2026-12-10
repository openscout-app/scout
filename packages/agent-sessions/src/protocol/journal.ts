// Session journal protocol types and pure reducer.
//
// Browser-safe (zero Node/Bun imports) so scoutd, scout-web, Cloudflare Durable
// Objects, Electron, iOS, and web clients derive the exact same timeline and
// held composer strip from the same settled entries.
//
// Streaming deltas (block:delta, block:action:output) are intentionally NOT
// journal entries — they stay at-most-once, and a reconnect re-reads the open
// turn snapshot. The journal records settled milestones only: user messages,
// submissions, turn start/end, and block completion.

import type {
  AgentSessionStreamEvent,
  Block,
  Session,
} from "./primitives.js";
import type { ClassifiedPrompt } from "./prompt-parts.js";
import type { BlockState, SessionState, TurnState } from "../state.js";
import { applySessionStreamEvent, cloneSessionState } from "../state.js";

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/** Monotonic journal position assigned once by the process serving the session. */
export interface JournalCursor {
  epoch: string;
  seq: number;
}

// ---------------------------------------------------------------------------
// UserMessage — observed human input from a transcript or owned adapter
// ---------------------------------------------------------------------------

export type UserMessagePlacement = "opens_turn" | "mid_turn";

export interface UserMessage {
  /** Transport/transcript id when available, else the source line's byte offset. */
  id: string;
  sessionId: string;
  /** The turn this prompt opened or was injected into, if known. */
  turnId: string | null;
  /** Shares the turn's block index counter for deterministic interleaving. */
  index: number;
  /** Epoch milliseconds. */
  at: number;
  placement: UserMessagePlacement;
  /** Operator's words after stripping harness markup. */
  text: string;
  /** Structured prompt parts when the harness has a classifier. */
  prompt?: ClassifiedPrompt;
  /** Set whenever the writer/transport knew Scout's clientMessageId. */
  clientMessageId?: string;
}

// ---------------------------------------------------------------------------
// Submission — Scout's own write-ahead overlay, keyed by clientMessageId
// ---------------------------------------------------------------------------

export type SubmissionState =
  | "held"
  | "dispatched"
  | "landed"
  | "unconfirmed"
  | "refused"
  | "cancelled";

export type SubmissionIntent = "steer" | "after_turn";

export type SubmissionOutcome = "steered" | "started" | "duplicate";

export type SubmissionProof = "id" | "text";

export interface Submission {
  clientMessageId: string;
  sessionId: string;
  intent: SubmissionIntent;
  state: SubmissionState;
  /** Retained while held, dispatched, or unconfirmed so a second device can render it; cleared at landed. */
  text: string | null;
  textSha256: string;
  /** Epoch milliseconds when submitted. */
  at: number;
  /** Last observed UserMessage id seen immediately before commit (bounds blind text matching). */
  mark?: string;
  outcome?: SubmissionOutcome;
  proof?: SubmissionProof;
  /** The UserMessage id this submission became once landed. */
  messageId?: string;
  code?: string;
  reason?: string;
}

export type SubmitResult =
  | { accepted: false; code: string; reason: string; retry: "auto" | "operator" | "never" }
  | { accepted: true; outcome: SubmissionOutcome | null; submission: Submission }
  | { accepted: "unknown"; submission: Submission };

// ---------------------------------------------------------------------------
// Journal entries & state
// ---------------------------------------------------------------------------

export type JournalEntry = { cursor: JournalCursor } & (
  | { kind: "event"; event: AgentSessionStreamEvent; capturedAt?: number }
  | { kind: "message"; message: UserMessage }
  | { kind: "submission"; submission: Submission }
);

export interface JournalState {
  cursor: JournalCursor | null;
  session: SessionState;
  messages: UserMessage[];
  submissions: Record<string, Submission>;
}

export type TimelineItem =
  | { kind: "message"; message: UserMessage }
  | { kind: "block"; turnId: string; block: BlockState }
  | { kind: "submission"; submission: Submission };

// ---------------------------------------------------------------------------
// Normalization & matching
// ---------------------------------------------------------------------------

/** Collapse whitespace for deterministic blind-transport prompt comparison. */
export function normalizeUserMessageWords(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

function isPendingSubmissionState(state: SubmissionState): boolean {
  return state === "dispatched" || state === "unconfirmed";
}

function sanitizeSubmission(submission: Submission): Submission {
  if (submission.state === "landed" && submission.text !== null) {
    return { ...submission, text: null };
  }
  return { ...submission };
}

function upsertMessage(messages: readonly UserMessage[], incoming: UserMessage): UserMessage[] {
  const index = messages.findIndex((existing) => existing.id === incoming.id);
  if (index < 0) {
    return [...messages, incoming];
  }
  const next = [...messages];
  next[index] = incoming;
  return next;
}

function inferOutcomeFromMessage(
  existing: SubmissionOutcome | undefined,
  message: UserMessage,
): SubmissionOutcome {
  if (existing) return existing;
  return message.placement === "mid_turn" ? "steered" : "started";
}

/**
 * Match pending (`dispatched` / `unconfirmed`) submissions against observed
 * `UserMessage` records.
 *
 * 1. ID-bearing transports match directly on `clientMessageId`.
 * 2. Blind transports (e.g. PTY keystrokes) match the first unclaimed message
 *    after `submission.mark` whose normalized words hash to `textSha256`,
 *    oldest submission first. Pass `hashWords` (e.g. SHA-256 hex) to enable
 *    blind matching; omit it in browser contexts that rely on server-driven
 *    submission transitions.
 */
export function matchSubmissions(
  submissions: readonly Submission[],
  messages: readonly UserMessage[],
  hashWords?: (normalizedWords: string) => string,
): Submission[] {
  if (submissions.length === 0 || messages.length === 0) {
    return submissions.map(sanitizeSubmission);
  }

  const claimedMessageIds = new Set<string>();
  for (const sub of submissions) {
    if (sub.state === "landed" && sub.messageId) {
      claimedMessageIds.add(sub.messageId);
    }
  }

  const messageByClientId = new Map<string, UserMessage>();
  for (const message of messages) {
    if (message.clientMessageId && !claimedMessageIds.has(message.id)) {
      messageByClientId.set(message.clientMessageId, message);
    }
  }

  const results = submissions.map(sanitizeSubmission);
  const pendingIndices: number[] = [];

  // Pass 1: exact correlation by clientMessageId.
  for (let i = 0; i < results.length; i += 1) {
    const sub = results[i]!;
    if (!isPendingSubmissionState(sub.state)) continue;

    const matched = messageByClientId.get(sub.clientMessageId);
    if (matched && !claimedMessageIds.has(matched.id)) {
      claimedMessageIds.add(matched.id);
      results[i] = {
        ...sub,
        state: "landed",
        text: null,
        proof: "id",
        messageId: matched.id,
        outcome: inferOutcomeFromMessage(sub.outcome, matched),
      };
    } else {
      pendingIndices.push(i);
    }
  }

  // Pass 2: blind text matching, oldest submission first.
  if (!hashWords || pendingIndices.length === 0) {
    return results;
  }

  const hashedMessages = messages.map((message) => {
    const words = message.prompt?.words?.trim() || message.text;
    const normalized = normalizeUserMessageWords(words);
    return {
      message,
      hash: normalized ? hashWords(normalized) : "",
    };
  });

  const markIndexById = new Map<string, number>();
  for (let i = 0; i < messages.length; i += 1) {
    markIndexById.set(messages[i]!.id, i);
  }

  pendingIndices.sort((a, b) => {
    const left = results[a]!;
    const right = results[b]!;
    return left.at - right.at || left.clientMessageId.localeCompare(right.clientMessageId);
  });

  for (const subIndex of pendingIndices) {
    const sub = results[subIndex]!;
    if (!sub.textSha256) continue;

    const startIndex = sub.mark !== undefined && markIndexById.has(sub.mark)
      ? markIndexById.get(sub.mark)! + 1
      : 0;

    for (let i = startIndex; i < hashedMessages.length; i += 1) {
      const candidate = hashedMessages[i]!;
      if (claimedMessageIds.has(candidate.message.id)) continue;
      if (candidate.message.clientMessageId && candidate.message.clientMessageId !== sub.clientMessageId) {
        continue;
      }
      if (candidate.hash === sub.textSha256) {
        claimedMessageIds.add(candidate.message.id);
        results[subIndex] = {
          ...sub,
          state: "landed",
          text: null,
          proof: "text",
          messageId: candidate.message.id,
          outcome: inferOutcomeFromMessage(sub.outcome, candidate.message),
        };
        break;
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// State creation & pure reducer
// ---------------------------------------------------------------------------

export function createJournalState(
  session: Session | SessionState,
  cursor: JournalCursor | null = null,
): JournalState {
  const sessionState: SessionState = "turns" in session
    ? cloneSessionState(session)
    : {
        session: { ...session },
        turns: [],
        messages: [],
      };
  return {
    cursor: cursor ? { ...cursor } : null,
    session: sessionState,
    messages: [...(sessionState.messages ?? [])],
    submissions: {},
  };
}

function reconcileIdMatches(
  submissions: Record<string, Submission>,
  messages: readonly UserMessage[],
): Record<string, Submission> {
  const list = Object.values(submissions);
  if (list.length === 0 || messages.length === 0) return submissions;

  const matched = matchSubmissions(list, messages);
  let changed = false;
  const next: Record<string, Submission> = {};
  for (let i = 0; i < list.length; i += 1) {
    const before = list[i]!;
    const after = matched[i]!;
    if (
      before.state !== after.state
      || before.messageId !== after.messageId
      || before.text !== after.text
      || before.proof !== after.proof
      || before.outcome !== after.outcome
    ) {
      changed = true;
    }
    next[after.clientMessageId] = after;
  }
  return changed ? next : submissions;
}

/**
 * Pure journal reducer.
 *
 * - Different `epoch` or a `seq` gap (`entry.cursor.seq > state.cursor.seq + 1`)
 *   returns `"resync"` so the caller fetches a fresh snapshot.
 * - Overlapping replays (`entry.cursor.seq <= state.cursor.seq` in the same
 *   epoch) are idempotent upserts by id and do not rewind `cursor.seq`.
 */
export function reduceJournal(
  state: JournalState,
  entry: JournalEntry,
): JournalState | "resync" {
  let nextCursor: JournalCursor;
  if (state.cursor === null) {
    nextCursor = { ...entry.cursor };
  } else {
    if (entry.cursor.epoch !== state.cursor.epoch) {
      return "resync";
    }
    if (entry.cursor.seq > state.cursor.seq + 1) {
      return "resync";
    }
    nextCursor = entry.cursor.seq > state.cursor.seq
      ? { ...entry.cursor }
      : { ...state.cursor };
  }

  switch (entry.kind) {
    case "event": {
      const nextSession = cloneSessionState(state.session);
      applySessionStreamEvent(nextSession, entry.event, entry.capturedAt);
      const nextMessages = entry.event.event === "user:message"
        ? upsertMessage(state.messages, entry.event.message)
        : state.messages;
      const nextSubmissions = entry.event.event === "user:message"
        ? reconcileIdMatches(state.submissions, nextMessages)
        : state.submissions;
      return {
        cursor: nextCursor,
        session: nextSession,
        messages: nextMessages,
        submissions: nextSubmissions,
      };
    }

    case "message": {
      const nextMessages = upsertMessage(state.messages, entry.message);
      const nextSession = cloneSessionState(state.session);
      nextSession.messages = nextMessages;
      const nextSubmissions = reconcileIdMatches(state.submissions, nextMessages);
      return {
        cursor: nextCursor,
        session: nextSession,
        messages: nextMessages,
        submissions: nextSubmissions,
      };
    }

    case "submission": {
      const sanitized = sanitizeSubmission(entry.submission);
      const nextSubmissions = reconcileIdMatches(
        {
          ...state.submissions,
          [sanitized.clientMessageId]: sanitized,
        },
        state.messages,
      );
      return {
        cursor: nextCursor,
        session: state.session,
        messages: state.messages,
        submissions: nextSubmissions,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Derived views: timeline & held composer strip
// ---------------------------------------------------------------------------

/**
 * Derive the ordered conversation timeline:
 * - Each turn's observed user messages and agent blocks interleaved by `index`
 *   (with user messages ahead of blocks on a tie so turn-opening prompts always
 *   precede the turn's first agent block).
 * - Unattached user messages (e.g. `turnId: null` before a turn opened) placed
 *   chronologically by `at` relative to turns.
 * - Pending (`dispatched` / `unconfirmed`) submissions appended at the tail.
 */
export function deriveTimeline(state: JournalState): TimelineItem[] {
  const turns = state.session.turns;
  const messagesByTurn = new Map<string, UserMessage[]>();
  const unattached: UserMessage[] = [];
  const turnIds = new Set(turns.map((turn) => turn.id));

  for (const message of state.messages) {
    if (message.turnId && turnIds.has(message.turnId)) {
      const bucket = messagesByTurn.get(message.turnId);
      if (bucket) {
        bucket.push(message);
      } else {
        messagesByTurn.set(message.turnId, [message]);
      }
    } else {
      unattached.push(message);
    }
  }

  unattached.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  let unattachedCursor = 0;
  const items: TimelineItem[] = [];

  for (const turn of turns) {
    while (
      unattachedCursor < unattached.length
      && unattached[unattachedCursor]!.at <= turn.startedAt
    ) {
      items.push({ kind: "message", message: unattached[unattachedCursor]! });
      unattachedCursor += 1;
    }

    const turnEntries: Array<
      | { order: number; tie: 0; seq: number; item: Extract<TimelineItem, { kind: "message" }> }
      | { order: number; tie: 1; seq: number; item: Extract<TimelineItem, { kind: "block" }> }
    > = [];

    const turnMessages = messagesByTurn.get(turn.id) ?? [];
    for (let i = 0; i < turnMessages.length; i += 1) {
      const message = turnMessages[i]!;
      turnEntries.push({
        order: message.index,
        tie: 0,
        seq: i,
        item: { kind: "message", message },
      });
    }

    for (let i = 0; i < turn.blocks.length; i += 1) {
      const blockState = turn.blocks[i]!;
      turnEntries.push({
        order: blockState.block.index,
        tie: 1,
        seq: i,
        item: { kind: "block", turnId: turn.id, block: blockState },
      });
    }

    turnEntries.sort((left, right) =>
      left.order - right.order || left.tie - right.tie || left.seq - right.seq,
    );

    for (const entry of turnEntries) {
      items.push(entry.item);
    }
  }

  while (unattachedCursor < unattached.length) {
    items.push({ kind: "message", message: unattached[unattachedCursor]! });
    unattachedCursor += 1;
  }

  const landedClientIds = new Set<string>();
  for (const message of state.messages) {
    if (message.clientMessageId) {
      landedClientIds.add(message.clientMessageId);
    }
  }

  const pending = Object.values(state.submissions)
    .filter((sub) =>
      isPendingSubmissionState(sub.state)
      && !landedClientIds.has(sub.clientMessageId),
    )
    .sort((left, right) => left.at - right.at || left.clientMessageId.localeCompare(right.clientMessageId));

  for (const submission of pending) {
    items.push({ kind: "submission", submission });
  }

  return items;
}

/** Derive the editable composer strip: only `held` submissions not yet dispatched. */
export function deriveHeld(state: JournalState): Submission[] {
  return Object.values(state.submissions)
    .filter((sub) => sub.state === "held")
    .sort((left, right) => left.at - right.at || left.clientMessageId.localeCompare(right.clientMessageId));
}

export type { Block, Session, TurnState };
