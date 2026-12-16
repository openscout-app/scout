// What this host knows about its Scout account, in one local file.
//
// `<supportDirectory>/account.json` (mode 0600) records the account login, the
// last plan check, and whether this host holds an account key, a host fleet
// enrollment, and a desktop connection. It records presence and metadata only:
// the download key (`osdist_`), the host fleet credential (`osbr_`) and any
// desktop session token stay in their own stores and never reach this file.
//
// Reading and writing make no network request. The CLI updates the record when
// `scout auth login` and `scout auth logout` change a credential; the apps read
// it to show who is signed in without asking the network or a credential store.
//
// Hosts that only have the older `<supportDirectory>/web/account.json` cache
// (`{ login, plan, checkedAt }`) keep their login and plan: the reader falls
// back to it read-only, and the next write moves it into `account.json`.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const LOCAL_ACCOUNT_RECORD_SCHEMA = "scout.local.account/v1";

export type LocalAccountPlan = "Solo" | "Pro";

export type LocalAccountRecord = {
  schema: typeof LOCAL_ACCOUNT_RECORD_SCHEMA;
  updatedAt: string;
  login: string | null;
  plan: LocalAccountPlan | null;
  checkedAt: string | null;
  accountKey: {
    present: boolean;
    where: string | null;
    label: string | null;
  };
  host: {
    enrolled: boolean;
    node: string | null;
    relayUrl: string | null;
    credentialId: string | null;
  };
  desktop: {
    connected: boolean;
    computerId: string | null;
    label: string | null;
  };
};

/** A partial update. Each section merges field by field; omitted fields keep their value. */
export type LocalAccountRecordPatch = {
  login?: string | null;
  plan?: LocalAccountPlan | null;
  checkedAt?: string | null;
  accountKey?: Partial<LocalAccountRecord["accountKey"]>;
  host?: Partial<LocalAccountRecord["host"]>;
  desktop?: Partial<LocalAccountRecord["desktop"]>;
};

export type LocalAccountRecordOptions = {
  now?: () => Date;
};

/** Secret prefixes that must never be written into the record. */
const SECRET_PREFIXES = ["osdist_", "osbr_"] as const;

export const CLEARED_LOCAL_ACCOUNT_KEY: LocalAccountRecord["accountKey"] = Object.freeze({
  present: false,
  where: null,
  label: null,
});

export const CLEARED_LOCAL_ACCOUNT_HOST: LocalAccountRecord["host"] = Object.freeze({
  enrolled: false,
  node: null,
  relayUrl: null,
  credentialId: null,
});

export const CLEARED_LOCAL_ACCOUNT_DESKTOP: LocalAccountRecord["desktop"] = Object.freeze({
  connected: false,
  computerId: null,
  label: null,
});

export function localAccountRecordPath(supportDirectory: string): string {
  return join(supportDirectory, "account.json");
}

/** The older login and plan cache the web server wrote; read-only here. */
export function legacyLocalAccountRecordPath(supportDirectory: string): string {
  return join(supportDirectory, "web", "account.json");
}

export function emptyLocalAccountRecord(now: Date = new Date()): LocalAccountRecord {
  return {
    schema: LOCAL_ACCOUNT_RECORD_SCHEMA,
    updatedAt: now.toISOString(),
    login: null,
    plan: null,
    checkedAt: null,
    accountKey: { ...CLEARED_LOCAL_ACCOUNT_KEY },
    host: { ...CLEARED_LOCAL_ACCOUNT_HOST },
    desktop: { ...CLEARED_LOCAL_ACCOUNT_DESKTOP },
  };
}

/** True when the record says nothing is connected: no key, no host enrollment, no desktop. */
export function isLocalAccountRecordDisconnected(record: LocalAccountRecord): boolean {
  return !record.accountKey.present && !record.host.enrolled && !record.desktop.connected;
}

function looksLikeSecret(value: string): boolean {
  return SECRET_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/** A non-empty string that is not a secret, or null. */
function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || looksLikeSecret(trimmed)) return null;
  return trimmed;
}

function plan(value: unknown): LocalAccountPlan | null {
  return value === "Solo" || value === "Pro" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAccountKey(value: unknown): LocalAccountRecord["accountKey"] {
  const raw = isObject(value) ? value : {};
  return { present: raw.present === true, where: text(raw.where), label: text(raw.label) };
}

function normalizeHost(value: unknown): LocalAccountRecord["host"] {
  const raw = isObject(value) ? value : {};
  return {
    enrolled: raw.enrolled === true,
    node: text(raw.node),
    relayUrl: text(raw.relayUrl),
    credentialId: text(raw.credentialId),
  };
}

function normalizeDesktop(value: unknown): LocalAccountRecord["desktop"] {
  const raw = isObject(value) ? value : {};
  return { connected: raw.connected === true, computerId: text(raw.computerId), label: text(raw.label) };
}

function normalizeRecord(value: unknown, fallbackUpdatedAt: string): LocalAccountRecord | null {
  if (!isObject(value) || value.schema !== LOCAL_ACCOUNT_RECORD_SCHEMA) return null;
  return {
    schema: LOCAL_ACCOUNT_RECORD_SCHEMA,
    updatedAt: text(value.updatedAt) ?? fallbackUpdatedAt,
    login: text(value.login),
    plan: plan(value.plan),
    checkedAt: text(value.checkedAt),
    accountKey: normalizeAccountKey(value.accountKey),
    host: normalizeHost(value.host),
    desktop: normalizeDesktop(value.desktop),
  };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The legacy cache only knew the login and the last plan check. It cannot say
 * whether a key is still saved, so the record it yields claims no key: a reader
 * that needs presence asks the key store.
 */
function readLegacyRecord(supportDirectory: string): LocalAccountRecord | null {
  const raw = readJson(legacyLocalAccountRecordPath(supportDirectory));
  if (!isObject(raw)) return null;
  const checkedAt = text(raw.checkedAt);
  return {
    ...emptyLocalAccountRecord(new Date(0)),
    updatedAt: checkedAt ?? new Date(0).toISOString(),
    login: text(raw.login),
    plan: plan(raw.plan),
    checkedAt,
  };
}

/**
 * Reads `account.json`. Without one (or with one that cannot be read), falls
 * back read-only to the legacy `web/account.json` login and plan cache.
 * Returns null when neither exists.
 */
export function readLocalAccountRecord(supportDirectory: string): LocalAccountRecord | null {
  return readPrimaryRecord(supportDirectory) ?? readLegacyRecord(supportDirectory);
}

function readPrimaryRecord(supportDirectory: string): LocalAccountRecord | null {
  return normalizeRecord(readJson(localAccountRecordPath(supportDirectory)), new Date(0).toISOString());
}

/** Writes the whole record atomically (temp file and rename), mode 0600 in a 0700 directory. */
export function writeLocalAccountRecord(supportDirectory: string, record: LocalAccountRecord): void {
  const normalized = normalizeRecord({ ...record, schema: LOCAL_ACCOUNT_RECORD_SCHEMA }, new Date().toISOString())!;
  const path = localAccountRecordPath(supportDirectory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function sameRecordContent(a: LocalAccountRecord, b: LocalAccountRecord): boolean {
  const { updatedAt: _a, ...restA } = a;
  const { updatedAt: _b, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

/**
 * Merges a partial update into the current record and writes it. Sections the
 * patch leaves out keep their values, and inside a section only the named
 * fields change. When the login changes to a different account and the patch
 * says nothing about the plan, the old account's plan and check time are
 * dropped. A patch that changes nothing leaves an existing file untouched.
 */
export function patchLocalAccountRecord(
  supportDirectory: string,
  patch: LocalAccountRecordPatch,
  options: LocalAccountRecordOptions = {},
): LocalAccountRecord {
  const now = (options.now ?? (() => new Date()))();
  const primary = readPrimaryRecord(supportDirectory);
  const current = primary ?? readLegacyRecord(supportDirectory) ?? emptyLocalAccountRecord(now);
  const login = patch.login === undefined ? current.login : text(patch.login);
  const accountChanged = patch.login !== undefined && login !== null && current.login !== null && login !== current.login;
  const dropPlan = patch.plan === undefined && patch.checkedAt === undefined && accountChanged;
  const merged: LocalAccountRecord = {
    schema: LOCAL_ACCOUNT_RECORD_SCHEMA,
    updatedAt: now.toISOString(),
    login,
    plan: patch.plan === undefined ? (dropPlan ? null : current.plan) : plan(patch.plan),
    checkedAt: patch.checkedAt === undefined ? (dropPlan ? null : current.checkedAt) : text(patch.checkedAt),
    accountKey: normalizeAccountKey({ ...current.accountKey, ...patch.accountKey }),
    host: normalizeHost({ ...current.host, ...patch.host }),
    desktop: normalizeDesktop({ ...current.desktop, ...patch.desktop }),
  };
  if (primary && sameRecordContent(primary, merged)) return primary;
  writeLocalAccountRecord(supportDirectory, merged);
  return merged;
}

/** Removes `account.json` and the legacy `web/account.json` cache. */
export function clearLocalAccountRecord(supportDirectory: string): void {
  rmSync(localAccountRecordPath(supportDirectory), { force: true });
  rmSync(legacyLocalAccountRecordPath(supportDirectory), { force: true });
}
