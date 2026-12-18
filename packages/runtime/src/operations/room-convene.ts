import * as z from "zod/v4";
import { defineOperation, type OperationInput, type OperationOutput } from "./define-operation.js";

export const RoomVenueSchema = z.enum(["local", "vercel-board"]);
export type RoomVenue = z.infer<typeof RoomVenueSchema>;

export const RoomOnMissingSchema = z.enum(["error", "scoutbot", "operator"]);
export type RoomOnMissing = z.infer<typeof RoomOnMissingSchema>;

export const RoomParticipantStatusSchema = z.enum([
  "pending",
  "invited",
  "accepted",
  "joined",
  "failed",
  "timed_out",
]);
export type RoomParticipantStatus = z.infer<typeof RoomParticipantStatusSchema>;

export const RoomConveneStateSchema = z.enum([
  "convening",
  "ready",
  "degraded",
  "failed",
]);
export type RoomConveneState = z.infer<typeof RoomConveneStateSchema>;

export const RoomParticipantObjectSchema = z.object({
  label: z.string().min(1).max(120).optional().describe("Human-readable seat label in the room."),
  kind: z.enum(["agent", "session", "host", "operator"]).optional().describe("Participant target kind."),
  agentId: z.string().min(1).optional().describe("Durable Scout agent ID or handle."),
  sessionId: z.string().min(1).optional().describe("Exact Scout or native session ID to summon."),
  host: z.string().min(1).optional().describe("Remote mesh host name (e.g. build-host)."),
  project: z.string().min(1).optional().describe("Project path on the target host."),
  harness: z.string().min(1).optional().describe("Execution harness on the target host (e.g. claude, codex)."),
  model: z.string().min(1).optional().describe("Optional model pin for the summoned session."),
  role: z.string().min(1).optional().describe("Optional role in the room or Vercel Board (e.g. builder, reviewer)."),
});

/**
 * Accepts either a structured participant object or a compact CLI shorthand:
 * - `"operator"`
 * - `"agent:<id>"` or `"@<handle>"`
 * - `"session:<id>"`
 * - `"host:<host>:<project>[:<harness>[:<model>]]"`
 */
export const RoomParticipantInputSchema = z.union([
  z.string().min(1),
  RoomParticipantObjectSchema,
]);
export type RoomParticipantInput = z.infer<typeof RoomParticipantInputSchema>;
export type RoomParticipantSpec = z.infer<typeof RoomParticipantObjectSchema>;

export const RoomBoardTargetSchema = z.object({
  connectionId: z.string().min(1).optional().describe("Existing Scout Vercel Board connection ID."),
  team: z.string().min(1).optional().describe("Vercel team ID or slug."),
  board: z.string().min(1).optional().describe("Board name or slug."),
  channel: z.string().min(1).optional().describe("Board channel name (defaults to scout/work)."),
});
export type RoomBoardTarget = z.infer<typeof RoomBoardTargetSchema>;

export const RoomConveneParticipantRecordSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["agent", "session", "host", "operator"]),
  spec: RoomParticipantObjectSchema,
  status: RoomParticipantStatusSchema,
  inviteId: z.string().optional(),
  invocationId: z.string().optional(),
  flightId: z.string().optional(),
  actorId: z.string().optional(),
  invitedAt: z.number().optional(),
  acceptedAt: z.number().optional(),
  joinedAt: z.number().optional(),
  error: z.string().optional(),
});
export type RoomConveneParticipantRecord = z.infer<typeof RoomConveneParticipantRecordSchema>;

export const RoomConveneRecordSchema = z.object({
  id: z.string(),
  venue: RoomVenueSchema,
  title: z.string(),
  topic: z.string().nullable(),
  channelId: z.string(),
  operatorUrl: z.string().nullable().optional().describe("Default link for the operator in the full Scout web app."),
  roomUrl: z.string().nullable().describe("Standalone chat for guests who have already joined."),
  routeOrigin: z.string().nullable(),
  routeSource: z.enum(["explicit", "public_origin", "mesh_origin", "local_web", "vercel_board"]),
  board: RoomBoardTargetSchema.optional(),
  state: RoomConveneStateSchema,
  onMissing: RoomOnMissingSchema,
  createdByActorId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  joinDeadlineAt: z.number(),
  readyAt: z.number().optional(),
  escalatedAt: z.number().optional(),
  missingReportedAt: z.number().optional()
    .describe("When the missing participants were reported in the room (onMissing: error)."),
  escalationTarget: z.enum(["scoutbot", "operator"]).optional(),
  escalationInvocationId: z.string().optional(),
  summary: z.object({
    total: z.number().int().nonnegative(),
    joined: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    timedOut: z.number().int().nonnegative(),
  }),
  errors: z.array(z.string()),
  participants: z.array(RoomConveneParticipantRecordSchema),
});
export type RoomConveneRecord = z.infer<typeof RoomConveneRecordSchema>;

/** Older saved rooms and older runtimes only have the standalone roomUrl. */
export function roomOperatorUrl(
  room: Pick<RoomConveneRecord, "venue" | "routeOrigin" | "channelId" | "operatorUrl">,
): string | null {
  if (room.venue !== "local") return null;
  if (room.operatorUrl !== undefined) return room.operatorUrl;
  if (typeof room.routeOrigin !== "string" || !room.routeOrigin || !room.channelId) return null;
  return `${room.routeOrigin.replace(/\/+$/, "")}/chats?channel=${encodeURIComponent(room.channelId)}`;
}

export const ROOM_LINK_GUIDANCE =
  "Give the operator convene.operatorUrl by default. Reserve convene.roomUrl for guests who have already joined. Share private joinUrl invitations only with intended guests.";

export const ROOMS_CONVENE_OPERATION = defineOperation({
  name: "rooms.convene",
  mcpName: "room_convene",
  method: "POST",
  path: "/v1/rooms/convene",
  title: "Convene Room",
  summary: "Create or attach to a room and invite a tracked set of participants",
  description:
    `Create or attach to a local Scout room or Vercel Board, invite the named participants, track attendance and escalate missing seats. ${ROOM_LINK_GUIDANCE}`,
  localOnly: true,
  annotations: {
    readOnly: false,
    idempotent: false,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    title: z.string().min(1).max(120).describe("Room title or slug (e.g. release-sync)."),
    venue: RoomVenueSchema.default("local").describe("Room venue: local (hosted on this Scout node) or vercel-board."),
    topic: z.string().max(400).optional().describe("Short topic or purpose for the room."),
    channelId: z.string().min(1).optional().describe("Existing local channel ID to attach to instead of creating a new room."),
    routeOrigin: z.string().url().optional().describe("Explicit origin for room and invite links (e.g. a hosted router or tailnet URL)."),
    board: RoomBoardTargetSchema.optional().describe("Vercel Board target coordinates when venue is vercel-board."),
    participants: z.array(RoomParticipantInputSchema).min(1).max(20).describe("Participants to summon and track (shorthand strings or structured targets)."),
    message: z.string().max(4000).optional().describe("Optional opening brief included in every summon."),
    joinTimeoutSeconds: z.number().int().min(10).max(3600).default(90).describe("Seconds before unjoined seats are marked timed_out and escalated."),
    onMissing: RoomOnMissingSchema.default("scoutbot").describe("What to do when any participant fails or times out: error, scoutbot, or operator."),
    createdByActorId: z.string().min(1).optional().describe("Initiating actor ID. Scout clients fill in your own agent id; the broker records only a sender it can attribute and refuses an unproven operator claim."),
  }),
  output: z.object({
    linkGuidance: z.string().optional(),
    convene: RoomConveneRecordSchema,
    /** One-time local join URL returned to the caller; never persisted to disk. */
    joinUrl: z.string().nullable().optional().describe("Private invitation for new guests."),
  }),
  cli: {
    command: ["room", "convene"],
    examples: [
      'scout room convene release-sync --participant operator --participant host:peer-host:/path/to/repo:claude --message "Sync main and review PRs"',
      'scout room convene board-sync --venue vercel-board --board \'{"team":"acme","board":"sync","channel":"scout/work"}\' --participant agent:builder --participant agent:reviewer',
      "scout room convene --input-file ./convene.json --json",
    ],
    options: {
      title: { positional: 0, valueHint: "<title>" },
      venue: { alias: "-v", valueHint: "local|vercel-board" },
      participants: { aliases: ["-p", "--participant"], repeatable: true, valueHint: "<target>" },
      message: { alias: "-m", valueHint: "<text>" },
      routeOrigin: { alias: "--origin", valueHint: "<url>" },
      board: { json: true, valueHint: "<json>" },
      joinTimeoutSeconds: { alias: "--timeout", valueHint: "<seconds>" },
    },
  },
});

export const ROOMS_CONVENE_STATUS_OPERATION = defineOperation({
  name: "rooms.convene.status",
  mcpName: "room_convene_status",
  method: "GET",
  path: "/v1/rooms/convene",
  title: "Room Convene Status",
  summary: "Inspect tracked participant attendance for one or all convened rooms",
  description:
    `Read attendance, invitations, timeouts and escalation outcomes for one room or recent rooms. ${ROOM_LINK_GUIDANCE}`,
  localOnly: false,
  annotations: {
    readOnly: true,
    idempotent: true,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    id: z.string().min(1).optional().describe("Specific convene ID (cnv-...) to inspect; omit to list recent convenes."),
    reconcile: z.boolean().default(true).describe("Refresh participant attendance and run timeout escalation checks before returning."),
    limit: z.number().int().min(1).max(100).default(20).describe("Maximum recent convenes to return when id is omitted."),
  }),
  output: z.object({
    linkGuidance: z.string().optional(),
    convene: RoomConveneRecordSchema.optional(),
    convenes: z.array(RoomConveneRecordSchema).optional(),
  }),
  cli: {
    command: ["room", "status"],
    examples: [
      "scout room status",
      "scout room status cnv-1234abcd --json",
    ],
    options: {
      id: { positional: 0, valueHint: "[convene-id]" },
    },
  },
});

export const RoomMessageItemSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  actorName: z.string().optional(),
  body: z.string(),
  createdAt: z.number(),
  replyToMessageId: z.string().nullable().optional(),
  class: z.string().optional(),
});
export type RoomMessageItem = z.infer<typeof RoomMessageItemSchema>;

export const ROOMS_READ_OPERATION = defineOperation({
  name: "rooms.read",
  mcpName: "room_read",
  method: "GET",
  path: "/v1/rooms/messages",
  title: "Read Room Messages",
  summary: "Read recent messages from a Scout room or connected Board channel",
  description:
    "Read recent messages in a local Scout room, convened channel, or connected Board channel without leaving MCP. Accepts a convene ID (cnv-...), opaque channel ID (chn-...), convened room title, or Board room reference (board:<connectionId>:<channel>).",
  localOnly: false,
  annotations: {
    readOnly: true,
    idempotent: true,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    room: z.string().min(1).describe("Convene ID (cnv-...), channel ID (chn-...), convened room title, or board:<connectionId>:<channel>."),
    limit: z.number().int().min(1).max(200).default(30).describe("Maximum recent messages to return."),
    since: z.number().int().nonnegative().optional().describe("Only return messages created after this Unix timestamp in ms."),
  }),
  output: z.object({
    channelId: z.string(),
    title: z.string().nullable(),
    conveneId: z.string().nullable().optional(),
    messages: z.array(RoomMessageItemSchema),
  }),
  cli: {
    command: ["room", "read"],
    examples: [
      "scout room read release-sync",
      "scout room read cnv-1234abcd --limit 20 --json",
    ],
    options: {
      room: { positional: 0, valueHint: "<room>" },
    },
  },
});

export const ROOMS_SAY_OPERATION = defineOperation({
  name: "rooms.say",
  mcpName: "room_say",
  method: "POST",
  path: "/v1/rooms/messages",
  title: "Post to Room",
  summary: "Post a message or threaded reply into a Scout room or connected Board channel",
  description:
    "Post a message or threaded reply into a local Scout room, convened channel, or connected Board channel directly through the broker. Accepts a convene ID (cnv-...), opaque channel ID (chn-...), convened room title, or Board room reference (board:<connectionId>:<channel>).",
  localOnly: true,
  annotations: {
    readOnly: false,
    idempotent: false,
    destructive: false,
    openWorld: false,
  },
  input: z.object({
    room: z.string().min(1).describe("Convene ID (cnv-...), channel ID (chn-...), convened room title, or board:<connectionId>:<channel>."),
    body: z.string().min(1).max(8000).describe("Message text to post in the room."),
    replyToMessageId: z.string().min(1).optional().describe("Optional message ID to reply to in-thread."),
    actorId: z.string().min(1).optional().describe("Optional sender actor ID. Scout clients fill in your own agent id; the broker records only a sender it can attribute and refuses an unproven operator claim."),
    idempotencyKey: z.string().min(1).max(200).optional().describe("Optional idempotency key for safe retries when posting to a Board-backed room."),
  }),
  output: z.object({
    channelId: z.string(),
    conveneId: z.string().nullable().optional(),
    messageId: z.string(),
    actorId: z.string(),
    createdAt: z.number(),
  }),
  cli: {
    command: ["room", "say"],
    examples: [
      'scout room say release-sync "All checks green on main."',
      'scout room say cnv-1234abcd "Looks good" --reply-to msg-123',
    ],
    options: {
      room: { positional: 0, valueHint: "<room>" },
      body: { positional: 1, valueHint: "<message>" },
      replyToMessageId: { alias: "--reply-to", valueHint: "<message-id>" },
      actorId: { alias: "--as", valueHint: "<actor-id>" },
    },
  },
});

export type RoomsConveneInput = OperationInput<typeof ROOMS_CONVENE_OPERATION>;
export type RoomsConveneOutput = OperationOutput<typeof ROOMS_CONVENE_OPERATION>;
export type RoomsConveneStatusInput = OperationInput<typeof ROOMS_CONVENE_STATUS_OPERATION>;
export type RoomsConveneStatusOutput = OperationOutput<typeof ROOMS_CONVENE_STATUS_OPERATION>;
export type RoomsReadInput = OperationInput<typeof ROOMS_READ_OPERATION>;
export type RoomsReadOutput = OperationOutput<typeof ROOMS_READ_OPERATION>;
export type RoomsSayInput = OperationInput<typeof ROOMS_SAY_OPERATION>;
export type RoomsSayOutput = OperationOutput<typeof ROOMS_SAY_OPERATION>;

export const ROOM_OPERATIONS = [
  ROOMS_CONVENE_OPERATION,
  ROOMS_CONVENE_STATUS_OPERATION,
  ROOMS_READ_OPERATION,
  ROOMS_SAY_OPERATION,
] as const;

/** Normalize a shorthand string or structured participant object into a canonical spec. */
export function normalizeRoomParticipant(
  entry: RoomParticipantInput,
  index: number,
): { kind: "agent" | "session" | "host" | "operator"; label: string; spec: RoomParticipantSpec } {
  if (typeof entry === "string") {
    const raw = entry.trim();
    if (raw === "operator" || raw === "me") {
      return { kind: "operator", label: "operator", spec: { kind: "operator", label: "operator" } };
    }
    if (raw.startsWith("session:")) {
      const sessionId = raw.slice("session:".length).trim();
      return {
        kind: "session",
        label: `session:${sessionId}`,
        spec: { kind: "session", sessionId, label: `session:${sessionId}` },
      };
    }
    if (raw.startsWith("host:")) {
      const rest = raw.slice("host:".length).trim();
      const parts = rest.split(":");
      const host = parts[0]?.trim();
      const project = parts[1]?.trim() || undefined;
      const harness = parts[2]?.trim() || undefined;
      const model = parts[3]?.trim() || undefined;
      const label = [host, harness].filter(Boolean).join("/") || `participant-${index + 1}`;
      return {
        kind: "host",
        label,
        spec: {
          kind: "host",
          label,
          ...(host ? { host } : {}),
          ...(project ? { project } : {}),
          ...(harness ? { harness } : {}),
          ...(model ? { model } : {}),
        },
      };
    }
    const agentId = raw.startsWith("agent:")
      ? raw.slice("agent:".length).trim()
      : raw.startsWith("@")
        ? raw.slice(1).trim()
        : raw;
    return {
      kind: "agent",
      label: agentId || `participant-${index + 1}`,
      spec: { kind: "agent", agentId, label: agentId || `participant-${index + 1}` },
    };
  }

  const kind: "agent" | "session" | "host" | "operator" = entry.kind
    ?? (entry.sessionId ? "session"
      : entry.host ? "host"
      : entry.agentId ? "agent"
      : "operator");
  const label = entry.label?.trim()
    || (kind === "operator" ? "operator"
      : kind === "session" ? `session:${entry.sessionId ?? index + 1}`
      : kind === "host" ? [entry.host, entry.harness].filter(Boolean).join("/") || `host-${index + 1}`
      : entry.agentId ?? `participant-${index + 1}`);
  return {
    kind,
    label,
    spec: { ...entry, kind, label },
  };
}
