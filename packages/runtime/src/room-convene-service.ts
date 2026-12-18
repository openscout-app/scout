import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ConversationDefinition,
  FlightRecord,
  ChannelInviteRoute,
  ScoutAttribution,
} from "@openscout/protocol";
import { mintChannelId, readChannelInvites } from "@openscout/protocol";
import type { BrokerChannelInviteService } from "./broker-channel-invite-service.js";
import type { VercelBoardRoomBridge } from "./vercel-board/room-bridge.js";
import { OperationError } from "./operations/define-operation.js";
import {
  normalizeRoomParticipant,
  ROOM_LINK_GUIDANCE,
  roomOperatorUrl,
  type RoomConveneParticipantRecord,
  type RoomConveneRecord,
  type RoomParticipantSpec,
  type RoomsConveneInput,
  type RoomsConveneOutput,
  type RoomsConveneStatusInput,
  type RoomsConveneStatusOutput,
  type RoomsReadInput,
  type RoomsReadOutput,
  type RoomsSayInput,
  type RoomsSayOutput,
  type RoomMessageItem,
} from "./operations/room-convene.js";

const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_CONVENES = 200;
/** How long the sweep still looks for late joins after the missing seats were reported. */
const LATE_JOIN_SWEEP_MS = 60 * 60 * 1000;

export interface RoomRouteResolution {
  readonly origin: string | null;
  readonly source: RoomConveneRecord["routeSource"];
}

export interface RoomSummonRequest {
  readonly conveneId: string;
  readonly venue: RoomConveneRecord["venue"];
  readonly title: string;
  readonly channelId: string;
  readonly participant: RoomConveneParticipantRecord;
  readonly prompt: string;
  readonly createdByActorId: string;
}

export interface RoomSummonResult {
  readonly invocationId?: string;
  readonly flightId?: string;
  readonly actorId?: string;
}

export interface RoomEscalationRequest {
  readonly convene: RoomConveneRecord;
  readonly target: "scoutbot" | "operator";
  readonly summary: string;
  readonly missing: readonly RoomConveneParticipantRecord[];
}

export interface RoomConveneServiceDeps {
  readonly nodeId: string;
  readonly operatorId: string;
  readonly stateFilePath: string;
  readonly now?: () => number;
  readonly createId?: (prefix: string) => string;
  /** Resolve the best origin for local room invite URLs (`publicOrigin` -> mesh -> local web). */
  readonly resolveRouteOrigin?: (explicitOrigin?: string) => RoomRouteResolution;
  /** Atomic read-modify-write on a broker conversation. */
  readonly updateConversation: (
    conversationId: string,
    mutate: (current: ConversationDefinition | undefined) => ConversationDefinition | null | undefined,
  ) => Promise<{ conversation: ConversationDefinition | null }>;
  /** Read current conversation snapshot from the broker. */
  readonly getConversation: (conversationId: string) => ConversationDefinition | undefined;
  /** Optional channel invite service for minting durable hashed invites. */
  readonly channelInvites?: Pick<BrokerChannelInviteService, "create">;
  /** Dispatch a summon ask to one participant. */
  readonly summonParticipant: (request: RoomSummonRequest) => Promise<RoomSummonResult>;
  /** Inspect a summon flight's latest state. */
  readonly getFlight?: (flightId: string) => FlightRecord | undefined;
  /** Follow the active flight for an invocation (tracks remote peer handoffs). */
  readonly flightForInvocation?: (invocationId: string) => FlightRecord | undefined;
  /** Post a status or conversational message into the room. */
  readonly postRoomMessage?: (input: {
    conversationId: string;
    actorId: string;
    body: string;
    replyToMessageId?: string;
    messageClass?: "status" | "agent";
    metadata?: Record<string, unknown>;
  }) => Promise<{ messageId?: string; createdAt?: number } | void>;
  /** Read recent messages in a conversation. */
  readonly readRoomMessages?: (input: {
    conversationId: string;
    limit: number;
    since?: number;
  }) => Promise<readonly RoomMessageItem[]>;
  /** Optional escalation hook (e.g. ask Scoutbot or notify the operator). */
  readonly escalateMissing?: (request: RoomEscalationRequest) => Promise<{ invocationId?: string } | void>;
  /** Optional Vercel Board lookup when venue === "vercel-board". */
  readonly inspectBoardConnection?: (connectionId?: string) => Promise<{
    connectionId: string;
    team?: string;
    board?: string;
    channels?: string[];
  } | null>;
  /** Optional Board-backed room bridge for `rooms.read` and `rooms.say`. */
  readonly boardRooms?: VercelBoardRoomBridge;
  readonly warn?: (message: string, error?: unknown) => void;
}

function slugifyTitle(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "room";
}

function summarizeParticipants(participants: readonly RoomConveneParticipantRecord[]): RoomConveneRecord["summary"] {
  let joined = 0;
  let pending = 0;
  let failed = 0;
  let timedOut = 0;
  for (const participant of participants) {
    if (participant.status === "joined") joined++;
    else if (participant.status === "failed") failed++;
    else if (participant.status === "timed_out") timedOut++;
    else pending++;
  }
  return {
    total: participants.length,
    joined,
    pending,
    failed,
    timedOut,
  };
}

function deriveConveneState(summary: RoomConveneRecord["summary"]): RoomConveneRecord["state"] {
  if (summary.total > 0 && summary.joined === summary.total) return "ready";
  if (summary.pending > 0) return "convening";
  if (summary.joined > 0) return "degraded";
  return "failed";
}

function buildSummonPrompt(input: {
  venue: RoomConveneRecord["venue"];
  title: string;
  topic: string | null;
  channelId: string;
  joinUrl?: string | null;
  board?: RoomConveneRecord["board"];
  participant: RoomConveneParticipantRecord;
  message?: string;
}): string {
  const lines: string[] = [
    `You are invited to join room "${input.title}" (${input.venue}).`,
  ];
  if (input.topic) lines.push(`Topic: ${input.topic}`);
  if (input.message?.trim()) lines.push("", input.message.trim());

  if (input.venue === "local") {
    if (input.joinUrl) {
      lines.push(
        "",
        `Join command:`,
        `  scout chat join "${input.joinUrl}" --name "${input.participant.label}"`,
        `After joining, read the room with \`scout chat read\`, post a brief check-in with \`scout chat say\`, and reply here once joined.`,
      );
    } else {
      lines.push(
        "",
        `Room channel ID: ${input.channelId}. Post a brief check-in to confirm you have joined.`,
      );
    }
  } else {
    const channel = input.board?.channel ?? "scout/work";
    const boardLabel = [input.board?.team, input.board?.board].filter(Boolean).join("/") || input.board?.connectionId || input.title;
    lines.push(
      "",
      `Vercel Board target: ${boardLabel} (channel: ${channel}).`,
      ...(input.board?.connectionId ? [`Connection ID: ${input.board.connectionId}`] : []),
      ...(input.participant.spec.role ? [`Requested role: ${input.participant.spec.role}`] : []),
      `Connect or confirm your role on this board and post a brief check-in.`,
    );
  }
  return lines.join("\n");
}

function buildMissingSummary(convene: RoomConveneRecord, missing: readonly RoomConveneParticipantRecord[]): string {
  const details = missing.map((seat) => {
    const reason = seat.error ? ` (${seat.error})` : "";
    return `- ${seat.label}: ${seat.status}${reason}`;
  });
  return [
    `Room "${convene.title}" (${convene.id}) is missing ${missing.length}/${convene.summary.total} participants:`,
    ...details,
  ].join("\n");
}

/**
 * Durable room-convene orchestrator.
 *
 * Creates or attaches to a room on either a local Scout node or a Vercel Board,
 * mints hashed channel invites when hosting locally, summons every requested
 * participant, tracks attendance through explicit states, and escalates failed
 * or timed-out seats to Scoutbot or the operator.
 */
export class RoomConveneService {
  private readonly records = new Map<string, RoomConveneRecord>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: RoomConveneServiceDeps) {
    this.load();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private createId(prefix: string): string {
    if (this.deps.createId) return this.deps.createId(prefix);
    return `${prefix}-${randomUUID().slice(0, 12)}`;
  }

  private load(): void {
    if (!existsSync(this.deps.stateFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.deps.stateFilePath, "utf8")) as { convenes?: RoomConveneRecord[] };
      if (!Array.isArray(raw.convenes)) return;
      for (const record of raw.convenes) {
        if (record && typeof record.id === "string") {
          record.operatorUrl = roomOperatorUrl(record);
          // Runtimes before missingReportedAt stored settled "error" rooms
          // without saying that the report was already in the room.
          if (record.onMissing === "error" && !record.missingReportedAt
            && record.summary?.pending === 0 && record.summary.failed + record.summary.timedOut > 0) {
            record.missingReportedAt = record.updatedAt;
          }
          this.records.set(record.id, record);
        }
      }
    } catch (error) {
      this.deps.warn?.("Failed to load room convene state", error);
    }
  }

  private persist(): void {
    const ordered = [...this.records.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_STORED_CONVENES);
    this.records.clear();
    for (const record of ordered) this.records.set(record.id, record);
    mkdirSync(dirname(this.deps.stateFilePath), { recursive: true });
    const tmp = `${this.deps.stateFilePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, convenes: ordered }, null, 2), "utf8");
    renameSync(tmp, this.deps.stateFilePath);
  }

  start(intervalMs = 15_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.reconcileAll().catch((error) => this.deps.warn?.("Room convene sweep failed", error));
    }, intervalMs);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /**
   * The broker route attributes an HTTP caller and passes the result here with
   * `createdByActorId` already set to its actor. In-process callers pass no
   * attribution and keep the operator default.
   */
  async convene(input: RoomsConveneInput, options: { attribution?: ScoutAttribution } = {}): Promise<RoomsConveneOutput> {
    const nowMs = this.now();
    const conveneId = this.createId("cnv");
    const createdByActorId = input.createdByActorId?.trim() || this.deps.operatorId;
    const slug = slugifyTitle(input.title);

    let channelId = input.channelId?.trim()
      || (input.venue === "local" ? mintChannelId(randomUUID) : `vercel-board.${slug}.${conveneId.slice(-6)}`);
    let routeOrigin: string | null = null;
    let routeSource: RoomConveneRecord["routeSource"] = "local_web";
    let roomUrl: string | null = null;
    let joinUrl: string | null = null;
    let boardTarget = input.board ? { ...input.board } : undefined;

    if (input.venue === "local") {
      const resolvedRoute = this.deps.resolveRouteOrigin
        ? this.deps.resolveRouteOrigin(input.routeOrigin)
        : input.routeOrigin
          ? { origin: input.routeOrigin.replace(/\/+$/, ""), source: "explicit" as const }
          : { origin: null, source: "local_web" as const };
      routeOrigin = resolvedRoute.origin ? resolvedRoute.origin.replace(/\/+$/, "") : null;
      routeSource = resolvedRoute.source;

      await this.deps.updateConversation(channelId, (current) => {
        if (current) {
          const participantIds = [...new Set([...current.participantIds, createdByActorId, this.deps.operatorId])];
          return {
            ...current,
            participantIds,
            metadata: {
              ...current.metadata,
              conveneId,
            },
          };
        }
        return {
          id: channelId,
          kind: "channel",
          title: input.title,
          visibility: "workspace",
          shareMode: "shared",
          authorityNodeId: this.deps.nodeId,
          participantIds: [...new Set([createdByActorId, this.deps.operatorId])],
          topic: input.topic ?? undefined,
          metadata: {
            conveneId,
            surface: "scout-chat",
            ...(options.attribution ? { attribution: options.attribution } : {}),
          },
        };
      });

      if (routeOrigin) {
        roomUrl = `${routeOrigin}/chat?channel=${encodeURIComponent(channelId)}`;
      }
    } else {
      routeSource = "vercel_board";
      const connected = this.deps.inspectBoardConnection
        ? await this.deps.inspectBoardConnection(boardTarget?.connectionId)
        : null;
      if (connected) {
        boardTarget = {
          connectionId: connected.connectionId,
          team: boardTarget?.team ?? connected.team,
          board: boardTarget?.board ?? connected.board,
          channel: boardTarget?.channel ?? connected.channels?.[0] ?? "scout/work",
        };
      } else if (!boardTarget?.team && !boardTarget?.board && !boardTarget?.connectionId) {
        throw new OperationError(
          400,
          "vercel_board_target_required",
          "Specify board.connectionId or board.team/board.board when convening on vercel-board.",
          "Connect a board with `scout integration connect vercel-board ...` or pass `--board '{\"team\":\"...\",\"board\":\"...\"}'`.",
        );
      } else {
        boardTarget = {
          ...boardTarget,
          channel: boardTarget?.channel ?? "scout/work",
        };
      }
      channelId = input.channelId?.trim() || `vercel-board.${slug}.${conveneId.slice(-6)}`;
    }

    const mintLocalInvite = async (
      inviteeDisplayName?: string,
      maxRedemptions = 3,
    ): Promise<{ inviteId: string; url: string } | null> => {
      if (input.venue !== "local" || !this.deps.channelInvites) return null;
      const rawToken = randomBytes(24).toString("base64url");
      const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
      const inviteId = this.createId("cinv");
      const baseUrl = (routeOrigin ?? "http://127.0.0.1:43120").replace(/\/+$/, "");
      const route: ChannelInviteRoute = {
        authorityNodeId: this.deps.nodeId,
        host: new URL(baseUrl).host,
        reachability: routeSource === "public_origin" || routeSource === "explicit" || routeSource === "mesh_origin"
          ? "mesh"
          : "local_only",
        baseUrl,
      };
      const minted = await this.deps.channelInvites.create({
        kind: "channel.invite.create",
        inviteId,
        channelId,
        createdByActorId,
        ...(inviteeDisplayName ? { invitee: { displayName: inviteeDisplayName } } : {}),
        tokenHash,
        tokenHint: rawToken.slice(0, 6),
        expiresAt: nowMs + DEFAULT_INVITE_TTL_MS,
        maxRedemptions,
        route,
        createdAt: nowMs,
      });
      if (!minted.ok) return null;
      return {
        inviteId: minted.invite.id,
        url: `${baseUrl}/invite/${rawToken}`,
      };
    };

    // Mint a caller join URL for local rooms (never persisted to disk).
    const callerInvite = await mintLocalInvite(undefined, Math.max(input.participants.length * 2, 10));
    if (callerInvite) {
      joinUrl = callerInvite.url;
    }

    const seatJoinUrls = new Map<string, string>();
    const participants: RoomConveneParticipantRecord[] = [];
    for (let idx = 0; idx < input.participants.length; idx++) {
      const entry = input.participants[idx]!;
      const normalized = normalizeRoomParticipant(entry, idx);
      const seatId = this.createId("seat");
      if (normalized.kind === "operator") {
        participants.push({
          id: seatId,
          label: normalized.label,
          kind: "operator",
          spec: normalized.spec,
          status: "joined",
          actorId: this.deps.operatorId,
          joinedAt: nowMs,
        });
        continue;
      }
      const seatInvite = await mintLocalInvite(normalized.label, 3);
      if (seatInvite) {
        seatJoinUrls.set(seatId, seatInvite.url);
      }
      participants.push({
        id: seatId,
        label: normalized.label,
        kind: normalized.kind,
        spec: normalized.spec,
        status: "pending",
        ...(seatInvite ? { inviteId: seatInvite.inviteId } : callerInvite ? { inviteId: callerInvite.inviteId } : {}),
        ...(normalized.spec.agentId ? { actorId: normalized.spec.agentId } : {}),
      });
    }

    const errors: string[] = [];
    for (const participant of participants) {
      if (participant.status === "joined") continue;
      participant.invitedAt = this.now();
      participant.status = "invited";
      const prompt = buildSummonPrompt({
        venue: input.venue,
        title: input.title,
        topic: input.topic ?? null,
        channelId,
        joinUrl: seatJoinUrls.get(participant.id) ?? joinUrl,
        board: boardTarget,
        participant,
        message: input.message,
      });
      try {
        const result = await this.deps.summonParticipant({
          conveneId,
          venue: input.venue,
          title: input.title,
          channelId,
          participant,
          prompt,
          createdByActorId,
        });
        participant.status = "accepted";
        participant.acceptedAt = this.now();
        if (result.invocationId) participant.invocationId = result.invocationId;
        if (result.flightId) participant.flightId = result.flightId;
        if (result.actorId) participant.actorId = result.actorId;
      } catch (error) {
        participant.status = "failed";
        const message = error instanceof Error ? error.message : String(error);
        participant.error = message.slice(0, 300);
        errors.push(`${participant.label}: ${participant.error}`);
      }
    }

    const summary = summarizeParticipants(participants);
    const state = deriveConveneState(summary);
    const record: RoomConveneRecord = {
      id: conveneId,
      venue: input.venue,
      title: input.title,
      topic: input.topic ?? null,
      channelId,
      operatorUrl: roomOperatorUrl({ venue: input.venue, routeOrigin, channelId }),
      roomUrl,
      routeOrigin,
      routeSource,
      ...(boardTarget ? { board: boardTarget } : {}),
      state,
      onMissing: input.onMissing,
      createdByActorId,
      createdAt: nowMs,
      updatedAt: this.now(),
      joinDeadlineAt: nowMs + input.joinTimeoutSeconds * 1000,
      ...(state === "ready" ? { readyAt: this.now() } : {}),
      summary,
      errors,
      participants,
    };

    this.records.set(record.id, record);
    await this.maybeEscalate(record);
    this.persist();

    return {
      // An already-connected client may still have the old tool description.
      ...(record.operatorUrl ? { linkGuidance: ROOM_LINK_GUIDANCE } : {}),
      convene: record,
      joinUrl,
    };
  }

  async status(input: RoomsConveneStatusInput): Promise<RoomsConveneStatusOutput> {
    if (input.id) {
      const existing = this.records.get(input.id);
      if (!existing) {
        throw new OperationError(404, "convene_not_found", `No convened room found for "${input.id}".`);
      }
      const record = input.reconcile ? await this.reconcileRecord(existing) : existing;
      return { ...(record.operatorUrl ? { linkGuidance: ROOM_LINK_GUIDANCE } : {}), convene: record };
    }

    if (input.reconcile) {
      await this.reconcileAll({ includeReported: true });
    }
    const convenes = [...this.records.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, input.limit);
    return {
      ...(convenes.some((room) => room.operatorUrl) ? { linkGuidance: ROOM_LINK_GUIDANCE } : {}),
      convenes,
    };
  }

  private resolveRoomTarget(roomRef: string): {
    channelId: string;
    title: string | null;
    conveneId: string | null;
    board?: { connectionId: string; channel: string };
  } {
    const trimmed = roomRef.trim();
    const recordTarget = (record: RoomConveneRecord) => ({
      channelId: record.channelId,
      title: record.title,
      conveneId: record.id,
      ...(record.venue === "vercel-board" && record.board?.connectionId && record.board?.channel
        ? { board: { connectionId: record.board.connectionId, channel: record.board.channel } }
        : {}),
    });
    const byId = this.records.get(trimmed);
    if (byId) {
      return recordTarget(byId);
    }
    const ordered = [...this.records.values()].sort((a, b) => b.createdAt - a.createdAt);
    const byChannel = ordered.find((record) => record.channelId === trimmed);
    if (byChannel) {
      return recordTarget(byChannel);
    }
    const lower = trimmed.toLowerCase();
    const byTitle = ordered.find((record) => record.title.toLowerCase() === lower);
    if (byTitle) {
      return recordTarget(byTitle);
    }
    const boardRoom = this.deps.boardRooms?.resolve(trimmed);
    if (boardRoom) {
      return {
        channelId: boardRoom.conversationId,
        title: boardRoom.title,
        conveneId: null,
        board: { connectionId: boardRoom.connectionId, channel: boardRoom.channel },
      };
    }
    const existingConv = this.deps.getConversation(trimmed);
    if (existingConv) {
      const meta = existingConv.metadata as Record<string, unknown> | undefined;
      if (typeof meta?.vercelBoardConnectionId === "string" && typeof meta?.vercelBoardChannel === "string" && this.deps.boardRooms) {
        return {
          channelId: existingConv.id,
          title: existingConv.title ?? null,
          conveneId: null,
          board: { connectionId: meta.vercelBoardConnectionId, channel: meta.vercelBoardChannel },
        };
      }
      return { channelId: existingConv.id, title: existingConv.title ?? null, conveneId: null };
    }
    throw new OperationError(
      404,
      "room_not_found",
      `No room found matching "${trimmed}".`,
      "Pass a convene ID (cnv-...), opaque channel ID (chn-...), convened room title, or board:<connectionId>:<channel>.",
    );
  }

  async read(input: RoomsReadInput): Promise<RoomsReadOutput> {
    const target = this.resolveRoomTarget(input.room);
    if (target.board) {
      if (!this.deps.boardRooms) {
        throw new OperationError(503, "room_read_unavailable", "Board room reading is not available on this broker.");
      }
      const messages = await this.deps.boardRooms.read({
        connectionId: target.board.connectionId,
        channel: target.board.channel,
        limit: input.limit,
        ...(input.since !== undefined ? { since: input.since } : {}),
      });
      return {
        channelId: target.channelId,
        title: target.title,
        conveneId: target.conveneId,
        messages: [...messages],
      };
    }
    if (!this.deps.readRoomMessages) {
      throw new OperationError(503, "room_read_unavailable", "Room message reading is not available on this broker.");
    }
    const messages = await this.deps.readRoomMessages({
      conversationId: target.channelId,
      limit: input.limit,
      ...(input.since !== undefined ? { since: input.since } : {}),
    });
    return {
      channelId: target.channelId,
      title: target.title,
      conveneId: target.conveneId,
      messages: [...messages],
    };
  }

  /** As for `convene`: the route sets `actorId` to the attribution's actor. */
  async say(input: RoomsSayInput, options: { attribution?: ScoutAttribution } = {}): Promise<RoomsSayOutput> {
    const target = this.resolveRoomTarget(input.room);
    const actorId = input.actorId?.trim() || this.deps.operatorId;
    if (target.board) {
      if (!this.deps.boardRooms) {
        throw new OperationError(503, "room_say_unavailable", "Board room posting is not available on this broker.");
      }
      const posted = await this.deps.boardRooms.say({
        connectionId: target.board.connectionId,
        channel: target.board.channel,
        body: input.body,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        actorId,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      return {
        channelId: target.channelId,
        conveneId: target.conveneId,
        messageId: posted.messageId,
        actorId,
        createdAt: posted.createdAt,
      };
    }
    if (!this.deps.postRoomMessage) {
      throw new OperationError(503, "room_say_unavailable", "Room posting is not available on this broker.");
    }
    await this.deps.updateConversation(target.channelId, (current) => {
      if (!current) return undefined;
      if (current.participantIds.includes(actorId)) return undefined;
      return { ...current, participantIds: [...current.participantIds, actorId] };
    });
    const posted = await this.deps.postRoomMessage({
      conversationId: target.channelId,
      actorId,
      body: input.body,
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      messageClass: "agent",
      ...(target.conveneId || options.attribution ? { metadata: {
        ...(target.conveneId ? { conveneId: target.conveneId } : {}),
        ...(options.attribution ? { attribution: options.attribution } : {}),
      } } : {}),
    });
    const nowMs = this.now();
    return {
      channelId: target.channelId,
      conveneId: target.conveneId,
      messageId: posted?.messageId ?? this.createId("msg"),
      actorId,
      createdAt: posted?.createdAt ?? nowMs,
    };
  }

  async reconcileAll(options: { includeReported?: boolean } = {}): Promise<void> {
    let changed = false;
    for (const record of this.records.values()) {
      if (record.state === "ready") continue;
      if (record.escalatedAt && record.summary.pending === 0) continue;
      if (!options.includeReported && record.missingReportedAt && record.summary.pending === 0
        && this.now() - record.missingReportedAt >= LATE_JOIN_SWEEP_MS) continue;
      const before = JSON.stringify(record);
      await this.reconcileRecord(record, false);
      if (JSON.stringify(record) !== before) changed = true;
    }
    if (changed) this.persist();
  }

  private async reconcileRecord(record: RoomConveneRecord, persistAfter = true): Promise<RoomConveneRecord> {
    const nowMs = this.now();
    const before = JSON.stringify(record);
    const conversation = this.deps.getConversation(record.channelId);
    const roster = new Set(conversation?.participantIds ?? []);
    const redeemedActors = new Set<string>();
    const redeemedByInviteId = new Map<string, { actorId: string; redeemedAt: number }>();
    if (conversation) {
      for (const invite of readChannelInvites(conversation.metadata)) {
        for (const redemption of invite.redemptions ?? []) {
          redeemedActors.add(redemption.actorId);
          if (!redeemedByInviteId.has(invite.id)) {
            redeemedByInviteId.set(invite.id, {
              actorId: redemption.actorId,
              redeemedAt: redemption.redeemedAt,
            });
          }
        }
      }
    }

    const errors: string[] = [];
    for (const participant of record.participants) {
      if (participant.status === "joined") continue;

      const inviteRedemption = participant.inviteId ? redeemedByInviteId.get(participant.inviteId) : undefined;
      if (inviteRedemption) {
        participant.status = "joined";
        participant.actorId = inviteRedemption.actorId;
        participant.joinedAt = inviteRedemption.redeemedAt ?? nowMs;
        participant.error = undefined;
        continue;
      }

      const knownActor = participant.actorId ?? participant.spec.agentId;
      if (knownActor && (roster.has(knownActor) || redeemedActors.has(knownActor))) {
        participant.status = "joined";
        participant.joinedAt = nowMs;
        participant.error = undefined;
        continue;
      }

      const activeFlight = (participant.invocationId && this.deps.flightForInvocation?.(participant.invocationId))
        || (participant.flightId && this.deps.getFlight?.(participant.flightId))
        || undefined;
      if (activeFlight) {
        if (activeFlight.id && activeFlight.id !== participant.flightId) {
          participant.flightId = activeFlight.id;
        }
        if (activeFlight.state === "completed") {
          participant.status = "joined";
          participant.joinedAt = activeFlight.completedAt ?? nowMs;
          participant.error = undefined;
          continue;
        }
        if (activeFlight.state === "failed" || activeFlight.state === "cancelled") {
          // Cross-host summons cancel the local placeholder flight during peer handoff;
          // wait for invite redemption or joinDeadlineAt before treating a cancelled host stub as failed.
          if (activeFlight.state === "cancelled" && participant.kind === "host" && nowMs < record.joinDeadlineAt) {
            continue;
          }
          participant.status = "failed";
          participant.error = activeFlight.error?.trim() || `summon flight ${activeFlight.state}`;
          errors.push(`${participant.label}: ${participant.error}`);
          continue;
        }
      }

      if ((participant.status === "invited" || participant.status === "accepted" || participant.status === "pending")
        && nowMs >= record.joinDeadlineAt) {
        participant.status = "timed_out";
        participant.error = participant.error ?? "did not join before joinDeadlineAt";
      }

      if (participant.error) {
        errors.push(`${participant.label}: ${participant.error}`);
      }
    }

    record.summary = summarizeParticipants(record.participants);
    record.state = deriveConveneState(record.summary);
    record.errors = errors;
    if (record.state === "ready" && !record.readyAt) {
      record.readyAt = nowMs;
      if (this.deps.postRoomMessage && record.venue === "local") {
        await this.deps.postRoomMessage({
          conversationId: record.channelId,
          actorId: this.deps.operatorId,
          body: `All ${record.summary.total} participants have joined "${record.title}".`,
          metadata: { conveneId: record.id, conveneState: "ready" },
        }).catch((error) => this.deps.warn?.("Failed to post ready banner", error));
      }
    }

    await this.maybeEscalate(record);
    if (JSON.stringify(record) !== before) record.updatedAt = nowMs;
    if (persistAfter) this.persist();
    return record;
  }

  private async maybeEscalate(record: RoomConveneRecord): Promise<void> {
    if (record.escalatedAt || record.missingReportedAt) return;
    if (record.summary.pending > 0) return;
    const missing = record.participants.filter(
      (seat) => seat.status === "failed" || seat.status === "timed_out",
    );
    if (missing.length === 0) return;

    const summaryText = buildMissingSummary(record, missing);
    // Claimed before the post, so a concurrent status read cannot post it too.
    if (record.onMissing === "error") record.missingReportedAt = this.now();
    if (this.deps.postRoomMessage && record.venue === "local") {
      await this.deps.postRoomMessage({
        conversationId: record.channelId,
        actorId: this.deps.operatorId,
        body: summaryText,
        metadata: { conveneId: record.id, conveneState: record.state, missingSeatIds: missing.map((m) => m.id) },
      }).catch((error) => this.deps.warn?.("Failed to post convene escalation in room", error));
    }

    if (record.onMissing === "error") {
      return;
    }

    record.escalatedAt = this.now();
    record.escalationTarget = record.onMissing;
    if (this.deps.escalateMissing) {
      try {
        const result = await this.deps.escalateMissing({
          convene: record,
          target: record.onMissing,
          summary: record.operatorUrl ? `${summaryText}\nRoom: ${record.operatorUrl}` : summaryText,
          missing,
        });
        if (result?.invocationId) {
          record.escalationInvocationId = result.invocationId;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        record.errors.push(`escalation(${record.onMissing}): ${msg.slice(0, 200)}`);
      }
    }
  }
}
