/** Maximum size of a single uploaded artifact blob (10 MiB). */
export const HUB_MAX_BLOB_BYTES = 10 * 1024 * 1024;

/** Maximum combined size of artifacts uploaded in one revision batch (25 MiB). */
export const HUB_MAX_REVISION_BYTES = 25 * 1024 * 1024;

/** Maximum size of a compact git diff patch artifact (256 KiB). */
export const HUB_MAX_DIFF_PATCH_BYTES = 256 * 1024;

/** Maximum length of a command or cloud-start idempotency key (printable ASCII). */
export const HUB_MAX_IDEMPOTENCY_KEY_LENGTH = 256;

export const HUB_EVENT_KINDS = [
  "session.upsert",
  "session.status",
  "runner.connected",
  "runner.disconnected",
  "turn.user",
  "turn.assistant_delta",
  "turn.assistant",
  "tool.start",
  "tool.end",
  "turn.done",
  "permission.requested",
  "permission.resolved",
  "artifact.ready",
  "git.updated",
  "comment.added",
] as const;

export type HubEventKind = (typeof HUB_EVENT_KINDS)[number];

export const HUB_ARTIFACT_FORMATS = [
  "image",
  "video",
  "html",
  "markdown",
  "arc",
  "diff",
  "document",
] as const;

export type HubArtifactFormat = (typeof HUB_ARTIFACT_FORMATS)[number];

export const HUB_COMMAND_KINDS = [
  "turn.send",
  "permission.decide",
  "cancel",
] as const;

export type HubCommandKind = (typeof HUB_COMMAND_KINDS)[number];

export const HUB_SESSION_STATUSES = [
  "idle",
  "running",
  "waiting_permission",
  "completed",
  "failed",
  "disconnected",
] as const;

export type HubSessionStatus = (typeof HUB_SESSION_STATUSES)[number];

export interface HubEventInput {
  eventId: string;
  kind: HubEventKind;
  turnId?: string | null;
  payload: Record<string, unknown>;
  at: number;
}

export interface HubEventRecord extends HubEventInput {
  seq: number;
  sessionId: string;
}

export interface HubArtifactRecord {
  artifactId: string;
  sessionId?: string;
  path: string;
  title: string;
  format: HubArtifactFormat;
  mediaType: string;
  byteSize: number;
  blobSha256: string;
  width?: number;
  height?: number;
  provenance: string;
  gitCommit?: string;
  createdAt?: number;
}

export interface HubArtifactReserveBlob {
  sha256: string;
  mediaType: string;
  byteSize: number;
}

export interface HubArtifactReserveRequest {
  blobs: HubArtifactReserveBlob[];
}

export type HubArtifactUploadInstruction =
  | {
      mode: "proxy";
    }
  | {
      mode: "signed_put";
      url: string;
      headers?: Record<string, string>;
      expiresAt: number;
    };

export interface HubArtifactReserveMissing {
  sha256: string;
  putPath: string;
  upload: HubArtifactUploadInstruction;
}

export interface HubArtifactReserveResponse {
  missing: HubArtifactReserveMissing[];
}

export interface HubCommandRecord {
  cmdId: string;
  sessionId?: string;
  kind: HubCommandKind;
  payload: Record<string, unknown>;
  /**
   * Optional caller-supplied idempotency key so a slow command retried under a
   * new `cmdId` deduplicates against an in-flight or already-settled execution.
   */
  idempotencyKey?: string;
  createdAt: number;
  issuedBy?: string;
  status?: "pending" | "dispatched" | "acked" | "failed";
}

export interface HubSessionMeta {
  sessionId: string;
  hostId: string;
  hostLabel: string;
  ownerId: string;
  spaceId: string;
  harness: string;
  projectName: string;
  projectRoot?: string;
  gitBranch?: string;
  gitHead?: string;
  shadowRef?: string;
  status?: HubSessionStatus;
  startedAt?: number;
  updatedAt?: number;
}

// ── Runner WebSocket Frames ─────────────────────────────────────────────────

export interface HubRunnerHelloFrame {
  type: "runner.hello";
  hostId: string;
  hostLabel: string;
  ownerId: string;
  spaceId: string;
  harness: string;
  projectName: string;
  projectRoot?: string;
  gitBranch?: string;
  gitHead?: string;
  shadowRef?: string;
  /**
   * Command kinds this runner can execute. Empty or absent means the runner is
   * read-only: it reports the session and refuses every command.
   */
  commands?: HubCommandKind[];
}

export interface HubRunnerEventsPushFrame {
  type: "events.push";
  events: HubEventInput[];
}

export interface HubRunnerCmdAckFrame {
  type: "cmd.ack";
  cmdId: string;
  ok: boolean;
  error?: string;
}

export interface HubRunnerPingFrame {
  type: "ping";
  at: number;
}

export type HubRunnerOutboundFrame =
  | HubRunnerHelloFrame
  | HubRunnerEventsPushFrame
  | HubRunnerCmdAckFrame
  | HubRunnerPingFrame;

export interface HubHelloFrame {
  type: "hub.hello";
  sessionId: string;
  lastSeq: number;
  pendingCommands: HubCommandRecord[];
}

export interface HubEventsAckFrame {
  type: "events.ack";
  lastSeq: number;
  count: number;
}

export interface HubCmdDispatchFrame {
  type: "cmd.dispatch";
  command: HubCommandRecord;
}

export interface HubPongFrame {
  type: "pong";
  at: number;
}

export type HubRunnerInboundFrame =
  | HubHelloFrame
  | HubEventsAckFrame
  | HubCmdDispatchFrame
  | HubPongFrame;

// ── Viewer WebSocket Frames ─────────────────────────────────────────────────

export interface HubViewerHelloFrame {
  type: "viewer.hello";
  sinceSeq?: number;
}

export interface HubViewerCmdSubmitFrame {
  type: "cmd.submit";
  kind: HubCommandKind;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}

export type HubViewerOutboundFrame =
  | HubViewerHelloFrame
  | HubViewerCmdSubmitFrame
  | HubRunnerPingFrame;

export interface HubViewerSnapshotFrame {
  type: "snapshot";
  session: HubSessionMeta;
  events: HubEventRecord[];
  artifacts?: HubArtifactRecord[];
  lastSeq: number;
}

export interface HubViewerEventsAppendFrame {
  type: "events.append";
  events: HubEventRecord[];
  lastSeq: number;
}

export interface HubViewerCmdResultFrame {
  type: "cmd.result";
  cmdId: string;
  ok: boolean;
  error?: string;
}

export type HubViewerInboundFrame =
  | HubViewerSnapshotFrame
  | HubViewerEventsAppendFrame
  | HubViewerCmdResultFrame
  | HubPongFrame;

// ── Hook Payload Normalization Types ────────────────────────────────────────

export type HubHookHarness = "claude" | "codex";

export type HubClaudeHookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "SubagentStop"
  | "Stop"
  | "SessionEnd";

export type HubCodexHookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "Stop"
  | "SessionEnd"
  | "agent-turn-complete"
  | "turn.started"
  | "turn.completed"
  | "tool.started"
  | "tool.completed"
  | "permission.requested";

export interface HubHookEnvelope {
  harness: HubHookHarness;
  sessionId?: string;
  receivedAt?: number;
  payload: Record<string, unknown>;
}

export interface HubNormalizedHookResult {
  sessionId: string | null;
  harness: HubHookHarness;
  projectRoot?: string;
  projectName?: string;
  transcriptPath?: string;
  events: HubEventInput[];
  candidatePaths: string[];
}

// ── Type Guards ─────────────────────────────────────────────────────────────

const HUB_EVENT_KIND_SET = new Set<string>(HUB_EVENT_KINDS);
const HUB_ARTIFACT_FORMAT_SET = new Set<string>(HUB_ARTIFACT_FORMATS);
const HUB_COMMAND_KIND_SET = new Set<string>(HUB_COMMAND_KINDS);

export function isHubEventKind(value: unknown): value is HubEventKind {
  return typeof value === "string" && HUB_EVENT_KIND_SET.has(value);
}

export function isHubArtifactFormat(value: unknown): value is HubArtifactFormat {
  return typeof value === "string" && HUB_ARTIFACT_FORMAT_SET.has(value);
}

export function isHubCommandKind(value: unknown): value is HubCommandKind {
  return typeof value === "string" && HUB_COMMAND_KIND_SET.has(value);
}

const HUB_IDEMPOTENCY_KEY_RE = /^[!-~]{1,256}$/;

export function isHubIdempotencyKey(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length <= HUB_MAX_IDEMPOTENCY_KEY_LENGTH
    && HUB_IDEMPOTENCY_KEY_RE.test(value)
  );
}

export function extractHubCommandIdempotencyKey(
  command: Pick<HubCommandRecord, "idempotencyKey" | "payload">,
): { valid: true; key?: string } | { valid: false } {
  const top = command.idempotencyKey;
  const nested =
    command.payload && typeof command.payload === "object" && !Array.isArray(command.payload)
      ? command.payload.idempotencyKey
      : undefined;

  const hasTop = top !== undefined && top !== null;
  const hasNested = nested !== undefined && nested !== null;
  if (!hasTop && !hasNested) return { valid: true };
  if (hasTop && !isHubIdempotencyKey(top)) return { valid: false };
  if (hasNested && !isHubIdempotencyKey(nested)) return { valid: false };
  if (hasTop && hasNested && top !== nested) return { valid: false };
  return { valid: true, key: hasTop ? top : (nested as string) };
}
