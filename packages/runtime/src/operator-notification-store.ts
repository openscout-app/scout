import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, join } from "node:path";

import type {
  AgentNotification,
  AgentNotificationLevel,
  CreateOperatorNotificationInput,
  OperatorNotificationActionSpec,
  OperatorNotificationDeliveryReceipt,
  OperatorNotificationDestination,
  OperatorNotificationRecord,
  OperatorNotificationStatus,
  OperatorNotificationTarget,
  OperatorNotificationUrgency,
} from "@openscout/protocol";

import {
  broadcastApnsAlertToActiveMobileDevices,
  resolvePushRelayConfig,
  type MobilePushBroadcastResult,
} from "./mobile-push.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

export const OPERATOR_NOTIFICATION_DESTINATIONS: readonly OperatorNotificationDestination[] = [
  "inbox",
  "home",
  "chat",
  "session",
  "swarm",
  "work",
  "show",
  "agent",
  "project",
  "terminal",
  "ops",
  "settings",
  "route",
] as const;

const DESTINATION_SET = new Set<string>(OPERATOR_NOTIFICATION_DESTINATIONS);
const STATUS_SET = new Set<OperatorNotificationStatus>(["unread", "read", "acted", "archived", "dismissed"]);
const URGENCY_SET = new Set<OperatorNotificationUrgency>(["interrupt", "badge", "silent"]);
const LEVEL_SET = new Set<AgentNotificationLevel>(["time-sensitive", "active", "passive"]);

const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 180;
const MAX_BODY_CHARS = 4_000;
const MAX_PATH_CHARS = 240;

type NotificationRow = {
  id: string;
  title: string;
  body: string | null;
  subtitle: string | null;
  category: string | null;
  level: string;
  urgency: string;
  collapse_id: string | null;
  sender_json: string;
  project: string | null;
  host: string | null;
  destination: string;
  target_json: string;
  payload_json: string;
  actions_json: string | null;
  status: string;
  acted_action_id: string | null;
  acted_note: string | null;
  delivery_json: string | null;
  created_at: number;
  updated_at: number;
  read_at: number | null;
  acted_at: number | null;
  expires_at: number | null;
};

let cachedDb: { path: string; db: Database } | null = null;

function notificationDbPath(): string {
  const controlHome = process.env.OPENSCOUT_CONTROL_HOME?.trim();
  if (controlHome) {
    return join(controlHome, "control-plane.sqlite");
  }
  return join(resolveOpenScoutSupportPaths().controlHome, "control-plane.sqlite");
}

function openNotificationDb(): Database {
  const dbPath = notificationDbPath();
  if (cachedDb && cachedDb.path === dbPath) {
    return cachedDb.db;
  }
  closeOperatorNotificationDb();
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_notifications (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      subtitle TEXT,
      category TEXT,
      level TEXT NOT NULL,
      urgency TEXT NOT NULL,
      collapse_id TEXT,
      sender_json TEXT NOT NULL,
      project TEXT,
      host TEXT,
      destination TEXT NOT NULL,
      target_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      actions_json TEXT,
      status TEXT NOT NULL DEFAULT 'unread',
      acted_action_id TEXT,
      acted_note TEXT,
      delivery_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      read_at INTEGER,
      acted_at INTEGER,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_operator_notifications_created_at
      ON operator_notifications (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_notifications_status_created
      ON operator_notifications (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_notifications_destination_created
      ON operator_notifications (destination, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_notifications_collapse_id
      ON operator_notifications (collapse_id);
  `);
  cachedDb = { path: dbPath, db };
  return db;
}

export function closeOperatorNotificationDb(): void {
  if (!cachedDb) return;
  try {
    cachedDb.db.close();
  } catch {
    // ignore close errors
  }
  cachedDb = null;
}

function cleanString(value: unknown, maxLen?: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return maxLen && trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function sanitizeRoutePath(value: unknown): string | undefined {
  const trimmed = cleanString(value, MAX_PATH_CHARS);
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) {
    throw new Error("target.path must be a relative in-app path starting with '/'");
  }
  return trimmed;
}

function normalizeDestination(value: unknown): OperatorNotificationDestination {
  if (value === undefined || value === null || value === "") return "inbox";
  if (typeof value !== "string") {
    throw new Error(`invalid notification destination: ${String(value)}`);
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "url") return "route";
  if (!DESTINATION_SET.has(normalized)) {
    throw new Error(`unsupported notification destination "${value}". Allowed: ${OPERATOR_NOTIFICATION_DESTINATIONS.join(", ")}`);
  }
  return normalized as OperatorNotificationDestination;
}

function normalizeTarget(
  raw: Partial<OperatorNotificationTarget> | undefined,
  notificationId: string,
): OperatorNotificationTarget {
  const destination = normalizeDestination(raw?.destination);
  const path = sanitizeRoutePath(raw?.path);
  if (destination === "route" && !path) {
    throw new Error('target.path is required when destination is "route"');
  }
  const target: OperatorNotificationTarget = {
    destination,
    notificationId,
  };
  if (path) target.path = path;
  for (const key of [
    "conversationId",
    "messageId",
    "sessionId",
    "turnId",
    "blockId",
    "swarmId",
    "workId",
    "showId",
    "flightId",
    "requestId",
    "agentId",
    "project",
    "host",
  ] as const) {
    const val = cleanString(raw?.[key], 200);
    if (val) target[key] = val;
  }
  if (raw?.params && typeof raw.params === "object" && !Array.isArray(raw.params)) {
    const entries = Object.entries(raw.params)
      .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
      .slice(0, 16)
      .map(([k, v]) => [k.trim().slice(0, 64), String(v).trim().slice(0, 200)] as const)
      .filter(([k]) => k.length > 0);
    if (entries.length > 0) {
      target.params = Object.fromEntries(entries);
    }
  }
  return target;
}

function normalizeActions(
  raw: CreateOperatorNotificationInput["actions"],
): OperatorNotificationActionSpec[] | undefined {
  if (!raw || !Array.isArray(raw) || raw.length === 0) return undefined;
  const out: OperatorNotificationActionSpec[] = [];
  for (const item of raw.slice(0, 6)) {
    if (typeof item === "string") {
      const label = item.trim().slice(0, 60);
      if (!label) continue;
      const id = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `action-${out.length + 1}`;
      out.push({ id, label });
    } else if (item && typeof item === "object") {
      const label = cleanString(item.label, 60);
      if (!label) continue;
      const id = cleanString(item.id, 60)
        ?? (label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `action-${out.length + 1}`);
      const style = item.style === "primary" || item.style === "destructive" || item.style === "default"
        ? item.style
        : undefined;
      out.push({ id, label, ...(style ? { style } : {}) });
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizePayload(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("payload must be a JSON object");
  }
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

function parseJsonObject<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToRecord(row: NotificationRow): OperatorNotificationRecord {
  return {
    id: row.id,
    title: row.title,
    ...(row.body !== null ? { body: row.body } : {}),
    ...(row.subtitle !== null ? { subtitle: row.subtitle } : {}),
    ...(row.category !== null ? { category: row.category } : {}),
    level: (LEVEL_SET.has(row.level as AgentNotificationLevel) ? row.level : "active") as AgentNotificationLevel,
    urgency: (URGENCY_SET.has(row.urgency as OperatorNotificationUrgency) ? row.urgency : "interrupt") as OperatorNotificationUrgency,
    ...(row.collapse_id !== null ? { collapseId: row.collapse_id } : {}),
    sender: parseJsonObject(row.sender_json, { name: "Scout" }),
    ...(row.project !== null ? { project: row.project } : {}),
    ...(row.host !== null ? { host: row.host } : {}),
    target: parseJsonObject<OperatorNotificationTarget>(row.target_json, {
      destination: (DESTINATION_SET.has(row.destination) ? row.destination : "inbox") as OperatorNotificationDestination,
      notificationId: row.id,
    }),
    payload: parseJsonObject<Record<string, unknown>>(row.payload_json, {}),
    ...(row.actions_json ? { actions: parseJsonObject<OperatorNotificationActionSpec[]>(row.actions_json, []) } : {}),
    status: (STATUS_SET.has(row.status as OperatorNotificationStatus) ? row.status : "unread") as OperatorNotificationStatus,
    ...(row.acted_action_id !== null ? { actedActionId: row.acted_action_id } : {}),
    ...(row.acted_note !== null ? { actedNote: row.acted_note } : {}),
    ...(row.delivery_json ? { delivery: parseJsonObject<OperatorNotificationDeliveryReceipt | undefined>(row.delivery_json, undefined) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.read_at !== null ? { readAt: row.read_at } : {}),
    ...(row.acted_at !== null ? { actedAt: row.acted_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
  };
}

export function createOperatorNotification(
  input: CreateOperatorNotificationInput,
): OperatorNotificationRecord {
  const title = cleanString(input.title, MAX_TITLE_CHARS);
  if (!title) {
    throw new Error("title is required");
  }
  const now = Date.now();
  const id = cleanString(input.id, 120) ?? `ntf-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const body = cleanString(input.body, MAX_BODY_CHARS);
  const subtitle = cleanString(input.subtitle, 160);
  const category = cleanString(input.category, 64);
  const urgency: OperatorNotificationUrgency =
    input.urgency && URGENCY_SET.has(input.urgency) ? input.urgency : "interrupt";
  const level: AgentNotificationLevel =
    input.level && LEVEL_SET.has(input.level)
      ? input.level
      : urgency === "interrupt"
        ? "active"
        : "passive";
  const collapseId = cleanString(input.collapseId, 64);
  const sender = {
    name: cleanString(input.sender?.name, 80) ?? "Scout",
    ...(cleanString(input.sender?.agentId, 160) ? { agentId: cleanString(input.sender?.agentId, 160) } : {}),
    ...(cleanString(input.sender?.code, 24) ? { code: cleanString(input.sender?.code, 24) } : {}),
    ...(cleanString(input.sender?.harness, 64) ? { harness: cleanString(input.sender?.harness, 64) } : {}),
  };
  const project = cleanString(input.project ?? input.target?.project, 120);
  const host = cleanString(input.host ?? input.target?.host, 120) ?? osHostname().replace(/\.local$/i, "");
  const target = normalizeTarget(input.target, id);
  const payload = normalizePayload(input.payload);
  const actions = normalizeActions(input.actions);
  const expiresAt = typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? input.expiresAt : undefined;

  const db = openNotificationDb();
  db.query(`
    INSERT INTO operator_notifications (
      id, title, body, subtitle, category, level, urgency, collapse_id,
      sender_json, project, host, destination, target_json, payload_json,
      actions_json, status, created_at, updated_at, expires_at
    ) VALUES (
      ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
      ?9, ?10, ?11, ?12, ?13, ?14,
      ?15, 'unread', ?16, ?16, ?17
    )
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      subtitle = excluded.subtitle,
      category = excluded.category,
      level = excluded.level,
      urgency = excluded.urgency,
      collapse_id = excluded.collapse_id,
      sender_json = excluded.sender_json,
      project = excluded.project,
      host = excluded.host,
      destination = excluded.destination,
      target_json = excluded.target_json,
      payload_json = excluded.payload_json,
      actions_json = excluded.actions_json,
      updated_at = excluded.updated_at,
      expires_at = excluded.expires_at
  `).run(
    id,
    title,
    body ?? null,
    subtitle ?? null,
    category ?? null,
    level,
    urgency,
    collapseId ?? null,
    JSON.stringify(sender),
    project ?? null,
    host ?? null,
    target.destination,
    JSON.stringify(target),
    JSON.stringify(payload),
    actions ? JSON.stringify(actions) : null,
    now,
    expiresAt ?? null,
  );

  return getOperatorNotification(id)!;
}

export function getOperatorNotification(id: string): OperatorNotificationRecord | null {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const db = openNotificationDb();
  const row = db.query(`SELECT * FROM operator_notifications WHERE id = ?1`).get(trimmed) as NotificationRow | null;
  return row ? rowToRecord(row) : null;
}

export interface ListOperatorNotificationsOptions {
  status?: OperatorNotificationStatus | "open" | "all";
  destination?: OperatorNotificationDestination;
  limit?: number;
  since?: number;
}

export function listOperatorNotifications(
  options: ListOperatorNotificationsOptions = {},
): OperatorNotificationRecord[] {
  const db = openNotificationDb();
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (options.status && options.status !== "all") {
    if (options.status === "open") {
      conditions.push(`status IN ('unread', 'read')`);
    } else if (STATUS_SET.has(options.status)) {
      params.push(options.status);
      conditions.push(`status = ?${params.length}`);
    }
  }
  if (options.destination && DESTINATION_SET.has(options.destination)) {
    params.push(options.destination);
    conditions.push(`destination = ?${params.length}`);
  }
  if (typeof options.since === "number" && Number.isFinite(options.since)) {
    params.push(options.since);
    conditions.push(`created_at >= ?${params.length}`);
  }

  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  params.push(limit);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.query(`
    SELECT * FROM operator_notifications
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT ?${params.length}
  `).all(...params) as NotificationRow[];
  return rows.map(rowToRecord);
}

export function recordOperatorNotificationDelivery(
  id: string,
  receipt: OperatorNotificationDeliveryReceipt,
): OperatorNotificationRecord | null {
  const db = openNotificationDb();
  const now = Date.now();
  db.query(`
    UPDATE operator_notifications
       SET delivery_json = ?1,
           updated_at = ?2
     WHERE id = ?3
  `).run(JSON.stringify(receipt), now, id);
  return getOperatorNotification(id);
}

export function ackOperatorNotification(
  id: string,
  input: {
    status?: OperatorNotificationStatus;
    actionId?: string;
    note?: string;
  } = {},
): OperatorNotificationRecord | null {
  const existing = getOperatorNotification(id);
  if (!existing) return null;
  const nextStatus: OperatorNotificationStatus =
    input.status && STATUS_SET.has(input.status)
      ? input.status
      : input.actionId
        ? "acted"
        : "read";
  const now = Date.now();
  const readAt = existing.readAt ?? (nextStatus !== "unread" ? now : undefined);
  const actedAt = nextStatus === "acted" ? now : existing.actedAt;
  const actedActionId = cleanString(input.actionId, 80) ?? existing.actedActionId;
  const actedNote = cleanString(input.note, 2_000) ?? existing.actedNote;

  const db = openNotificationDb();
  db.query(`
    UPDATE operator_notifications
       SET status = ?1,
           acted_action_id = ?2,
           acted_note = ?3,
           read_at = ?4,
           acted_at = ?5,
           updated_at = ?6
     WHERE id = ?7
  `).run(
    nextStatus,
    actedActionId ?? null,
    actedNote ?? null,
    readAt ?? null,
    actedAt ?? null,
    now,
    existing.id,
  );
  return getOperatorNotification(existing.id);
}

export function buildSealedAgentNotificationForRecord(
  record: OperatorNotificationRecord,
): AgentNotification {
  const route: NonNullable<AgentNotification["route"]> = {
    open: record.target.destination,
    destination: record.target.destination,
    notificationId: record.id,
    ...(record.target.path ? { path: record.target.path } : {}),
    ...(record.target.conversationId ? { conversationId: record.target.conversationId } : {}),
    ...(record.target.messageId ? { messageId: record.target.messageId } : {}),
    ...(record.target.sessionId ? { sessionId: record.target.sessionId } : {}),
    ...(record.target.turnId ? { turnId: record.target.turnId } : {}),
    ...(record.target.blockId ? { blockId: record.target.blockId } : {}),
    ...(record.target.swarmId ? { swarmId: record.target.swarmId } : {}),
    ...(record.target.workId ? { workId: record.target.workId } : {}),
    ...(record.target.showId ? { showId: record.target.showId } : {}),
    ...(record.target.flightId ? { flightId: record.target.flightId } : {}),
    ...(record.target.requestId ? { requestId: record.target.requestId } : {}),
    ...(record.target.agentId ? { agentId: record.target.agentId } : {}),
    ...(record.target.project ? { project: record.target.project } : {}),
    ...(record.target.params ? { params: record.target.params } : {}),
  };

  const base = {
    v: 1 as const,
    itemId: record.id,
    sender: record.sender,
    ...(record.project ? { project: record.project } : {}),
    ...(record.host ? { host: record.host } : {}),
    level: record.level,
    createdAt: record.createdAt,
    route,
  };

  if (record.actions && record.actions.length > 0) {
    return {
      ...base,
      view: "ask",
      note: record.body ? `${record.title}\n${record.body}` : record.title,
      options: record.actions.map((action) => action.label),
      reply: record.level === "time-sensitive" ? "required" : "optional",
    };
  }

  return {
    ...base,
    view: "text",
    title: record.title,
    ...(record.body ? { body: record.body } : {}),
  };
}

export interface DispatchOperatorNotificationResult {
  notification: OperatorNotificationRecord;
  delivery: OperatorNotificationDeliveryReceipt;
}

export async function dispatchOperatorNotification(
  input: CreateOperatorNotificationInput,
  options: {
    broadcast?: (alert: Parameters<typeof broadcastApnsAlertToActiveMobileDevices>[0]) => Promise<MobilePushBroadcastResult>;
  } = {},
): Promise<DispatchOperatorNotificationResult> {
  const record = createOperatorNotification(input);
  const sealedNotification = buildSealedAgentNotificationForRecord(record);
  const broadcast = options.broadcast ?? broadcastApnsAlertToActiveMobileDevices;
  const relayConfig = resolvePushRelayConfig();

  const broadcastResult = await broadcast({
    title: record.title,
    body: record.body ?? record.title,
    sound: record.urgency === "interrupt" ? "default" : null,
    urgency: record.urgency,
    delivery: "alert",
    collapseId: record.collapseId ?? record.id,
    threadId: record.sender.agentId ? `scout.agent.${record.sender.agentId}` : "scout.notify",
    notification: sealedNotification,
    payload: {
      kind: "operator_notification",
      itemId: record.id,
      notificationId: record.id,
      destination: record.target.destination,
      ...(record.target.path ? { routePath: record.target.path } : {}),
      ...(record.target.conversationId ? { conversationId: record.target.conversationId } : {}),
      ...(record.target.messageId ? { messageId: record.target.messageId } : {}),
      ...(record.target.sessionId ? { sessionId: record.target.sessionId } : {}),
      ...(record.target.turnId ? { turnId: record.target.turnId } : {}),
      ...(record.target.blockId ? { blockId: record.target.blockId } : {}),
      ...(record.target.swarmId ? { swarmId: record.target.swarmId } : {}),
      ...(record.target.workId ? { workId: record.target.workId } : {}),
      ...(record.target.showId ? { showId: record.target.showId } : {}),
      ...(record.target.flightId ? { flightId: record.target.flightId } : {}),
      ...(record.target.requestId ? { requestId: record.target.requestId } : {}),
      ...(record.target.agentId ? { agentId: record.target.agentId } : {}),
      ...(record.target.project ? { project: record.target.project } : {}),
    },
  });

  const receipt: OperatorNotificationDeliveryReceipt = {
    attemptedCount: broadcastResult.attemptedCount,
    deliveredCount: broadcastResult.deliveredCount,
    skippedCount: broadcastResult.skippedCount,
    failedCount: broadcastResult.failedCount,
    configMissing: broadcastResult.configMissing,
    relayUrl: relayConfig?.url ?? null,
    ...(broadcastResult.rateLimited ? { rateLimited: true } : {}),
    ...(broadcastResult.retryAfterSeconds !== undefined ? { retryAfterSeconds: broadcastResult.retryAfterSeconds } : {}),
    failures: broadcastResult.failures,
    deliveredAt: Date.now(),
  };

  const updated = recordOperatorNotificationDelivery(record.id, receipt) ?? { ...record, delivery: receipt };
  return { notification: updated, delivery: receipt };
}
