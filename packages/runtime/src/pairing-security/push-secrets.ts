// Post-quantum push secrets, one per paired phone.
//
// Each hybrid Noise handshake (XXhfs/IKhfs) derives a 32-byte session secret
// under the label "openscout.push.v2" on both ends. The Mac keeps the one from
// the latest post-quantum session with each trusted phone, so that the runtime
// can seal Envelope v2 pushes (mobile-push-seal.ts) for it after the session
// ends. The phone keeps the same secret from the same handshake.
//
// The file sits next to identity.json in the pairing directory, owner-only
// (0600), and is replaced atomically. It holds no peer authority: a secret is
// only used for a phone that is still in the trusted-peer store.

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { resolveOpenScoutPairingHome } from "../support-paths.js";

export const PUSH_SECRETS_FILE = "push-secrets.json";
const PUSH_SECRET_BYTES = 32;

type PushSecretsFile = {
  version: 1;
  peers: Record<string, { secret: string; updatedAt: string }>;
};

function pushSecretsPath(pairingDir: string): string {
  return join(pairingDir, PUSH_SECRETS_FILE);
}

function readPushSecrets(pairingDir: string): PushSecretsFile {
  const path = pushSecretsPath(pairingDir);
  if (!existsSync(path)) return { version: 1, peers: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PushSecretsFile>;
    if (parsed?.version !== 1 || !parsed.peers || typeof parsed.peers !== "object") return { version: 1, peers: {} };
    return { version: 1, peers: parsed.peers };
  } catch {
    return { version: 1, peers: {} };
  }
}

function validPeerKey(publicKeyHex: string): string | null {
  const key = publicKeyHex.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(key) ? key : null;
}

/** Keep the push secret of the latest post-quantum session with this phone. */
export function savePushSecret(
  peerPublicKeyHex: string,
  secret: Uint8Array,
  pairingDir: string = resolveOpenScoutPairingHome(),
  now: Date = new Date(),
): void {
  const peer = validPeerKey(peerPublicKeyHex);
  if (!peer) throw new Error("push secret: invalid peer public key");
  if (secret.length !== PUSH_SECRET_BYTES) throw new Error(`push secret must be ${PUSH_SECRET_BYTES} bytes`);
  mkdirSync(pairingDir, { recursive: true, mode: 0o700 });
  const current = readPushSecrets(pairingDir);
  current.peers[peer] = { secret: Buffer.from(secret).toString("hex"), updatedAt: now.toISOString() };
  const path = pushSecretsPath(pairingDir);
  const stage = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(current, null, 2)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(stage); } catch { /* already gone */ }
    throw error;
  }
  closeSync(fd);
  renameSync(stage, path);
  chmodSync(path, 0o600);
}

/** The push secret of the latest post-quantum session with this phone, or null. */
export function loadPushSecret(
  peerPublicKeyHex: string,
  pairingDir: string = resolveOpenScoutPairingHome(),
): Uint8Array | null {
  const peer = validPeerKey(peerPublicKeyHex);
  if (!peer) return null;
  const secret = readPushSecrets(pairingDir).peers[peer]?.secret;
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) return null;
  return Uint8Array.from(Buffer.from(secret, "hex"));
}

/** Drop a revoked/unpaired phone's push secret from disk. Returns true if removed. */
export function deletePushSecret(
  peerPublicKeyHex: string,
  pairingDir: string = resolveOpenScoutPairingHome(),
): boolean {
  const peer = validPeerKey(peerPublicKeyHex);
  if (!peer) return false;
  const path = pushSecretsPath(pairingDir);
  if (!existsSync(path)) return false;
  const current = readPushSecrets(pairingDir);
  if (!Object.prototype.hasOwnProperty.call(current.peers, peer)) return false;
  delete current.peers[peer];
  const stage = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(current, null, 2)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(stage); } catch { /* already gone */ }
    throw error;
  }
  closeSync(fd);
  renameSync(stage, path);
  chmodSync(path, 0o600);
  return true;
}
