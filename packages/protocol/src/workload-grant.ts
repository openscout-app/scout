/**
 * Workload Authorization Grant (WAG) wire contract: a profile of RFC 7523
 * (`urn:ietf:params:oauth:grant-type:jwt-bearer`) + RFC 8707 (`resource`),
 * using short-lived `oauth-wag+jwt` assertions signed by a Workload Identity
 * Provider and verified offline against its JWKS.
 *
 * Pure and runtime-agnostic (WebCrypto only): runs identically in the local
 * runtime, Cloudflare Workers (`mesh-front-door`), and browsers.
 */

import type { AgentGrant, PrincipalAgent, PrincipalPerson } from "./access-evaluator.js";
import type { WorkloadGrantPrincipal } from "./mcp-events.js";
import { base64UrlToBytes, bytesToBase64Url } from "./turn-credentials.js";

export const WORKLOAD_GRANT_JWT_TYPE = "oauth-wag+jwt" as const;
export const WORKLOAD_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer" as const;
export const WORKLOAD_GRANT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:wag" as const;
export const WORKLOAD_GRANT_ALGORITHMS = ["ES256", "EdDSA"] as const;
export type WorkloadGrantAlgorithm = (typeof WORKLOAD_GRANT_ALGORITHMS)[number];

/** Default assertion lifetime (seconds). Short-lived by design. */
export const WORKLOAD_GRANT_DEFAULT_TTL_SECONDS = 120;
/** Hard maximum assertion lifetime (5 minutes). Longer assertions fail closed. */
export const WORKLOAD_GRANT_MAX_TTL_SECONDS = 300;
export const WORKLOAD_GRANT_CLOCK_SKEW_SECONDS = 30;
export const WORKLOAD_GRANT_MAX_BYTES = 8192;

export const WORKLOAD_ID_PREFIX = "wl_" as const;
export const CANONICAL_MCP_AUDIENCE = "https://mcp.openscout.app" as const;
export const CANONICAL_WORKLOAD_ISSUER_ORIGIN = "https://id.openscout.app" as const;

export type WorkloadGrantHeader = {
  typ: typeof WORKLOAD_GRANT_JWT_TYPE;
  alg: WorkloadGrantAlgorithm;
  kid: string;
};

export type WorkloadGrantClaims = {
  /** Workload Identity Provider issuer URL. */
  iss: string;
  /** Opaque, immutable, never-reassigned workload identifier. */
  sub: string;
  /** Target Authorization Server issuer identifier. */
  aud: string;
  /** Issued-at timestamp in Unix seconds. */
  iat: number;
  /** Expiry timestamp in Unix seconds (exp - iat <= 300). */
  exp: number;
  /** Unique assertion ID for single-use replay protection. */
  jti: string;
  /** Optional space-delimited requested scopes. */
  scope?: string;
  /** Optional informational label; never used for authorization or revocation. */
  nickname?: string;
  /** Optional issuer-asserted role tags. */
  roles?: string[];
};

export type WorkloadGrantEcPublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  use?: "sig";
  alg?: "ES256";
};

export type WorkloadGrantOkpPublicJwk = {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  use?: "sig";
  alg?: "EdDSA";
};

export type WorkloadGrantPublicJwk = WorkloadGrantEcPublicJwk | WorkloadGrantOkpPublicJwk;

export type WorkloadGrantJwks = {
  keys: WorkloadGrantPublicJwk[];
};

export type WorkloadGrantIssuerMetadata = {
  issuer: string;
  jwks_uri: string;
  workload_grant_signing_alg_values_supported: readonly WorkloadGrantAlgorithm[];
};

export type WorkloadGrantErrorCode =
  | "malformed_workload_grant"
  | "unsupported_algorithm"
  | "invalid_issuer"
  | "invalid_audience"
  | "workload_grant_expired"
  | "workload_grant_lifetime"
  | "workload_grant_signature"
  | "workload_grant_replayed"
  | "workload_grant_revoked"
  | "unknown_key";

export class WorkloadGrantError extends Error {
  constructor(
    readonly code: WorkloadGrantErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkloadGrantError";
  }
}

export type DecodedWorkloadGrant = {
  header: WorkloadGrantHeader;
  claims: WorkloadGrantClaims;
  signingInput: string;
  signature: Uint8Array;
};

const WORKLOAD_ID_PATTERN = /^wl_[a-z0-9]{16,64}$/;
const KID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;
const SUB_PATTERN = /^[^\x00-\x1f\x7f\s]{1,255}$/;
const JTI_PATTERN = /^[^\x00-\x1f\x7f\s]{8,255}$/;
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;

export function isValidWorkloadId(value: unknown): value is string {
  return typeof value === "string" && WORKLOAD_ID_PATTERN.test(value);
}

export function isWorkloadGrantAlgorithm(value: unknown): value is WorkloadGrantAlgorithm {
  return typeof value === "string" && (WORKLOAD_GRANT_ALGORITHMS as readonly string[]).includes(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const raw = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (raw === "localhost" || raw.endsWith(".localhost") || raw.endsWith(".local") || raw.endsWith(".internal")) {
    return true;
  }
  const ipv4 = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (raw.includes(":")) {
    if (raw === "::1" || raw === "::") return true;
    if (/^(fc|fd|fe[89ab]|::ffff:127\.|::ffff:10\.|::ffff:192\.168\.|::ffff:169\.254\.)/i.test(raw)) return true;
  }
  return false;
}

/**
 * Validate an issuer URL per RFC 8414: HTTPS (or loopback HTTP when explicitly
 * allowed for local development), no userinfo, no query, no fragment.
 */
export function isValidWorkloadIssuerUrl(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || value.trim() !== value) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:" && options.allowLoopbackHttp && isLoopbackHostname(url.hostname)) return true;
  return false;
}

/**
 * Validate a JWKS endpoint URL with SSRF protection against loopback,
 * link-local, and private RFC 1918 / RFC 4193 / CGNAT addresses.
 */
export function isValidJwksUri(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || value.trim() !== value) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "http:") {
    return Boolean(options.allowLoopbackHttp && isLoopbackHostname(url.hostname));
  }
  if (url.protocol !== "https:") return false;
  if (!options.allowLoopbackHttp && isPrivateOrLocalHostname(url.hostname)) return false;
  return true;
}

export function parseScopeList(scope: string | undefined): string[] {
  if (!scope) return [];
  const trimmed = scope.trim();
  if (!trimmed) return [];
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (!SCOPE_TOKEN_PATTERN.test(token)) {
      throw new WorkloadGrantError("malformed_workload_grant", `invalid scope token: ${token}`);
    }
  }
  return [...new Set(tokens)];
}

/**
 * Intersect requested scopes with an issuer policy's allowed scopes.
 * Absence of requested scopes defaults to the policy's allowed scopes;
 * an explicit empty array narrows to empty.
 */
export function intersectScopes(
  requested: readonly string[] | undefined,
  allowed: readonly string[],
): string[] {
  const allowedSet = new Set(allowed);
  if (requested === undefined) return [...allowedSet];
  return [...new Set(requested.filter((scope) => allowedSet.has(scope)))];
}

export function validateWorkloadGrantHeader(value: unknown): asserts value is WorkloadGrantHeader {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkloadGrantError("malformed_workload_grant", "JOSE header must be an object");
  }
  const header = value as Record<string, unknown>;
  if (header.typ !== WORKLOAD_GRANT_JWT_TYPE) {
    throw new WorkloadGrantError(
      "malformed_workload_grant",
      `expected typ "${WORKLOAD_GRANT_JWT_TYPE}"`,
    );
  }
  if (!isWorkloadGrantAlgorithm(header.alg)) {
    throw new WorkloadGrantError(
      "unsupported_algorithm",
      `unsupported WAG signing algorithm: ${String(header.alg)}`,
    );
  }
  if (typeof header.kid !== "string" || !KID_PATTERN.test(header.kid)) {
    throw new WorkloadGrantError("malformed_workload_grant", "JOSE header requires a valid kid");
  }
}

export function validateWorkloadGrantClaims(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): asserts value is WorkloadGrantClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkloadGrantError("malformed_workload_grant", "JWT claims must be an object");
  }
  const claims = value as Record<string, unknown>;
  if (!isValidWorkloadIssuerUrl(claims.iss, options)) {
    throw new WorkloadGrantError("invalid_issuer", "invalid or non-HTTPS iss claim");
  }
  if (typeof claims.sub !== "string" || !SUB_PATTERN.test(claims.sub)) {
    throw new WorkloadGrantError("malformed_workload_grant", "invalid sub claim");
  }
  if (typeof claims.aud !== "string" || !isValidWorkloadIssuerUrl(claims.aud, options)) {
    throw new WorkloadGrantError("invalid_audience", "invalid aud claim");
  }
  if (typeof claims.jti !== "string" || !JTI_PATTERN.test(claims.jti)) {
    throw new WorkloadGrantError("malformed_workload_grant", "invalid jti claim");
  }
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) {
    throw new WorkloadGrantError("malformed_workload_grant", "iat and exp must be integer Unix seconds");
  }
  const iat = claims.iat as number;
  const exp = claims.exp as number;
  if (exp <= iat || exp - iat > WORKLOAD_GRANT_MAX_TTL_SECONDS) {
    throw new WorkloadGrantError(
      "workload_grant_lifetime",
      `assertion lifetime must be between 1 and ${WORKLOAD_GRANT_MAX_TTL_SECONDS} seconds`,
    );
  }
  if (claims.scope !== undefined) {
    if (typeof claims.scope !== "string" || claims.scope.length > 2048) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid scope claim");
    }
    parseScopeList(claims.scope);
  }
  if (claims.nickname !== undefined) {
    if (typeof claims.nickname !== "string" || claims.nickname.length === 0 || claims.nickname.length > 256 || /[\x00-\x1f\x7f]/.test(claims.nickname)) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid nickname claim");
    }
  }
  if (claims.roles !== undefined) {
    if (
      !Array.isArray(claims.roles)
      || claims.roles.length > 32
      || !claims.roles.every((role) => typeof role === "string" && role.length > 0 && role.length <= 128 && !/[\x00-\x1f\x7f]/.test(role))
    ) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid roles claim");
    }
  }
}

export function encodeWorkloadGrantSigningInput(
  header: WorkloadGrantHeader,
  claims: WorkloadGrantClaims,
  options: { allowLoopbackHttp?: boolean } = {},
): string {
  validateWorkloadGrantHeader(header);
  validateWorkloadGrantClaims(claims, options);
  const enc = new TextEncoder();
  return `${bytesToBase64Url(enc.encode(JSON.stringify(header)))}.${bytesToBase64Url(enc.encode(JSON.stringify(claims)))}`;
}

export function decodeWorkloadGrant(
  token: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): DecodedWorkloadGrant {
  if (typeof token !== "string" || token.length === 0 || token.length > WORKLOAD_GRANT_MAX_BYTES) {
    throw new WorkloadGrantError("malformed_workload_grant", "workload grant must be a compact JWS string");
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new WorkloadGrantError("malformed_workload_grant", "workload grant must have three JWS segments");
  }
  const headerBytes = base64UrlToBytes(parts[0]!);
  const payloadBytes = base64UrlToBytes(parts[1]!);
  const signature = base64UrlToBytes(parts[2]!);
  if (!headerBytes || !payloadBytes || !signature || signature.length === 0) {
    throw new WorkloadGrantError("malformed_workload_grant", "invalid base64url encoding in workload grant");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let header: unknown;
  let claims: unknown;
  try {
    header = JSON.parse(decoder.decode(headerBytes));
    claims = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    throw new WorkloadGrantError("malformed_workload_grant", "invalid JSON in workload grant");
  }
  validateWorkloadGrantHeader(header);
  validateWorkloadGrantClaims(claims, options);
  if (signature.length !== 64) {
    throw new WorkloadGrantError("workload_grant_signature", "invalid signature length for ES256/EdDSA");
  }
  return {
    header,
    claims,
    signingInput: `${parts[0]!}.${parts[1]!}`,
    signature,
  };
}

export function checkWorkloadGrantTime(claims: WorkloadGrantClaims, nowSeconds: number): void {
  if (claims.iat > nowSeconds + WORKLOAD_GRANT_CLOCK_SKEW_SECONDS) {
    throw new WorkloadGrantError("workload_grant_expired", "workload grant is future-dated");
  }
  if (!(nowSeconds < claims.exp)) {
    throw new WorkloadGrantError("workload_grant_expired", "workload grant has expired");
  }
}

export type VerifyWorkloadGrantOptions = {
  expectedIssuer: string;
  expectedAudience: string;
  nowSeconds?: number;
  allowLoopbackHttp?: boolean;
  subtle?: SubtleCrypto;
};

/**
 * Offline verification of an `oauth-wag+jwt` assertion against a JWKS using
 * WebCrypto. Supports ES256 (ECDSA P-256 SHA-256, IEEE P1363 64-byte raw
 * signature) and EdDSA (Ed25519). Replay (`jti`) and revocation checks remain
 * the caller's responsibility.
 */
export async function verifyWorkloadGrantWithJwks(
  token: string,
  jwks: WorkloadGrantJwks,
  options: VerifyWorkloadGrantOptions,
): Promise<{ header: WorkloadGrantHeader; claims: WorkloadGrantClaims }> {
  const decoded = decodeWorkloadGrant(token, { allowLoopbackHttp: options.allowLoopbackHttp });
  if (decoded.claims.iss !== options.expectedIssuer) {
    throw new WorkloadGrantError("invalid_issuer", "workload grant issuer does not match expected issuer");
  }
  if (decoded.claims.aud !== options.expectedAudience) {
    throw new WorkloadGrantError("invalid_audience", "workload grant audience does not match expected audience");
  }

  const keyEntry = jwks.keys.find((key) => key.kid === decoded.header.kid && (key.use === undefined || key.use === "sig"));
  if (!keyEntry) {
    throw new WorkloadGrantError("unknown_key", `no signing key found for kid "${decoded.header.kid}"`);
  }
  if (keyEntry.alg !== undefined && keyEntry.alg !== decoded.header.alg) {
    throw new WorkloadGrantError("unsupported_algorithm", "JWK algorithm does not match JWT header alg");
  }

  const subtle = options.subtle ?? globalThis.crypto?.subtle;
  if (!subtle) {
    throw new WorkloadGrantError("workload_grant_signature", "WebCrypto is unavailable");
  }

  const data = new TextEncoder().encode(decoded.signingInput);
  let verified = false;
  try {
    if (decoded.header.alg === "ES256") {
      if (keyEntry.kty !== "EC" || keyEntry.crv !== "P-256") {
        throw new WorkloadGrantError("unsupported_algorithm", "ES256 requires an EC P-256 JWK");
      }
      const key = await subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x: keyEntry.x, y: keyEntry.y, ext: true },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      verified = await subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        decoded.signature as BufferSource,
        data as BufferSource,
      );
    } else if (decoded.header.alg === "EdDSA") {
      if (keyEntry.kty !== "OKP" || keyEntry.crv !== "Ed25519") {
        throw new WorkloadGrantError("unsupported_algorithm", "EdDSA requires an OKP Ed25519 JWK");
      }
      const key = await subtle.importKey(
        "jwk",
        { kty: "OKP", crv: "Ed25519", x: keyEntry.x, ext: true },
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      verified = await subtle.verify(
        { name: "Ed25519" },
        key,
        decoded.signature as BufferSource,
        data as BufferSource,
      );
    }
  } catch (error) {
    if (error instanceof WorkloadGrantError) throw error;
    verified = false;
  }

  if (!verified) {
    throw new WorkloadGrantError("workload_grant_signature", "workload grant signature does not verify");
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  checkWorkloadGrantTime(decoded.claims, nowSeconds);
  return { header: decoded.header, claims: decoded.claims };
}

/**
 * Deterministic, collision-free Scout actor ID for a verified external WAG
 * workload: `wag.<16 lowercase hex chars of SHA-256(issuer + "\0" + subject)>`.
 */
export async function workloadGrantActorId(
  issuer: string,
  subject: string,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<string> {
  if (!subtle) {
    throw new WorkloadGrantError("workload_grant_signature", "WebCrypto is unavailable");
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(`${issuer}\0${subject}`));
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `wag.${hex}`;
}

/**
 * Convert a verified `WorkloadGrantPrincipal` into an autonomous
 * `PrincipalAgent` for `can(principal, action, resource, null)`.
 *
 * A WAG assertion proves a workload acting on its own behalf, never a human
 * initiator or `local_operator`, and is always capped by `owner`.
 */
export function workloadGrantPrincipalAgent(
  principal: WorkloadGrantPrincipal,
  owner: PrincipalPerson | null,
  grant: Omit<AgentGrant, "autonomous"> | null,
): PrincipalAgent {
  return {
    kind: "agent",
    id: principal.agentId,
    owner,
    grant: grant ? { ...grant, autonomous: true } : null,
  };
}
