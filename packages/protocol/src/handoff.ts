/**
 * Handoff records (`scout.handoff/v1`).
 *
 * The bounded pointer a fresh session starts from. One record is written at a
 * session boundary by the agent that did the work. It wraps one
 * `scout.checkpoint/v1` (revision, dirty flag, observed checks, produced assets)
 * and adds what a successor needs: one next step, the open questions, and the
 * approaches that already failed.
 *
 * Rules:
 * - At most 16 KiB of UTF-8 in canonical serialized form. Larger input is refused,
 *   never truncated.
 * - Links, never bodies: session ids, flight ids and post ids. No transcript, no
 *   tool output, no model name outside the embedded checkpoint source.
 * - The wake pointer is built by code from the record. It imports nothing from a
 *   harness transcript.
 */

import {
  serializeCheckpoint,
  validateCheckpoint,
  type ScoutCheckpoint,
} from "./checkpoint.js";
import type { ScoutId } from "./common.js";

export const HANDOFF_SCHEMA = "scout.handoff/v1" as const;

export const HANDOFF_LIMITS = {
  nextStepCharacters: 600,
  openQuestions: 5,
  questionCharacters: 240,
  doNotRepeat: 5,
  doNotRepeatCharacters: 240,
  idCharacters: 256,
  maxFlightIds: 16,
  maxPostIds: 16,
  /** Pointer-only fields supplied by the caller of {@link formatHandoffPointer}. */
  pointerTitleCharacters: 160,
  pointerCauseCharacters: 240,
  serializedBytes: 16 * 1024,
} as const;

export const HANDOFF_BOUNDARIES = [
  "turn_end",
  "quota_watch",
  "pre_compaction",
  "operator_park",
  "budget_stop",
] as const;
export type HandoffBoundary = (typeof HANDOFF_BOUNDARIES)[number];

export interface HandoffRefs {
  /** Native session id of the session that wrote the record, for session search. */
  nativeSessionId?: string;
  harness?: string;
  flightIds: ScoutId[];
  postIds: ScoutId[];
}

export interface ScoutHandoff {
  schema: typeof HANDOFF_SCHEMA;
  workId: ScoutId;
  /** Monotonic per work item, starting at 1. Wake #17 reads seq 16. */
  seq: number;
  boundary: HandoffBoundary;
  /** Git HEAD, base, dirty flag, observed checks and produced assets. */
  checkpoint: ScoutCheckpoint;
  /** One instruction for the successor. Empty when the record was synthesised. */
  nextStep: string;
  openQuestions: string[];
  /** Approaches that failed, so the successor does not retry them. */
  doNotRepeat: string[];
  refs: HandoffRefs;
  writtenById: ScoutId;
  createdAt: number;
}

export type HandoffValidationResult =
  | { ok: true; handoff: ScoutHandoff; byteSize: number }
  | { ok: false; errors: string[] };

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
/** Multi-line text may carry newlines and tabs, and no other control character. */
const CONTROL_CHAR_EXCEPT_LAYOUT_PATTERN = /[\x00-\x08\x0b-\x1f\x7f]/;

const BOUNDARY_SET = new Set<string>(HANDOFF_BOUNDARIES);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "schema",
  "workId",
  "seq",
  "boundary",
  "checkpoint",
  "nextStep",
  "openQuestions",
  "doNotRepeat",
  "refs",
  "writtenById",
  "createdAt",
]);

const ALLOWED_REF_KEYS = new Set(["nativeSessionId", "harness", "flightIds", "postIds"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBoundedId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= HANDOFF_LIMITS.idCharacters &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

/** UTF-8 byte length of a string, as the cap counts it. */
export function handoffByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Serializes a handoff with deterministic key order, no insignificant whitespace
 * and a trailing newline. The 16 KiB cap is measured on this form.
 */
export function serializeHandoff(handoff: ScoutHandoff): string {
  const refs: HandoffRefs = {
    ...(handoff.refs.nativeSessionId !== undefined ? { nativeSessionId: handoff.refs.nativeSessionId } : {}),
    ...(handoff.refs.harness !== undefined ? { harness: handoff.refs.harness } : {}),
    flightIds: [...handoff.refs.flightIds],
    postIds: [...handoff.refs.postIds],
  };
  const canonical: ScoutHandoff = {
    schema: HANDOFF_SCHEMA,
    workId: handoff.workId,
    seq: handoff.seq,
    boundary: handoff.boundary,
    checkpoint: JSON.parse(serializeCheckpoint(handoff.checkpoint)) as ScoutCheckpoint,
    nextStep: handoff.nextStep,
    openQuestions: [...handoff.openQuestions],
    doNotRepeat: [...handoff.doNotRepeat],
    refs,
    writtenById: handoff.writtenById,
    createdAt: handoff.createdAt,
  };
  return `${JSON.stringify(canonical)}\n`;
}

function validateStringList(
  value: unknown,
  field: string,
  maxItems: number,
  maxCharacters: number,
  errors: string[],
): string[] {
  const out: string[] = [];
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return out;
  }
  if (value.length > maxItems) {
    errors.push(`${field} exceeds max (${maxItems})`);
  }
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (
      typeof entry !== "string" ||
      !entry.trim() ||
      entry.length > maxCharacters ||
      CONTROL_CHAR_PATTERN.test(entry)
    ) {
      errors.push(`${field}[${i}] must be a non-empty single-line string of at most ${maxCharacters} characters`);
    } else {
      out.push(entry);
    }
  }
  return out;
}

function validateIdList(value: unknown, field: string, maxItems: number, errors: string[]): ScoutId[] {
  const out: ScoutId[] = [];
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return out;
  }
  if (value.length > maxItems) {
    errors.push(`${field} exceeds max (${maxItems})`);
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isBoundedId(entry)) {
      errors.push(`${field}[${i}] must be a non-empty bounded id`);
    } else if (seen.has(entry)) {
      errors.push(`${field}[${i}] is duplicated: ${entry}`);
    } else {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

/**
 * Validates shape, limits and the 16 KiB cap. Returns a normalized copy with
 * canonical key order; the input is not mutated.
 */
export function validateHandoff(input: unknown): HandoffValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["handoff must be a JSON object"] };
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unexpected top-level field: ${key}`);
    }
  }

  if (input.schema !== HANDOFF_SCHEMA) {
    errors.push(`schema must be ${HANDOFF_SCHEMA}`);
  }

  if (!isBoundedId(input.workId)) {
    errors.push("workId must be a non-empty bounded id");
  }

  if (typeof input.seq !== "number" || !Number.isSafeInteger(input.seq) || input.seq < 1) {
    errors.push("seq must be a positive integer");
  }

  if (typeof input.boundary !== "string" || !BOUNDARY_SET.has(input.boundary)) {
    errors.push(`boundary must be one of: ${HANDOFF_BOUNDARIES.join(", ")}`);
  }

  let checkpoint: ScoutCheckpoint | null = null;
  const checkpointResult = validateCheckpoint(input.checkpoint);
  if (checkpointResult.ok) {
    checkpoint = checkpointResult.checkpoint;
  } else {
    for (const error of checkpointResult.errors) {
      errors.push(`checkpoint: ${error}`);
    }
  }

  if (typeof input.nextStep !== "string") {
    errors.push("nextStep must be a string");
  } else if (input.nextStep.length > HANDOFF_LIMITS.nextStepCharacters) {
    errors.push(`nextStep exceeds max (${HANDOFF_LIMITS.nextStepCharacters} characters)`);
  } else if (CONTROL_CHAR_EXCEPT_LAYOUT_PATTERN.test(input.nextStep)) {
    errors.push("nextStep must not contain control characters");
  }

  const openQuestions = validateStringList(
    input.openQuestions,
    "openQuestions",
    HANDOFF_LIMITS.openQuestions,
    HANDOFF_LIMITS.questionCharacters,
    errors,
  );
  const doNotRepeat = validateStringList(
    input.doNotRepeat,
    "doNotRepeat",
    HANDOFF_LIMITS.doNotRepeat,
    HANDOFF_LIMITS.doNotRepeatCharacters,
    errors,
  );

  let refs: HandoffRefs = { flightIds: [], postIds: [] };
  if (!isPlainObject(input.refs)) {
    errors.push("refs must be an object");
  } else {
    const r = input.refs;
    for (const key of Object.keys(r)) {
      if (!ALLOWED_REF_KEYS.has(key)) {
        errors.push(`unexpected refs field: ${key}`);
      }
    }
    if (r.nativeSessionId !== undefined && !isBoundedId(r.nativeSessionId)) {
      errors.push("refs.nativeSessionId must be a non-empty bounded string when present");
    }
    if (r.harness !== undefined && !isBoundedId(r.harness)) {
      errors.push("refs.harness must be a non-empty bounded string when present");
    }
    refs = {
      ...(isBoundedId(r.nativeSessionId) ? { nativeSessionId: r.nativeSessionId } : {}),
      ...(isBoundedId(r.harness) ? { harness: r.harness } : {}),
      flightIds: validateIdList(r.flightIds, "refs.flightIds", HANDOFF_LIMITS.maxFlightIds, errors),
      postIds: validateIdList(r.postIds, "refs.postIds", HANDOFF_LIMITS.maxPostIds, errors),
    };
  }

  if (!isBoundedId(input.writtenById)) {
    errors.push("writtenById must be a non-empty bounded id");
  }

  if (typeof input.createdAt !== "number" || !Number.isSafeInteger(input.createdAt) || input.createdAt <= 0) {
    errors.push("createdAt must be a positive integer epoch timestamp in ms");
  }

  if (errors.length > 0 || checkpoint === null) {
    return { ok: false, errors };
  }

  const handoff: ScoutHandoff = {
    schema: HANDOFF_SCHEMA,
    workId: input.workId as string,
    seq: input.seq as number,
    boundary: input.boundary as HandoffBoundary,
    checkpoint,
    nextStep: input.nextStep as string,
    openQuestions,
    doNotRepeat,
    refs,
    writtenById: input.writtenById as string,
    createdAt: input.createdAt as number,
  };

  const byteSize = handoffByteLength(serializeHandoff(handoff));
  if (byteSize > HANDOFF_LIMITS.serializedBytes) {
    return {
      ok: false,
      errors: [
        `handoff is ${byteSize} bytes serialized; the cap is ${HANDOFF_LIMITS.serializedBytes} bytes. Shorten the checkpoint note, checks or assets; a handoff is a pointer, not a report`,
      ],
    };
  }

  return { ok: true, handoff, byteSize };
}

/**
 * Parses handoff JSON text. Text over the cap is refused before it is parsed,
 * so an oversized payload costs one length count and nothing else.
 */
export function parseHandoff(text: string): HandoffValidationResult {
  if (typeof text !== "string") {
    return { ok: false, errors: ["handoff text must be a string"] };
  }
  const rawBytes = handoffByteLength(text);
  if (rawBytes > HANDOFF_LIMITS.serializedBytes) {
    return {
      ok: false,
      errors: [`handoff text is ${rawBytes} bytes; the cap is ${HANDOFF_LIMITS.serializedBytes} bytes`],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["handoff text is not valid JSON"] };
  }
  return validateHandoff(parsed);
}

export interface HandoffPointerContext {
  /** Wake number. Defaults to `seq + 1`: wake #17 reads seq 16. */
  wake?: number;
  /** Work item title, from the work item record. */
  workTitle?: string;
  /** Why the gate opened, written by code (for example a probe transition). */
  cause?: string;
}

function singleLine(value: string, maxCharacters: number): string {
  const flattened = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/ {2,}/g, " ").trim();
  if (flattened.length <= maxCharacters) return flattened;
  return `${flattened.slice(0, Math.max(0, maxCharacters - 3))}...`;
}

function summarizeChecks(checkpoint: ScoutCheckpoint): string {
  const checks = checkpoint.checks;
  if (checks.length === 0) return "none observed";
  const head = checkpoint.subject.head;
  let bound = 0;
  let failed = 0;
  let unbound = 0;
  for (const check of checks) {
    if (check.exitCode !== 0) failed += 1;
    else if (check.revision === head) bound += 1;
    else unbound += 1;
  }
  return `${checks.length} observed: ${bound} passed at HEAD, ${failed} failed, ${unbound} not bound to HEAD`;
}

/**
 * Builds the wake pointer from a handoff record. Pure and deterministic: the
 * same record and context give the same text. It reads only the record and the
 * given context, never a transcript, and names no worktree path; the dispatcher
 * supplies the working directory.
 */
export function formatHandoffPointer(handoff: ScoutHandoff, context: HandoffPointerContext = {}): string {
  const wake = context.wake ?? handoff.seq + 1;
  const subject = handoff.checkpoint.subject;
  const lines: string[] = [];

  const title = context.workTitle ? singleLine(context.workTitle, HANDOFF_LIMITS.pointerTitleCharacters) : "";
  lines.push(`Wake #${wake} for work item ${handoff.workId}${title ? `: ${title}` : ""}`);
  if (context.cause) {
    const cause = singleLine(context.cause, HANDOFF_LIMITS.pointerCauseCharacters);
    if (cause) lines.push(`Cause: ${cause}`);
  }
  lines.push(`Handoff: seq ${handoff.seq}, boundary ${handoff.boundary}, written by ${handoff.writtenById}`);
  lines.push(
    `Revision: ${subject.head}${subject.branch ? ` on ${subject.branch}` : " (detached)"}${subject.dirty ? "; the tree was dirty at the boundary" : ""}`,
  );
  lines.push(`Checks: ${summarizeChecks(handoff.checkpoint)}`);
  if (handoff.checkpoint.assets.length > 0) {
    lines.push(`Assets: ${handoff.checkpoint.assets.length} recorded in the checkpoint`);
  }
  const nextStep = handoff.nextStep.trim();
  lines.push(`Next step: ${nextStep || "none recorded; read the worktree and the work item before acting"}`);
  if (handoff.openQuestions.length > 0) {
    lines.push(`Open questions (${handoff.openQuestions.length}):`);
    for (const question of handoff.openQuestions) lines.push(`- ${question}`);
  }
  if (handoff.doNotRepeat.length > 0) {
    lines.push(`Do not repeat (${handoff.doNotRepeat.length}):`);
    for (const entry of handoff.doNotRepeat) lines.push(`- ${entry}`);
  }
  if (handoff.refs.nativeSessionId) {
    lines.push(
      `Previous session: ${handoff.refs.harness ? `${handoff.refs.harness} ` : ""}${handoff.refs.nativeSessionId} (find it with session search; it is not included here)`,
    );
  }
  lines.push("Read the rest yourself: git log and git status in the worktree, and the handoff record for full detail.");
  return lines.join("\n");
}
