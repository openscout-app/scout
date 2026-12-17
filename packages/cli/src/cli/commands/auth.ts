// `scout auth`: sign in to your Scout account from the terminal.
//
// `scout auth login` runs a device sign-in (RFC 8628) against the download
// host. It shows a short code, opens openscout.app/device in the
// browser, and waits while you sign in (or make an account) and approve.
// The approval comes back as a download key, saved where `scout web login`
// has always saved it. `--key` keeps the paste path for keys made by hand.
//
// Login and logout also keep the local account record (`account.json`) in step
// with the credential stores, so the apps can show who is signed in without a
// network call. The record holds presence and metadata, never a credential.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

import { DEFAULT_OPENSCOUT_MESH_RELAY_URL } from "@openscout/protocol";
import {
  CLEARED_LOCAL_ACCOUNT_DESKTOP,
  CLEARED_LOCAL_ACCOUNT_HOST,
  CLEARED_LOCAL_ACCOUNT_KEY,
  DIST_KEY_PREFIX,
  SCOUT_DIST_KEYS_URL,
  clearLocalAccountRecord,
  defaultDistKeyStores,
  distBaseUrl,
  isLocalAccountRecordDisconnected,
  localAccountRecordPath,
  patchLocalAccountRecord,
  readLocalAccountRecord,
  resolveDistKey,
  type DistKeyStore,
  type LocalAccountRecord,
  type LocalAccountRecordPatch,
} from "@openscout/runtime/routing";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { meshBridgeConfigPath } from "@openscout/runtime";

import {
  MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE,
  deleteKeychainSecret,
  revokeMeshBridgeCredential,
  storeKeychainSecret,
} from "../../mcp/mesh-bridge-connect.ts";
import { meshBridgeTokenFilePath, readKeychainSecret, type ScoutMeshBridgeConfigFile } from "../../mcp/mesh-bridge.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const CLI_DEVICE_CODE_PATH = "/v1/cli/device/code";
export const CLI_DEVICE_TOKEN_PATH = "/v1/cli/device/token";
export const CLI_DEVICE_HOST_PATH = "/v1/cli/device/host";
export const CLI_DEVICE_CANCEL_PATH = "/v1/cli/device/cancel";
const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_SECONDS = 600;
const SLOW_DOWN_STEP_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 15_000;
/** Cancelling must not hold up the exit; an older host without the route is fine. */
const CANCEL_TIMEOUT_MS = 2_000;
const LABEL_MAX_LENGTH = 80;
const HOST_NODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HOST_CREDENTIAL_PREFIX = "osbr_";

type ScoutFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type HostCredentialStore = {
  where: string;
  mode: "keychain" | "file";
  read: () => Promise<string | null>;
  write: (secret: string) => Promise<boolean>;
  remove: () => Promise<boolean>;
};

export type ScoutAuthDeps = {
  fetchImpl?: ScoutFetch;
  supportDirectory?: string;
  readStdin?: () => Promise<string>;
  keyStores?: DistKeyStore[];
  hostCredentialStore?: HostCredentialStore;
  promptKey?: () => Promise<string>;
  /** Whether stdin is a terminal; defaults to process.stdin.isTTY. */
  stdinIsTty?: boolean;
  /** Opens a page in the browser; resolves false when it couldn't. */
  openBrowser?: (url: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  hostname?: () => string;
  /** The email to route sign-ins to when --owner is not given; defaults to git's user.email. */
  ownerEmail?: () => string | undefined;
  /** Cancels a waiting sign-in; defaults to Ctrl-C. */
  signal?: AbortSignal;
};

export type SignedInHost = {
  node: string;
  relayUrl: string;
  credentialId: string | null;
  where: string;
};

export type SignedIn = {
  login: string | null;
  label: string | null;
  where: string;
  host?: SignedInHost | null;
};

export function fileHostCredentialStore(supportDirectory: string): HostCredentialStore {
  const path = meshBridgeTokenFilePath(supportDirectory);
  return {
    where: path,
    mode: "file",
    async read() {
      try {
        const value = readFileSync(path, "utf8").trim();
        return value || null;
      } catch {
        return null;
      }
    },
    async write(secret: string) {
      try {
        mkdirSync(supportDirectory, { recursive: true, mode: 0o700 });
        writeFileSync(path, `${secret}\n`, { mode: 0o600 });
        chmodSync(path, 0o600);
        return true;
      } catch {
        return false;
      }
    },
    async remove() {
      if (!existsSync(path)) return false;
      try {
        rmSync(path, { force: true });
        return true;
      } catch {
        return false;
      }
    },
  };
}

function defaultHostCredentialStore(supportDirectory: string): HostCredentialStore {
  if (process.platform === "darwin") {
    return {
      where: `macOS Keychain (${MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE})`,
      mode: "keychain",
      async read() {
        return readKeychainSecret(MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE);
      },
      async write(secret: string) {
        return storeKeychainSecret(MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE, secret);
      },
      async remove() {
        const existing = readKeychainSecret(MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE);
        if (!existing) return false;
        deleteKeychainSecret(MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE);
        return true;
      },
    };
  }
  return fileHostCredentialStore(supportDirectory);
}

function resolveHostCredentialStore(deps: ScoutAuthDeps): HostCredentialStore {
  if (deps.hostCredentialStore) return deps.hostCredentialStore;
  // When tests inject custom keyStores without a host store, stay inside supportDirectory
  // instead of touching the real macOS Keychain.
  if (deps.keyStores) return fileHostCredentialStore(supportDirectoryOf(deps));
  return defaultHostCredentialStore(supportDirectoryOf(deps));
}

type StoredBridgeConfig = ScoutMeshBridgeConfigFile & { enabled?: boolean };

function readExistingBridgeConfig(supportDirectory: string): StoredBridgeConfig | null {
  const path = meshBridgeConfigPath(supportDirectory);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as StoredBridgeConfig
      : null;
  } catch {
    return null;
  }
}

function sanitizeRelayOrigin(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_OPENSCOUT_MESH_RELAY_URL;
  try {
    const url = new URL(raw.trim());
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      return url.origin;
    }
  } catch {}
  return DEFAULT_OPENSCOUT_MESH_RELAY_URL;
}

async function saveHostIdentity(
  supportDirectory: string,
  store: HostCredentialStore,
  host: { token: string; node: string; relayUrl: string; credentialId: string | null },
): Promise<SignedInHost> {
  const wrote = await store.write(host.token);
  if (!wrote) {
    throw new ScoutCliError(`Couldn't save the host fleet credential in ${store.where}.`);
  }
  const existing = readExistingBridgeConfig(supportDirectory);
  const { token: _dropToken, tokenFile: _dropFile, tokenKeychainService: _dropKeychain, ...kept } = existing ?? {};
  const config: StoredBridgeConfig = {
    ...kept,
    relayUrl: host.relayUrl,
    ...(store.mode === "keychain"
      ? { tokenKeychainService: MESH_BRIDGE_CREDENTIAL_KEYCHAIN_SERVICE }
      : { tokenFile: meshBridgeTokenFilePath(supportDirectory) }),
    node: host.node,
    sender: existing?.sender ?? "remote-agent",
    tools: existing?.tools ?? "core",
    // Preserve existing MCP bridge setting without turning on tool serving unexpectedly;
    // MeshRendezvousPublisher reads the credential regardless of `enabled`.
    enabled: existing?.enabled ?? false,
  };
  mkdirSync(supportDirectory, { recursive: true, mode: 0o700 });
  const cfgPath = meshBridgeConfigPath(supportDirectory);
  writeFileSync(cfgPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(cfgPath, 0o600);
  return {
    node: host.node,
    relayUrl: host.relayUrl,
    credentialId: host.credentialId,
    where: store.where,
  };
}

export function renderAuthCommandHelp(): string {
  return [
    "scout auth — sign in to your Scout account",
    "",
    "Usage:",
    "  scout auth login                     Sign in without connecting a computer",
    "  scout auth login --node <name>       Also request enrollment for this computer under this name",
    "  scout auth login --no-host           Account only (the default)",
    "  scout auth login --no-browser        Print the sign-in page instead of opening it",
    "  scout auth login --label <text>      Name the key this sign-in makes (default: Scout CLI on <host>)",
    "  scout auth login --owner <email>     Send the request to the Scout app of that account (default: git user.email)",
    "  scout auth login --code <code>       Use a code from the Scout app (Settings › Account); approve with one tap",
    "  scout auth login --no-owner          Don't send the request to any phone",
    "  scout auth login --key <key|->       Save a download key you already have (- reads stdin)",
    "  scout auth login --json              Print one JSON value when signed in; prompts go to stderr",
    "  scout auth status                    Show account sign-in and host fleet identity",
    "  scout auth logout [--all|--host]     Forget saved download key (--all also revokes this host's fleet credential)",
    "",
    "Signing in opens openscout.app, where you sign in or make an account and",
    "approve this terminal with the code it shows. Ctrl-C (or SIGTERM) cancels a",
    "waiting sign-in and abandons it on the sign-in host. Credentials are saved in the",
    "macOS Keychain (the Secret Service on Linux, otherwise private mode-0600 files).",
    "The account record (account.json in the Scout support directory) notes who is",
    "signed in and what this host holds, never a credential.",
    "SCOUT_DIST_KEY overrides the saved download key. OPENSCOUT_DIST_URL points at another host.",
  ].join("\n");
}

/* ── shared with `scout web` ───────────────────────────────────────────── */

export function supportDirectoryOf(deps: ScoutAuthDeps): string {
  return deps.supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
}

export async function distKeyStores(deps: ScoutAuthDeps, env: NodeJS.ProcessEnv): Promise<DistKeyStore[]> {
  return deps.keyStores ?? await defaultDistKeyStores(supportDirectoryOf(deps), env);
}

export function stdinIsTty(deps: ScoutAuthDeps): boolean {
  return deps.stdinIsTty ?? Boolean(process.stdin.isTTY);
}

/** Both ends are a terminal, so Scout can ask and a person can answer. */
export function isInteractive(context: ScoutCommandContext, deps: ScoutAuthDeps): boolean {
  return context.isTty && stdinIsTty(deps);
}

export function readFlagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) {
    const value = args[index + 1];
    if (value === undefined || (value.startsWith("--") && value !== "-")) {
      throw new ScoutCliError(`${name} needs a value`);
    }
    return value;
  }
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) : undefined;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

// Asks for the key without echoing it, so it stays out of shell history and
// off the screen.
async function promptHiddenKey(): Promise<string> {
  process.stderr.write("Download key: ");
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  try {
    return await new Promise<string>((resolve) => rl.once("line", resolve));
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function distRequest(
  context: ScoutCommandContext,
  deps: ScoutAuthDeps,
  key: string | null,
  path: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  signal = AbortSignal.timeout(timeoutMs),
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = `${distBaseUrl(context.env)}${path}`;
  try {
    return await fetchImpl(url, {
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), accept: "application/json, application/gzip" },
      signal,
    });
  } catch (error) {
    throw new ScoutCliError(`Couldn't reach ${distBaseUrl(context.env)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function explainFailure(status: number, body: { error?: string } | null): string {
  if (status === 401) return "The download key was not accepted. It may be revoked; sign in again: scout auth login";
  if (status === 403) return "This account doesn't have the full web app.";
  if (status === 404 && body?.error === "not_published") return "not_published";
  return `The download host answered ${status}${body?.error ? ` (${body.error})` : ""}.`;
}

/** Saves to the first store that takes the key, then clears the rest so no stale copy outlives a logout. */
async function saveDistKey(stores: DistKeyStore[], key: string): Promise<DistKeyStore> {
  let saved: DistKeyStore | undefined;
  for (const store of stores) {
    if (await store.write(key)) {
      saved = store;
      break;
    }
  }
  if (!saved) throw new ScoutCliError("Couldn't save the download key.");
  for (const store of stores) if (store !== saved) await store.remove();
  return saved;
}

/* ── login ─────────────────────────────────────────────────────────────── */

export type AuthLoginOptions = {
  /** `scout web login` has always read a piped key when stdin isn't a terminal. */
  readPipedKey?: boolean;
  /** The line printed after signing in; null prints none. */
  next?: string | null;
};

export async function runAuthLogin(
  context: ScoutCommandContext,
  args: string[],
  deps: ScoutAuthDeps,
  options: AuthLoginOptions = {},
): Promise<SignedIn> {
  // `--no-browser` or a named key means an app started this sign-in and shows its own next step.
  const appInitiated = args.includes("--no-browser") || readFlagValue(args, "--label") !== undefined;
  const next = options.next !== undefined ? options.next : appInitiated ? null : "scout web install";
  const flag = readFlagValue(args, "--key");
  if (flag !== undefined && readFlagValue(args, "--label") !== undefined) {
    throw new ScoutCliError("--label names the key a browser sign-in makes; a pasted --key keeps the name it was made with.");
  }
  if (flag !== undefined && (readFlagValue(args, "--owner") !== undefined || readFlagValue(args, "--code") !== undefined)) {
    throw new ScoutCliError("--owner and --code ask for approval of a sign-in; a pasted --key needs none.");
  }
  let pasted: string | undefined;
  if (flag === "-") {
    pasted = isInteractive(context, deps)
      ? await (deps.promptKey ?? promptHiddenKey)()
      : await (deps.readStdin ?? readAllStdin)();
    if (!pasted.trim()) throw new ScoutCliError("No key given. Sign in with: scout auth login");
  } else if (flag !== undefined) {
    pasted = flag;
  } else if (options.readPipedKey && !isInteractive(context, deps)) {
    // An empty pipe means nobody sent a key; sign in through the browser instead.
    pasted = (await (deps.readStdin ?? readAllStdin)()) || undefined;
  }

  const signedIn = pasted !== undefined
    ? await saveCheckedKey(context, deps, pasted.trim())
    : await deviceSignIn(context, args, deps);
  rememberSignIn(context, deps, signedIn);
  // Only a plain-text reader needs the enrollment hint, so `--json` skips the store read.
  const showEnrollHint = context.output.mode !== "json"
    && !signedIn.host
    && readFlagValue(args, "--node") === undefined
    && !(await readLocalHostStatus(deps).catch(() => null))?.connected;
  const who = signedIn.login ? ` as ${signedIn.login}` : "";
  // A pasted key was named by hand, so its name helps; a key from the browser is named after this host.
  const named = pasted !== undefined && signedIn.label ? ` (key "${signedIn.label}")` : "";
  context.output.writeValue(
    {
      signedIn: true,
      login: signedIn.login,
      label: signedIn.label,
      keyWhere: signedIn.where,
      ...(signedIn.host ? { host: signedIn.host } : {}),
    },
    () => [
      `Signed in${who}${named}. Key saved in ${signedIn.where}.`,
      ...(signedIn.host
        ? [`Host registered as node "${signedIn.host.node}". Credential saved in ${signedIn.host.where}.`]
        : []),
      ...(showEnrollHint
        ? ["This host isn't enrolled for cross-host reach yet. Run: scout auth login --node <name> to enroll this host"]
        : []),
      ...(next ? [`Next: ${next}`] : []),
    ].join("\n"),
  );
  return signedIn;
}

/**
 * Notes the sign-in in the local account record. The credentials are already
 * saved, so a record that can't be written costs a warning, not the sign-in.
 */
function rememberSignIn(context: ScoutCommandContext, deps: ScoutAuthDeps, signedIn: SignedIn): void {
  const supportDirectory = supportDirectoryOf(deps);
  try {
    patchLocalAccountRecord(supportDirectory, {
      login: signedIn.login,
      accountKey: { present: true, where: signedIn.where, label: signedIn.label },
      ...(signedIn.host
        ? {
            host: {
              enrolled: true,
              node: signedIn.host.node,
              relayUrl: signedIn.host.relayUrl,
              credentialId: signedIn.host.credentialId,
            },
          }
        : {}),
    });
  } catch (error) {
    context.stderr(`Couldn't update ${localAccountRecordPath(supportDirectory)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The paste path: the host must accept the key before it is saved. */
async function saveCheckedKey(context: ScoutCommandContext, deps: ScoutAuthDeps, key: string): Promise<SignedIn> {
  if (!key) throw new ScoutCliError("No key given. Sign in with: scout auth login");
  if (!key.startsWith(DIST_KEY_PREFIX)) throw new ScoutCliError(`That isn't a download key; they start with ${DIST_KEY_PREFIX}.`);
  const response = await distRequest(context, deps, key, "/v1/dist/whoami");
  const body = await response.json().catch(() => null) as { login?: string | null; label?: string | null; error?: string } | null;
  if (!response.ok) throw new ScoutCliError(explainFailure(response.status, body));
  const saved = await saveDistKey(await distKeyStores(deps, context.env), key);
  return { login: body?.login ?? null, label: body?.label ?? null, where: saved.where };
}

type DeviceGrant = {
  deviceCode: string;
  userCode: string;
  page: string;
  expiresIn: number;
  interval: number;
};

function positiveSeconds(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The host may only send the browser to its own pages. */
function readGrant(body: unknown, base: string): DeviceGrant {
  const grant = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const deviceCode = typeof grant.device_code === "string" ? grant.device_code : "";
  const userCode = typeof grant.user_code === "string" ? grant.user_code : "";
  const page = typeof grant.verification_uri_complete === "string" ? grant.verification_uri_complete
    : typeof grant.verification_uri === "string" ? grant.verification_uri : "";
  if (!deviceCode || !userCode || !page) throw new ScoutCliError("The sign-in host sent an incomplete answer; try again in a moment.");
  let origin: string;
  try {
    origin = new URL(page).origin;
  } catch {
    throw new ScoutCliError("The sign-in host sent an incomplete answer; try again in a moment.");
  }
  if (origin !== new URL(base).origin) {
    throw new ScoutCliError(`The sign-in host sent a page on another site (${origin}); not opening it.`);
  }
  return {
    deviceCode,
    userCode,
    page,
    expiresIn: positiveSeconds(grant.expires_in, DEFAULT_EXPIRES_SECONDS),
    interval: positiveSeconds(grant.interval, DEFAULT_INTERVAL_SECONDS),
  };
}

async function postJson(
  fetchImpl: ScoutFetch,
  url: string,
  body: unknown,
  signal: AbortSignal,
): Promise<{ response: Response; body: { error?: string; error_description?: string } & Record<string, unknown> | null }> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  return { response, body: await response.json().catch(() => null) };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Ctrl-C or SIGTERM ends the wait with a plain message instead of a stack. */
function cancellation(deps: ScoutAuthDeps): { signal: AbortSignal; release: () => void } {
  if (deps.signal) return { signal: deps.signal, release: () => undefined };
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  // An app that started the sign-in stops it with SIGTERM (the default kill signal).
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onInterrupt);
  return {
    signal: controller.signal,
    release: () => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
    },
  };
}

/**
 * Tells the sign-in host to forget a sign-in nobody is waiting for, so the code
 * can no longer be approved. Best effort with a short limit: a host without the
 * route (404) or a dropped request changes nothing locally.
 */
async function abandonSignIn(fetchImpl: ScoutFetch, base: string, deviceCode: string): Promise<void> {
  try {
    const response = await fetchImpl(`${base}${CLI_DEVICE_CANCEL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ device_code: deviceCode }),
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // Older hosts and dropped connections: the code still expires on its own.
  }
}

/** "Expires in 10 minutes.", rounded down so the wait never sounds longer than it is. */
export function describeSignInExpiry(expiresInSeconds: number): string {
  if (expiresInSeconds < 60) {
    const seconds = Math.max(1, Math.floor(expiresInSeconds));
    return `Expires in ${seconds} second${seconds === 1 ? "" : "s"}.`;
  }
  const minutes = Math.floor(expiresInSeconds / 60);
  return `Expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** Printable ASCII, trimmed, at most 80 characters; empty when nothing printable is left. */
export function sanitizeLoginLabel(raw: string): string {
  return raw.replace(/[^\x20-\x7e]/g, "").trim().slice(0, LABEL_MAX_LENGTH).trim();
}

const CANCELLED = "Sign-in cancelled. Nothing was saved.";

const OWNER_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const APP_CODE_PATTERN = /^[A-Z]{8}$/;

/** `--owner` takes the email of a Scout account. */
export function parseOwnerEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !OWNER_EMAIL_PATTERN.test(email)) {
    throw new ScoutCliError("--owner must be the email of a Scout account, such as you@example.com");
  }
  return email;
}

/** `--code` takes the 8-letter code the Scout app shows, with or without its dash. */
export function parseAppCode(raw: string): string {
  const code = raw.trim().toUpperCase().replace(/[\s-]/g, "");
  if (!APP_CODE_PATTERN.test(code)) throw new ScoutCliError("--code must be the code from the Scout app, such as BCDF-GHJK");
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function gitUserEmail(): string | undefined {
  try {
    const value = execFileSync("git", ["config", "--get", "user.email"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return OWNER_EMAIL_PATTERN.test(value) ? value.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

type SignInRoute = { owner?: string; invite?: string; defaulted?: boolean };

function signInRoute(args: string[], deps: ScoutAuthDeps): SignInRoute {
  const rawCode = readFlagValue(args, "--code");
  const rawOwner = readFlagValue(args, "--owner");
  const noOwner = args.includes("--no-owner");
  if ([rawCode !== undefined, rawOwner !== undefined, noOwner].filter(Boolean).length > 1) {
    throw new ScoutCliError("Choose one of --code, --owner or --no-owner.");
  }
  if (rawCode !== undefined) return { invite: parseAppCode(rawCode) };
  if (rawOwner !== undefined) return { owner: parseOwnerEmail(rawOwner) };
  if (noOwner) return {};
  const fallback = (deps.ownerEmail ?? gitUserEmail)();
  return fallback ? { owner: fallback, defaulted: true } : {};
}

function mayOpenBrowser(context: ScoutCommandContext, args: string[]): boolean {
  if (args.includes("--no-browser") || !context.isTty) return false;
  return !context.env.SSH_CONNECTION?.trim() && !context.env.SSH_TTY?.trim();
}

async function deviceSignIn(context: ScoutCommandContext, args: string[], deps: ScoutAuthDeps): Promise<SignedIn> {
  const base = distBaseUrl(context.env);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const rawHost = (deps.hostname ?? osHostname)();
  const explicitLabel = readFlagValue(args, "--label");
  const label = sanitizeLoginLabel(explicitLabel ?? `Scout CLI on ${rawHost}`);
  if (!label) {
    throw new ScoutCliError(explicitLabel !== undefined
      ? `--label needs printable text (up to ${LABEL_MAX_LENGTH} characters).`
      : "This host has no printable name; name the key with --label <text>.");
  }
  const noHost = args.includes("--no-host");
  const explicitNode = readFlagValue(args, "--node");
  if (noHost && explicitNode !== undefined) throw new ScoutCliError("Choose either --node or --no-host.");
  const hostNode = explicitNode?.trim().toLowerCase();
  if (hostNode !== undefined && !HOST_NODE_PATTERN.test(hostNode)) {
    throw new ScoutCliError(`--node must match ${HOST_NODE_PATTERN.source}`);
  }
  const route = signInRoute(args, deps);
  const { signal, release } = cancellation(deps);
  try {
    let start;
    try {
      start = await postJson(
        fetchImpl,
        `${base}${CLI_DEVICE_CODE_PATH}`,
        {
          label,
          ...(hostNode ? { node: hostNode } : {}),
          ...(route.owner ? { owner: route.owner } : {}),
          ...(route.invite ? { invite: route.invite } : {}),
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw new ScoutCliError(CANCELLED);
      throw new ScoutCliError(`Couldn't reach ${base}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (start.response.status === 429) {
      throw new ScoutCliError("Too many sign-in attempts from this address. Wait a few minutes, then try again.");
    }
    if (route.invite && start.response.status === 400 && start.body?.error === "invalid_invite") {
      throw new ScoutCliError("That code from the Scout app is used or expired. Make a new one in the app (Settings › Account), then run this again.");
    }
    if (!start.response.ok) {
      const reason = start.body?.error ? ` (${start.body.error})` : "";
      throw new ScoutCliError(`The sign-in host answered ${start.response.status}${reason}.`);
    }
    const grant = readGrant(start.body, base);

    // Prompts go to stderr so `--json` output stays one value.
    context.stderr("To sign in, open this page and confirm the code:");
    context.stderr(`  ${grant.page}`);
    context.stderr(`Code: ${grant.userCode}`);
    const opened = mayOpenBrowser(context, args)
      && await (deps.openBrowser ?? openInBrowser)(grant.page, context.env).catch(() => false);
    context.stderr(opened
      ? "Opened your browser. Sign in or make an account there, then approve this terminal."
      : "Open it on any device with a browser, sign in or make an account, then approve this terminal.");
    // The host answers the same whether or not the email has an account, so
    // this says where the request went, not that it arrived.
    if (route.invite && start.body?.routed === true) {
      context.stderr("Sent to the Scout app that made your code. Tap Approve there.");
    } else if (route.owner && start.body?.owner === route.owner) {
      context.stderr(`Sent to the Scout app signed in as ${route.owner}, if there is one. There, tap the code above.`);
      if (route.defaulted) context.stderr("(That email is git's user.email. Use --owner <email> for another account, or --no-owner.)");
    }
    context.stderr("Waiting for approval…");
    context.stderr(`${describeSignInExpiry(grant.expiresIn)} Press Ctrl-C to cancel.`);
    const cancelled = async (): Promise<ScoutCliError> => {
      await abandonSignIn(fetchImpl, base, grant.deviceCode);
      return new ScoutCliError(CANCELLED);
    };

    const deadline = now() + grant.expiresIn * 1000;
    let interval = grant.interval;
    let lastProblem: string | null = null;
    for (;;) {
      try {
        await sleep(interval * 1000, signal);
      } catch {
        throw await cancelled();
      }
      if (now() >= deadline) {
        throw new ScoutCliError(`The sign-in code expired before it was approved${lastProblem ? ` (last answer: ${lastProblem})` : ""}. Run: scout auth login`);
      }
      let poll;
      try {
        poll = await postJson(fetchImpl, `${base}${CLI_DEVICE_TOKEN_PATH}`, { device_code: grant.deviceCode }, signal);
      } catch (error) {
        if (signal.aborted) throw await cancelled();
        // A dropped request is not an answer; keep waiting until the code expires.
        lastProblem = error instanceof Error ? error.message : String(error);
        continue;
      }
      // An answer clears an earlier dropped request, so an expiry names only a problem that lasted.
      lastProblem = null;
      if (poll.response.ok) {
        const key = typeof poll.body?.key === "string" ? poll.body.key : "";
        if (!key.startsWith(DIST_KEY_PREFIX)) throw new ScoutCliError("The sign-in host approved this terminal but sent no download key.");
        const saved = await saveDistKey(await distKeyStores(deps, context.env), key);
        let savedHost: SignedInHost | null = null;
        const rawHostCred = poll.body?.host;
        if (
          hostNode &&
          rawHostCred &&
          typeof rawHostCred === "object" &&
          !Array.isArray(rawHostCred)
        ) {
          const hostObj = rawHostCred as Record<string, unknown>;
          const hostToken = typeof hostObj.token === "string" ? hostObj.token : "";
          const returnedNode = typeof hostObj.node === "string" && HOST_NODE_PATTERN.test(hostObj.node)
            ? hostObj.node
            : hostNode;
          if (hostToken.startsWith(HOST_CREDENTIAL_PREFIX)) {
            savedHost = await saveHostIdentity(supportDirectoryOf(deps), resolveHostCredentialStore(deps), {
              token: hostToken,
              node: returnedNode,
              relayUrl: sanitizeRelayOrigin(hostObj.relay),
              credentialId: typeof hostObj.id === "string" ? hostObj.id : null,
            });
          }
        }
        return {
          login: typeof poll.body?.login === "string" ? poll.body.login : null,
          label: typeof poll.body?.label === "string" ? poll.body.label : label,
          where: saved.where,
          ...(savedHost ? { host: savedHost } : {}),
        };
      }
      switch (poll.body?.error) {
        case "authorization_pending":
          continue;
        case "slow_down":
          interval += SLOW_DOWN_STEP_SECONDS;
          continue;
        case "access_denied":
          throw new ScoutCliError("Sign-in was denied in the browser. Nothing was saved.");
        case "expired_token":
          throw new ScoutCliError("The sign-in code expired before it was approved. Run: scout auth login");
        case "invalid_grant":
          throw new ScoutCliError("The host no longer knows this sign-in; it may already be used. Run: scout auth login");
        case "not_entitled":
          throw new ScoutCliError("This account can't download the full web app.");
        case "too_many_keys":
          throw new ScoutCliError(`This account has as many download keys as it can hold. Revoke one at ${SCOUT_DIST_KEYS_URL}, then run: scout auth login`);
      }
      if (poll.response.status === 429 || poll.response.status >= 500) {
        lastProblem = `${poll.response.status}${poll.body?.error ? ` ${poll.body.error}` : ""}`;
        continue;
      }
      const reason = poll.body?.error ? ` (${poll.body.error})` : "";
      throw new ScoutCliError(`The sign-in host answered ${poll.response.status}${reason}.`);
    }
  } finally {
    release();
  }
}

/** `open` on macOS; `xdg-open` on Linux when there is a display to open it on. */
export function openInBrowser(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const command = process.platform === "darwin" ? "open"
    : process.platform === "linux" && (env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim()) ? "xdg-open"
    : null;
  if (!command) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(command, [url], { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

/* ── status and logout ─────────────────────────────────────────────────── */

type AuthHostStatus = {
  connected: boolean;
  node: string | null;
  relayUrl: string | null;
  where: string | null;
};

type AuthStatus = {
  signedIn: boolean;
  state: "signed_out" | "signed_in" | "key_rejected" | "not_entitled" | "unreachable";
  host: string;
  login: string | null;
  label: string | null;
  keyWhere: string | null;
  detail: string | null;
  fleet: AuthHostStatus;
  /** From the local account record; Scout core never connects the desktop itself. */
  desktop: LocalAccountRecord["desktop"];
};

async function readLocalHostStatus(deps: ScoutAuthDeps): Promise<AuthHostStatus> {
  const supportDir = supportDirectoryOf(deps);
  const config = readExistingBridgeConfig(supportDir);
  const store = resolveHostCredentialStore(deps);
  const secret = await store.read().catch(() => null);
  const hasSecret = Boolean(secret && secret.startsWith(HOST_CREDENTIAL_PREFIX));
  if (!hasSecret || !config) {
    return {
      connected: false,
      node: config?.node ?? null,
      relayUrl: config?.relayUrl ?? null,
      where: hasSecret ? store.where : null,
    };
  }
  return {
    connected: true,
    node: config.node ?? "default",
    relayUrl: config.relayUrl ?? DEFAULT_OPENSCOUT_MESH_RELAY_URL,
    where: store.where,
  };
}

async function runAuthStatus(context: ScoutCommandContext, deps: ScoutAuthDeps): Promise<void> {
  const host = distBaseUrl(context.env);
  const resolved = await resolveDistKey(context.env, await distKeyStores(deps, context.env));
  const fleet = await readLocalHostStatus(deps);
  let status: AuthStatus = {
    signedIn: false,
    state: "signed_out",
    host,
    login: null,
    label: null,
    keyWhere: null,
    detail: null,
    fleet,
    desktop: { ...CLEARED_LOCAL_ACCOUNT_DESKTOP },
  };
  if (resolved) {
    status = { ...status, keyWhere: resolved.where };
    try {
      const response = await distRequest(context, deps, resolved.key, "/v1/dist/whoami");
      const body = await response.json().catch(() => null) as { login?: string | null; label?: string | null; error?: string } | null;
      if (response.ok) {
        status = { ...status, signedIn: true, state: "signed_in", login: body?.login ?? null, label: body?.label ?? null };
      } else if (response.status === 401) {
        status = { ...status, state: "key_rejected" };
      } else if (response.status === 403) {
        status = { ...status, signedIn: true, state: "not_entitled" };
      } else {
        status = { ...status, state: "unreachable", detail: `answered ${response.status}` };
      }
    } catch (error) {
      status = { ...status, state: "unreachable", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const record = syncAccountRecordWithStatus(context, deps, status);
  if (record) status = { ...status, desktop: record.desktop };
  context.output.writeValue(status, (value) => {
    const who = value.login ? ` as ${value.login}` : "";
    const key = value.label ? ` (key "${value.label}")` : "";
    const hostLine = value.fleet.connected
      ? `Host fleet identity: registered as node "${value.fleet.node}".`
      : null;
    const desktopLine = value.desktop.connected
      ? `Desktop app connected${value.desktop.label ? ` ("${value.desktop.label}")` : ""}.`
      : null;
    const withHost = (baseText: string) => [baseText, hostLine, desktopLine].filter(Boolean).join("\n");
    switch (value.state) {
      case "signed_out":
        return withHost("Not signed in. Run: scout auth login");
      case "signed_in":
        return withHost(`Signed in${who}${key}.\nKey saved in ${value.keyWhere}.`);
      case "key_rejected":
        return withHost(`The saved key in ${value.keyWhere} was not accepted; it may have been revoked.\nRun: scout auth login`);
      case "not_entitled":
        return withHost(`Signed in, but this account can't download the full web app.\nKey saved in ${value.keyWhere}.`);
      case "unreachable":
        return withHost(`Couldn't check the key with ${value.host}: ${value.detail}.\nKey saved in ${value.keyWhere}.`);
    }
  });
}

/**
 * Brings the local account record in line with what status just read from the
 * credential stores. Without a record, status writes one only when there is
 * something to record. A record left with nothing connected is removed.
 * Best effort: status still answers when the record can't be written.
 */
function syncAccountRecordWithStatus(
  context: ScoutCommandContext,
  deps: ScoutAuthDeps,
  status: AuthStatus,
): LocalAccountRecord | null {
  const supportDirectory = supportDirectoryOf(deps);
  try {
    const keyPresent = status.state !== "signed_out";
    if (!existsSync(localAccountRecordPath(supportDirectory)) && !keyPresent && !status.fleet.connected) {
      return readLocalAccountRecord(supportDirectory);
    }
    const patch: LocalAccountRecordPatch = {
      accountKey: keyPresent
        ? { present: true, where: status.keyWhere, ...(status.state === "signed_in" ? { label: status.label } : {}) }
        : { ...CLEARED_LOCAL_ACCOUNT_KEY },
      host: status.fleet.connected
        ? { enrolled: true, node: status.fleet.node, relayUrl: status.fleet.relayUrl }
        : { ...CLEARED_LOCAL_ACCOUNT_HOST },
      ...(status.state === "signed_in" && status.login ? { login: status.login } : {}),
    };
    const record = patchLocalAccountRecord(supportDirectory, patch);
    if (isLocalAccountRecordDisconnected(record)) {
      clearLocalAccountRecord(supportDirectory);
      return null;
    }
    return record;
  } catch (error) {
    context.stderr(`Couldn't update ${localAccountRecordPath(supportDirectory)}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

type LogoutScope = "key" | "host" | "all";

/**
 * Notes a logout in the local account record without touching the sections it
 * leaves alone. `--host` clears only the host section (and wins over `--all`,
 * as it does for the key). A key logout clears the
 * key section; `--all` also clears the host section. When nothing is left
 * connected, the record (and the legacy login cache) is removed.
 */
function forgetInAccountRecord(
  context: ScoutCommandContext,
  supportDirectory: string,
  scope: LogoutScope,
  enrolledHost: LocalAccountRecordPatch["host"] | null,
): void {
  try {
    if (scope === "host") {
      // Without a record there is no host section to clear, and the legacy cache has none.
      if (existsSync(localAccountRecordPath(supportDirectory))) {
        const record = patchLocalAccountRecord(supportDirectory, { host: { ...CLEARED_LOCAL_ACCOUNT_HOST } });
        if (isLocalAccountRecordDisconnected(record)) clearLocalAccountRecord(supportDirectory);
      }
      return;
    }
    const record = patchLocalAccountRecord(supportDirectory, {
      accountKey: { ...CLEARED_LOCAL_ACCOUNT_KEY },
      // A key logout keeps an enrollment that is really still saved, and drops one that isn't.
      host: scope === "key" && enrolledHost ? enrolledHost : { ...CLEARED_LOCAL_ACCOUNT_HOST },
    });
    if (isLocalAccountRecordDisconnected(record)) clearLocalAccountRecord(supportDirectory);
  } catch (error) {
    context.stderr(`Couldn't update ${localAccountRecordPath(supportDirectory)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function revokeHostCredentialAtAuthHost(
  baseUrl: string,
  token: string,
  fetchImpl: ScoutFetch,
): Promise<"revoked" | "not_found" | "failed"> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}${CLI_DEVICE_HOST_PATH}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return "revoked";
    if (response.status === 404) return "not_found";
    return "failed";
  } catch {
    return "failed";
  }
}

export async function runAuthLogout(
  context: ScoutCommandContext,
  deps: ScoutAuthDeps,
  args: string[] = [],
): Promise<void> {
  const logoutAll = args.includes("--all");
  const logoutHostOnly = args.includes("--host");
  const lines: string[] = [];

  if (!logoutHostOnly) {
    let removed = false;
    // Every store, in order, so no copy outlives a logout.
    for (const store of await distKeyStores(deps, context.env)) removed = (await store.remove()) || removed;
    lines.push(
      removed
        ? `Download key removed. To stop it working anywhere, revoke it at ${SCOUT_DIST_KEYS_URL}`
        : "No saved download key.",
    );
    if (context.env.SCOUT_DIST_KEY?.trim()) {
      lines.push("SCOUT_DIST_KEY is still set in this environment; unset it to sign out fully.");
    }
  }

  const supportDir = supportDirectoryOf(deps);
  const hostStore = resolveHostCredentialStore(deps);
  const existingConfig = readExistingBridgeConfig(supportDir);
  const existingSecret = await hostStore.read().catch(() => null);

  if (logoutAll || logoutHostOnly) {
    if (existingSecret && existingSecret.startsWith(HOST_CREDENTIAL_PREFIX)) {
      const authHost = distBaseUrl(context.env);
      const fetchImpl = deps.fetchImpl ?? fetch;
      const consoleResult = await revokeHostCredentialAtAuthHost(authHost, existingSecret, fetchImpl);
      let revoked = consoleResult === "revoked";
      if (consoleResult === "not_found") {
        // Fallback for pre-upgrade gateways that only expose the legacy bridge revoke route.
        const relayUrl = existingConfig?.relayUrl ?? DEFAULT_OPENSCOUT_MESH_RELAY_URL;
        revoked = await revokeMeshBridgeCredential(
          relayUrl,
          existingSecret,
          fetchImpl as typeof fetch,
        ).catch(() => false);
      }
      await hostStore.remove();
      if (existingConfig) {
        const cfgPath = meshBridgeConfigPath(supportDir);
        writeFileSync(cfgPath, `${JSON.stringify({ ...existingConfig, enabled: false }, null, 2)}\n`, { mode: 0o600 });
        chmodSync(cfgPath, 0o600);
      }
      lines.push(
        revoked
          ? `Host fleet credential removed and revoked for node "${existingConfig?.node ?? "default"}".`
          : `Host fleet credential removed locally (could not reach ${authHost} to revoke remotely).`,
      );
    } else if (logoutHostOnly) {
      lines.push("No saved host fleet credential.");
    }
  } else if (existingSecret && existingSecret.startsWith(HOST_CREDENTIAL_PREFIX)) {
    lines.push(
      `Host fleet credential for node "${existingConfig?.node ?? "default"}" is still saved; pass --all to disconnect it too.`,
    );
  }

  const stillEnrolled = Boolean(existingSecret && existingSecret.startsWith(HOST_CREDENTIAL_PREFIX));
  forgetInAccountRecord(
    context,
    supportDir,
    logoutHostOnly ? "host" : logoutAll ? "all" : "key",
    stillEnrolled
      ? {
          enrolled: true,
          node: existingConfig?.node ?? null,
          relayUrl: existingConfig?.relayUrl ?? null,
        }
      : null,
  );

  context.output.writeText(lines.join("\n"));
}

export async function runAuthCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: ScoutAuthDeps = {},
): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h" || rest.includes("--help")) {
    context.output.writeText(renderAuthCommandHelp());
    return;
  }
  switch (subcommand) {
    case "login":
      await runAuthLogin(context, rest, deps);
      return;
    case "status":
      return runAuthStatus(context, deps);
    case "logout":
      return runAuthLogout(context, deps, rest);
    default:
      throw new ScoutCliError(`unknown subcommand: scout auth ${subcommand}; see scout auth --help`);
  }
}
