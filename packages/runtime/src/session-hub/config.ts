import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { readMeshBridgeCredential, type MeshBridgeCredentialOptions } from "../mesh-bridge-credential.js";
import { nodeKeyId, readNodeIdentity } from "../node-identity.js";
import { assertTestIsolatedUserData, resolveOpenScoutStateDirectory } from "../support-paths.js";

export const SESSION_HUB_CONFIG_FILE = "hub.json";

export const SESSION_HUB_CONSENT_ITEMS = [
  "session-events",
  "allowlisted-artifacts",
  "remote-commands",
] as const;

export const SESSION_HUB_SHADOW_REF_CONSENT_ITEM = "git-shadow-refs" as const;

export interface SessionHubConfig {
  version: 1;
  hubUrl: string;
  spaceId: string;
  hostId: string;
  hostLabel: string;
  ownerId?: string;
  enabled: boolean;
  shadowRefs: boolean;
  consentAcceptedAt: string;
  acceptedItems: string[];
  updatedAt: string;
}

export interface SessionHubPathOptions {
  supportDirectory?: string;
  env?: Record<string, string | undefined>;
}

export interface SessionHubCredentialResolution {
  token: string;
  source: "env" | "mesh-bridge";
  relayOrigin?: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function resolveSessionHubSupportDirectory(options: SessionHubPathOptions = {}): string {
  if (options.supportDirectory?.trim()) {
    return options.supportDirectory.trim();
  }
  return resolveOpenScoutStateDirectory(options.env ?? process.env);
}

export function resolveSessionHubConfigPath(options: SessionHubPathOptions = {}): string {
  return join(resolveSessionHubSupportDirectory(options), SESSION_HUB_CONFIG_FILE);
}

export function resolveSessionHubRuntimeDir(options: SessionHubPathOptions = {}): string {
  return join(resolveSessionHubSupportDirectory(options), "session-hub");
}

export function resolveSessionHubSocketPath(options: SessionHubPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPENSCOUT_SESSION_HUB_SOCKET?.trim();
  if (override) return override;
  return join(resolveSessionHubSupportDirectory(options), "hub-ingest.sock");
}

export function resolveSessionHubSpoolDir(options: SessionHubPathOptions = {}): string {
  return join(resolveSessionHubRuntimeDir(options), "spool");
}

export function normalizeSessionHubUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Hub URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid hub URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Hub URL must not contain embedded credentials.");
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error("Hub URL must use https:// (plain http:// is allowed only for loopback addresses).");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Hub URL must not include query parameters or fragments.");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

export function toSessionHubWsUrl(hubUrl: string, sessionId: string): string {
  const normalized = normalizeSessionHubUrl(hubUrl);
  const parsed = new URL(normalized);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v1/hub/runner/${encodeURIComponent(sessionId)}`;
  return parsed.toString();
}

export function sessionHubEventsHttpUrl(hubUrl: string, sessionId: string): string {
  const normalized = normalizeSessionHubUrl(hubUrl);
  return `${normalized}/v1/hub/sessions/${encodeURIComponent(sessionId)}/events`;
}

export function sessionHubArtifactsReserveUrl(hubUrl: string, sessionId: string): string {
  const normalized = normalizeSessionHubUrl(hubUrl);
  return `${normalized}/v1/hub/sessions/${encodeURIComponent(sessionId)}/artifacts/reserve`;
}

export function defaultConsentItems(shadowRefs: boolean): string[] {
  return shadowRefs
    ? [...SESSION_HUB_CONSENT_ITEMS, SESSION_HUB_SHADOW_REF_CONSENT_ITEM]
    : [...SESSION_HUB_CONSENT_ITEMS];
}

export function defaultSessionHubHostLabel(): string {
  return (hostname().trim() || "local-host").replace(/\.local$/i, "");
}

export function resolveDefaultSessionHubHostIdentity(options: SessionHubPathOptions = {}) {
  const identity = readNodeIdentity(resolveSessionHubSupportDirectory(options), { env: options.env });
  if (!identity) throw new Error("No Scout node identity found. Start this instance's runtime before joining Session Hub.");
  return { hostId: nodeKeyId(identity.publicKey), hostLabel: defaultSessionHubHostLabel() };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseSessionHubConfig(raw: unknown): SessionHubConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isNonEmptyString(record.hubUrl)) return null;
  if (!isNonEmptyString(record.spaceId)) return null;
  if (!isNonEmptyString(record.hostId)) return null;
  if (!isNonEmptyString(record.hostLabel)) return null;
  if (typeof record.enabled !== "boolean") return null;
  if (typeof record.shadowRefs !== "boolean") return null;
  if (!isNonEmptyString(record.consentAcceptedAt)) return null;
  if (!Array.isArray(record.acceptedItems) || !record.acceptedItems.every((item) => typeof item === "string")) {
    return null;
  }

  let hubUrl: string;
  try {
    hubUrl = normalizeSessionHubUrl(record.hubUrl);
  } catch {
    return null;
  }

  return {
    version: 1,
    hubUrl,
    spaceId: record.spaceId.trim(),
    hostId: record.hostId.trim(),
    hostLabel: record.hostLabel.trim(),
    ...(isNonEmptyString(record.ownerId) ? { ownerId: record.ownerId.trim() } : {}),
    enabled: record.enabled,
    shadowRefs: record.shadowRefs,
    consentAcceptedAt: record.consentAcceptedAt.trim(),
    acceptedItems: [...record.acceptedItems],
    updatedAt: isNonEmptyString(record.updatedAt) ? record.updatedAt.trim() : record.consentAcceptedAt.trim(),
  };
}

export function loadSessionHubConfig(options: SessionHubPathOptions = {}): SessionHubConfig | null {
  const path = resolveSessionHubConfigPath(options);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parseSessionHubConfig(raw);
  } catch {
    return null;
  }
}

function hasExplicitIsolationOverride(options: SessionHubPathOptions): boolean {
  if (options.supportDirectory?.trim()) return true;
  const env = options.env;
  if (!env) return false;
  return Boolean(
    env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || env.OPENSCOUT_STATE_DIR?.trim()
    || env.OPENSCOUT_HOME?.trim()
    || env.SCOUT_HOME?.trim(),
  );
}

export function saveSessionHubConfig(
  config: Omit<SessionHubConfig, "version" | "updatedAt"> & { version?: 1; updatedAt?: string },
  options: SessionHubPathOptions = {},
): SessionHubConfig {
  if (!hasExplicitIsolationOverride(options)) {
    assertTestIsolatedUserData("save session hub configuration", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const normalized: SessionHubConfig = {
    version: 1,
    hubUrl: normalizeSessionHubUrl(config.hubUrl),
    spaceId: config.spaceId.trim(),
    hostId: config.hostId.trim(),
    hostLabel: config.hostLabel.trim(),
    ...(config.ownerId?.trim() ? { ownerId: config.ownerId.trim() } : {}),
    enabled: config.enabled,
    shadowRefs: config.shadowRefs,
    consentAcceptedAt: config.consentAcceptedAt.trim(),
    acceptedItems: [...config.acceptedItems],
    updatedAt: config.updatedAt?.trim() || new Date().toISOString(),
  };
  const path = resolveSessionHubConfigPath(options);
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, path);
  return normalized;
}

export function removeSessionHubConfig(options: SessionHubPathOptions = {}): boolean {
  if (!hasExplicitIsolationOverride(options)) {
    assertTestIsolatedUserData("remove session hub configuration", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const path = resolveSessionHubConfigPath(options);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export async function resolveSessionHubCredential(
  options: SessionHubPathOptions & Partial<Omit<MeshBridgeCredentialOptions, "supportDirectory">> = {},
): Promise<SessionHubCredentialResolution | null> {
  const env = options.env ?? process.env;
  const envToken = env.OPENSCOUT_HUB_TOKEN?.trim();
  if (envToken) {
    return { token: envToken, source: "env" };
  }
  const supportDirectory = resolveSessionHubSupportDirectory(options);
  const token = await readMeshBridgeCredential({
    supportDirectory,
    platform: options.platform,
    readKeychain: options.readKeychain,
    now: options.now,
  });
  if (!token) return null;
  return { token, source: "mesh-bridge" };
}
