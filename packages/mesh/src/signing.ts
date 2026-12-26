// @openscout/mesh — Asymmetric Ed25519 request signing, destination/query binding, and restart-safe replay guard.

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

export const MAX_CLOCK_SKEW_MS = 5 * 60_000; // 5 minutes (tolerates sleep/wake NTP drift)
const RESTART_FLOOR_GRACE_MS = 15_000;
const MAX_NONCES_PER_PEER = 10_000;

export interface MeshIdentity {
  readonly nodeId: string;
  readonly keyId: string;
  readonly privateKey: KeyObject;
  readonly publicKey: string; // base64url SPKI DER (safe to store in peers.public_key and expose)
}

export function generateMeshIdentity(nodeId: string, keyId = `k_${randomBytes(6).toString("hex")}`): MeshIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return {
    nodeId,
    keyId,
    privateKey,
    publicKey: Buffer.from(spki).toString("base64url"),
  };
}

export function exportPrivateKeyPem(privateKey: KeyObject): string {
  return privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

export function importMeshIdentity(nodeId: string, keyId: string, privateKeyPem: string): MeshIdentity {
  const privateKey = createPrivateKey(privateKeyPem);
  const publicKeyObj = createPublicKey(privateKey);
  const spki = publicKeyObj.export({ format: "der", type: "spki" });
  return {
    nodeId,
    keyId,
    privateKey,
    publicKey: Buffer.from(spki).toString("base64url"),
  };
}

export function importPeerPublicKey(publicKeyBase64Url: string): KeyObject {
  const der = Buffer.from(publicKeyBase64Url, "base64url");
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

export interface SignedHeaderInput {
  readonly identity: MeshIdentity;
  readonly destinationNodeId: string;
  readonly method: string;
  readonly path: string;
  readonly query?: string;
  readonly body: string;
  readonly timestamp?: number;
  readonly nonce?: string;
}

export function buildCanonicalPayload(fields: {
  readonly nodeId: string;
  readonly destinationNodeId: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly body: string;
}): string {
  const headerFields = [
    fields.nodeId,
    fields.destinationNodeId,
    fields.method,
    fields.path,
    fields.query,
    fields.timestamp,
    fields.nonce,
  ];
  for (const val of headerFields) {
    if (val.includes("\n") || val.includes("\r")) {
      throw new Error("Mesh signature header fields must not contain newlines");
    }
  }
  return [
    fields.nodeId,
    fields.destinationNodeId,
    fields.method.toUpperCase(),
    fields.path,
    fields.query,
    fields.timestamp,
    fields.nonce,
    fields.body,
  ].join("\n");
}

export function signMeshRequest(input: SignedHeaderInput): Record<string, string> {
  const timestamp = String(input.timestamp ?? Date.now());
  const nonce = input.nonce ?? randomBytes(16).toString("base64url");
  const query = input.query ?? "";
  const canonical = buildCanonicalPayload({
    nodeId: input.identity.nodeId,
    destinationNodeId: input.destinationNodeId,
    method: input.method,
    path: input.path,
    query,
    timestamp,
    nonce,
    body: input.body,
  });
  const sig = cryptoSign(null, Buffer.from(canonical, "utf8"), input.identity.privateKey).toString("base64url");
  return {
    "x-scout-node-id": input.identity.nodeId,
    "x-scout-dest-node-id": input.destinationNodeId,
    "x-scout-key-id": input.identity.keyId,
    "x-scout-timestamp": timestamp,
    "x-scout-nonce": nonce,
    "x-scout-signature": sig,
  };
}

export interface VerifyMeshResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly peerNodeId?: string;
  readonly keyId?: string;
}

export class NonceReplayGuard {
  private readonly seenByPeer = new Map<string, Map<string, number>>();
  private readonly bootedAt: number;

  constructor(bootedAt = Date.now()) {
    this.bootedAt = bootedAt;
  }

  checkAndRemember(peerNodeId: string, nonce: string, timestampMs: number, now = Date.now()): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (!Number.isFinite(timestampMs)) {
      return { ok: false, reason: "mesh_invalid_timestamp" };
    }
    if (Math.abs(now - timestampMs) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: "mesh_timestamp_out_of_window" };
    }
    // Restart replay floor: reject packets timestamped before this daemon booted (with small NTP grace).
    if (timestampMs < this.bootedAt - RESTART_FLOOR_GRACE_MS) {
      return { ok: false, reason: "mesh_pre_boot_replay" };
    }

    let peerMap = this.seenByPeer.get(peerNodeId);
    if (!peerMap) {
      peerMap = new Map();
      this.seenByPeer.set(peerNodeId, peerMap);
    }

    // Prune expired entries lazily.
    const cutoff = now - MAX_CLOCK_SKEW_MS;
    if (peerMap.size > 256) {
      for (const [k, ts] of peerMap) {
        if (ts < cutoff) peerMap.delete(k);
      }
    }

    if (peerMap.has(nonce)) {
      return { ok: false, reason: "mesh_nonce_replayed" };
    }

    if (peerMap.size >= MAX_NONCES_PER_PEER) {
      // Evict oldest key to keep memory strictly bounded.
      const oldest = peerMap.keys().next().value;
      if (oldest !== undefined) peerMap.delete(oldest);
    }
    peerMap.set(nonce, timestampMs);
    return { ok: true };
  }
}

export function verifyMeshRequest(params: {
  readonly headers: Headers;
  readonly expectedDestinationNodeId: string;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: string;
  readonly lookupPeerKey: (nodeId: string, keyId: string) => { readonly publicKey: string; readonly trusted: boolean } | null;
  readonly replayGuard: NonceReplayGuard;
  readonly now?: number;
}): VerifyMeshResult {
  const peerNodeId = params.headers.get("x-scout-node-id")?.trim() ?? "";
  const destNodeId = params.headers.get("x-scout-dest-node-id")?.trim() ?? "";
  const keyId = params.headers.get("x-scout-key-id")?.trim() ?? "";
  const timestampRaw = params.headers.get("x-scout-timestamp")?.trim() ?? "";
  const nonce = params.headers.get("x-scout-nonce")?.trim() ?? "";
  const signature = params.headers.get("x-scout-signature")?.trim() ?? "";

  if (!peerNodeId || !destNodeId || !keyId || !timestampRaw || !nonce || !signature) {
    return { ok: false, reason: "mesh_missing_auth_headers" };
  }
  if (destNodeId !== params.expectedDestinationNodeId) {
    return { ok: false, reason: "mesh_destination_mismatch" };
  }

  const peerRecord = params.lookupPeerKey(peerNodeId, keyId);
  if (!peerRecord) {
    return { ok: false, reason: "mesh_unknown_peer_or_key" };
  }
  if (!peerRecord.trusted) {
    return { ok: false, reason: "mesh_peer_not_trusted" };
  }

  let canonical: string;
  try {
    canonical = buildCanonicalPayload({
      nodeId: peerNodeId,
      destinationNodeId: destNodeId,
      method: params.method,
      path: params.path,
      query: params.query,
      timestamp: timestampRaw,
      nonce,
      body: params.body,
    });
  } catch {
    return { ok: false, reason: "mesh_invalid_header_chars" };
  }

  // Verify cryptographic signature BEFORE recording nonce in replayGuard so unsigned traffic
  // can NEVER evict valid nonces from a peer's replay map!
  try {
    const pubKey = importPeerPublicKey(peerRecord.publicKey);
    const sigBuf = Buffer.from(signature, "base64url");
    const valid = cryptoVerify(null, Buffer.from(canonical, "utf8"), pubKey, sigBuf);
    if (!valid) {
      return { ok: false, reason: "mesh_invalid_signature" };
    }
  } catch {
    return { ok: false, reason: "mesh_signature_verify_error" };
  }

  const timestampMs = Number.parseInt(timestampRaw, 10);
  const replay = params.replayGuard.checkAndRemember(peerNodeId, nonce, timestampMs, params.now);
  if (!replay.ok) {
    return { ok: false, reason: replay.reason };
  }

  return { ok: true, peerNodeId, keyId };
}
