/**
 * Post-quantum policy for every Scout channel that carries keys or signatures:
 * mesh TLS, mesh request and node-card signatures, phone pairing (Noise),
 * sealed push content and Scout Hub chunks.
 *
 * Every channel is post-quantum by default. A peer, phone or
 * reporter that can only do classical cryptography is refused with the code
 * `peer_not_post_quantum` and a message that names what to upgrade. Refusals
 * are kept in memory so `scout hosts`, `scout mesh doctor` and the runtime's
 * peer status can show them.
 *
 * `OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1` turns the classical fallbacks back on.
 * It is an emergency switch: every channel that uses it logs a warning, and
 * the runtime reports it in its status.
 */

export const PEER_NOT_POST_QUANTUM = "peer_not_post_quantum" as const;

/** The emergency switch that re-enables classical fallbacks. */
export const ALLOW_CLASSICAL_CRYPTO_ENV = "OPENSCOUT_ALLOW_CLASSICAL_CRYPTO";

/**
 * Time-bounded emergency override (Unix epoch ms or ISO-8601 timestamp).
 * Automatically expires so a temporary rollback cannot linger indefinitely;
 * capped at 24 hours from the current clock.
 */
export const ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV = "OPENSCOUT_ALLOW_CLASSICAL_CRYPTO_UNTIL";
export const MAX_CLASSICAL_OVERRIDE_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** Hybrid ML-KEM-768 + X25519 TLS 1.3 key-exchange group. */
export const MESH_TLS_POST_QUANTUM_GROUP = "X25519MLKEM768";

/** Groups offered only when the emergency switch is on. */
const MESH_TLS_CLASSICAL_FALLBACK_GROUPS = "X25519MLKEM768:X25519:P-256:P-384";

/** How an older classical-only Scout is brought up to date on its own machine. */
export const POST_QUANTUM_UPGRADE_COMMAND = "scout update";

export type PostQuantumChannel =
  | "mesh-tls"
  | "mesh-signature"
  | "node-card"
  | "pairing"
  | "push"
  | "hub"
  | "iroh";

type Env = Record<string, string | undefined>;

function parseClassicalUntil(raw: string | undefined, now: number): number | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= now) return null;
  // Cap any time-bounded override at 24h so a far-future timestamp cannot act as permanent.
  return Math.min(parsed, now + MAX_CLASSICAL_OVERRIDE_WINDOW_MS);
}

export function classicalCryptoAllowed(env: Env = process.env, now: number = Date.now()): boolean {
  if (env[ALLOW_CLASSICAL_CRYPTO_ENV] === "1") return true;
  return parseClassicalUntil(env[ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV], now) !== null;
}

const warnedChannels = new Set<string>();

/**
 * Warn once per process and channel that the emergency switch is on. Returns
 * whether classical cryptography is allowed, so callers can write
 * `if (allowClassical("push")) { ... }`.
 */
export function allowClassical(
  channel: PostQuantumChannel,
  env: Env = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
): boolean {
  if (!classicalCryptoAllowed(env)) return false;
  if (!warnedChannels.has(channel)) {
    warnedChannels.add(channel);
    warn(
      `[openscout-runtime] WARNING: ${ALLOW_CLASSICAL_CRYPTO_ENV}=1 — ${channel} accepts classical (non-post-quantum) peers. `
      + "Use this only in an emergency, and unset it once every peer runs a post-quantum Scout release.",
    );
  }
  return true;
}

/** `ecdhCurve` for mesh TLS listeners and mesh TLS clients. */
export function meshTlsEcdhCurve(env: Env = process.env): string {
  return allowClassical("mesh-tls", env) ? MESH_TLS_CLASSICAL_FALLBACK_GROUPS : MESH_TLS_POST_QUANTUM_GROUP;
}

/**
 * Minimum TLS version for mesh TLS. The hybrid group exists only in TLS 1.3,
 * so `OPENSCOUT_MESH_TLS_ALLOW_TLS12=1` takes effect only together with the
 * classical emergency switch.
 */
export function meshTlsMinVersion(env: Env = process.env): "TLSv1.2" | "TLSv1.3" {
  return env.OPENSCOUT_MESH_TLS_ALLOW_TLS12 === "1" && classicalCryptoAllowed(env) ? "TLSv1.2" : "TLSv1.3";
}

export type PeerNotPostQuantumDetail = {
  channel: PostQuantumChannel;
  /** A name the operator recognises: node label, node id, device id or repo label. */
  peer: string;
  /** The peer's Scout (or app) version, when it said. */
  peerVersion?: string | null;
  /** True when the peer already advertises post-quantum capability (e.g. mesh-pq-requests) and only lacks a published key. */
  postQuantumCapable?: boolean;
  /** What exactly was missing, in a few words. */
  reason: string;
  /** The command that fixes it, and where it is run. */
  upgrade?: string;
  /** What it must become; defaults to "a post-quantum Scout release". */
  requirement?: string;
};

/** Historical protocol cutover: hybrid ML-DSA-65 mesh requests became mandatory in this release series. */
const POST_QUANTUM_CUTOVER_RELEASE = [0, 7, 2] as const;

function isPostQuantumScoutRelease(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version
    .replace(/^v/, "")
    .split(/[.-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
  const [minMajor, minMinor, minPatch] = POST_QUANTUM_CUTOVER_RELEASE;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/** One sentence the operator can act on. Always starts with the code. */
export function peerNotPostQuantumMessage(detail: PeerNotPostQuantumDetail): string {
  const who = detail.peerVersion ? `Scout ${detail.peerVersion} on ${detail.peer}` : detail.peer;
  const pqCapable = detail.postQuantumCapable ?? (detail.peerVersion ? isPostQuantumScoutRelease(detail.peerVersion) : false);
  if (!detail.upgrade && pqCapable) {
    return `${PEER_NOT_POST_QUANTUM}: ${who} has not published a post-quantum key yet (${detail.reason}); `
      + "run `scout restart` on that machine so its runtime attaches one, then retry.";
  }
  const upgrade = detail.upgrade
    ?? `run \`${POST_QUANTUM_UPGRADE_COMMAND}\` on that machine`;
  const requirement = detail.requirement ?? "a post-quantum Scout release";
  return `${PEER_NOT_POST_QUANTUM}: ${who} is not post-quantum (${detail.reason}); `
    + `it must upgrade to ${requirement}: ${upgrade}.`;
}

export class PeerNotPostQuantumError extends Error {
  override readonly name = "PeerNotPostQuantumError";
  readonly code = PEER_NOT_POST_QUANTUM;
  readonly channel: PostQuantumChannel;
  readonly peer: string;
  readonly peerVersion: string | null;
  readonly postQuantumCapable: boolean;
  readonly reason: string;

  constructor(detail: PeerNotPostQuantumDetail) {
    super(peerNotPostQuantumMessage(detail));
    this.channel = detail.channel;
    this.peer = detail.peer;
    this.peerVersion = detail.peerVersion ?? null;
    this.postQuantumCapable = detail.postQuantumCapable ?? (detail.peerVersion ? isPostQuantumScoutRelease(detail.peerVersion) : false);
    this.reason = detail.reason;
  }
}

export function isPeerNotPostQuantum(value: unknown): boolean {
  if (value instanceof PeerNotPostQuantumError) return true;
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  return text.includes(PEER_NOT_POST_QUANTUM);
}

// ---------------------------------------------------------------------------
// Refusal record (in memory, per process)
// ---------------------------------------------------------------------------

export type PostQuantumRefusal = {
  code: typeof PEER_NOT_POST_QUANTUM;
  channel: PostQuantumChannel;
  peer: string;
  peerVersion: string | null;
  reason: string;
  message: string;
  firstAt: number;
  lastAt: number;
  count: number;
};

const MAX_REFUSALS = 64;
const refusals = new Map<string, PostQuantumRefusal>();

export function recordPostQuantumRefusal(
  detail: PeerNotPostQuantumDetail | PeerNotPostQuantumError,
  now: number = Date.now(),
): PostQuantumRefusal {
  const message = detail instanceof PeerNotPostQuantumError ? detail.message : peerNotPostQuantumMessage(detail);
  const key = `${detail.channel}\u0000${detail.peer}`;
  const existing = refusals.get(key);
  const entry: PostQuantumRefusal = {
    code: PEER_NOT_POST_QUANTUM,
    channel: detail.channel,
    peer: detail.peer,
    peerVersion: detail.peerVersion ?? existing?.peerVersion ?? null,
    reason: detail.reason,
    message,
    firstAt: existing?.firstAt ?? now,
    lastAt: now,
    count: (existing?.count ?? 0) + 1,
  };
  refusals.delete(key);
  refusals.set(key, entry);
  while (refusals.size > MAX_REFUSALS) {
    refusals.delete(refusals.keys().next().value as string);
  }
  return entry;
}

export function listPostQuantumRefusals(): PostQuantumRefusal[] {
  return [...refusals.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** Test seam. */
export function resetPostQuantumState(): void {
  refusals.clear();
  warnedChannels.clear();
}

export type PostQuantumPrimitivePosture = {
  meshTls: string;
  meshSignatures: string;
  nodeCards: string;
  accessCertificates: string;
  pairing: string;
  push: string;
  hub: string;
  iroh: string;
};

export type PostQuantumStatus = {
  /** True unless the emergency switch is on. */
  strict: boolean;
  meshTlsGroups: string;
  /** Exact cryptographic primitives enforced on every channel. */
  primitives: PostQuantumPrimitivePosture;
  /** Present when the emergency switch is on; says so in one line. */
  classicalAllowedBy?: string;
  /** Epoch ms when a time-bounded override expires, if set. */
  classicalAllowedUntil?: number;
  refusals: PostQuantumRefusal[];
};

/** Exact FIPS / IETF cryptographic primitives active on this runtime. */
export function postQuantumPrimitives(strict: boolean): PostQuantumPrimitivePosture {
  if (!strict) {
    return {
      meshTls: `TLS 1.3/1.2 (${MESH_TLS_CLASSICAL_FALLBACK_GROUPS})`,
      meshSignatures: "Ed25519 + optional ML-DSA-65 (classical fallback active)",
      nodeCards: "Ed25519 + optional ML-DSA-65 (classical fallback active)",
      accessCertificates: "Ed25519 + optional ML-DSA-65 (classical fallback active)",
      pairing: "Noise XXhfs/IKhfs or classical XX/IK (classical fallback active)",
      push: "Envelope v2 or classical v1 (classical fallback active)",
      hub: "Envelope v2 or classical v1 (classical fallback active)",
      iroh: "QUIC X25519MLKEM768 or classical (classical fallback active)",
    };
  }
  return {
    meshTls: "TLS 1.3 X25519MLKEM768 (SPKI-pinned)",
    meshSignatures: "Ed25519 + FIPS 204 ML-DSA-65",
    nodeCards: "Ed25519 + FIPS 204 ML-DSA-65 (mesh-pq-requests)",
    accessCertificates: "Ed25519 + FIPS 204 ML-DSA-65 (scout-access/1)",
    pairing: "Noise_XXhfs/IKhfs_25519+MLKEM768_AESGCM_SHA256",
    push: "Envelope v2 (Noise PQ pushSecret + X25519, HKDF-SHA256, AES-256-GCM)",
    hub: "Envelope v2 (FIPS 203 ML-KEM-768 + X25519 QSF combiner, HKDF-SHA256, AES-256-GCM)",
    iroh: "QUIC TLS 1.3 X25519MLKEM768 + hybrid ML-DSA-65 proofs",
  };
}

/** This runtime's posture, for status endpoints and doctors. */
export function postQuantumStatus(env: Env = process.env, now: number = Date.now()): PostQuantumStatus {
  const permanent = env[ALLOW_CLASSICAL_CRYPTO_ENV] === "1";
  const until = permanent ? null : parseClassicalUntil(env[ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV], now);
  const classical = permanent || until !== null;
  const strict = !classical;
  return {
    strict,
    meshTlsGroups: classical ? MESH_TLS_CLASSICAL_FALLBACK_GROUPS : MESH_TLS_POST_QUANTUM_GROUP,
    primitives: postQuantumPrimitives(strict),
    ...(permanent
      ? { classicalAllowedBy: `${ALLOW_CLASSICAL_CRYPTO_ENV}=1` }
      : until !== null
        ? {
            classicalAllowedBy: `${ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV}=${new Date(until).toISOString()}`,
            classicalAllowedUntil: until,
          }
        : {}),
    refusals: listPostQuantumRefusals(),
  };
}
