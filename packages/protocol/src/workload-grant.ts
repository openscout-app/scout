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
  /** Workload Identity Provider issuer URL (no trailing slash). */
  iss: string;
  /** Opaque, immutable, never-reassigned workload identifier. */
  sub: string;
  /** Target Authorization Server issuer identifier (string or non-empty array per RFC 7519 §4.1.3). */
  aud: string | readonly string[];
  /** Issued-at timestamp in Unix seconds. */
  iat: number;
  /** Optional not-before timestamp in Unix seconds (RFC 7519 §4.1.5). */
  nbf?: number;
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
  key_ops?: readonly string[];
};

export type WorkloadGrantOkpPublicJwk = {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  use?: "sig";
  alg?: "EdDSA";
  key_ops?: readonly string[];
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

/** Reject lone UTF-16 surrogates so strings hash unambiguously under UTF-8. */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function isValidWorkloadId(value: unknown): value is string {
  return typeof value === "string" && WORKLOAD_ID_PATTERN.test(value);
}

export function isWorkloadGrantAlgorithm(value: unknown): value is WorkloadGrantAlgorithm {
  return typeof value === "string" && (WORKLOAD_GRANT_ALGORITHMS as readonly string[]).includes(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "0:0:0:0:0:0:0:1";
}

function isBlockedIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** Expand a normalized IPv6 address (with optional dotted-quad IPv4 suffix) to eight 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const ipv4Suffix = addr.match(/:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Suffix) {
    const octets = ipv4Suffix.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, ipv4Suffix.index!)}:${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const hexGroups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (hexGroups.length !== 8) return null;
  const groups: number[] = [];
  for (const hex of hexGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    groups.push(parseInt(hex, 16));
  }
  return groups;
}

export function isPrivateOrLocalHostname(hostname: string): boolean {
  const raw = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (raw === "localhost" || raw.endsWith(".localhost") || raw.endsWith(".local") || raw.endsWith(".internal")) {
    return true;
  }
  const ipv4 = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isBlockedIpv4Octets(Number(ipv4[1]), Number(ipv4[2]));
  }
  if (raw.includes(":")) {
    const groups = parseIpv6Groups(raw);
    if (!groups) return true; // Fail closed on unparseable IPv6 literal.
    const allZeroPrefix = groups.slice(0, 6).every((g) => g === 0);
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96)
    const isIpv4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const isIpv4Translated = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    if (isIpv4Mapped || isIpv4Translated || allZeroPrefix) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      if (isBlockedIpv4Octets(a, b)) return true;
    }
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((groups[0]! & 0xfe00) === 0xfc00) return true;
    if ((groups[0]! & 0xffc0) === 0xfe80) return true;
    if ((groups[0]! & 0xff00) === 0xff00) return true;
  }
  return false;
}

/**
 * Validate an issuer URL per RFC 8414: HTTPS (or loopback HTTP when explicitly
 * allowed for local development), no userinfo, no query, no fragment, and no
 * trailing slash so signed `iss` and discovery metadata match verbatim.
 */
export function isValidWorkloadIssuerUrl(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): value is string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 2048
    || value.trim() !== value
    || value.endsWith("/")
    || value.includes("?")
    || value.includes("#")
    || !isWellFormedUnicode(value)
  ) {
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
 * Preflight syntax and literal-address SSRF guard for a JWKS URL.
 *
 * Blocks non-HTTPS, loopback, link-local, RFC 1918, CGNAT, RFC 4193,
 * IPv4-mapped IPv6, and `.local`/`.internal` hostnames. When
 * `allowLoopbackHttp` is set, only explicit loopback hosts (`127.0.0.1`,
 * `localhost`, `[::1]`) are exempted; private RFC 1918 and link-local hosts
 * remain blocked for both HTTP and HTTPS.
 *
 * Fetchers must still validate resolved DNS addresses and disable/revalidate
 * redirects at connection time.
 */
export function isValidJwksUri(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): value is string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 2048
    || value.trim() !== value
    || !isWellFormedUnicode(value)
  ) {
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
  if (options.allowLoopbackHttp && isLoopbackHostname(url.hostname)) return true;
  if (isPrivateOrLocalHostname(url.hostname)) return false;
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
  // RFC 7515 §4.1.11: reject any unrecognized critical header extensions.
  if (Object.hasOwn(header, "crit") && header.crit !== undefined) {
    throw new WorkloadGrantError("malformed_workload_grant", "unsupported critical JOSE header extension (crit)");
  }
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

export const WORKLOAD_GRANT_MAX_AUDIENCES = 16;

export function workloadGrantMatchesAudience(
  aud: string | readonly string[],
  expectedAudience: string,
): boolean {
  if (typeof aud === "string") {
    return aud === expectedAudience;
  }
  return Array.isArray(aud) && aud.includes(expectedAudience);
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
  if (typeof claims.sub !== "string" || !SUB_PATTERN.test(claims.sub) || !isWellFormedUnicode(claims.sub)) {
    throw new WorkloadGrantError("malformed_workload_grant", "invalid sub claim");
  }
  const validAud = typeof claims.aud === "string"
    ? isValidWorkloadIssuerUrl(claims.aud, options)
    : Array.isArray(claims.aud)
      && claims.aud.length >= 1
      && claims.aud.length <= WORKLOAD_GRANT_MAX_AUDIENCES
      && claims.aud.every((entry) => typeof entry === "string" && isValidWorkloadIssuerUrl(entry, options));
  if (!validAud) {
    throw new WorkloadGrantError("invalid_audience", "invalid aud claim");
  }
  if (typeof claims.jti !== "string" || !JTI_PATTERN.test(claims.jti) || !isWellFormedUnicode(claims.jti)) {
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
  if (claims.nbf !== undefined) {
    if (!Number.isSafeInteger(claims.nbf) || (claims.nbf as number) >= exp) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid nbf claim");
    }
  }
  if (claims.scope !== undefined) {
    if (typeof claims.scope !== "string" || claims.scope.length > 2048 || claims.scope.trim().length === 0) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid scope claim");
    }
    parseScopeList(claims.scope);
  }
  if (claims.nickname !== undefined) {
    if (
      typeof claims.nickname !== "string"
      || claims.nickname.length === 0
      || claims.nickname.length > 256
      || /[\x00-\x1f\x7f]/.test(claims.nickname)
      || !isWellFormedUnicode(claims.nickname)
    ) {
      throw new WorkloadGrantError("malformed_workload_grant", "invalid nickname claim");
    }
  }
  if (claims.roles !== undefined) {
    if (
      !Array.isArray(claims.roles)
      || claims.roles.length > 32
      || !claims.roles.every(
        (role) =>
          typeof role === "string"
          && role.length > 0
          && role.length <= 128
          && !/[\x00-\x1f\x7f]/.test(role)
          && isWellFormedUnicode(role),
      )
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
  if (claims.nbf !== undefined && nowSeconds + WORKLOAD_GRANT_CLOCK_SKEW_SECONDS < claims.nbf) {
    throw new WorkloadGrantError("workload_grant_expired", "workload grant is not yet valid (nbf)");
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
  if (!workloadGrantMatchesAudience(decoded.claims.aud, options.expectedAudience)) {
    throw new WorkloadGrantError("invalid_audience", "workload grant audience does not match expected audience");
  }

  const keyEntry = jwks.keys.find(
    (key) =>
      key.kid === decoded.header.kid
      && (key.use === undefined || key.use === "sig")
      && (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"))),
  );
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
 * Deterministic Scout actor ID for a verified external WAG workload:
 * `wag.<32 lowercase hex chars (128-bit SHA-256 prefix) of issuer + "\0" + subject>`.
 *
 * Rejects ill-formed Unicode so distinct subjects never collapse onto the same
 * UTF-8 bytes. Authorization boundaries must still retain the exact `(issuer, subject)`
 * tuple as authoritative.
 */
export async function workloadGrantActorId(
  issuer: string,
  subject: string,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<string> {
  if (!isWellFormedUnicode(issuer) || !isWellFormedUnicode(subject)) {
    throw new WorkloadGrantError("malformed_workload_grant", "issuer and subject must be well-formed Unicode");
  }
  if (!subtle) {
    throw new WorkloadGrantError("workload_grant_signature", "WebCrypto is unavailable");
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(`${issuer}\0${subject}`));
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `wag.${hex}`;
}

/**
 * Convert a verified `WorkloadGrantPrincipal` into a `PrincipalAgent` for
 * `can(principal, action, resource, null)`.
 *
 * Preserves `grant.autonomous` verbatim: a turn-only grant (`autonomous` absent
 * or `false`) fails closed with `turn_required` unless the owner explicitly
 * authorized standing autonomy.
 */
export function workloadGrantPrincipalAgent(
  principal: WorkloadGrantPrincipal,
  owner: PrincipalPerson | null,
  grant: AgentGrant | null,
): PrincipalAgent {
  return {
    kind: "agent",
    id: principal.agentId,
    owner,
    grant: grant ? { ...grant } : null,
  };
}
