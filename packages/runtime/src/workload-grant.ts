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
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type JsonWebKey,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  WORKLOAD_GRANT_DEFAULT_TTL_SECONDS,
  WORKLOAD_GRANT_JWT_TYPE,
  WORKLOAD_GRANT_MAX_TTL_SECONDS,
  WORKLOAD_ID_PREFIX,
  WorkloadGrantError,
  bytesToBase64Url,
  encodeWorkloadGrantSigningInput,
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

function isValidKeyRecord(value: unknown): value is WorkloadSigningKeyRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const pub = record.publicJwk as Record<string, unknown> | undefined;
  const priv = record.privateJwk as Record<string, unknown> | undefined;
  return (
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
}

function parseKeySet(raw: unknown): WorkloadSigningKeySet | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !isValidKeyRecord(obj.active)) return null;
  if (!Array.isArray(obj.previous) || !obj.previous.every(isValidKeyRecord)) return null;
  return {
    version: 1,
    active: obj.active,
    previous: obj.previous,
  };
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

export function loadOrCreateWorkloadSigningKeySet(
  options: WorkloadSigningKeyStoreOptions = {},
): WorkloadSigningKeySet {
  const filePath = resolveWorkloadSigningKeyPath(options);
  if (existsSync(filePath)) {
    const parsed = parseKeySet(JSON.parse(readFileSync(filePath, "utf8")));
    if (!parsed) {
      throw new Error(`Corrupt workload signing key set at ${filePath}`);
    }
    return parsed;
  }
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("create workload signing keys", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const keySet: WorkloadSigningKeySet = {
    version: 1,
    active: generateWorkloadSigningKeyRecord(options.now ?? Date.now()),
    previous: [],
  };
  writeKeySetAtomically(filePath, keySet);
  return keySet;
}

export function rotateWorkloadSigningKeySet(
  options: WorkloadSigningKeyStoreOptions & { maxPreviousKeys?: number } = {},
): WorkloadSigningKeySet {
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("rotate workload signing keys", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const now = options.now ?? Date.now();
  const maxPreviousKeys = Math.max(0, options.maxPreviousKeys ?? DEFAULT_MAX_PREVIOUS_KEYS);
  const current = loadOrCreateWorkloadSigningKeySet(options);
  const retired: WorkloadSigningKeyRecord = { ...current.active, retiredAt: now };
  const next: WorkloadSigningKeySet = {
    version: 1,
    active: generateWorkloadSigningKeyRecord(now),
    previous: [retired, ...current.previous].slice(0, maxPreviousKeys),
  };
  writeKeySetAtomically(resolveWorkloadSigningKeyPath(options), next);
  return next;
}

/** Public-only JWKS document safe to serve at `/.well-known/jwks.json`. */
export function workloadSigningJwks(keySet: WorkloadSigningKeySet): WorkloadGrantJwks {
  const keys: WorkloadGrantEcPublicJwk[] = [
    { ...keySet.active.publicJwk },
    ...keySet.previous.map((record) => ({ ...record.publicJwk })),
  ];
  return { keys };
}

/** RFC 8414-compatible metadata for a Scout Workload Identity Provider origin. */
export function workloadIssuerMetadata(
  issuer: string,
  jwksUri?: string,
): WorkloadGrantIssuerMetadata {
  const normalized = issuer.replace(/\/+$/, "");
  return {
    issuer: normalized,
    jwks_uri: jwksUri ?? `${normalized}/.well-known/jwks.json`,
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
 * Never exports private key material.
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
  const normalizedScope = Array.isArray(input.scope)
    ? input.scope.map((item) => item.trim()).filter(Boolean).join(" ") || undefined
    : typeof input.scope === "string"
      ? input.scope.trim() || undefined
      : undefined;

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

  return {
    assertion: `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`,
    header,
    claims,
  };
}

/**
 * Bounded in-memory `jti` replay cache keyed by `(issuer, jti)`.
 * Entries are retained until `exp` and pruned automatically.
 */
export class WorkloadGrantReplayCache {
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
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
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
  replayCache?: WorkloadGrantReplayCache;
  isRevoked?: (issuer: string, subject: string) => boolean | Promise<boolean>;
  nowSeconds?: number;
  allowLoopbackHttp?: boolean;
};

/**
 * Verify an `oauth-wag+jwt` assertion against JWKS, revocation callback, and
 * single-use `jti` replay cache.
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
  input.replayCache?.consume(verified.claims.iss, verified.claims.jti, verified.claims.exp, nowSeconds);
  return verified;
}
