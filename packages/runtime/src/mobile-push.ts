import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect as connectHttp2 } from "node:http2";
import { createPrivateKey, sign as signWithKey } from "node:crypto";
import { dirname, join } from "node:path";

import {
  agentNotificationCategory,
  type AgentNotification,
} from "@openscout/protocol";

import {
  loadPushSealingKeys,
  sealAgentNotificationForDevice,
  type PushSealingKeys,
} from "./mobile-push-seal.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";
import { execSystemFile } from "./system-probes/exec.js";

export type MobilePushPlatform = "ios";
export type MobilePushEnvironment = "development" | "production";
export type MobilePushAuthorizationStatus =
  | "notDetermined"
  | "denied"
  | "authorized"
  | "provisional"
  | "ephemeral";

export type MobilePushRegistration = {
  id: string;
  deviceId: string;
  platform: MobilePushPlatform;
  appBundleId: string;
  apnsEnvironment: MobilePushEnvironment;
  pushToken: string;
  authorizationStatus: MobilePushAuthorizationStatus;
  appVersion: string | null;
  buildNumber: string | null;
  deviceModel: string | null;
  systemVersion: string | null;
  createdAt: number;
  updatedAt: number;
};

export type SyncMobilePushRegistrationInput = {
  deviceId: string;
  platform: MobilePushPlatform;
  appBundleId: string;
  apnsEnvironment: MobilePushEnvironment;
  authorizationStatus: MobilePushAuthorizationStatus;
  pushToken?: string | null;
  appVersion?: string | null;
  buildNumber?: string | null;
  deviceModel?: string | null;
  systemVersion?: string | null;
};

export type SyncMobilePushRegistrationResult = {
  ok: true;
  registered: boolean;
  removed: boolean;
  token: string | null;
};

export type MobilePushAlert = {
  title: string;
  body: string;
  sound?: string | null;
  urgency?: "interrupt" | "badge" | "silent";
  /**
   * "alert" (default) posts a user-visible notification; "background" sends a
   * silent APNs push (`apns-push-type: background`, `content-available: 1`)
   * with no banner so paired devices reconcile state or clear settled items.
   */
  delivery?: "alert" | "background";
  collapseId?: string | null;
  threadId?: string | null;
  payload?: Record<string, unknown>;
  /**
   * What the notification IS. Sealed per paired phone and carried in the
   * push, so the phone renders it without reaching the Mac. `title`/`body`
   * stay the fallback for a phone that can't open it.
   */
  notification?: AgentNotification;
};

type SealedPushTarget = {
  deviceId: string;
  sealed: string | null;
};

// One target per device, each sealed to that phone's key. Empty when nothing
// can be sealed (no pairing identity, no trusted phone), which keeps the plain
// broadcast.
function sealedPushTargets(
  notification: AgentNotification | undefined,
  registrations: MobilePushRegistration[],
  keys: PushSealingKeys | null,
): SealedPushTarget[] {
  if (!notification || !keys) return [];
  const deviceIds = [...new Set(registrations.map((registration) => registration.deviceId))];
  const targets = deviceIds.map((deviceId) => {
    try {
      return { deviceId, sealed: sealAgentNotificationForDevice(notification, deviceId, { keys }) };
    } catch {
      return { deviceId, sealed: null };
    }
  });
  return targets.some((target) => target.sealed) ? targets : [];
}

function mergeBroadcastResults(results: MobilePushBroadcastResult[]): MobilePushBroadcastResult {
  const rateLimited = results.find((result) => result.rateLimited);
  return {
    attemptedCount: results.reduce((sum, result) => sum + result.attemptedCount, 0),
    deliveredCount: results.reduce((sum, result) => sum + result.deliveredCount, 0),
    skippedCount: results.reduce((sum, result) => sum + result.skippedCount, 0),
    failedCount: results.reduce((sum, result) => sum + result.failedCount, 0),
    configMissing: results.some((result) => result.configMissing),
    ...(rateLimited
      ? {
        rateLimited: true,
        retryAfterSeconds: rateLimited.retryAfterSeconds ?? null,
        rateLimitWindow: rateLimited.rateLimitWindow ?? null,
      }
      : {}),
    failures: results.flatMap((result) => result.failures),
  };
}

type MobilePushRegistrationRow = {
  id: string;
  device_id: string;
  platform: MobilePushPlatform;
  app_bundle_id: string;
  apns_environment: MobilePushEnvironment;
  push_token: string;
  authorization_status: MobilePushAuthorizationStatus;
  app_version: string | null;
  build_number: string | null;
  device_model: string | null;
  system_version: string | null;
  created_at: number;
  updated_at: number;
};

type ApnsSendOutcome = {
  delivered: boolean;
  skipped: boolean;
  status: number | null;
  apnsId: string | null;
  reason: string | null;
};

export type MobilePushBroadcastResult = {
  attemptedCount: number;
  deliveredCount: number;
  skippedCount: number;
  failedCount: number;
  configMissing: boolean;
  rateLimited?: boolean;
  retryAfterSeconds?: number | null;
  rateLimitWindow?: string | null;
  failures: Array<{
    deviceId: string;
    tokenSuffix: string;
    status: number | null;
    reason: string | null;
  }>;
};

type PushRelayConfig = {
  url: string;
  sessionToken: string;
  meshId: string | null;
};

const MOBILE_PUSH_SCHEMA = `
CREATE TABLE IF NOT EXISTS mobile_push_registrations (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_bundle_id TEXT NOT NULL,
  apns_environment TEXT NOT NULL,
  push_token TEXT NOT NULL,
  authorization_status TEXT NOT NULL,
  app_version TEXT,
  build_number TEXT,
  device_model TEXT,
  system_version TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_push_registrations_device_bundle_env
  ON mobile_push_registrations (device_id, platform, app_bundle_id, apns_environment);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_push_registrations_push_token
  ON mobile_push_registrations (push_token);
CREATE INDEX IF NOT EXISTS idx_mobile_push_registrations_device_updated_at
  ON mobile_push_registrations (device_id, updated_at DESC);
`;

let dbHandle: Database | null = null;
let dbPath: string | null = null;

type CachedApnsJwt = {
  cacheKey: string;
  token: string;
  expiresAt: number;
};

let cachedApnsJwt: CachedApnsJwt | null = null;

function resolveControlPlaneDbPath(): string {
  return join(resolveOpenScoutSupportPaths().controlHome, "control-plane.sqlite");
}

function ensureMobilePushSchema(database: Database): void {
  database.exec("PRAGMA busy_timeout = 5000;");
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec(MOBILE_PUSH_SCHEMA);
}

function writeDb(): Database {
  const nextPath = resolveControlPlaneDbPath();
  if (dbHandle && dbPath !== nextPath) {
    dbHandle.close();
    dbHandle = null;
  }
  if (!dbHandle) {
    mkdirSync(dirname(nextPath), { recursive: true });
    dbHandle = new Database(nextPath, { create: true });
    dbPath = nextPath;
    ensureMobilePushSchema(dbHandle);
  }
  return dbHandle;
}

export function closeMobilePushDb(): void {
  dbHandle?.close();
  dbHandle = null;
  dbPath = null;
}

function normalizeToken(token: string): string {
  return token
    .trim()
    .replace(/[<>\s]/g, "")
    .toLowerCase();
}

function pushAllowed(status: MobilePushAuthorizationStatus): boolean {
  switch (status) {
    case "authorized":
    case "provisional":
    case "ephemeral":
      return true;
    case "denied":
    case "notDetermined":
      return false;
  }
}

export const DEFAULT_OPENSCOUT_PUSH_RELAY_URL = "https://openscout.app";

type CachedPushRelayCredential = {
  sourceEnvToken: string | null;
  sessionToken: string;
};

let cachedPushRelayCredential: CachedPushRelayCredential | null = null;

export function resetCachedPushRelayCredential(): void {
  cachedPushRelayCredential = null;
}

function readEnvPushRelaySessionToken(): string | null {
  return (
    process.env.OPENSCOUT_PUSH_RELAY_SESSION?.trim()
    || process.env.OPENSCOUT_PUSH_RELAY_TOKEN?.trim()
    || null
  );
}

export function resolvePushRelayConfig(): PushRelayConfig | null {
  const envToken = readEnvPushRelaySessionToken();
  const sessionToken =
    cachedPushRelayCredential && cachedPushRelayCredential.sourceEnvToken === envToken
      ? cachedPushRelayCredential.sessionToken
      : envToken;
  const explicitUrl = process.env.OPENSCOUT_PUSH_RELAY_URL?.trim();
  const url = explicitUrl || (sessionToken ? DEFAULT_OPENSCOUT_PUSH_RELAY_URL : null);
  if (!url || !sessionToken) return null;
  return {
    url: url.replace(/\/+$/g, ""),
    sessionToken,
    meshId: process.env.OPENSCOUT_PUSH_RELAY_MESH_ID?.trim() || null,
  };
}

// The device id the relay transport puts on its OWN failures. A failure the
// relay reports back from APNS carries the real device id instead, which is
// what keeps the two apart below.
const PUSH_RELAY_TRANSPORT_DEVICE_ID = "push-relay";

function relayAuthHeader(sessionToken: string): string {
  if (sessionToken.startsWith("osbr_") || sessionToken.startsWith("osn_session_")) {
    return `Bearer ${sessionToken}`;
  }
  return `Bearer osn_session_${sessionToken}`;
}

function canReloadHostPushCredential(config: PushRelayConfig): boolean {
  if (process.env.OPENSCOUT_PUSH_RELAY_AUTO_RELOAD === "0") return false;
  if (process.env.NODE_ENV === "test") return false;
  try {
    const hostname = new URL(config.url).hostname.toLowerCase();
    return hostname === "openscout.app" || hostname.endsWith(".openscout.app");
  } catch {
    return false;
  }
}

async function readFreshHostPushCredential(): Promise<string | null> {
  try {
    const paths = resolveOpenScoutSupportPaths();
    const tokenFile = join(paths.supportDirectory, "runtime", "mesh-bridge-token");
    const value = (await readFile(tokenFile, "utf8")).trim();
    if (value) return value;
  } catch {
    // ignore file lookup failures
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execSystemFile(
        "/usr/bin/security",
        ["find-generic-password", "-s", "OPENSCOUT_MCP_BRIDGE_CREDENTIAL", "-w"],
        { timeoutMs: 2_000, probeId: "mobile-push.keychain" },
      );
      const value = stdout.trim();
      if (value) return value;
    } catch {
      // ignore keychain lookup failures
    }
  }
  return null;
}

async function fetchPushRelay(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
  const config = resolvePushRelayConfig();
  if (!config) throw new Error("push relay is not configured");
  const buildInit = (token: string): RequestInit => {
    const init: RequestInit = {
      method,
      headers: {
        authorization: relayAuthHeader(token),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    return init;
  };
  const response = await fetch(`${config.url}${path}`, buildInit(config.sessionToken));
  if (response.status === 401 && canReloadHostPushCredential(config)) {
    const fresh = await readFreshHostPushCredential();
    if (fresh && fresh !== config.sessionToken) {
      cachedPushRelayCredential = {
        sourceEnvToken: readEnvPushRelaySessionToken(),
        sessionToken: fresh,
      };
      return fetch(`${config.url}${path}`, buildInit(fresh));
    }
  }
  return response;
}

async function syncPushRelayRegistration(
  input: SyncMobilePushRegistrationInput,
): Promise<void> {
  const config = resolvePushRelayConfig();
  if (!config) return;
  const pushToken = input.pushToken?.trim() ? normalizeToken(input.pushToken) : null;
  const response = await fetchPushRelay("POST", "/v1/push/devices/register", {
    meshId: config.meshId ?? undefined,
    deviceId: input.deviceId,
    platform: input.platform,
    appBundleId: input.appBundleId,
    apnsEnvironment: input.apnsEnvironment,
    authorizationStatus: input.authorizationStatus,
    pushToken,
    appVersion: input.appVersion ?? null,
    buildNumber: input.buildNumber ?? null,
    deviceModel: input.deviceModel ?? null,
    systemVersion: input.systemVersion ?? null,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`push relay registration failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
  }
}

async function broadcastPushRelayAlert(alert: MobilePushAlert): Promise<MobilePushBroadcastResult> {
  const config = resolvePushRelayConfig();
  if (!config) {
    return {
      attemptedCount: 0,
      deliveredCount: 0,
      skippedCount: 0,
      failedCount: 0,
      configMissing: true,
      failures: [],
    };
  }
  const opaquePayload = opaqueMobilePushPayload(alert.payload);
  const itemId = opaquePayload.itemId ?? opaquePayload.messageId;
  const body = {
    meshId: config.meshId ?? undefined,
    itemId,
    kind: opaquePayload.kind,
    urgency: alert.urgency ?? (alert.sound ? "interrupt" : "silent"),
    ...(alert.delivery ? { delivery: alert.delivery } : {}),
    ...(alert.collapseId ? { collapseId: alert.collapseId } : {}),
    payload: {
      destination: opaquePayload.destination ?? "inbox",
      ...opaquePayload,
      ...(itemId ? { itemId } : {}),
    },
  };

  // Sealed content is per phone, so a sealed alert goes out once per device
  // instead of as one broadcast. A device we can't seal for still gets its
  // generic push in the same pass.
  const targets = sealedPushTargets(alert.notification, listActiveMobilePushRegistrations(), loadPushSealingKeys());
  if (targets.length === 0 || !alert.notification) {
    return postPushRelayAlert(body);
  }
  const category = agentNotificationCategory(alert.notification);
  const results: MobilePushBroadcastResult[] = [];
  for (const target of targets) {
    const result = await postPushRelayAlert({
      ...body,
      deviceId: target.deviceId,
      ...(target.sealed ? { sealed: target.sealed, category } : {}),
    });
    results.push(result);
    if (result.rateLimited || relayRejectedOurCredential(result)) break;
  }
  return mergeBroadcastResults(results);
}

async function postPushRelayAlert(body: Record<string, unknown>): Promise<MobilePushBroadcastResult> {
  const response = await fetchPushRelay("POST", "/v1/push", body);
  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");
    const window = response.headers.get("x-ratelimit-window");
    const detail = await response.text().catch(() => "");
    return {
      attemptedCount: 0,
      deliveredCount: 0,
      skippedCount: 0,
      failedCount: 1,
      configMissing: false,
      rateLimited: true,
      retryAfterSeconds: retryAfter ? Number.parseInt(retryAfter, 10) || null : null,
      rateLimitWindow: window,
      failures: [{
        deviceId: PUSH_RELAY_TRANSPORT_DEVICE_ID,
        tokenSuffix: "relay",
        status: 429,
        reason: detail || `HTTP 429 (window=${window ?? "unknown"})`,
      }],
    };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return {
      attemptedCount: 0,
      deliveredCount: 0,
      skippedCount: 0,
      failedCount: 1,
      configMissing: false,
      failures: [{
        deviceId: PUSH_RELAY_TRANSPORT_DEVICE_ID,
        tokenSuffix: "relay",
        status: response.status,
        reason: detail || `HTTP ${response.status}`,
      }],
    };
  }
  const payload = await response.json().catch(() => ({})) as {
    attemptedCount?: number;
    deliveredCount?: number;
    failedCount?: number;
    failures?: Array<{ deviceId?: string; status?: number | null; reason?: string | null }>;
  };
  const failures = (payload.failures ?? []).map((failure) => ({
    deviceId: failure.deviceId ?? "unknown",
    tokenSuffix: "relay",
    status: failure.status ?? null,
    reason: failure.reason ?? null,
  }));
  return {
    attemptedCount: payload.attemptedCount ?? 0,
    deliveredCount: payload.deliveredCount ?? 0,
    skippedCount: 0,
    failedCount: payload.failedCount ?? failures.length,
    configMissing: false,
    failures,
  };
}

const OPAQUE_MOBILE_PUSH_PAYLOAD_KEYS = [
  "destination",
  "routePath",
  "notificationId",
  "itemId",
  "kind",
  "signalKind",
  "messageId",
  "conversationId",
  "sessionId",
  "turnId",
  "blockId",
  "requestId",
  "flightId",
  "invocationId",
  "workId",
  "swarmId",
  "showId",
  "agentId",
  "project",
] as const;

function opaqueMobilePushPayload(
  payload: Record<string, unknown> | undefined,
): Partial<Record<(typeof OPAQUE_MOBILE_PUSH_PAYLOAD_KEYS)[number], string>> {
  return Object.fromEntries(
    OPAQUE_MOBILE_PUSH_PAYLOAD_KEYS.flatMap((key) => {
      const value = payload?.[key];
      return typeof value === "string" && value.trim()
        ? [[key, value.trim()] as const]
        : [];
    }),
  ) as Partial<Record<(typeof OPAQUE_MOBILE_PUSH_PAYLOAD_KEYS)[number], string>>;
}

function tokenSuffix(token: string): string {
  return token.length <= 8 ? token : token.slice(-8);
}

function rowToRegistration(row: MobilePushRegistrationRow): MobilePushRegistration {
  return {
    id: row.id,
    deviceId: row.device_id,
    platform: row.platform,
    appBundleId: row.app_bundle_id,
    apnsEnvironment: row.apns_environment,
    pushToken: row.push_token,
    authorizationStatus: row.authorization_status,
    appVersion: row.app_version,
    buildNumber: row.build_number,
    deviceModel: row.device_model,
    systemVersion: row.system_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function syncMobilePushRegistration(
  input: SyncMobilePushRegistrationInput,
): SyncMobilePushRegistrationResult {
  const database = writeDb();
  const now = Date.now();
  const deviceId = input.deviceId.trim();
  const platform = input.platform;
  const appBundleId = input.appBundleId.trim();
  const apnsEnvironment = input.apnsEnvironment;
  const authorizationStatus = input.authorizationStatus;
  const pushToken = input.pushToken?.trim() ? normalizeToken(input.pushToken) : null;

  if (!deviceId || !appBundleId) {
    throw new Error("deviceId and appBundleId are required");
  }

  if (!pushAllowed(authorizationStatus)) {
    database.query(
      `DELETE FROM mobile_push_registrations
       WHERE device_id = ?1
         AND platform = ?2
         AND app_bundle_id = ?3
         AND apns_environment = ?4`,
    ).run(deviceId, platform, appBundleId, apnsEnvironment);
    return { ok: true, registered: false, removed: true, token: null };
  }

  if (!pushToken) {
    return { ok: true, registered: false, removed: false, token: null };
  }

  database.query(
    `DELETE FROM mobile_push_registrations
     WHERE push_token = ?1
       AND NOT (
         device_id = ?2
         AND platform = ?3
         AND app_bundle_id = ?4
         AND apns_environment = ?5
       )`,
  ).run(pushToken, deviceId, platform, appBundleId, apnsEnvironment);

  const existing = database.query(
    `SELECT id, created_at
     FROM mobile_push_registrations
     WHERE device_id = ?1
       AND platform = ?2
       AND app_bundle_id = ?3
       AND apns_environment = ?4
     LIMIT 1`,
  ).get(deviceId, platform, appBundleId, apnsEnvironment) as
    | { id: string; created_at: number }
    | null;

  const id = existing?.id
    ?? `push-${deviceId}-${platform}-${appBundleId}-${apnsEnvironment}`.replace(/[^a-zA-Z0-9._-]+/g, "-");

  database.query(
    `INSERT INTO mobile_push_registrations (
       id,
       device_id,
       platform,
       app_bundle_id,
       apns_environment,
       push_token,
       authorization_status,
       app_version,
       build_number,
       device_model,
       system_version,
       created_at,
       updated_at
     ) VALUES (
       ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
     )
     ON CONFLICT(device_id, platform, app_bundle_id, apns_environment)
     DO UPDATE SET
       push_token = excluded.push_token,
       authorization_status = excluded.authorization_status,
       app_version = excluded.app_version,
       build_number = excluded.build_number,
       device_model = excluded.device_model,
       system_version = excluded.system_version,
       updated_at = excluded.updated_at`,
  ).run(
    id,
    deviceId,
    platform,
    appBundleId,
    apnsEnvironment,
    pushToken,
    authorizationStatus,
    input.appVersion?.trim() || null,
    input.buildNumber?.trim() || null,
    input.deviceModel?.trim() || null,
    input.systemVersion?.trim() || null,
    existing?.created_at ?? now,
    now,
  );

  return { ok: true, registered: true, removed: false, token: pushToken };
}

export async function syncMobilePushRegistrationWithRelay(
  input: SyncMobilePushRegistrationInput,
): Promise<SyncMobilePushRegistrationResult & { relayConfigured: boolean }> {
  const result = syncMobilePushRegistration(input);
  if (!resolvePushRelayConfig()) {
    return { ...result, relayConfigured: false };
  }
  await syncPushRelayRegistration({
    ...input,
    pushToken: result.token,
  });
  return { ...result, relayConfigured: true };
}

export function listMobilePushRegistrations(
  filters?: {
    deviceId?: string;
    platform?: MobilePushPlatform;
  },
): MobilePushRegistration[] {
  const database = writeDb();
  const where: string[] = [];
  const params: Array<string> = [];

  if (filters?.deviceId?.trim()) {
    where.push(`device_id = ?${params.length + 1}`);
    params.push(filters.deviceId.trim());
  }

  if (filters?.platform?.trim()) {
    where.push(`platform = ?${params.length + 1}`);
    params.push(filters.platform.trim());
  }

  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = database.query(
    `SELECT *
     FROM mobile_push_registrations
     ${clause}
     ORDER BY updated_at DESC, id ASC`,
  ).all(...params) as MobilePushRegistrationRow[];

  return rows.map(rowToRegistration);
}

export function listActiveMobilePushRegistrations(): MobilePushRegistration[] {
  return listMobilePushRegistrations().filter((registration) =>
    pushAllowed(registration.authorizationStatus)
      && registration.pushToken.trim().length > 0
  );
}

export function deleteMobilePushRegistrationByToken(pushToken: string): void {
  const token = normalizeToken(pushToken);
  if (!token) {
    return;
  }
  writeDb().query(
    `DELETE FROM mobile_push_registrations WHERE push_token = ?1`,
  ).run(token);
}

function base64UrlEncode(input: string | ArrayLike<number>): string {
  const buffer = typeof input === "string"
    ? Buffer.from(input, "utf8")
    : Buffer.from(Array.from(input));
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

type ApnsCredentials = {
  teamId: string;
  keyId: string;
  privateKeyPem: string;
};

function loadApnsCredentials(): ApnsCredentials | null {
  const teamId = process.env.OPENSCOUT_APNS_TEAM_ID?.trim();
  const keyId = process.env.OPENSCOUT_APNS_KEY_ID?.trim();
  const inlinePem = process.env.OPENSCOUT_APNS_PRIVATE_KEY?.trim();
  const inlineBase64 = process.env.OPENSCOUT_APNS_PRIVATE_KEY_BASE64?.trim();
  const path = process.env.OPENSCOUT_APNS_PRIVATE_KEY_PATH?.trim();

  let privateKeyPem = inlinePem ?? null;
  if (!privateKeyPem && inlineBase64) {
    privateKeyPem = Buffer.from(inlineBase64, "base64").toString("utf8");
  }
  if (!privateKeyPem && path) {
    privateKeyPem = readFileSync(path, "utf8");
  }

  if (!teamId || !keyId || !privateKeyPem) {
    return null;
  }

  return {
    teamId,
    keyId,
    privateKeyPem,
  };
}

function apnsJwt(credentials: ApnsCredentials): string {
  const cacheKey = [
    credentials.teamId,
    credentials.keyId,
    credentials.privateKeyPem,
  ].join("\u0000");
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (cachedApnsJwt && cachedApnsJwt.cacheKey === cacheKey && cachedApnsJwt.expiresAt > nowSeconds) {
    return cachedApnsJwt.token;
  }

  const header = base64UrlEncode(JSON.stringify({
    alg: "ES256",
    kid: credentials.keyId,
  }));
  const claims = base64UrlEncode(JSON.stringify({
    iss: credentials.teamId,
    iat: nowSeconds,
  }));
  const unsignedToken = `${header}.${claims}`;
  const privateKey = createPrivateKey(credentials.privateKeyPem);
  const signature = signWithKey("sha256", new TextEncoder().encode(unsignedToken), privateKey);
  const token = `${unsignedToken}.${base64UrlEncode(signature)}`;

  cachedApnsJwt = {
    cacheKey,
    token,
    expiresAt: nowSeconds + (50 * 60),
  };

  return token;
}

async function sendApnsAlertToRegistration(
  registration: MobilePushRegistration,
  alert: MobilePushAlert,
  sealed: string | null = null,
): Promise<ApnsSendOutcome> {
  const credentials = loadApnsCredentials();
  if (!credentials) {
    return {
      delivered: false,
      skipped: true,
      status: null,
      apnsId: null,
      reason: "missing_credentials",
    };
  }

  const authority = registration.apnsEnvironment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
  const jwt = apnsJwt(credentials);
  const isBackground = alert.delivery === "background";
  const payload = JSON.stringify({
    aps: isBackground
      ? { "content-available": 1 }
      : {
        alert: {
          title: alert.title,
          body: alert.body,
        },
        ...(alert.sound ? { sound: alert.sound } : {}),
        ...(alert.threadId ? { "thread-id": alert.threadId } : {}),
        ...(sealed && alert.notification
          ? { "mutable-content": 1, category: agentNotificationCategory(alert.notification) }
          : {}),
      },
    ...(alert.payload || sealed ? { scout: { ...alert.payload, ...(sealed ? { sealed } : {}) } } : {}),
  });

  return new Promise<ApnsSendOutcome>((resolve, reject) => {
    const client = connectHttp2(authority);

    client.once("error", reject);

    const request = client.request({
      ":method": "POST",
      ":path": `/3/device/${registration.pushToken}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": registration.appBundleId,
      "apns-push-type": isBackground ? "background" : "alert",
      "apns-priority": isBackground || alert.urgency === "silent" ? "5" : "10",
      ...(alert.collapseId ? { "apns-collapse-id": alert.collapseId } : {}),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload).toString(),
    });

    let status: number | null = null;
    let apnsId: string | null = null;
    const chunks: string[] = [];

    request.setEncoding("utf8");

    request.on("response", (headers) => {
      const responseStatus = headers[":status"];
      status = typeof responseStatus === "number" ? responseStatus : Number(responseStatus ?? 0);
      apnsId = typeof headers["apns-id"] === "string" ? headers["apns-id"] : null;
    });

    request.on("data", (chunk: string) => {
      chunks.push(chunk);
    });

    request.on("end", () => {
      client.close();
      const rawBody = chunks.join("");
      let reason: string | null = null;

      if (rawBody.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawBody) as { reason?: string };
          reason = parsed.reason?.trim() || null;
        } catch {
          reason = rawBody.trim();
        }
      }

      if (status === 200) {
        resolve({
          delivered: true,
          skipped: false,
          status,
          apnsId,
          reason: null,
        });
        return;
      }

      if (reason === "BadDeviceToken" || reason === "Unregistered") {
        deleteMobilePushRegistrationByToken(registration.pushToken);
      }

      resolve({
        delivered: false,
        skipped: false,
        status,
        apnsId,
        reason,
      });
    });

    request.on("error", (error) => {
      client.close();
      reject(error);
    });

    request.end(payload);
  });
}

// A relay that rejects our credential will reject the next alert too -- an
// expired mesh session does not heal on retry. That is the one relay failure
// worth falling through for. It must be the TRANSPORT's own refusal: a relay
// that accepted the alert and reported a per-device 403 has already delivered
// to everyone else, and falling through there would push to them twice.
function relayRejectedOurCredential(result: MobilePushBroadcastResult): boolean {
  return result.failures.some(
    failure => failure.deviceId === PUSH_RELAY_TRANSPORT_DEVICE_ID
      && (failure.status === 401 || failure.status === 403),
  );
}

// `loadApnsCredentials` reads OPENSCOUT_APNS_PRIVATE_KEY_PATH from disk and
// throws when it is missing. On the direct path that throw is caught per
// registration; here it would escape the whole broadcast, so ask the question
// without letting it.
function hasDirectApnsCredentials(): boolean {
  try {
    return loadApnsCredentials() !== null;
  } catch {
    return false;
  }
}

export async function broadcastApnsAlertToActiveMobileDevices(
  alert: MobilePushAlert,
): Promise<MobilePushBroadcastResult> {
  // Carried forward so a relay refusal is still reported even when the direct
  // path then delivers: silently succeeding is how a dead relay session stays
  // dead for weeks.
  let relayFailures: MobilePushBroadcastResult["failures"] = [];

  if (resolvePushRelayConfig()) {
    const relayResult = await broadcastPushRelayAlert(alert);
    if (!relayRejectedOurCredential(relayResult) || !hasDirectApnsCredentials()) {
      return relayResult;
    }
    relayFailures = relayResult.failures;
  }

  const registrations = listActiveMobilePushRegistrations();
  let deliveredCount = 0;
  let skippedCount = 0;
  let configMissing = false;
  const failures: MobilePushBroadcastResult["failures"] = [...relayFailures];
  const keys = alert.notification ? loadPushSealingKeys() : null;

  for (const registration of registrations) {
    try {
      const sealed = alert.notification && keys
        ? sealAgentNotificationForDevice(alert.notification, registration.deviceId, { keys })
        : null;
      const outcome = await sendApnsAlertToRegistration(registration, alert, sealed);
      if (outcome.delivered) {
        deliveredCount += 1;
        continue;
      }
      if (outcome.skipped) {
        skippedCount += 1;
        if (outcome.reason === "missing_credentials") {
          configMissing = true;
        }
        continue;
      }
      failures.push({
        deviceId: registration.deviceId,
        tokenSuffix: tokenSuffix(registration.pushToken),
        status: outcome.status,
        reason: outcome.reason,
      });
    } catch (error) {
      failures.push({
        deviceId: registration.deviceId,
        tokenSuffix: tokenSuffix(registration.pushToken),
        status: null,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    attemptedCount: registrations.length,
    deliveredCount,
    skippedCount,
    failedCount: failures.length,
    configMissing,
    failures,
  };
}

// ---------------------------------------------------------------------------
// Live Activity pushes
//
// The phone's Live Activity (`ScoutWorkAttributes`) shows how many agents are
// working, how many are asking, and one headline. While the app is suspended
// it can't read that itself, so the host pushes the summary to the activity's
// ActivityKit push token. Content-state is plain JSON by Apple's design: the
// widget renders it directly and no extension can decrypt it first.
//
// A phone registers its token with the sessions and runs it tracks: the ones
// the operator engaged from the phone or chose to follow. The host then pushes
// about those only. A token without that list comes from an older app and
// still gets the whole-host summary, but never a remote start.
// ---------------------------------------------------------------------------

/** "update" tokens address one running activity; "start" tokens can start one. */
export type LiveActivityTokenKind = "update" | "start";

/**
 * One session or run a phone tracks. Any id that matches is enough: `flightId`
 * names one run, `conversationId` a Scout thread, and `sessionId` a harness
 * session, with its `harness` when the phone knows it.
 */
export type LiveActivityTrackedItem = {
  flightId?: string;
  conversationId?: string;
  sessionId?: string;
  harness?: string;
};

export const LIVE_ACTIVITY_MAX_TRACKED_ITEMS = 32;

export type LiveActivityPushToken = {
  id: string;
  deviceId: string;
  kind: LiveActivityTokenKind;
  activityId: string | null;
  appBundleId: string;
  apnsEnvironment: MobilePushEnvironment;
  pushToken: string;
  /** What this phone tracks here; null when the app sent no list. */
  tracked: LiveActivityTrackedItem[] | null;
  /** Another host pushes to the same activity, so this one must not end it. */
  shared: boolean;
  updatedAt: number;
};

export type SyncLiveActivityPushTokenInput = {
  deviceId: string;
  kind: LiveActivityTokenKind;
  appBundleId: string;
  apnsEnvironment: MobilePushEnvironment;
  /** Null or empty removes the device's token of this kind. */
  pushToken?: string | null;
  activityId?: string | null;
  /** Limits pushes to these items. Omitted by apps that predate the filter. */
  tracked?: readonly LiveActivityTrackedItem[] | null;
  shared?: boolean;
};

/**
 * The same summary the phone derives for `ScoutWorkAttributes.ContentState`.
 * Times are epoch milliseconds here; `liveActivityContentState` converts them
 * to the phone's encoding. Nothing working and nothing asking is the settled
 * state: the last headline, shown for a moment before the activity goes.
 */
export type ScoutWorkActivityState = {
  working: number;
  asking: number;
  headline: string;
  detail: string;
  harness: string | null;
  since: number | null;
  readAt: number;
};

export type LiveActivityPushOptions = {
  /** The tokens to push to. Defaults to `liveActivityPushTargets()`. */
  tokens?: readonly LiveActivityPushToken[];
  /** 10 for something the operator should see now (a new ask); 5 otherwise. */
  priority?: 5 | 10;
  /** Shown when a start token starts a new activity. Required by APNs for "start". */
  startAlert?: { title: string; body: string };
  now?: number;
};

export type LiveActivityPushEvent = "start" | "update" | "end";

const LIVE_ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS live_activity_push_tokens (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  activity_id TEXT,
  app_bundle_id TEXT NOT NULL,
  apns_environment TEXT NOT NULL,
  push_token TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  tracked_json TEXT,
  shared INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_activity_push_tokens_device_kind
  ON live_activity_push_tokens (device_id, kind, app_bundle_id, apns_environment);
CREATE TABLE IF NOT EXISTS live_activity_counts (
  id INTEGER PRIMARY KEY, starts INTEGER NOT NULL, updates INTEGER NOT NULL
);
INSERT OR IGNORE INTO live_activity_counts
  SELECT 1, count(*) FILTER (WHERE kind='start'), count(*) FILTER (WHERE kind='update')
  FROM live_activity_push_tokens
  WHERE NOT EXISTS (SELECT 1 FROM live_activity_counts WHERE id=1);
CREATE TRIGGER IF NOT EXISTS live_activity_added AFTER INSERT ON live_activity_push_tokens BEGIN
  UPDATE live_activity_counts SET starts=starts+(NEW.kind='start'), updates=updates+(NEW.kind='update') WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS live_activity_removed AFTER DELETE ON live_activity_push_tokens BEGIN
  UPDATE live_activity_counts SET starts=starts-(OLD.kind='start'), updates=updates-(OLD.kind='update') WHERE id=1;
END;
`;

/** Seconds between the Unix epoch and Foundation's reference date (2001-01-01). */
const FOUNDATION_REFERENCE_DATE_OFFSET_SECONDS = 978_307_200;
/** Matches the phone's own stale window for the activity. */
const LIVE_ACTIVITY_STALE_AFTER_MS = 15 * 60 * 1000;
/** How long the settled state stays on the Lock Screen. */
const LIVE_ACTIVITY_SETTLED_MS = 5 * 60 * 1000;
/** A start token is spent until the phone registers the new activity's token. */
const LIVE_ACTIVITY_START_RETRY_MS = 10 * 60 * 1000;
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "ScoutWorkAttributes";

const liveActivityStartSentAt = new Map<string, number>();

const initializedActivityDbs = new WeakSet<Database>();
function liveActivityDb(): Database {
  const database = writeDb();
  if (!initializedActivityDbs.has(database)) {
    database.transaction(() => {
      database.exec(LIVE_ACTIVITY_SCHEMA);
      // A table made before the tracked-items filter.
      const columns = new Set(
        (database.query("PRAGMA table_info(live_activity_push_tokens)").all() as Array<{ name: string }>).map((column) => column.name),
      );
      if (!columns.has("tracked_json")) database.exec("ALTER TABLE live_activity_push_tokens ADD COLUMN tracked_json TEXT");
      if (!columns.has("shared")) database.exec("ALTER TABLE live_activity_push_tokens ADD COLUMN shared INTEGER NOT NULL DEFAULT 0");
    }).immediate();
    initializedActivityDbs.add(database);
  }
  return database;
}

type LiveActivityPushTokenRow = {
  id: string;
  device_id: string;
  kind: LiveActivityTokenKind;
  activity_id: string | null;
  app_bundle_id: string;
  apns_environment: MobilePushEnvironment;
  push_token: string;
  updated_at: number;
  tracked_json: string | null;
  shared: number;
};

const TRACKED_ITEM_KEYS = ["flightId", "conversationId", "sessionId", "harness"] as const;

/** Trims ids and drops items that name nothing to match. */
export function normalizeLiveActivityTrackedItems(
  items: readonly LiveActivityTrackedItem[],
): LiveActivityTrackedItem[] {
  return items.flatMap((item) => {
    const clean: LiveActivityTrackedItem = {};
    for (const key of TRACKED_ITEM_KEYS) {
      const value = item[key];
      if (typeof value === "string" && value.trim()) clean[key] = value.trim();
    }
    return clean.flightId || clean.conversationId || clean.sessionId ? [clean] : [];
  }).slice(0, LIVE_ACTIVITY_MAX_TRACKED_ITEMS);
}

function parseTrackedItems(json: string | null): LiveActivityTrackedItem[] | null {
  if (json === null) return null;
  try {
    const items: unknown = JSON.parse(json);
    // A list that can't be read tracks nothing; it never widens to everything.
    return Array.isArray(items) ? normalizeLiveActivityTrackedItems(items.filter((item) => item && typeof item === "object")) : [];
  } catch {
    return [];
  }
}

function rowToLiveActivityToken(row: LiveActivityPushTokenRow): LiveActivityPushToken {
  return {
    id: row.id,
    deviceId: row.device_id,
    kind: row.kind,
    activityId: row.activity_id,
    appBundleId: row.app_bundle_id,
    apnsEnvironment: row.apns_environment,
    pushToken: row.push_token,
    tracked: parseTrackedItems(row.tracked_json),
    shared: row.shared !== 0,
    updatedAt: row.updated_at,
  };
}

export function syncLiveActivityPushToken(
  input: SyncLiveActivityPushTokenInput,
): { ok: true; registered: boolean; removed: boolean } {
  const database = liveActivityDb();
  const deviceId = input.deviceId.trim();
  const appBundleId = input.appBundleId.trim();
  if (!deviceId || !appBundleId) {
    throw new Error("deviceId and appBundleId are required");
  }
  if (input.kind !== "update" && input.kind !== "start") {
    throw new Error(`unknown Live Activity token kind: ${String(input.kind)}`);
  }
  const pushToken = input.pushToken?.trim() ? normalizeToken(input.pushToken) : null;
  if (!pushToken) {
    database.query(
      `DELETE FROM live_activity_push_tokens
       WHERE device_id = ?1 AND kind = ?2 AND app_bundle_id = ?3 AND apns_environment = ?4`,
    ).run(deviceId, input.kind, appBundleId, input.apnsEnvironment);
    return { ok: true, registered: false, removed: true };
  }
  if (input.kind === "update") {
    // The phone now has a running activity; a start push would make a second.
    liveActivityStartSentAt.delete(deviceId);
  }
  const id = `la-${deviceId}-${input.kind}-${appBundleId}-${input.apnsEnvironment}`
    .replace(/[^a-zA-Z0-9._-]+/g, "-");
  database.query(
    `INSERT INTO live_activity_push_tokens (
       id, device_id, kind, activity_id, app_bundle_id, apns_environment, push_token, updated_at, tracked_json, shared
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT(device_id, kind, app_bundle_id, apns_environment)
     DO UPDATE SET
       activity_id = excluded.activity_id,
       push_token = excluded.push_token,
       updated_at = excluded.updated_at,
       tracked_json = excluded.tracked_json,
       shared = excluded.shared`,
  ).run(
    id,
    deviceId,
    input.kind,
    input.activityId?.trim() || null,
    appBundleId,
    input.apnsEnvironment,
    pushToken,
    Date.now(),
    input.tracked ? JSON.stringify(normalizeLiveActivityTrackedItems(input.tracked)) : null,
    input.shared ? 1 : 0,
  );
  return { ok: true, registered: true, removed: false };
}

export function hasLiveActivityPushTokens(database = liveActivityDb()): boolean {
  return !!database.query("SELECT 1 FROM live_activity_counts WHERE id=1 AND (starts>0 OR updates>0) LIMIT 1").get();
}

export function liveActivityTargetCounts(database = liveActivityDb()) {
  return database.query(
    "SELECT starts AS liveActivityStartTargets, updates AS liveActivityUpdateTargets FROM live_activity_counts WHERE id=1 LIMIT 1",
  ).get() as { liveActivityStartTargets: number; liveActivityUpdateTargets: number };
}

export function listLiveActivityPushTokens(): LiveActivityPushToken[] {
  const rows = liveActivityDb().query(
    `SELECT id, device_id, kind, activity_id, app_bundle_id, apns_environment, push_token, updated_at, tracked_json, shared
     FROM live_activity_push_tokens ORDER BY updated_at DESC, id ASC LIMIT 200`,
  ).all() as LiveActivityPushTokenRow[];
  return rows.map(rowToLiveActivityToken);
}

function deleteLiveActivityPushToken(id: string): void {
  liveActivityDb().query(`DELETE FROM live_activity_push_tokens WHERE id = ?1`).run(id);
}

function foundationDateSeconds(epochMs: number): number {
  return epochMs / 1000 - FOUNDATION_REFERENCE_DATE_OFFSET_SECONDS;
}

/**
 * `ScoutWorkAttributes.ContentState` as the phone's default JSONDecoder reads
 * it: the Codable keys, with dates as seconds since 2001-01-01.
 */
export function liveActivityContentState(state: ScoutWorkActivityState): Record<string, unknown> {
  return {
    working: Math.max(0, Math.trunc(state.working)),
    asking: Math.max(0, Math.trunc(state.asking)),
    headline: state.headline,
    detail: state.detail,
    ...(state.harness ? { harness: state.harness } : {}),
    ...(state.since !== null ? { since: foundationDateSeconds(state.since) } : {}),
    readAt: foundationDateSeconds(state.readAt),
  };
}

/** True when the two would render the same; `readAt` alone is not a change. */
export function sameLiveActivityContent(
  a: ScoutWorkActivityState | null,
  b: ScoutWorkActivityState | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.working === b.working
    && a.asking === b.asking
    && a.headline === b.headline
    && a.detail === b.detail
    && (a.harness ?? null) === (b.harness ?? null)
    && (a.since ?? null) === (b.since ?? null);
}

export function liveActivityApnsPayload(input: {
  event: LiveActivityPushEvent;
  state: ScoutWorkActivityState | null;
  now: number;
  alert?: { title: string; body: string } | null;
}): Record<string, unknown> {
  const nowSeconds = Math.floor(input.now / 1000);
  const aps: Record<string, unknown> = {
    timestamp: nowSeconds,
    event: input.event,
  };
  if (input.state) {
    aps["content-state"] = liveActivityContentState(input.state);
  }
  if (input.event === "end") {
    aps["dismissal-date"] = input.state
      ? Math.floor((input.now + LIVE_ACTIVITY_SETTLED_MS) / 1000)
      : nowSeconds;
  } else {
    aps["stale-date"] = Math.floor((input.now + LIVE_ACTIVITY_STALE_AFTER_MS) / 1000);
  }
  if (input.event === "start") {
    aps["attributes-type"] = LIVE_ACTIVITY_ATTRIBUTES_TYPE;
    aps.attributes = {};
  }
  if (input.alert) {
    aps.alert = { title: input.alert.title, body: input.alert.body };
  }
  return { aps };
}

type LiveActivityTarget = {
  token: LiveActivityPushToken;
  event: LiveActivityPushEvent;
};

/**
 * One token per phone: its running activity if it has one, otherwise a start
 * token that says what the phone tracks. A start token without that list would
 * open an activity for any run on this host, so it is never used.
 */
export function liveActivityPushTargets(): LiveActivityPushToken[] {
  const byDevice = new Map<string, LiveActivityPushToken>();
  for (const token of listLiveActivityPushTokens()) {
    if (token.kind === "start" && !token.tracked?.length) continue;
    const current = byDevice.get(token.deviceId);
    if (!current || (current.kind === "start" && token.kind === "update")) byDevice.set(token.deviceId, token);
  }
  return [...byDevice.values()];
}

/** Nothing is working or asking: the state only says what finished. */
function isSettled(state: ScoutWorkActivityState): boolean {
  return state.working <= 0 && state.asking <= 0;
}

function liveActivityTarget(
  token: LiveActivityPushToken,
  state: ScoutWorkActivityState | null,
  now: number,
): LiveActivityTarget | null {
  const live = state !== null && !isSettled(state);
  if (token.kind === "update") {
    if (live) return { token, event: "update" };
    // Another host may still be working for this activity. Show what finished
    // here, but leave ending it to the phone.
    if (token.shared) return state ? { token, event: "update" } : null;
    return { token, event: "end" };
  }
  if (!live || !token.tracked?.length) return null;
  const lastStart = liveActivityStartSentAt.get(token.deviceId);
  if (lastStart !== undefined && now - lastStart < LIVE_ACTIVITY_START_RETRY_MS) return null;
  return { token, event: "start" };
}

function defaultStartAlert(state: ScoutWorkActivityState): { title: string; body: string } {
  if (state.asking > 0) {
    return { title: "Scout", body: state.asking === 1 ? "An agent is asking for input." : `${state.asking} agents are asking for input.` };
  }
  return { title: "Scout", body: state.working === 1 ? "An agent is working." : `${state.working} agents are working.` };
}

/**
 * Sends `state` to Live Activities on the paired phones: an update to a
 * running activity, an end when nothing is working or asking, or a start where
 * the phone has only a push-to-start token with tracked items. Ending with a
 * settled state leaves it up for a few minutes; ending with null clears the
 * activity at once. Goes through the Push Relay when one is configured,
 * otherwise straight to APNs.
 */
export async function sendLiveActivityPush(
  state: ScoutWorkActivityState | null,
  options: LiveActivityPushOptions = {},
): Promise<MobilePushBroadcastResult> {
  const now = options.now ?? Date.now();
  const targets = (options.tokens ?? liveActivityPushTargets())
    .map((token) => liveActivityTarget(token, state, now))
    .filter((target) => target !== null);
  const relay = resolvePushRelayConfig();
  let deliveredCount = 0;
  let skippedCount = 0;
  let configMissing = false;
  let rateLimited: Pick<MobilePushBroadcastResult, "retryAfterSeconds" | "rateLimitWindow"> | null = null;
  const failures: MobilePushBroadcastResult["failures"] = [];

  for (const target of targets) {
    const priority = target.event === "start" ? 10 : options.priority ?? 5;
    const alert = target.event === "start" && state
      ? options.startAlert ?? defaultStartAlert(state)
      : null;
    const payload = liveActivityApnsPayload({ event: target.event, state, now, alert });
    try {
      const outcome = relay
        ? await postLiveActivityViaRelay(relay, target, payload, priority)
        : await postLiveActivityDirect(target.token, payload, priority);
      if (outcome.rateLimited) {
        rateLimited = { retryAfterSeconds: outcome.retryAfterSeconds ?? null, rateLimitWindow: outcome.window ?? null };
      }
      if (outcome.delivered) {
        deliveredCount += 1;
        if (target.event === "start") liveActivityStartSentAt.set(target.token.deviceId, now);
        if (target.event === "end") deleteLiveActivityPushToken(target.token.id);
        continue;
      }
      if (outcome.skipped) {
        skippedCount += 1;
        if (outcome.reason === "missing_credentials") configMissing = true;
        continue;
      }
      if (outcome.reason === "BadDeviceToken" || outcome.reason === "Unregistered" || outcome.status === 410) {
        deleteLiveActivityPushToken(target.token.id);
      }
      failures.push({
        deviceId: target.token.deviceId,
        tokenSuffix: tokenSuffix(target.token.pushToken),
        status: outcome.status,
        reason: outcome.reason,
      });
      if (outcome.rateLimited) break;
    } catch (error) {
      failures.push({
        deviceId: target.token.deviceId,
        tokenSuffix: tokenSuffix(target.token.pushToken),
        status: null,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    attemptedCount: targets.length,
    deliveredCount,
    skippedCount,
    failedCount: failures.length,
    configMissing,
    ...(rateLimited ? { rateLimited: true, ...rateLimited } : {}),
    failures,
  };
}

type LiveActivitySendOutcome = ApnsSendOutcome & {
  rateLimited?: boolean;
  retryAfterSeconds?: number | null;
  window?: string | null;
};

async function postLiveActivityViaRelay(
  config: PushRelayConfig,
  target: LiveActivityTarget,
  payload: Record<string, unknown>,
  priority: 5 | 10,
): Promise<LiveActivitySendOutcome> {
  const aps = payload.aps as Record<string, unknown>;
  const response = await fetchPushRelay("POST", "/v1/push/live-activity", {
    meshId: config.meshId ?? undefined,
    deviceId: target.token.deviceId,
    activityToken: target.token.pushToken,
    event: target.event,
    priority,
    timestamp: aps.timestamp,
    ...(aps["content-state"] ? { contentState: aps["content-state"] } : {}),
    ...(aps["stale-date"] !== undefined ? { staleDate: aps["stale-date"] } : {}),
    ...(aps["dismissal-date"] !== undefined ? { dismissalDate: aps["dismissal-date"] } : {}),
    ...(aps.alert ? { alert: aps.alert } : {}),
  });
  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");
    return {
      delivered: false,
      skipped: false,
      status: 429,
      apnsId: null,
      reason: await response.text().catch(() => "") || "HTTP 429",
      rateLimited: true,
      retryAfterSeconds: retryAfter ? Number.parseInt(retryAfter, 10) || null : null,
      window: response.headers.get("x-ratelimit-window"),
    };
  }
  const body = await response.json().catch(() => ({})) as {
    delivered?: boolean;
    status?: number | null;
    reason?: string | null;
    apnsId?: string | null;
    error?: string;
  };
  if (!response.ok) {
    return {
      delivered: false,
      skipped: false,
      status: response.status,
      apnsId: null,
      reason: body.error ?? `HTTP ${response.status}`,
    };
  }
  return {
    delivered: body.delivered === true,
    skipped: false,
    status: body.status ?? null,
    apnsId: body.apnsId ?? null,
    reason: body.reason ?? null,
  };
}

async function postLiveActivityDirect(
  token: LiveActivityPushToken,
  payload: Record<string, unknown>,
  priority: 5 | 10,
): Promise<LiveActivitySendOutcome> {
  let credentials: ApnsCredentials | null;
  try {
    credentials = loadApnsCredentials();
  } catch {
    credentials = null;
  }
  if (!credentials) {
    return { delivered: false, skipped: true, status: null, apnsId: null, reason: "missing_credentials" };
  }
  const authority = token.apnsEnvironment === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
  const body = JSON.stringify(payload);
  const jwt = apnsJwt(credentials);

  return new Promise<LiveActivitySendOutcome>((resolve, reject) => {
    const client = connectHttp2(authority);
    client.once("error", reject);
    const request = client.request({
      ":method": "POST",
      ":path": `/3/device/${token.pushToken}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": `${token.appBundleId}.push-type.liveactivity`,
      "apns-push-type": "liveactivity",
      "apns-priority": String(priority),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body).toString(),
    });
    let status: number | null = null;
    let apnsId: string | null = null;
    const chunks: string[] = [];
    request.setEncoding("utf8");
    request.on("response", (headers) => {
      const responseStatus = headers[":status"];
      status = typeof responseStatus === "number" ? responseStatus : Number(responseStatus ?? 0);
      apnsId = typeof headers["apns-id"] === "string" ? headers["apns-id"] : null;
    });
    request.on("data", (chunk: string) => chunks.push(chunk));
    request.on("end", () => {
      client.close();
      const raw = chunks.join("").trim();
      let reason: string | null = null;
      if (raw) {
        try {
          reason = (JSON.parse(raw) as { reason?: string }).reason?.trim() || null;
        } catch {
          reason = raw;
        }
      }
      resolve({ delivered: status === 200, skipped: false, status, apnsId, reason: status === 200 ? null : reason });
    });
    request.on("error", (error) => {
      client.close();
      reject(error);
    });
    request.end(body);
  });
}

/** Test hook: forget which phones were already sent a start push. */
export function resetLiveActivityStartsForTests(): void {
  liveActivityStartSentAt.clear();
}
