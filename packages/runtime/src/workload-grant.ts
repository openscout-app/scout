/**
 * Runtime Workload Authorization Grant (WAG) key management, issuer, replay
 * guard, and verifier.
 *
 * Uses ES256 (ECDSA P-256 + SHA-256, IEEE P1363 64-byte JWS signature) as the
 * primary signing algorithm for broad OAuth/OIDC authorization server interop.
 * Private keys live in the host's identity home (`workload-signing.json`, mode
 * 0600) and never enter agent workspaces or sandboxes.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type JsonWebKey,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  WORKLOAD_GRANT_DEFAULT_TTL_SECONDS,
  WORKLOAD_GRANT_JWT_TYPE,
  WORKLOAD_GRANT_MAX_BYTES,
  WORKLOAD_GRANT_MAX_TTL_SECONDS,
  WORKLOAD_ID_PREFIX,
  WorkloadGrantError,
  bytesToBase64Url,
  encodeWorkloadGrantSigningInput,
  isValidWorkloadIssuerUrl,
  verifyWorkloadGrantWithJwks,
  type WorkloadGrantClaims,
  type WorkloadGrantEcPublicJwk,
  type WorkloadGrantHeader,
  type WorkloadGrantIssuerMetadata,
  type WorkloadGrantJwks,
} from "@openscout/protocol";

import { resolveNodeIdentityHome, type NodeIdentityLocationOptions } from "./node-identity.js";
import { assertTestIsolatedUserData } from "./support-paths.js";

export const WORKLOAD_SIGNING_IDENTITY_FILE = "workload-signing.json";
const DEFAULT_MAX_PREVIOUS_KEYS = 2;
const DEFAULT_REPLAY_CACHE_MAX_ENTRIES = 16_384;
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 50;

export type WorkloadSigningKeyRecord = {
  kid: string;
  alg: "ES256";
  /** Private EC P-256 JWK; never leaves the host identity home. */
  privateJwk: JsonWebKey;
  /** Public EC P-256 JWK suitable for `/.well-known/jwks.json`. */
  publicJwk: WorkloadGrantEcPublicJwk;
  createdAt: number;
  retiredAt?: number;
};

export type WorkloadSigningKeySet = {
  version: 1;
  active: WorkloadSigningKeyRecord;
  previous: WorkloadSigningKeyRecord[];
};

/** Generate a new opaque, immutable, never-reassigned `wl_...` workload ID. */
export function generateWorkloadId(): string {
  return `${WORKLOAD_ID_PREFIX}${randomBytes(16).toString("hex")}`;
}

function sanitizePublicJwk(pub: WorkloadGrantEcPublicJwk): WorkloadGrantEcPublicJwk {
  // Explicit allowlist of public JWK fields: private key fields like `d` can
  // never leak into JWKS output even if an on-disk record carried extra keys.
  return {
    kty: "EC",
    crv: "P-256",
    x: pub.x,
    y: pub.y,
    kid: pub.kid,
    use: "sig",
    alg: "ES256",
  };
}

export function generateWorkloadSigningKeyRecord(now = Date.now()): WorkloadSigningKeyRecord {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = privateKey.export({ format: "jwk" }) as JsonWebKey;
  const rawPublic = publicKey.export({ format: "jwk" }) as JsonWebKey;
  if (
    rawPublic.kty !== "EC"
    || rawPublic.crv !== "P-256"
    || typeof rawPublic.x !== "string"
    || typeof rawPublic.y !== "string"
    || typeof privateJwk.d !== "string"
  ) {
    throw new Error("Failed to export EC P-256 workload signing key pair");
  }
  const kid = `wk-${createHash("sha256").update(`${rawPublic.x}.${rawPublic.y}`).digest("hex").slice(0, 16)}`;
  const publicJwk: WorkloadGrantEcPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: rawPublic.x,
    y: rawPublic.y,
    kid,
    use: "sig",
    alg: "ES256",
  };
  return {
    kid,
    alg: "ES256",
    privateJwk: {
      kty: "EC",
      crv: "P-256",
      x: rawPublic.x,
      y: rawPublic.y,
      d: privateJwk.d,
    },
    publicJwk,
    createdAt: now,
  };
}

function verifyKeyRecordCorrespondence(record: WorkloadSigningKeyRecord): boolean {
  try {
    const derived = createPublicKey(
      createPrivateKey({ key: record.privateJwk, format: "jwk" }),
    ).export({ format: "jwk" }) as JsonWebKey;
    return (
      derived.kty === "EC"
      && derived.crv === "P-256"
      && derived.x === record.publicJwk.x
      && derived.y === record.publicJwk.y
    );
  } catch {
    return false;
  }
}

function isValidKeyRecord(value: unknown): value is WorkloadSigningKeyRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const pub = record.publicJwk as Record<string, unknown> | undefined;
  const priv = record.privateJwk as Record<string, unknown> | undefined;
  const shapeValid = (
    typeof record.kid === "string"
    && record.kid.length > 0
    && record.alg === "ES256"
    && typeof record.createdAt === "number"
    && Number.isFinite(record.createdAt)
    && Boolean(pub)
    && pub?.kty === "EC"
    && pub?.crv === "P-256"
    && typeof pub?.x === "string"
    && typeof pub?.y === "string"
    && pub?.kid === record.kid
    && Boolean(priv)
    && priv?.kty === "EC"
    && priv?.crv === "P-256"
    && typeof priv?.x === "string"
    && typeof priv?.y === "string"
    && typeof priv?.d === "string"
  );
  if (!shapeValid) return false;
  return verifyKeyRecordCorrespondence(record as WorkloadSigningKeyRecord);
}

function parseKeySet(raw: unknown): WorkloadSigningKeySet | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !isValidKeyRecord(obj.active)) return null;
  if (!Array.isArray(obj.previous) || !obj.previous.every(isValidKeyRecord)) return null;
  return {
    version: 1,
    active: {
      ...obj.active,
      publicJwk: sanitizePublicJwk(obj.active.publicJwk),
    },
    previous: obj.previous.map((record) => ({
      ...record,
      publicJwk: sanitizePublicJwk(record.publicJwk),
    })),
  };
}

function assertSafeKeyFilePermissions(filePath: string): void {
  if (process.platform === "win32") return;
  const st = statSync(filePath);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to load workload signing key set with unsafe permissions (${(st.mode & 0o777).toString(8)}): ${filePath}`,
    );
  }
}

function withKeyFileLock<T>(filePath: string, fn: () => T): T {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  let fd: number | null = null;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      // Brief synchronous wait before retrying lock acquisition.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  if (fd === null) {
    throw new Error(`Timed out acquiring workload signing key lock: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch { /* ignore */ }
    try {
      unlinkSync(lockPath);
    } catch { /* ignore */ }
  }
}

function writeKeySetAtomically(filePath: string, keySet: WorkloadSigningKeySet): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tempPath, `${JSON.stringify(keySet, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, filePath);
}

export type WorkloadSigningKeyStoreOptions = NodeIdentityLocationOptions & {
  /** Direct directory override (primarily for tests or isolated harnesses). */
  directory?: string;
  supportDirectory?: string;
  now?: number;
};

export function resolveWorkloadSigningKeyPath(options: WorkloadSigningKeyStoreOptions = {}): string {
  const directory = options.directory ?? resolveNodeIdentityHome(options).directory;
  return join(directory, WORKLOAD_SIGNING_IDENTITY_FILE);
}

function readExistingKeySet(filePath: string): WorkloadSigningKeySet {
  assertSafeKeyFilePermissions(filePath);
  const parsed = parseKeySet(JSON.parse(readFileSync(filePath, "utf8")));
  if (!parsed) {
    throw new Error(`Corrupt or mismatched workload signing key set at ${filePath}`);
  }
  return parsed;
}

export function loadOrCreateWorkloadSigningKeySet(
  options: WorkloadSigningKeyStoreOptions = {},
): WorkloadSigningKeySet {
  const filePath = resolveWorkloadSigningKeyPath(options);
  if (existsSync(filePath)) {
    return readExistingKeySet(filePath);
  }
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("create workload signing keys", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  return withKeyFileLock(filePath, () => {
    if (existsSync(filePath)) {
      return readExistingKeySet(filePath);
    }
    const keySet: WorkloadSigningKeySet = {
      version: 1,
      active: generateWorkloadSigningKeyRecord(options.now ?? Date.now()),
      previous: [],
    };
    writeKeySetAtomically(filePath, keySet);
    return keySet;
  });
}

export function rotateWorkloadSigningKeySet(
  options: WorkloadSigningKeyStoreOptions & { maxPreviousKeys?: number } = {},
): WorkloadSigningKeySet {
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("rotate workload signing keys", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const filePath = resolveWorkloadSigningKeyPath(options);
  return withKeyFileLock(filePath, () => {
    const now = options.now ?? Date.now();
    const maxPreviousKeys = Math.max(0, options.maxPreviousKeys ?? DEFAULT_MAX_PREVIOUS_KEYS);
    const current = existsSync(filePath)
      ? readExistingKeySet(filePath)
      : {
          version: 1 as const,
          active: generateWorkloadSigningKeyRecord(now),
          previous: [],
        };
    const retired: WorkloadSigningKeyRecord = { ...current.active, retiredAt: now };
    const next: WorkloadSigningKeySet = {
      version: 1,
      active: generateWorkloadSigningKeyRecord(now),
      previous: [retired, ...current.previous].slice(0, maxPreviousKeys),
    };
    writeKeySetAtomically(filePath, next);
    return next;
  });
}

/** Public-only JWKS document safe to serve at `/.well-known/jwks.json`. */
export function workloadSigningJwks(keySet: WorkloadSigningKeySet): WorkloadGrantJwks {
  const keys: WorkloadGrantEcPublicJwk[] = [
    sanitizePublicJwk(keySet.active.publicJwk),
    ...keySet.previous.map((record) => sanitizePublicJwk(record.publicJwk)),
  ];
  return { keys };
}

/**
 * Live JWKS reader backed by `workload-signing.json`: initializes the key set
 * on startup and reloads automatically when the file's mtime/ino changes after
 * rotation, so `/.well-known/jwks.json` never goes stale.
 */
export function createWorkloadSigningJwksReader(
  options: WorkloadSigningKeyStoreOptions = {},
): () => WorkloadGrantJwks {
  const filePath = resolveWorkloadSigningKeyPath(options);
  let cached = loadOrCreateWorkloadSigningKeySet(options);
  let cachedSig = "";
  try {
    const st = statSync(filePath);
    cachedSig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch { /* ignore */ }

  return () => {
    try {
      const st = statSync(filePath);
      const sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
      if (sig !== cachedSig) {
        cached = readExistingKeySet(filePath);
        cachedSig = sig;
      }
    } catch {
      // Keep last validated snapshot if stat transiently races with atomic rename.
    }
    return workloadSigningJwks(cached);
  };
}

/**
 * RFC 8414-compatible metadata for a Scout Workload Identity Provider origin.
 * Validates `issuer` verbatim (no silent trailing-slash stripping) so discovery
 * metadata always matches signed `iss` claims byte-for-byte.
 */
export function workloadIssuerMetadata(
  issuer: string,
  options: { jwksUri?: string; allowLoopbackHttp?: boolean } = {},
): WorkloadGrantIssuerMetadata {
  if (!isValidWorkloadIssuerUrl(issuer, { allowLoopbackHttp: options.allowLoopbackHttp })) {
    throw new WorkloadGrantError("invalid_issuer", "issuer must be a canonical URL without trailing slash");
  }
  return {
    issuer,
    jwks_uri: options.jwksUri ?? `${issuer}/.well-known/jwks.json`,
    workload_grant_signing_alg_values_supported: ["ES256"],
  };
}

export type IssueWorkloadGrantInput = {
  keySet: WorkloadSigningKeySet;
  issuer: string;
  subject: string;
  audience: string;
  scope?: string | readonly string[];
  nickname?: string;
  roles?: readonly string[];
  ttlSeconds?: number;
  nowSeconds?: number;
  nbfSeconds?: number;
  jti?: string;
  allowLoopbackHttp?: boolean;
};

export type IssuedWorkloadGrant = {
  assertion: string;
  header: WorkloadGrantHeader;
  claims: WorkloadGrantClaims;
};

/**
 * Mint a short-lived ES256 `oauth-wag+jwt` assertion for a single workload.
 * Never exports private key material. Rejects explicitly empty `scope` values
 * and assertions exceeding `WORKLOAD_GRANT_MAX_BYTES`.
 */
export function issueWorkloadAuthorizationGrant(input: IssueWorkloadGrantInput): IssuedWorkloadGrant {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const requestedTtl = input.ttlSeconds ?? WORKLOAD_GRANT_DEFAULT_TTL_SECONDS;
  if (!Number.isSafeInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > WORKLOAD_GRANT_MAX_TTL_SECONDS) {
    throw new WorkloadGrantError(
      "workload_grant_lifetime",
      `ttlSeconds must be an integer between 1 and ${WORKLOAD_GRANT_MAX_TTL_SECONDS}`,
    );
  }

  let normalizedScope: string | undefined;
  if (input.scope !== undefined) {
    normalizedScope = Array.isArray(input.scope)
      ? input.scope.map((item) => item.trim()).filter(Boolean).join(" ")
      : typeof input.scope === "string"
        ? input.scope.trim()
        : "";
    if (!normalizedScope) {
      throw new WorkloadGrantError(
        "malformed_workload_grant",
        "explicitly empty scope cannot be represented; omit scope to request issuer default",
      );
    }
  }

  const header: WorkloadGrantHeader = {
    typ: WORKLOAD_GRANT_JWT_TYPE,
    alg: "ES256",
    kid: input.keySet.active.kid,
  };
  const claims: WorkloadGrantClaims = {
    iss: input.issuer,
    sub: input.subject,
    aud: input.audience,
    iat: nowSeconds,
    ...(input.nbfSeconds !== undefined ? { nbf: input.nbfSeconds } : {}),
    exp: nowSeconds + requestedTtl,
    jti: input.jti ?? randomUUID(),
    ...(normalizedScope ? { scope: normalizedScope } : {}),
    ...(input.nickname ? { nickname: input.nickname } : {}),
    ...(input.roles && input.roles.length > 0 ? { roles: [...input.roles] } : {}),
  };

  const signingInput = encodeWorkloadGrantSigningInput(header, claims, {
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  const privateKey = createPrivateKey({
    key: input.keySet.active.privateJwk,
    format: "jwk",
  });
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });

  const assertion = `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
  if (assertion.length > WORKLOAD_GRANT_MAX_BYTES) {
    throw new WorkloadGrantError(
      "malformed_workload_grant",
      `encoded workload grant exceeds ${WORKLOAD_GRANT_MAX_BYTES} bytes`,
    );
  }

  return { assertion, header, claims };
}

/**
 * Atomic single-use `(issuer, jti)` consumer. Multi-process verifiers must
 * back this interface with shared durable storage (such as SQLite or D1).
 */
export interface WorkloadGrantReplayGuard {
  consume(issuer: string, jti: string, expiresAtSeconds: number, nowSeconds?: number): void | Promise<void>;
}

/**
 * Bounded single-process in-memory `jti` replay guard keyed by `(issuer, jti)`.
 * Retains every live entry until `exp`; if at capacity after pruning expired
 * entries, refuses new redemptions rather than evicting a live `jti`.
 */
export class WorkloadGrantReplayCache implements WorkloadGrantReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = DEFAULT_REPLAY_CACHE_MAX_ENTRIES) {}

  consume(issuer: string, jti: string, expiresAtSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): void {
    const key = `${issuer}\0${jti}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > nowSeconds) {
      throw new WorkloadGrantError("workload_grant_replayed", "workload grant jti has already been used");
    }
    this.prune(nowSeconds);
    if (this.seen.size >= this.maxEntries) {
      throw new WorkloadGrantError(
        "workload_grant_replayed",
        "replay cache at capacity; refusing to evict live jti entries",
      );
    }
    this.seen.set(key, expiresAtSeconds);
  }

  prune(nowSeconds = Math.floor(Date.now() / 1000)): void {
    for (const [key, exp] of this.seen) {
      if (exp <= nowSeconds) this.seen.delete(key);
    }
  }

  get size(): number {
    return this.seen.size;
  }
}

export type VerifyRuntimeWorkloadGrantInput = {
  jwks: WorkloadGrantJwks;
  expectedIssuer: string;
  expectedAudience: string;
  /** Required atomic single-use `(issuer, jti)` replay guard. */
  replayGuard: WorkloadGrantReplayGuard;
  isRevoked?: (issuer: string, subject: string) => boolean | Promise<boolean>;
  nowSeconds?: number;
  allowLoopbackHttp?: boolean;
};

/**
 * Verify an `oauth-wag+jwt` assertion against JWKS, revocation callback, and a
 * mandatory single-use `jti` replay guard. Use `@openscout/protocol`'s
 * `verifyWorkloadGrantWithJwks` when signature-only checking is intended.
 */
export async function verifyWorkloadAuthorizationGrant(
  token: string,
  input: VerifyRuntimeWorkloadGrantInput,
): Promise<{ header: WorkloadGrantHeader; claims: WorkloadGrantClaims }> {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const verified = await verifyWorkloadGrantWithJwks(token, input.jwks, {
    expectedIssuer: input.expectedIssuer,
    expectedAudience: input.expectedAudience,
    nowSeconds,
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  if (input.isRevoked && await input.isRevoked(verified.claims.iss, verified.claims.sub)) {
    throw new WorkloadGrantError("workload_grant_revoked", "workload subject has been revoked");
  }
  await input.replayGuard.consume(verified.claims.iss, verified.claims.jti, verified.claims.exp, nowSeconds);
  return verified;
}
