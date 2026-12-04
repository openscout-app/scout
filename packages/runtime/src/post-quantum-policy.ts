/**
 * Post-quantum policy for every Scout channel that carries keys or signatures:
 * mesh TLS, mesh request and node-card signatures, phone pairing (Noise),
 * sealed push content and Scout Hub chunks.
 *
 * From Scout 0.7.2 every channel is post-quantum by default. A peer, phone or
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

/** The first Scout release that refuses classical-only peers. */
export const POST_QUANTUM_MIN_SCOUT_VERSION = "0.7.2";

/** The emergency switch that re-enables classical fallbacks. */
export const ALLOW_CLASSICAL_CRYPTO_ENV = "OPENSCOUT_ALLOW_CLASSICAL_CRYPTO";

/** Hybrid ML-KEM-768 + X25519 TLS 1.3 key-exchange group. */
export const MESH_TLS_POST_QUANTUM_GROUP = "X25519MLKEM768";

/** Groups offered only when the emergency switch is on. */
const MESH_TLS_CLASSICAL_FALLBACK_GROUPS = "X25519MLKEM768:X25519:P-256:P-384";

/** How a pre-0.7.2 Scout is brought up to date on its own machine. */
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

export function classicalCryptoAllowed(env: Env = process.env): boolean {
  return env[ALLOW_CLASSICAL_CRYPTO_ENV] === "1";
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
      + "Use this only in an emergency, and unset it once every peer runs Scout "
      + `${POST_QUANTUM_MIN_SCOUT_VERSION} or newer.`,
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
  /** What exactly was missing, in a few words. */
  reason: string;
  /** The command that fixes it, and where it is run. */
  upgrade?: string;
  /** What it must become; defaults to "Scout 0.7.2 or newer". */
  requirement?: string;
};

/** One sentence the operator can act on. Always starts with the code. */
export function peerNotPostQuantumMessage(detail: PeerNotPostQuantumDetail): string {
  const who = detail.peerVersion ? `Scout ${detail.peerVersion} on ${detail.peer}` : detail.peer;
  const upgrade = detail.upgrade
    ?? `run \`${POST_QUANTUM_UPGRADE_COMMAND}\` on that machine`;
  const requirement = detail.requirement ?? `Scout ${POST_QUANTUM_MIN_SCOUT_VERSION} or newer`;
  return `${PEER_NOT_POST_QUANTUM}: ${who} is not post-quantum (${detail.reason}); `
    + `it must upgrade to ${requirement}: ${upgrade}.`;
}

export class PeerNotPostQuantumError extends Error {
  override readonly name = "PeerNotPostQuantumError";
  readonly code = PEER_NOT_POST_QUANTUM;
  readonly channel: PostQuantumChannel;
  readonly peer: string;
  readonly peerVersion: string | null;
  readonly reason: string;

  constructor(detail: PeerNotPostQuantumDetail) {
    super(peerNotPostQuantumMessage(detail));
    this.channel = detail.channel;
    this.peer = detail.peer;
    this.peerVersion = detail.peerVersion ?? null;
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

export type PostQuantumStatus = {
  /** True unless the emergency switch is on. */
  strict: boolean;
  minimumPeerVersion: string;
  meshTlsGroups: string;
  /** Present when the emergency switch is on; says so in one line. */
  classicalAllowedBy?: string;
  refusals: PostQuantumRefusal[];
};

/** This runtime's posture, for status endpoints and doctors. */
export function postQuantumStatus(env: Env = process.env): PostQuantumStatus {
  const classical = classicalCryptoAllowed(env);
  return {
    strict: !classical,
    minimumPeerVersion: POST_QUANTUM_MIN_SCOUT_VERSION,
    meshTlsGroups: classical ? MESH_TLS_CLASSICAL_FALLBACK_GROUPS : MESH_TLS_POST_QUANTUM_GROUP,
    ...(classical ? { classicalAllowedBy: `${ALLOW_CLASSICAL_CRYPTO_ENV}=1` } : {}),
    refusals: listPostQuantumRefusals(),
  };
}
