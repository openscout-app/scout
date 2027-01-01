/**
 * Turns a person typed, told apart from what Scout delivered. Both arrive in a
 * harness transcript as a user turn; only the first is a side-steer.
 */

import type { InvocationRequest } from "@openscout/protocol";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";

import {
  usesCodexTranscriptFormat,
  type PersonTurnHarness,
} from "./harness-adapter/transcript-descriptors.js";
import { isPlainOperatorTurn } from "./local-agents/prompts.js";
import { redactHookText, SCOUT_DELIVERY_FOOTER, SCOUT_OPERATOR_FOOTER, withoutScoutFooter } from "./session-hub/hook-normalizer.js";
import { TranscriptTailer } from "./session-hub/transcript-tailer.js";

const READ_BYTES_MAX = 4 * 1024 * 1024;
const CODEX_SPLIT_PAIR_WINDOW_MS = 2_000;
const TASK_MARKER = /(?:\n| )Scout task (\S+)\s*$/;
/** The lines Scout puts around a delivered ask. See local-agents/prompts.ts. */
const DELIVERED_MARKERS = [
  /^⌖ .+ → .+ · /,
  /^Scout from (?:unverified sender )?\S+ \([^)\n]+\)\.(?: |\n)/,
  SCOUT_DELIVERY_FOOTER,
  /^delivery: \S.* · session: \S/m,
];
const MATCH_CHARS = 1_000;

const normalized = (text: string) => redactHookText(text).replace(/\s+/g, " ").trim().slice(0, MATCH_CHARS);

export interface DeliveredTasks {
  byId(invocationId: string): InvocationRequest | undefined;
  /** Task text as a transcript would show it, for asks that carry no marker. */
  has(text: string): boolean;
}

/** Index the asks Scout delivered. A task the operator typed in a Scout app is a person's words, so it is left out. */
export function deliveredTasks(invocations: Iterable<InvocationRequest>): DeliveredTasks {
  const byId = new Map<string, InvocationRequest>();
  const tasks = new Set<string>();
  for (const invocation of invocations) {
    byId.set(invocation.id, invocation);
    if (!isPlainOperatorTurn(invocation)) tasks.add(normalized(invocation.task));
  }
  return { byId: (id) => byId.get(id), has: (text) => tasks.has(normalized(text)) };
}

/** The words a person typed, or null when Scout delivered this turn for someone else. */
export function humanTypedWords(text: string, delivered: DeliveredTasks): string | null {
  const marker = TASK_MARKER.exec(text);
  if (marker) {
    const invocation = delivered.byId(marker[1]!);
    if (invocation) {
      if (!isPlainOperatorTurn(invocation)) return null;
      const words = text.slice(0, marker.index);
      const footer = SCOUT_OPERATOR_FOOTER.exec(words) ?? SCOUT_DELIVERY_FOOTER.exec(words);
      return withoutScoutFooter(words, footer).trim() || null;
    }
    // Without a known task, a single space can also be ordinary prose.
    if (marker[0].startsWith("\n") || SCOUT_OPERATOR_FOOTER.test(text)) return null;
  }
  if (DELIVERED_MARKERS.some((pattern) => pattern.test(text)) || delivered.has(text)) return null;
  const operator = SCOUT_OPERATOR_FOOTER.exec(text);
  return withoutScoutFooter(text, operator).trim() || null;
}

/** Where the last look stopped reading one transcript. */
export interface TranscriptPosition {
  dev: number;
  ino: number;
  offset: number;
  /** Pending Codex split-write user turn (`event_msg` vs `response_item`) when EOF fell between the two lines. */
  last?: string;
  lastAt?: number;
}

export interface HumanTurn {
  id: string;
  at: number;
  text: string;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/**
 * Read what was appended to one transcript since `from`. Without a position,
 * or when the file was replaced, read the tail and keep only turns after
 * `since`. Pass `since: null` to record the end of the file and read nothing.
 */
export async function readHumanTurns(input: {
  path: string;
  sessionId: string;
  harness: PersonTurnHarness;
  from: TranscriptPosition | undefined;
  since: number | null;
  delivered: DeliveredTasks;
}): Promise<{ position: TranscriptPosition; turns: HumanTurn[] }> {
  const file = await stat(input.path);
  const known = input.from && input.from.dev === file.dev && input.from.ino === file.ino && input.from.offset <= file.size
    ? input.from : undefined;
  const end: TranscriptPosition = {
    dev: file.dev,
    ino: file.ino,
    offset: file.size,
    ...(known?.last ? { last: known.last } : {}),
    ...(known?.lastAt !== undefined ? { lastAt: known.lastAt } : {}),
  };
  if (known ? known.offset === file.size : input.since === null || file.mtimeMs <= input.since) return { position: end, turns: [] };

  const start = known ? known.offset : Math.max(0, file.size - READ_BYTES_MAX);
  const read = await new TranscriptTailer().tail(input.path, {
    sessionId: input.sessionId,
    harness: input.harness,
    pinned: { dev: file.dev, ino: file.ino, startOffset: start },
    maxReadBytes: READ_BYTES_MAX,
    projectUserText: (text, original) => {
      // A harness can move a peer's byline into a continuation summary.
      // Check attribution on the whole turn, only return the classified words.
      if (original !== text && humanTypedWords(original, input.delivered) === null) return null;
      return humanTypedWords(text, input.delivered);
    },
  });
  // A line longer than the read limit is skipped, so the reader always moves on.
  const complete = read.completeOffset ?? read.nextOffset;
  const position: TranscriptPosition = {
    ...end,
    offset: complete > start || read.bytesRead < READ_BYTES_MAX ? Math.max(complete, start) : read.nextOffset,
  };
  const codexPair = usesCodexTranscriptFormat(input.harness);
  if (!codexPair) {
    delete position.last;
    delete position.lastAt;
  }
  const turns: HumanTurn[] = [];
  for (const event of read.events) {
    if (event.kind !== "turn.user") {
      delete position.last;
      delete position.lastAt;
      continue;
    }
    const at = event.at ?? 0;
    if (!known && input.since !== null && at <= input.since) continue;
    const words = typeof event.payload?.text === "string" ? event.payload.text : "";
    if (!words) continue;
    const mark = digest(words);
    if (
      codexPair
      && turns.length === 0
      && known
      && position.last === mark
      && position.lastAt !== undefined
      && Math.abs(at - position.lastAt) <= CODEX_SPLIT_PAIR_WINDOW_MS
    ) {
      delete position.last;
      delete position.lastAt;
      continue;
    }
    turns.push({ id: `turn:${input.sessionId.slice(0, 8)}-${digest(`${at}\n${words}`).slice(0, 8)}`, at, text: words });
    if (codexPair) {
      position.last = mark;
      position.lastAt = at;
    }
  }
  return { position, turns };
}
