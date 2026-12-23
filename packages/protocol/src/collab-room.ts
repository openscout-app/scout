/**
 * Shared contract for always-on Collaboration Rooms and `scout.room-presence/v1`.
 *
 * Zero Node or Cloudflare imports so core runtime, Cloudflare Durable Objects,
 * and browser clients validate and render the exact same room primitives.
 */

import type {
  PairingAnchorSurface,
  PairingSharedLane,
  PresenceActivity,
  PresenceActorKind,
  PresencePointer,
  PresenceSelection,
} from "./presence-fleet.js";

export const ROOM_PRESENCE_SCHEMA = "scout.room-presence/v1" as const;

export const COLLAB_CAPABILITIES = [
  "view",
  "presence",
  "comment",
  "interact",
  "propose",
  "prompt",
  "publish",
  "admin",
] as const;

export type CollabCapability = (typeof COLLAB_CAPABILITIES)[number];

export const COLLAB_SHARE_MODES = ["copy", "fixed", "follow", "live"] as const;
export type CollabShareMode = (typeof COLLAB_SHARE_MODES)[number];

export const COLLAB_FRAME_KINDS = ["demo", "session", "doc", "deck", "diff", "canvas"] as const;
export type CollabFrameKind = (typeof COLLAB_FRAME_KINDS)[number];

export const COLLAB_SESSION_PROJECTIONS = ["highlights", "full_redacted", "replay"] as const;
export type CollabSessionProjection = (typeof COLLAB_SESSION_PROJECTIONS)[number];

export type RoomVoiceFloorMode = "aside" | "drafting" | "agent_floor";

export interface RoomVoiceFloorState {
  holderPrincipalId: string | null;
  holderDisplayName?: string;
  holderTabIncarnation?: string;
  updatedAt: number;
}

export interface CollabSessionBinding {
  sessionId: string;
  frameId: string;
  title: string;
  harness: string;
  projection: CollabSessionProjection;
  status: "live" | "idle" | "sleeping" | "replay";
  updatedAt: number;
}

export interface CollabSessionTurn {
  turnId: string;
  sessionId: string;
  seq: number;
  role: "user" | "assistant" | "artifact" | "aside" | "system";
  actorId: string;
  actorKind: PresenceActorKind | "system";
  actorName: string;
  harness?: string;
  body: string;
  pinRefs?: string[];
  artifactId?: string;
  asideDigestCount?: number;
  heardByAgent?: boolean;
  mergedAuthors?: Array<{
    principalId: string;
    displayName: string;
    laneId: string;
    revision: number;
  }>;
  createdAt: number;
}

export type CollabRoomId = string & { readonly __brand: "CollabRoomId" };
export type CollabFrameId = string & { readonly __brand: "CollabFrameId" };
export type CollabPinId = string & { readonly __brand: "CollabPinId" };
export type CollabGrantId = string & { readonly __brand: "CollabGrantId" };

export type CollabAnchor =
  | {
      surface: "doc";
      frameId: string;
      revision: string;
      sectionId: string;
      quote: string;
      prefix?: string;
      suffix?: string;
      containerId?: string;
      normX?: number;
      normY?: number;
    }
  | {
      surface: "deck";
      frameId: string;
      revision: string;
      slideId: string;
      elementId?: string;
      containerId?: string;
      normX?: number;
      normY?: number;
    }
  | {
      surface: "diff";
      frameId: string;
      revision: string;
      filePath: string;
      hunkFingerprint: string;
      line: number;
      side: "old" | "new";
      containerId?: string;
      normX?: number;
      normY?: number;
    }
  | {
      surface: "demo";
      frameId: string;
      revision: string;
      route: string;
      stateKey?: string;
      selector?: string;
      containerId?: string;
      normX?: number;
      normY?: number;
    }
  | {
      surface: "session";
      frameId: string;
      sessionId: string;
      seq: number;
      turnId: string;
      artifactId?: string;
      containerId?: string;
      normX?: number;
      normY?: number;
    }
  | {
      surface: "canvas";
      frameId: string;
      revision: string;
      objectId: string;
      containerId?: string;
      normX: number;
      normY: number;
    };

export interface CollabRoomMeta {
  roomId: string;
  ownerId: string;
  title: string;
  scope: "project" | "session";
  shareMode: CollabShareMode;
  authGeneration: number;
  createdAt: number;
  updatedAt: number;
}

export interface CollabRoomFrame {
  frameId: string;
  kind: CollabFrameKind;
  title: string;
  revision: string;
  orderIndex: number;
  meta?: Record<string, unknown>;
  updatedAt: number;
}

export interface CollabPinReply {
  replyId: string;
  pinId: string;
  authorId: string;
  authorKind: PresenceActorKind;
  authorName: string;
  body: string;
  createdAt: number;
}

export interface CollabPinRecord {
  pinId: string;
  frameId: string;
  revision: string;
  anchor: CollabAnchor;
  authorId: string;
  authorKind: PresenceActorKind;
  authorName: string;
  body: string;
  status: "open" | "resolved";
  createdAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  replies: CollabPinReply[];
}

export interface CollabGrantRecord {
  grantId: string;
  principalId: string;
  displayName: string;
  avatarUrl?: string;
  capabilities: CollabCapability[];
  authGeneration: number;
  grantedBy: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

/** Ephemeral participant state held in memory / WS attachment (never persisted to SQLite). */
export interface RoomPresenceParticipant {
  principalId: string;
  actorKind: PresenceActorKind;
  displayName: string;
  avatarUrl?: string;
  harness?: string;
  tabIncarnation: string;
  authGeneration: number;
  frameId: string;
  revision?: string;
  scrollYNorm?: number;
  pointer?: PresencePointer;
  selection?: PresenceSelection;
  anchorSurface?: PairingAnchorSurface;
  activity: PresenceActivity;
  voiceMode?: RoomVoiceFloorMode;
  lane?: PairingSharedLane;
  cursorChat?: string;
  followingPrincipalId?: string;
  color: string;
  updatedAt: number;
  expiresAt: number;
}

export type RoomIntentAction = "point" | "click" | "toggle" | "pin";

export interface RoomPulseEvent {
  principalId: string;
  actorKind: PresenceActorKind;
  displayName: string;
  tabIncarnation: string;
  frameId: string;
  containerId: string;
  normX: number;
  normY: number;
  action?: RoomIntentAction;
  targetId?: string;
  label?: string;
  color: string;
  ts: number;
}

export type RoomPresenceClientFrame =
  | {
      type: "hello";
      schema: typeof ROOM_PRESENCE_SCHEMA;
      tabIncarnation: string;
      frameId: string;
      revision?: string;
      displayName?: string;
      avatarUrl?: string;
      harness?: string;
      presenceEnabled?: boolean;
    }
  | {
      type: "update";
      frameId: string;
      revision?: string;
      scrollYNorm?: number;
      pointer?: PresencePointer | null;
      selection?: PresenceSelection | null;
      activity?: PresenceActivity;
      cursorChat?: string | null;
    }
  | {
      type: "follow";
      targetPrincipalId: string | null;
    }
  | {
      type: "pulse";
      frameId: string;
      containerId: string;
      normX: number;
      normY: number;
      action?: RoomIntentAction;
      targetId?: string;
      label?: string;
    }
  | {
      type: "lane.update";
      lane: PairingSharedLane | null;
      voiceMode?: RoomVoiceFloorMode;
    }
  | {
      type: "floor.set";
      action: "take" | "release" | "pass";
      targetPrincipalId?: string;
    }
  | {
      type: "ping";
      ts?: number;
    };

export type RoomPresenceServerFrame =
  | {
      type: "snapshot";
      schema: typeof ROOM_PRESENCE_SCHEMA;
      roomId: string;
      authGeneration: number;
      participants: RoomPresenceParticipant[];
      voiceFloor: RoomVoiceFloorState;
      serverTime: number;
    }
  | {
      type: "join";
      participant: RoomPresenceParticipant;
    }
  | {
      type: "update";
      participant: RoomPresenceParticipant;
    }
  | {
      type: "leave";
      principalId: string;
      tabIncarnation: string;
      reason: "closed" | "expired" | "revoked" | "evicted" | "presence_off";
    }
  | {
      type: "follow";
      principalId: string;
      tabIncarnation: string;
      targetPrincipalId: string | null;
    }
  | {
      type: "pulse";
      pulse: RoomPulseEvent;
    }
  | {
      type: "pin.upsert";
      pin: CollabPinRecord;
    }
  | {
      type: "pin.reply";
      pinId: string;
      reply: CollabPinReply;
    }
  | {
      type: "grant.changed";
      authGeneration: number;
      revokedPrincipalId?: string;
    }
  | {
      type: "floor.changed";
      floor: RoomVoiceFloorState;
    }
  | {
      type: "session.turn";
      sessionId: string;
      turn: CollabSessionTurn;
    }
  | {
      type: "pong";
      ts: number;
    }
  | {
      type: "error";
      code: string;
    };

const SAFE_COLLAB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CAPABILITY_SET = new Set<string>(COLLAB_CAPABILITIES);
const FRAME_KIND_SET = new Set<string>(COLLAB_FRAME_KINDS);
const SHARE_MODE_SET = new Set<string>(COLLAB_SHARE_MODES);
const ACTIVITY_SET = new Set<string>(["idle", "typing", "dictating", "working"]);
const INTENT_ACTION_SET = new Set<string>(["point", "click", "toggle", "pin"]);
const VOICE_MODE_SET = new Set<string>(["aside", "drafting", "agent_floor"]);
const PROJECTION_SET = new Set<string>(COLLAB_SESSION_PROJECTIONS);
const LANE_ACTIVITY_SET = new Set<string>(["idle", "typing", "dictating"]);

export function isCollabSessionProjection(value: unknown): value is CollabSessionProjection {
  return typeof value === "string" && PROJECTION_SET.has(value);
}

export function parsePairingSharedLane(raw: unknown): PairingSharedLane | null {
  if (!isPlainRecord(raw)) return null;
  const laneId = boundedString(raw.laneId, 128);
  if (!laneId) return null;
  if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 0) return null;
  if (typeof raw.content !== "string" || raw.content.length > 4000) return null;
  if (typeof raw.contentSha256 !== "string" || raw.contentSha256.length > 128) return null;
  if (typeof raw.activity !== "string" || !LANE_ACTIVITY_SET.has(raw.activity)) return null;
  if (typeof raw.shared !== "boolean") return null;
  return {
    laneId,
    revision: raw.revision,
    content: raw.content,
    contentSha256: raw.contentSha256,
    activity: raw.activity as PairingSharedLane["activity"],
    shared: raw.shared,
  };
}

const MAX_SHORT_TEXT = 160;
const MAX_CURSOR_CHAT = 120;
const MAX_QUOTE = 500;
const MAX_PIN_BODY = 4000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function unitCoord(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 1) return null;
  return Math.round(value * 10_000) / 10_000;
}

export function isSafeCollabId(value: unknown): value is string {
  return typeof value === "string" && SAFE_COLLAB_ID_RE.test(value);
}

export function isCollabCapability(value: unknown): value is CollabCapability {
  return typeof value === "string" && CAPABILITY_SET.has(value);
}

export function isCollabFrameKind(value: unknown): value is CollabFrameKind {
  return typeof value === "string" && FRAME_KIND_SET.has(value);
}

export function isCollabShareMode(value: unknown): value is CollabShareMode {
  return typeof value === "string" && SHARE_MODE_SET.has(value);
}

export function isPresenceActorKind(value: unknown): value is PresenceActorKind {
  return value === "person" || value === "agent";
}

export function parsePresencePointer(raw: unknown): PresencePointer | null {
  if (!isPlainRecord(raw)) return null;
  const containerId = boundedString(raw.containerId, 128);
  const normX = unitCoord(raw.normX);
  const normY = unitCoord(raw.normY);
  if (!containerId || normX === null || normY === null) return null;
  return { containerId, normX, normY };
}

export function parsePresenceSelection(raw: unknown): PresenceSelection | null {
  if (!isPlainRecord(raw)) return null;
  const containerId = boundedString(raw.containerId, 128);
  if (!containerId) return null;
  if (typeof raw.from !== "number" || !Number.isInteger(raw.from) || raw.from < 0) return null;
  if (typeof raw.to !== "number" || !Number.isInteger(raw.to) || raw.to < 0) return null;
  return { containerId, from: raw.from, to: raw.to };
}

export function parseCollabAnchor(raw: unknown): CollabAnchor | null {
  if (!isPlainRecord(raw)) return null;
  const surface = raw.surface;
  const frameId = raw.frameId;
  if (!isSafeCollabId(frameId)) return null;
  const containerId = raw.containerId === undefined ? undefined : boundedString(raw.containerId, 128);
  if (raw.containerId !== undefined && !containerId) return null;
  const normX = raw.normX === undefined ? undefined : unitCoord(raw.normX);
  const normY = raw.normY === undefined ? undefined : unitCoord(raw.normY);
  if (normX === null || normY === null) return null;
  const coords = {
    ...(containerId ? { containerId } : {}),
    ...(normX !== undefined ? { normX } : {}),
    ...(normY !== undefined ? { normY } : {}),
  };

  switch (surface) {
    case "doc": {
      const revision = boundedString(raw.revision, 64);
      const sectionId = boundedString(raw.sectionId, 128);
      const quote = typeof raw.quote === "string" && raw.quote.length <= MAX_QUOTE ? raw.quote.trim() : undefined;
      if (!revision || !sectionId || quote === undefined) return null;
      const prefix = raw.prefix === undefined ? undefined : boundedString(raw.prefix, 160);
      const suffix = raw.suffix === undefined ? undefined : boundedString(raw.suffix, 160);
      return {
        surface: "doc",
        frameId,
        revision,
        sectionId,
        quote,
        ...(prefix ? { prefix } : {}),
        ...(suffix ? { suffix } : {}),
        ...coords,
      };
    }
    case "deck": {
      const revision = boundedString(raw.revision, 64);
      const slideId = boundedString(raw.slideId, 128);
      if (!revision || !slideId) return null;
      const elementId = raw.elementId === undefined ? undefined : boundedString(raw.elementId, 128);
      return {
        surface: "deck",
        frameId,
        revision,
        slideId,
        ...(elementId ? { elementId } : {}),
        ...coords,
      };
    }
    case "diff": {
      const revision = boundedString(raw.revision, 64);
      const filePath = boundedString(raw.filePath, 260);
      const hunkFingerprint = boundedString(raw.hunkFingerprint, 128);
      const line = raw.line;
      const side = raw.side;
      if (!revision || !filePath || !hunkFingerprint) return null;
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return null;
      if (side !== "old" && side !== "new") return null;
      return {
        surface: "diff",
        frameId,
        revision,
        filePath,
        hunkFingerprint,
        line,
        side,
        ...coords,
      };
    }
    case "demo": {
      const revision = boundedString(raw.revision, 64);
      const route = boundedString(raw.route, 240);
      if (!revision || !route) return null;
      const stateKey = raw.stateKey === undefined ? undefined : boundedString(raw.stateKey, 128);
      const selector = raw.selector === undefined ? undefined : boundedString(raw.selector, 240);
      return {
        surface: "demo",
        frameId,
        revision,
        route,
        ...(stateKey ? { stateKey } : {}),
        ...(selector ? { selector } : {}),
        ...coords,
      };
    }
    case "session": {
      const sessionId = raw.sessionId;
      const seq = raw.seq;
      const turnId = boundedString(raw.turnId, 128);
      if (!isSafeCollabId(sessionId) || !turnId) return null;
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return null;
      const artifactId = raw.artifactId === undefined ? undefined : boundedString(raw.artifactId, 128);
      return {
        surface: "session",
        frameId,
        sessionId,
        seq,
        turnId,
        ...(artifactId ? { artifactId } : {}),
        ...coords,
      };
    }
    case "canvas": {
      const revision = boundedString(raw.revision, 64);
      const objectId = boundedString(raw.objectId, 128);
      if (!revision || !objectId || normX === undefined || normY === undefined) return null;
      return {
        surface: "canvas",
        frameId,
        revision,
        objectId,
        ...(containerId ? { containerId } : {}),
        normX,
        normY,
      };
    }
    default:
      return null;
  }
}

export function parseRoomPresenceClientFrame(raw: unknown): RoomPresenceClientFrame | null {
  if (!isPlainRecord(raw) || typeof raw.type !== "string") return null;
  switch (raw.type) {
    case "hello": {
      if (raw.schema !== ROOM_PRESENCE_SCHEMA) return null;
      if (!isSafeCollabId(raw.tabIncarnation) || !isSafeCollabId(raw.frameId)) return null;
      const revision = raw.revision === undefined ? undefined : boundedString(raw.revision, 64);
      const displayName = raw.displayName === undefined ? undefined : boundedString(raw.displayName, MAX_SHORT_TEXT);
      const avatarUrl = raw.avatarUrl === undefined ? undefined : boundedString(raw.avatarUrl, 512);
      const harness = raw.harness === undefined ? undefined : boundedString(raw.harness, 64);
      const presenceEnabled = typeof raw.presenceEnabled === "boolean" ? raw.presenceEnabled : undefined;
      return {
        type: "hello",
        schema: ROOM_PRESENCE_SCHEMA,
        tabIncarnation: raw.tabIncarnation,
        frameId: raw.frameId,
        ...(revision ? { revision } : {}),
        ...(displayName ? { displayName } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(harness ? { harness } : {}),
        ...(presenceEnabled !== undefined ? { presenceEnabled } : {}),
      };
    }
    case "update": {
      if (!isSafeCollabId(raw.frameId)) return null;
      const revision = raw.revision === undefined ? undefined : boundedString(raw.revision, 64);
      const scrollYNorm = raw.scrollYNorm === undefined ? undefined : unitCoord(raw.scrollYNorm);
      if (scrollYNorm === null) return null;
      let pointer: PresencePointer | null | undefined;
      if (raw.pointer === null) {
        pointer = null;
      } else if (raw.pointer !== undefined) {
        const parsed = parsePresencePointer(raw.pointer);
        if (!parsed) return null;
        pointer = parsed;
      }
      let selection: PresenceSelection | null | undefined;
      if (raw.selection === null) {
        selection = null;
      } else if (raw.selection !== undefined) {
        const parsed = parsePresenceSelection(raw.selection);
        if (!parsed) return null;
        selection = parsed;
      }
      let activity: PresenceActivity | undefined;
      if (raw.activity !== undefined) {
        if (typeof raw.activity !== "string" || !ACTIVITY_SET.has(raw.activity)) return null;
        activity = raw.activity as PresenceActivity;
      }
      let cursorChat: string | null | undefined;
      if (raw.cursorChat === null) {
        cursorChat = null;
      } else if (raw.cursorChat !== undefined) {
        if (typeof raw.cursorChat !== "string" || raw.cursorChat.length > MAX_CURSOR_CHAT) return null;
        cursorChat = raw.cursorChat.trim() || null;
      }
      return {
        type: "update",
        frameId: raw.frameId,
        ...(revision ? { revision } : {}),
        ...(scrollYNorm !== undefined ? { scrollYNorm } : {}),
        ...(pointer !== undefined ? { pointer } : {}),
        ...(selection !== undefined ? { selection } : {}),
        ...(activity !== undefined ? { activity } : {}),
        ...(cursorChat !== undefined ? { cursorChat } : {}),
      };
    }
    case "follow": {
      if (raw.targetPrincipalId === null) {
        return { type: "follow", targetPrincipalId: null };
      }
      const targetPrincipalId = boundedString(raw.targetPrincipalId, 128);
      if (!targetPrincipalId) return null;
      return { type: "follow", targetPrincipalId };
    }
    case "pulse": {
      if (!isSafeCollabId(raw.frameId)) return null;
      const containerId = boundedString(raw.containerId, 128);
      const normX = unitCoord(raw.normX);
      const normY = unitCoord(raw.normY);
      if (!containerId || normX === null || normY === null) return null;
      let action: RoomIntentAction | undefined;
      if (raw.action !== undefined) {
        if (typeof raw.action !== "string" || !INTENT_ACTION_SET.has(raw.action)) return null;
        action = raw.action as RoomIntentAction;
      }
      const targetId = raw.targetId === undefined ? undefined : boundedString(raw.targetId, 128);
      if (raw.targetId !== undefined && !targetId) return null;
      const label = raw.label === undefined ? undefined : boundedString(raw.label, 80);
      if (raw.label !== undefined && !label) return null;
      return {
        type: "pulse",
        frameId: raw.frameId,
        containerId,
        normX,
        normY,
        ...(action ? { action } : {}),
        ...(targetId ? { targetId } : {}),
        ...(label ? { label } : {}),
      };
    }
    case "lane.update": {
      let lane: PairingSharedLane | null;
      if (raw.lane === null) {
        lane = null;
      } else {
        const parsed = parsePairingSharedLane(raw.lane);
        if (!parsed) return null;
        lane = parsed;
      }
      let voiceMode: RoomVoiceFloorMode | undefined;
      if (raw.voiceMode !== undefined) {
        if (typeof raw.voiceMode !== "string" || !VOICE_MODE_SET.has(raw.voiceMode)) return null;
        voiceMode = raw.voiceMode as RoomVoiceFloorMode;
      }
      return {
        type: "lane.update",
        lane,
        ...(voiceMode ? { voiceMode } : {}),
      };
    }
    case "floor.set": {
      if (raw.action !== "take" && raw.action !== "release" && raw.action !== "pass") return null;
      const targetPrincipalId =
        raw.targetPrincipalId === undefined ? undefined : boundedString(raw.targetPrincipalId, 128);
      if (raw.action === "pass" && !targetPrincipalId) return null;
      if (raw.targetPrincipalId !== undefined && !targetPrincipalId) return null;
      return {
        type: "floor.set",
        action: raw.action,
        ...(targetPrincipalId ? { targetPrincipalId } : {}),
      };
    }
    case "ping": {
      const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? Math.floor(raw.ts) : undefined;
      return { type: "ping", ...(ts !== undefined ? { ts } : {}) };
    }
    default:
      return null;
  }
}

export function normalizeCollabPinBody(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PIN_BODY) return null;
  return trimmed;
}

const PARTICIPANT_PALETTE = [
  "#2563eb",
  "#dc2626",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#db2777",
  "#0891b2",
  "#4f46e5",
] as const;

export function pickPresenceColor(principalId: string): string {
  let hash = 2166136261;
  for (let i = 0; i < principalId.length; i += 1) {
    hash ^= principalId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return PARTICIPANT_PALETTE[(hash >>> 0) % PARTICIPANT_PALETTE.length]!;
}
