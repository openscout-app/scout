import {
  canonicalMeshNodeId,
  generateNodePqSigningKeyPair,
  MLDSA65_PUBLIC_KEY_BYTES,
  MLDSA65_SECRET_KEY_BYTES,
  nodeFingerprint,
  nodeKeyId,
  stripBonjourCollisionSuffix,
} from "./node-identity-wire.js";
export * from "./node-identity-wire.js";
import type { NodeIdentity, NodeIdentityOrigin } from "./node-identity-wire.js";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  isProdOpenScoutInstance,
  resolveOpenScoutInstanceName,
} from "./instance.js";
import {
  assertTestIsolatedUserData,
  resolveOpenScoutStateDirectory,
} from "./support-paths.js";

/**
 * Mesh trust cone v2 (docs/proposals/mesh-trust-cone.md): every node owns a
 * long-term Ed25519 identity. The private key never leaves the identity home
 * (see `resolveNodeIdentityHome`). Two derived identities have distinct roles:
 *
 * - key ID — full SHA-256 hex of the public key; the canonical machine
 *   identity (trusted_peers PK, signing header, replay-claim key).
 * - fingerprint — `osc1:xxxx-xxxx`, 40 bits, display-only; shown to humans
 *   during enrollment. Never used for lookup or authorization.
 */

export const NODE_IDENTITY_FILE = "node-identity.json";
const stableNodeQualifierCache = new Map<string, string>();

function readHostInfoUpdatedAtMs(directory: string): number | null {
  const hostInfoPath = join(directory, ".host-info");
  if (!existsSync(hostInfoPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(hostInfoPath, "utf8")) as { updatedAtMs?: unknown };
    if (typeof parsed?.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs) && parsed.updatedAtMs > 0) {
      return parsed.updatedAtMs;
    }
  } catch {
    // Fall back to mtime when .host-info is unreadable or partially written.
  }
  try {
    const mtimeMs = statSync(hostInfoPath).mtimeMs;
    return Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : null;
  } catch {
    return null;
  }
}

function hasExplicitIdentityDirectoryOverride(env: Record<string, string | undefined>): boolean {
  return Boolean(
    env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || env.OPENSCOUT_STATE_DIR?.trim()
    || env.OPENSCOUT_HOME?.trim()
    || env.SCOUT_HOME?.trim(),
  );
}

/**
 * Legacy resolver: which state store held this host's `node-identity.json`
 * before the identity home existed. Now used only to pick which legacy file
 * the identity home adopts first (`resolveNodeIdentityHome`).
 *
 * On macOS prod installs where `scoutd` launches the broker with
 * `OPENSCOUT_SUPPORT_DIRECTORY=~/Library/Application Support/OpenScout` while
 * plain-shell CLI/MCP processes inherit no support-dir override (defaulting to
 * `~/.openscout/state`), prefer whichever directory holds the active broker's
 * `.host-info` + `node-identity.json` so outbound peer signing uses the exact
 * Ed25519 key enrolled by `scout mesh enroll`.
 *
 * @deprecated The identity no longer lives in a state store. Use
 * `resolveNodeIdentityHome` (or `nodeIdentityPath`) to find it.
 */
export function resolveNodeIdentitySupportDirectory(options: {
  supportDirectory?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
} = {}): string {
  if (options.supportDirectory) return options.supportDirectory;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const effectiveEnv = options.home !== undefined ? { ...env, HOME: home } : env;
  const stateDir = resolveOpenScoutStateDirectory(effectiveEnv);

  if (
    platform !== "darwin"
    || hasExplicitIdentityDirectoryOverride(env)
    || !isProdOpenScoutInstance(resolveOpenScoutInstanceName(env))
  ) {
    return stateDir;
  }

  const legacyAppSupport = join(home, "Library", "Application Support", "OpenScout");
  if (legacyAppSupport === stateDir || !existsSync(join(legacyAppSupport, NODE_IDENTITY_FILE))) {
    return stateDir;
  }
  if (!existsSync(join(stateDir, NODE_IDENTITY_FILE))) {
    return legacyAppSupport;
  }

  const legacyHostInfoMs = readHostInfoUpdatedAtMs(legacyAppSupport);
  const stateHostInfoMs = readHostInfoUpdatedAtMs(stateDir);
  if (legacyHostInfoMs !== null && (stateHostInfoMs === null || legacyHostInfoMs > stateHostInfoMs)) {
    return legacyAppSupport;
  }
  if (
    legacyHostInfoMs === null
    && stateHostInfoMs === null
    && existsSync(join(legacyAppSupport, "runtime", "broker.sock"))
    && !existsSync(join(stateDir, "runtime", "broker.sock"))
  ) {
    return legacyAppSupport;
  }
  return stateDir;
}

/** Folder under the Scout home that holds this host's mesh keys. */
export const NODE_IDENTITY_DIRECTORY = "identity";

/** Injectable environment for locating the identity (tests, diagnostics). */
export type NodeIdentityLocationOptions = {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
};

export type NodeIdentityHome = {
  /** Folder that holds `node-identity.json` and `node-tls-identity.json`. */
  directory: string;
  /**
   * True for the per-host identity home (`<Scout home>/identity`). False
   * when a custom store or a non-prod instance keeps its identity in the
   * store itself, as before.
   */
  canonical: boolean;
  /**
   * Stores that held the identity before the identity home existed, in the
   * order a missing identity is adopted from them. Empty when not canonical.
   */
  legacyDirectories: string[];
};

function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = resolve(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Where this host's mesh identity lives.
 *
 * A host has one mesh identity. It must not depend on which state store a
 * process happened to open: on macOS the service and a plain shell have
 * pointed at different stores, and a store can be recreated by a reinstall.
 * When either happened, the old resolver silently fell back to another
 * store's key, and peers ended up trusting two keys for one node.
 *
 * For the prod instance, when the store is one of the standard stores
 * (`<Scout home>/state`, and on macOS the legacy
 * `~/Library/Application Support/OpenScout`), the identity lives in
 * `<Scout home>/identity/` — `~/.openscout/identity`, or
 * `$OPENSCOUT_HOME/identity`. That folder sits beside the stores, not in
 * them, so moving, deleting or re-pointing a store leaves it alone.
 *
 * A custom store (an `OPENSCOUT_SUPPORT_DIRECTORY` outside the standard
 * ones, as tests and fixtures use) and non-prod instances keep their identity
 * in the store itself, as before: they are separate nodes by design.
 */
export function resolveNodeIdentityHome(
  options: NodeIdentityLocationOptions & { supportDirectory?: string } = {},
): NodeIdentityHome {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const effectiveEnv = options.home !== undefined ? { ...env, HOME: home } : env;
  const store = options.supportDirectory ?? resolveOpenScoutStateDirectory(effectiveEnv);
  const inStore: NodeIdentityHome = { directory: store, canonical: false, legacyDirectories: [] };
  if (!isProdOpenScoutInstance(resolveOpenScoutInstanceName(effectiveEnv))) {
    return inStore;
  }

  const defaultScoutHome = join(home, ".openscout");
  const scoutHome = envValue(env, "OPENSCOUT_HOME") ?? envValue(env, "SCOUT_HOME") ?? defaultScoutHome;
  const standardStores = [join(scoutHome, "state")];
  // Stores under the user's home count only for the user's own Scout home.
  // A relocated OPENSCOUT_HOME (a sandbox) must never adopt the user's key.
  if (resolve(scoutHome) === resolve(defaultScoutHome)) {
    standardStores.push(
      platform === "darwin"
        ? join(home, "Library", "Application Support", "OpenScout")
        : join(envValue(env, "XDG_DATA_HOME") ?? join(home, ".local", "share"), "openscout"),
    );
  }
  if (!standardStores.some((dir) => resolve(dir) === resolve(store))) {
    return inStore;
  }

  // Keep the old precedence: the store the old resolver would have read
  // first, then the store this process opened, then the other standard ones.
  const preferred = resolveNodeIdentitySupportDirectory({
    supportDirectory: options.supportDirectory,
    env: effectiveEnv,
    platform,
    home,
  });
  return {
    directory: join(scoutHome, NODE_IDENTITY_DIRECTORY),
    canonical: true,
    legacyDirectories: uniquePaths([preferred, store, ...standardStores]),
  };
}

type IdentityFileSpec = {
  file: string;
  label: string;
  /** Throws when the file at `path` is not a usable identity. */
  validate: (path: string) => void;
  /** Writes the adopted copy to `target` (exclusive create). */
  copy: (source: string, target: string) => void;
};

function legacyIdentityFiles(home: NodeIdentityHome, file: string): string[] {
  return home.legacyDirectories
    .map((dir) => join(dir, file))
    .filter((path) => existsSync(path));
}

/** Create the identity home with owner-only access. */
export function ensureNodeIdentityDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {
    // best effort; created with a restrictive mode
  }
}

function writeExclusive(target: string, contents: string | Buffer): void {
  try {
    writeFileSync(target, contents, { mode: 0o600, flag: "wx" });
  } catch (error) {
    // Another process adopted or created it first; theirs is the identity.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  try {
    chmodSync(target, 0o600);
  } catch {
    // best effort; created with a restrictive mode
  }
}

/**
 * Resolve an identity file in the identity home. When it is missing there
 * and a legacy store holds one, adopt the legacy file (copy, never move)
 * before returning. Throws rather than letting a caller mint a new key when
 * a legacy identity exists but none can be read.
 */
export function adoptNodeIdentityFile(
  spec: IdentityFileSpec,
  options: NodeIdentityLocationOptions & { supportDirectory?: string } = {},
): string {
  const home = resolveNodeIdentityHome(options);
  const target = join(home.directory, spec.file);
  if (!home.canonical || existsSync(target)) return target;
  const candidates = legacyIdentityFiles(home, spec.file);
  if (candidates.length === 0) return target;

  if (!options.supportDirectory && !options.env && !options.home) {
    assertTestIsolatedUserData(`adopt the ${spec.label}`, "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const unreadable: string[] = [];
  for (const source of candidates) {
    try {
      spec.validate(source);
    } catch (error) {
      unreadable.push(`${source} (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    ensureNodeIdentityDirectory(home.directory);
    spec.copy(source, target);
    console.warn(`[openscout-runtime] mesh identity: adopted ${spec.label} from ${source} into ${home.directory}`);
    return target;
  }
  throw new Error(
    `Refusing to create a new ${spec.label}: legacy ${spec.file} exists but cannot be read: `
    + `${unreadable.join("; ")}. Repair it, or move it aside to mint a new identity that peers must re-approve.`,
  );
}

/**
 * Path of an identity file without writing anything: the identity home's
 * file when present, else the legacy file that would be adopted, else the
 * identity home's (absent) file.
 */
export function peekNodeIdentityFile(
  file: string,
  options: NodeIdentityLocationOptions & { supportDirectory?: string } = {},
): string {
  const home = resolveNodeIdentityHome(options);
  const target = join(home.directory, file);
  if (!home.canonical || existsSync(target)) return target;
  return legacyIdentityFiles(home, file)[0] ?? target;
}

const NODE_IDENTITY_SPEC: IdentityFileSpec = {
  file: NODE_IDENTITY_FILE,
  label: "node identity",
  validate: (path) => {
    readAndValidateNodeIdentity(path);
  },
  copy: (source, target) => {
    const origin: NodeIdentityOrigin = { reason: "adopted", at: Date.now(), from: source };
    writeExclusive(target, `${JSON.stringify({ ...readAndValidateNodeIdentity(source), origin }, null, 2)}\n`);
  },
};

/** Copy a file byte for byte (exclusive create, mode 0600). */
export function copyIdentityFileExclusive(source: string, target: string): void {
  writeExclusive(target, readFileSync(source));
}

/**
 * Path of this host's `node-identity.json`. Reads only: the file may still
 * be in a legacy store until a writer adopts it.
 */
export function nodeIdentityPath(supportDirectory?: string, options: NodeIdentityLocationOptions = {}): string {
  return peekNodeIdentityFile(NODE_IDENTITY_FILE, { ...options, supportDirectory });
}

function adoptedNodeIdentityPath(supportDirectory?: string, options: NodeIdentityLocationOptions = {}): string {
  return adoptNodeIdentityFile(NODE_IDENTITY_SPEC, { ...options, supportDirectory });
}

export function loadOrCreateNodeIdentity(
  supportDirectory?: string,
  options: NodeIdentityLocationOptions = {},
): NodeIdentity {
  const path = adoptedNodeIdentityPath(supportDirectory, options);
  if (existsSync(path)) {
    return readAndValidateNodeIdentity(path);
  }
  return createNodeIdentity(supportDirectory, options);
}

/** Read the existing host identity without minting a replacement key. */
export function readNodeIdentity(supportDirectory?: string, options: NodeIdentityLocationOptions = {}): NodeIdentity | null {
  const path = nodeIdentityPath(supportDirectory, options);
  return existsSync(path) ? readAndValidateNodeIdentity(path) : null;
}

export type NodeIdentityInspection = {
  home: NodeIdentityHome;
  /** The file that holds the identity now, or null when there is none. */
  path: string | null;
  /** True when the identity is still only in a legacy store (not adopted yet). */
  pendingAdoption: boolean;
  keyId: string | null;
  fingerprint: string | null;
  origin: NodeIdentityOrigin | null;
  /** Legacy files whose key differs from the identity in use. */
  conflictingLegacyFiles: string[];
  /** Legacy files outside the canonical identity home that duplicate the same key. */
  duplicateLegacyFiles: string[];
  error?: string;
};

/**
 * Read-only report on this host's mesh identity, for `scout doctor`.
 * Never writes, adopts or creates.
 */
export function inspectNodeIdentity(
  options: NodeIdentityLocationOptions & { supportDirectory?: string } = {},
): NodeIdentityInspection {
  const home = resolveNodeIdentityHome(options);
  const target = join(home.directory, NODE_IDENTITY_FILE);
  const path = peekNodeIdentityFile(NODE_IDENTITY_FILE, options);
  const base: NodeIdentityInspection = {
    home,
    path: existsSync(path) ? path : null,
    pendingAdoption: home.canonical && path !== target && existsSync(path),
    keyId: null,
    fingerprint: null,
    origin: null,
    conflictingLegacyFiles: [],
    duplicateLegacyFiles: [],
  };
  if (!base.path) return base;
  let identity: NodeIdentity;
  try {
    identity = readAndValidateNodeIdentity(base.path);
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
  const conflictingLegacyFiles: string[] = [];
  const duplicateLegacyFiles: string[] = [];
  for (const legacy of legacyIdentityFiles(home, NODE_IDENTITY_FILE)) {
    if (legacy === base.path) continue;
    try {
      const parsed = readAndValidateNodeIdentity(legacy);
      if (parsed.publicKey !== identity.publicKey) {
        conflictingLegacyFiles.push(legacy);
      } else {
        duplicateLegacyFiles.push(legacy);
      }
    } catch {
      // unreadable legacy files stay ignored here; adoptNodeIdentityFile refuses to overwrite them
    }
  }
  return {
    ...base,
    keyId: nodeKeyId(identity.publicKey),
    fingerprint: nodeFingerprint(identity.publicKey),
    origin: identity.origin ?? null,
    conflictingLegacyFiles,
    duplicateLegacyFiles,
  };
}

/** Project the host inventory's identity finding without exporting the underlying report. */
export function inspectNodeIdentityStatus(
  options: NodeIdentityLocationOptions & { supportDirectory?: string } = {},
): "unknown" | "legacy-conflict" | "consistent" {
  try {
    const report = inspectNodeIdentity(options);
    if (!report.path || report.error) return "unknown";
    return report.conflictingLegacyFiles.length ? "legacy-conflict" : "consistent";
  } catch { return "unknown"; }
}

/**
 * Return the machine qualifier persisted with the long-term node key, creating
 * it from the current hostname only once. Display names may follow the live
 * hostname; routing authority must not.
 */
export function loadOrCreateStableNodeQualifier(
  fallbackName: string,
  supportDirectory?: string,
  options: NodeIdentityLocationOptions = {},
): string {
  const cached = stableNodeQualifierCache.get(nodeIdentityPath(supportDirectory, options));
  if (cached) {
    return cached;
  }
  const identity = loadOrCreateNodeIdentity(supportDirectory, options);
  // After load: the identity may just have been adopted into the identity home.
  const path = nodeIdentityPath(supportDirectory, options);
  const existing = normalizeNodeQualifier(identity.nodeQualifier);
  if (existing) {
    if (identity.nodeQualifier !== existing) {
      persistNodeIdentity(path, {
        ...identity,
        nodeQualifier: existing,
      });
    }
    stableNodeQualifierCache.set(path, existing);
    return existing;
  }

  const nodeQualifier = normalizeNodeQualifier(fallbackName) || "local";
  persistNodeIdentity(path, {
    ...identity,
    nodeQualifier,
  });
  stableNodeQualifierCache.set(path, nodeQualifier);
  return nodeQualifier;
}

/** Read the stable qualifier without creating user state. */
export function readStableNodeQualifier(
  supportDirectory?: string,
  options: NodeIdentityLocationOptions = {},
): string | null {
  const path = nodeIdentityPath(supportDirectory, options);
  const cached = stableNodeQualifierCache.get(path);
  if (cached) {
    return cached;
  }
  if (!existsSync(path)) {
    return null;
  }
  const nodeQualifier = normalizeNodeQualifier(readAndValidateNodeIdentity(path).nodeQualifier);
  if (nodeQualifier) {
    stableNodeQualifierCache.set(path, nodeQualifier);
  }
  return nodeQualifier || null;
}

export function resolveStableLocalNodeId(input: {
  configuredNodeId?: string;
  nodeName: string;
  meshId: string;
  supportDirectory?: string;
}): string {
  const nodeQualifier = loadOrCreateStableNodeQualifier(input.nodeName, input.supportDirectory);
  const configuredNodeId = input.configuredNodeId?.trim();
  if (configuredNodeId) {
    return configuredNodeId;
  }
  return stableNodeId(nodeQualifier, input.meshId);
}

function stableNodeId(nodeQualifier: string, meshId: string): string {
  return `${nodeQualifier}-${normalizeNodeQualifier(meshId) || "openscout"}`;
}

/**
 * The node id a runtime on this host starts with when none is configured, read
 * from the persisted identity. Null until a runtime has created that identity.
 * Never creates, adopts or changes it.
 */
export function readStableLocalNodeId(meshId: string, options: NodeIdentityLocationOptions = {}): string | null {
  const nodeQualifier = readStableNodeQualifier(undefined, options);
  return nodeQualifier ? stableNodeId(nodeQualifier, meshId) : null;
}

function readAndValidateNodeIdentity(path: string): NodeIdentity {
  let parsed: NodeIdentity;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as NodeIdentity;
  } catch {
    throw new Error(`Corrupt node identity at ${path}; remove it to generate a fresh one.`);
  }
  if (parsed.version !== 1 || !parsed.publicKey || !parsed.privateKey) {
    throw new Error(`Corrupt node identity at ${path}; remove it to generate a fresh one.`);
  }
  if (parsed.nodeQualifier !== undefined && normalizePersistedNodeQualifier(parsed.nodeQualifier) !== parsed.nodeQualifier) {
    throw new Error(`Corrupt node identity at ${path}; remove it to generate a fresh one.`);
  }
  // Verify the pair: re-derive the public key from the private key.
  try {
    const derived = createPublicKey(importPrivateKey(parsed.privateKey))
      .export({ type: "spki", format: "der" })
      .toString("base64");
    if (derived !== parsed.publicKey) {
      throw new Error("mismatch");
    }
  } catch {
    throw new Error(`Node identity at ${path} has mismatched or invalid keys; remove it to generate a fresh one.`);
  }
  if (parsed.pqSigning !== undefined) {
    const pq = parsed.pqSigning;
    if (
      typeof pq !== "object"
      || pq === null
      || pq.algorithm !== "ml-dsa-65"
      || typeof pq.publicKey !== "string"
      || typeof pq.secretKey !== "string"
      || Buffer.from(pq.publicKey, "base64").length !== MLDSA65_PUBLIC_KEY_BYTES
      || Buffer.from(pq.secretKey, "base64").length !== MLDSA65_SECRET_KEY_BYTES
    ) {
      throw new Error(`Node identity at ${path} has invalid ML-DSA-65 signing keys; remove it to generate a fresh one.`);
    }
  }
  return parsed;
}

/**
 * Upgrade an existing Ed25519-only node identity in place by attaching a
 * FIPS 204 ML-DSA-65 signing key pair without rotating the Ed25519 key or keyId.
 */
export function ensureNodeIdentityPqSigning(supportDirectory?: string): NodeIdentity {
  const identity = loadOrCreateNodeIdentity(supportDirectory);
  if (identity.pqSigning) return identity;
  const path = nodeIdentityPath(supportDirectory);
  const upgraded: NodeIdentity = {
    ...identity,
    pqSigning: generateNodePqSigningKeyPair(),
  };
  persistNodeIdentity(path, upgraded);
  return upgraded;
}
function normalizePersistedNodeQualifier(value: unknown): string {
  return typeof value === "string"
    ? value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
    : "";
}


export function normalizeNodeQualifier(value: unknown): string {
  return stripBonjourCollisionSuffix(normalizePersistedNodeQualifier(value));
}

function persistNodeIdentity(path: string, identity: NodeIdentity): void {
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tempPath, `${JSON.stringify(identity, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(tempPath, path);
    chmodSync(path, 0o600);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function createNodeIdentity(supportDirectory: string | undefined, options: NodeIdentityLocationOptions): NodeIdentity {
  if (!supportDirectory && !options.env && !options.home) {
    assertTestIsolatedUserData("write the node identity", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const home = resolveNodeIdentityHome({ ...options, supportDirectory });
  const path = join(home.directory, NODE_IDENTITY_FILE);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const createdAt = Date.now();
  const identity: NodeIdentity = {
    version: 1,
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    createdAt,
    pqSigning: generateNodePqSigningKeyPair(),
    origin: { reason: "new", at: createdAt },
  };
  if (home.canonical) {
    ensureNodeIdentityDirectory(home.directory);
  } else {
    mkdirSync(dirname(path), { recursive: true });
  }
  try {
    // Exclusive create: a concurrent first-run can never replace an identity
    // that another process already started announcing.
    writeFileSync(path, `${JSON.stringify(identity, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return readAndValidateNodeIdentity(path);
    }
    throw error;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort; mode on create already restrictive
  }
  if (home.canonical) {
    console.warn(
      `[openscout-runtime] mesh identity: created a NEW node identity ${nodeFingerprint(identity.publicKey)} `
      + `at ${path}. No earlier identity was found for this host; peers that trusted an earlier key `
      + "must re-approve this one.",
    );
  }
  return identity;
}


function importPrivateKey(privateKeyBase64: string) {
  return createPrivateKey({ key: Buffer.from(privateKeyBase64, "base64"), format: "der", type: "pkcs8" });
}
