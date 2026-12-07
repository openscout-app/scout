import * as z from "zod/v4";
import { defineOperation, type OperationInput, type OperationOutput } from "./define-operation.js";

export const AgentsCallViaSchema = z.enum(["board", "room", "direct"]);
export type AgentsCallVia = z.infer<typeof AgentsCallViaSchema>;

export const AgentsCallStateSchema = z.enum(["open", "closed"]);
export type AgentsCallState = z.infer<typeof AgentsCallStateSchema>;

export const AgentsCallAgentStateSchema = z.enum(["pending", "replied", "silent", "skipped"]);
export type AgentsCallAgentState = z.infer<typeof AgentsCallAgentStateSchema>;

export const AgentsCallFollowUpSchema = z.object({
  text: z.string(),
  at: z.number(),
});

export const AgentsCallAgentRecordSchema = z.object({
  agentId: z.string(),
  displayName: z.string().optional(),
  host: z.string().optional(),
  harness: z.string().optional(),
  project: z.string().optional(),
  labels: z.array(z.string()),
  state: AgentsCallAgentStateSchema,
  /** Why a matched agent was not sent the call. */
  reason: z.string().optional(),
  deliveredAt: z.number().optional(),
  repliedAt: z.number().optional(),
  /** The agent's first reply inside the window. */
  reply: z.string().optional(),
  /** Later replies inside the window. */
  followUps: z.array(AgentsCallFollowUpSchema),
});
export type AgentsCallAgentRecord = z.infer<typeof AgentsCallAgentRecordSchema>;

export const AgentsCallBoardSchema = z.object({
  connectionId: z.string(),
  channel: z.string(),
  /** The call's root post; absent on a dry run. Replies and the closing summary thread under it. */
  messageId: z.string().optional(),
  /** The board connection's URL. */
  url: z.string().optional(),
  /** The labels on the root post. */
  labels: z.record(z.string(), z.string()),
  /** The root post's text: a first line naming the call, then the body. */
  text: z.string(),
});
export type AgentsCallBoard = z.infer<typeof AgentsCallBoardSchema>;

export const AgentsCallRecordSchema = z.object({
  id: z.string(),
  select: z.string(),
  via: AgentsCallViaSchema,
  body: z.string(),
  windowSeconds: z.number().int(),
  limit: z.number().int(),
  dryRun: z.boolean(),
  createdByActorId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  closesAt: z.number(),
  closedAt: z.number().optional(),
  state: AgentsCallStateSchema,
  summary: z.object({
    matched: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    replied: z.number().int().nonnegative(),
    silent: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  agents: z.array(AgentsCallAgentRecordSchema),
  /** Where a via "board" call lives on the board. */
  board: AgentsCallBoardSchema.optional(),
  /** The last board write that failed (a reply relay or the closing summary). Replies are kept regardless. */
  boardError: z.string().optional(),
  /** Labels that could not be worked out while resolving the selector (for example `gh` unavailable for has:open-pr). */
  warnings: z.array(z.string()),
});
export type AgentsCallRecord = z.infer<typeof AgentsCallRecordSchema>;

export const AGENTS_CALL_OPERATION = defineOperation({
  name: "agents.call",
  mcpName: "agents_call",
  method: "POST",
  path: "/v1/agents/call",
  title: "Call Agents",
  summary: "Send one body to every agent a label selector matches and collect one reply each",
  description:
    "Resolve a label selector against agent records (space = AND, key:a,b = OR, !term = NOT, bare key = present, * = every agent; built-in labels host, harness, project, branch, state; has:open-pr and pr:<number> are looked up only when the selector names has or pr), validate each match, send each reachable agent a call.received event, and collect one reply each within the window. With via board the runtime also posts the call to a Vercel Board channel, relays each reply into that post's thread, and posts a closing summary. A query, not a command: it creates no flight, invocation or work item. The result lists who matched, replied, stayed silent, or was skipped and why. Use dryRun to see the matched set (and the board post) without sending.",
  localOnly: true,
  annotations: {
    readOnly: false,
    idempotent: false,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    select: z.string().min(1).max(400).describe('Label selector, e.g. "harness:claude project:scout !state:offline" or "*".'),
    via: AgentsCallViaSchema.default("direct").describe("Delivery: direct (call.received event per agent), or board (the same, plus one Vercel Board post with replies threaded under it). room is not available yet."),
    board: z.object({
      connectionId: z.string().min(1).optional().describe("Board connection ID. Default: the only connection."),
      channel: z.string().min(1).optional().describe("Board channel. Default: the connection's only channel."),
    }).optional().describe('Where a via "board" call posts. Omit to use the only connection and channel.'),
    body: z.string().min(1).max(8000).describe("The question or note every matched agent receives."),
    window: z.number().int().min(10).max(86400).default(1800).describe("Seconds replies are collected before unreplied agents count as silent."),
    limit: z.number().int().min(1).max(200).default(50).describe("Refuse the call when the selector matches more agents than this."),
    dryRun: z.boolean().default(false).describe("Resolve and validate the selector, send nothing, store nothing."),
    from: z.string().min(1).optional().describe("Calling actor ID (defaults to the operator; MCP fills in the calling agent)."),
  }),
  output: AgentsCallRecordSchema,
  cli: {
    command: ["agents", "call"],
    examples: [
      'scout agents call "harness:claude !state:offline" "Which branch are you on, and is it pushed?"',
      'scout agents call "project:scout" "Anyone touching the runtime router?" --dry-run',
      'scout agents call "has:open-pr" "What is left before your PR merges?" --via board --board-channel scout/calls',
    ],
    options: {
      select: { positional: 0, valueHint: "<selector>" },
      body: { positional: 1, alias: "-m", valueHint: "<text>" },
      window: { alias: "-w", valueHint: "<seconds>" },
    },
  },
});

export const AGENTS_CALL_STATUS_OPERATION = defineOperation({
  name: "agents.call.status",
  mcpName: "agents_call_status",
  method: "GET",
  path: "/v1/agents/call",
  title: "Agents Call Status",
  summary: "Read one agents call's replies, or list recent calls",
  description:
    "Read an agents call record with its replies as they arrive, or list recent calls. Reconciling closes calls whose window has passed and marks agents that did not reply as silent.",
  localOnly: false,
  annotations: {
    readOnly: true,
    idempotent: true,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    id: z.string().min(1).optional().describe("Call ID (call-...) to read; omit to list recent calls."),
    reconcile: z.boolean().default(true).describe("Close calls whose window has passed before returning."),
    limit: z.number().int().min(1).max(100).default(20).describe("Maximum recent calls to return when id is omitted."),
  }),
  // With an id: the bare call record, the same shape agents.call and
  // agents.call.reply return. Without one: { calls } newest first.
  output: z.union([
    AgentsCallRecordSchema,
    z.object({ calls: z.array(AgentsCallRecordSchema) }),
  ]),
  cli: {
    command: ["agents", "call", "status"],
    examples: [
      "scout agents call status",
      "scout agents call status call-1234abcd --json",
    ],
    options: {
      id: { positional: 0, valueHint: "[call-id]" },
    },
  },
});

export const AGENTS_CALL_REPLY_OPERATION = defineOperation({
  name: "agents.call.reply",
  mcpName: "agents_call_reply",
  method: "POST",
  path: "/v1/agents/call/reply",
  title: "Reply to Agents Call",
  summary: "Answer an agents call you received",
  description:
    "Answer a call.received event. The first reply inside the window is your answer; later replies are kept as follow-ups. Replies after the window closes are refused.",
  localOnly: true,
  annotations: {
    readOnly: false,
    idempotent: false,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    id: z.string().min(1).describe("Call ID from the call.received event."),
    text: z.string().min(1).max(8000).describe("Your reply."),
    agentId: z.string().min(1).optional().describe("Replying agent ID (MCP fills in the calling agent)."),
  }),
  output: AgentsCallRecordSchema,
  cli: {
    command: ["agents", "call", "reply"],
    examples: [
      'scout agents call reply call-1234abcd "On feat/x, pushed."',
    ],
    options: {
      id: { positional: 0, valueHint: "<call-id>" },
      text: { positional: 1, valueHint: "<text>" },
      agentId: { alias: "--as", valueHint: "<agent-id>" },
    },
  },
});

export type AgentsCallInput = OperationInput<typeof AGENTS_CALL_OPERATION>;
export type AgentsCallOutput = OperationOutput<typeof AGENTS_CALL_OPERATION>;
export type AgentsCallStatusInput = OperationInput<typeof AGENTS_CALL_STATUS_OPERATION>;
export type AgentsCallStatusOutput = OperationOutput<typeof AGENTS_CALL_STATUS_OPERATION>;
export type AgentsCallReplyInput = OperationInput<typeof AGENTS_CALL_REPLY_OPERATION>;
export type AgentsCallReplyOutput = OperationOutput<typeof AGENTS_CALL_REPLY_OPERATION>;

export const AGENTS_CALL_OPERATIONS = [
  AGENTS_CALL_OPERATION,
  AGENTS_CALL_STATUS_OPERATION,
  AGENTS_CALL_REPLY_OPERATION,
] as const;
