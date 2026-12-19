import { z } from "zod";

/**
 * Normalized sessions: one typed, bounded, redacted JSON view of an observed
 * harness session and its turns, identical across harnesses. Every item carries
 * a `rawRef` that points back at the exact original transcript slice, so a
 * reader works on the small normalized shape and follows the pointer only when
 * it needs the original.
 *
 * The Zod schemas here are the single source of truth: the TypeScript types
 * are `z.infer` of them, and `normalizedSessionJsonSchemas()` derives JSON
 * Schema from them. See docs/specs/normalized-sessions.md.
 */

export const NORMALIZED_SESSION_SCHEMA = "scout.normalized-session/v1" as const;
export const SESSION_RAW_SLICE_SCHEMA = "scout.session-raw-slice/v1" as const;

/** Upper bounds every producer enforces before a normalized session leaves the host. */
export const NORMALIZED_SESSION_LIMITS = {
  /** Default number of newest turns returned. */
  defaultTurns: 5,
  /** Hard cap on turns per read. */
  maxTurns: 20,
  /** Agent replies kept per turn (newest kept). */
  repliesPerTurn: 6,
  /** Tool calls kept per turn (newest kept). */
  toolCallsPerTurn: 20,
  /** Max characters of an operator prompt. */
  promptChars: 600,
  /** Max characters of one agent reply. */
  replyChars: 800,
  /** Max characters of a tool call target. */
  targetChars: 160,
  /** Max blockers per session. */
  blockers: 5,
  /** Max characters of one blocker. */
  blockerChars: 240,
  /** Max options carried on one choice blocker. */
  choiceOptions: 6,
  /** Max characters of one choice option. */
  choiceOptionChars: 120,
  /** Max bytes one raw slice read returns. */
  rawSliceBytes: 64 * 1024,
  /** Max characters of one raw line in a slice. */
  rawLineChars: 16 * 1024,
} as const;

const boundedId = z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/u, "must not contain control characters");
const epochMs = z.number().int().nonnegative();

export const NormalizedSessionIdentitySchema = z.object({
  nodeId: boundedId,
  harness: z.string().min(1).max(64),
  nativeSessionId: boundedId,
}).strict();

/**
 * A byte range of the session's own line-oriented transcript. It names no
 * file: a reader resolves it through the session identity, so it can only
 * ever reach the transcript Scout already discovered for that session.
 */
export const SessionRawRefJsonlSpanSchema = z.object({
  kind: z.literal("jsonl_span"),
  harness: z.string().min(1).max(64),
  nativeSessionId: boundedId,
  /** Byte offset of the first line. */
  byteStart: z.number().int().nonnegative(),
  /** Byte offset one past the last byte of the span. */
  byteEnd: z.number().int().positive(),
}).strict().refine((ref) => ref.byteEnd > ref.byteStart, {
  message: "byteEnd must be greater than byteStart",
  path: ["byteEnd"],
});

/**
 * One record of a store-backed session (for example a Devin ATIF step event),
 * named by the harness's own record id within the session.
 */
export const SessionRawRefRecordSchema = z.object({
  kind: z.literal("record_id"),
  harness: z.string().min(1).max(64),
  nativeSessionId: boundedId,
  recordId: boundedId,
}).strict();

export const SessionRawRefSchema = z.discriminatedUnion("kind", [
  SessionRawRefJsonlSpanSchema,
  SessionRawRefRecordSchema,
]);

export const NormalizedSessionStateSchema = z.enum([
  /** A turn is running or a tool call is open. */
  "working",
  /** The session waits on the operator: a pending approval, a question, or a choice. */
  "waiting_on_operator",
  /** The session ended its turn naming a blocker it cannot clear itself. */
  "blocked",
  /** The last turn failed. */
  "errored",
  /** The last turn ended with nothing pending. */
  "idle",
  /** No readable transcript records. */
  "unknown",
]);

export const NormalizedBlockerKindSchema = z.enum([
  /** A tool call waits for operator approval. */
  "approval",
  /** A question tool, or an end-of-turn reply ending with a direct question. */
  "question",
  /** An end-of-turn reply that asks the operator to pick between options. */
  "choice",
  /** An end-of-turn reply with an explicit `Blocker:` line. */
  "stated_blocker",
  /** The newest step failed. */
  "failure",
  /** The turn ended with an error. */
  "error",
]);

export const NormalizedBlockerSchema = z.object({
  kind: NormalizedBlockerKindSchema,
  /** Redacted and bounded. */
  text: z.string().min(1).max(NORMALIZED_SESSION_LIMITS.blockerChars),
  /** Choice options in the order the session listed them. */
  options: z.array(z.string().min(1).max(NORMALIZED_SESSION_LIMITS.choiceOptionChars))
    .max(NORMALIZED_SESSION_LIMITS.choiceOptions)
    .optional(),
  /** Where the blocker was read from, when it maps to one record. */
  rawRef: SessionRawRefSchema.nullable(),
}).strict();

export const NormalizedOperatorMessageSchema = z.object({
  id: z.string().min(1).max(512),
  at: epochMs.nullable(),
  /** The operator's words, without harness markup; redacted and bounded. */
  text: z.string().max(NORMALIZED_SESSION_LIMITS.promptChars),
  rawRef: SessionRawRefSchema.nullable(),
}).strict();

export const NormalizedAgentReplySchema = z.object({
  id: z.string().min(1).max(512),
  at: epochMs.nullable(),
  /** Redacted and bounded. */
  text: z.string().max(NORMALIZED_SESSION_LIMITS.replyChars),
  /** True for the reply that ended the turn. */
  final: z.boolean(),
  rawRef: SessionRawRefSchema.nullable(),
}).strict();

export const NormalizedToolCallKindSchema = z.enum(["command", "file_change", "read", "subagent", "question", "tool_call"]);
export const NormalizedToolCallStatusSchema = z.enum(["running", "completed", "failed", "unknown"]);

/** One tool call. Carries the call, never its output: no stdout, stderr or file bodies. */
export const NormalizedToolCallSchema = z.object({
  id: z.string().min(1).max(512),
  at: epochMs.nullable(),
  tool: z.string().min(1).max(64),
  kind: NormalizedToolCallKindSchema,
  /** Redacted, bounded command line, path or subject; null when none applies. */
  target: z.string().max(NORMALIZED_SESSION_LIMITS.targetChars).nullable(),
  status: NormalizedToolCallStatusSchema,
  rawRef: SessionRawRefSchema.nullable(),
  /** Where the call's result was recorded, when one was. */
  resultRawRef: SessionRawRefSchema.nullable(),
}).strict();

export const NormalizedTurnSchema = z.object({
  /** Position of the turn in the read window, oldest first. */
  index: z.number().int().nonnegative(),
  startedAt: epochMs.nullable(),
  endedAt: epochMs.nullable(),
  /** `open` while the turn still runs or the window ends inside it. */
  status: z.enum(["open", "ended"]),
  /** The operator message that opened the turn; null when the window starts mid-turn. */
  prompt: NormalizedOperatorMessageSchema.nullable(),
  replies: z.array(NormalizedAgentReplySchema).max(NORMALIZED_SESSION_LIMITS.repliesPerTurn),
  toolCalls: z.array(NormalizedToolCallSchema).max(NORMALIZED_SESSION_LIMITS.toolCallsPerTurn),
  /** Replies and tool calls left out of this turn by the per-turn bounds. */
  omitted: z.object({
    replies: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
  }).strict(),
  /** Span of the whole turn, for line-oriented transcripts. */
  rawRef: SessionRawRefSchema.nullable(),
}).strict();

export const NormalizedSessionCoverageSchema = z.object({
  /** How the harness stores the session. */
  format: z.enum(["jsonl", "records"]),
  /** Transcript bytes read for this view, not the file size. */
  transcriptBytes: z.number().int().nonnegative(),
  /** True when older records fell outside the bounded read window. */
  windowTruncated: z.boolean(),
  /** Turns in the window but older than the ones returned. */
  turnsOmitted: z.number().int().nonnegative(),
  /** Always true: every free-text field passed secret redaction. */
  redacted: z.literal(true),
  scannedAt: epochMs,
}).strict();

export const NormalizedSessionSchema = z.object({
  schema: z.literal(NORMALIZED_SESSION_SCHEMA),
  identity: NormalizedSessionIdentitySchema,
  title: z.string().nullable(),
  cwd: z.string().nullable(),
  state: NormalizedSessionStateSchema,
  lastActivityAt: epochMs.nullable(),
  /** Tool name of an unfinished or pending tool call. */
  activeTool: z.string().nullable(),
  /** First operator ask seen in the transcript; redacted and bounded. */
  goal: z.string().nullable(),
  blockers: z.array(NormalizedBlockerSchema).max(NORMALIZED_SESSION_LIMITS.blockers),
  /** Newest last. */
  turns: z.array(NormalizedTurnSchema).max(NORMALIZED_SESSION_LIMITS.maxTurns),
  coverage: NormalizedSessionCoverageSchema,
  /** The span this view was read from, for line-oriented transcripts. */
  rawRef: SessionRawRefSchema.nullable(),
}).strict();

/** The bounded, redacted original records behind one `rawRef`. */
export const SessionRawSliceSchema = z.object({
  schema: z.literal(SESSION_RAW_SLICE_SCHEMA),
  identity: NormalizedSessionIdentitySchema,
  rawRef: SessionRawRefSchema,
  /** One entry per original record (a JSONL line or a store record), redacted. */
  records: z.array(z.string()),
  /** Bytes covered by `records` before redaction. */
  bytes: z.number().int().nonnegative(),
  /** True when the span exceeded the slice bound or a record was omitted or clipped. */
  truncated: z.boolean(),
  redacted: z.literal(true),
}).strict();

export type NormalizedSessionIdentity = z.infer<typeof NormalizedSessionIdentitySchema>;
export type SessionRawRef = z.infer<typeof SessionRawRefSchema>;
export type SessionRawRefJsonlSpan = z.infer<typeof SessionRawRefJsonlSpanSchema>;
export type SessionRawRefRecord = z.infer<typeof SessionRawRefRecordSchema>;
export type NormalizedSessionState = z.infer<typeof NormalizedSessionStateSchema>;
export type NormalizedBlockerKind = z.infer<typeof NormalizedBlockerKindSchema>;
export type NormalizedBlocker = z.infer<typeof NormalizedBlockerSchema>;
export type NormalizedOperatorMessage = z.infer<typeof NormalizedOperatorMessageSchema>;
export type NormalizedAgentReply = z.infer<typeof NormalizedAgentReplySchema>;
export type NormalizedToolCallKind = z.infer<typeof NormalizedToolCallKindSchema>;
export type NormalizedToolCallStatus = z.infer<typeof NormalizedToolCallStatusSchema>;
export type NormalizedToolCall = z.infer<typeof NormalizedToolCallSchema>;
export type NormalizedTurn = z.infer<typeof NormalizedTurnSchema>;
export type NormalizedSessionCoverage = z.infer<typeof NormalizedSessionCoverageSchema>;
export type NormalizedSession = z.infer<typeof NormalizedSessionSchema>;
export type SessionRawSlice = z.infer<typeof SessionRawSliceSchema>;

/** JSON Schema (draft 2020-12) for the normalized session, its raw ref, and a raw slice. */
export function normalizedSessionJsonSchemas(): {
  normalizedSession: Record<string, unknown>;
  rawRef: Record<string, unknown>;
  rawSlice: Record<string, unknown>;
} {
  return {
    normalizedSession: z.toJSONSchema(NormalizedSessionSchema) as Record<string, unknown>,
    rawRef: z.toJSONSchema(SessionRawRefSchema) as Record<string, unknown>,
    rawSlice: z.toJSONSchema(SessionRawSliceSchema) as Record<string, unknown>,
  };
}
