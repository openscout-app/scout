import { pairingTrustOwner } from "./pairing-security/trust-owner.js";
/**
 * Sealed push content: the Mac encrypts an agent notification for one paired
 * phone so it can ride inside the push. The relay and APNs carry it without
 * being able to read it, and the phone's Notification Service Extension opens
 * it locally — no call back to the Mac, so a push reads the same whether or
 * not the Mac is reachable.
 *
 * Keys are the pairing keys both sides already hold: the Mac's static X25519
 * identity (~/.scout/pairing/identity.json) and the phone's static key from
 * its trusted-peer record. When a peer has a 32-byte post-quantum push secret
 * derived from a hybrid ML-KEM-768 Noise handshake (XXhfs/IKhfs), Envelope v2
 * combines it with X25519 and a fresh per-notification 16-byte salt.
 *
 * From Scout 0.7.2 only Envelope v2 is sealed or opened. v1 needs the logged
 * emergency switch OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1. The pairing bridge
 * keeps the push secret of the latest hybrid session with each phone in
 * push-secrets.json (0600, next to identity.json). Without a post-quantum
 * push secret for a phone, the push goes out with its generic text only.
 *
 * Envelope v1 (legacy classical X25519), base64url:
 *   0x01 ‖ macPublicKey (32) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
 * key = HKDF-SHA256(X25519(mac, phone), salt "openscout.push.v1",
 *                   info macPublicKey ‖ phonePublicKey, 32 bytes)
 * AAD = the item id (UTF-8)
 *
 * Envelope v2 (hybrid PQ-seeded + X25519 + per-push salt), base64url:
 *   0x02 ‖ macPublicKey (32) ‖ pushSalt (16) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
 * ikm  = pqPushSecret (32) ‖ X25519(mac, phone) (32)
 * salt = "openscout.push.v2" ‖ pushSalt (16)
 * key  = HKDF-SHA256(ikm, salt, info macPublicKey ‖ phonePublicKey, 32 bytes)
 * AAD  = the item id (UTF-8)
 *
 * Bytes after the prefix (33… for v1, 49… for v2) are exact CryptoKit
 * `AES.GCM.SealedBox(combined:)` layout.
 */

import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  clampAgentNotification,
  agentNotificationPreview,
  sealedAgentNotification,
  type AgentNotification,
} from "@openscout/protocol";
import { resolveOpenScoutPairingHome } from "./support-paths.js";
import { PeerNotPostQuantumError, allowClassical } from "./post-quantum-policy.js";
import { loadPushSecret } from "./pairing-security/push-secrets.js";

export const SEALED_PUSH_VERSION = 1;
export const SEALED_PUSH_VERSION_PQ = 2;
export const SEALED_PUSH_PQ_SECRET_BYTES = 32;
const SALT_V1 = Buffer.from("openscout.push.v1", "utf8");
const SALT_V2 = Buffer.from("openscout.push.v2", "utf8");
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PUSH_SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const V1_HEADER_BYTES = 1 + 32 + NONCE_BYTES;
const V2_HEADER_BYTES = 1 + 32 + PUSH_SALT_BYTES + NONCE_BYTES;

export type PushSealingKeys = {
  macPublicKey: Uint8Array;
  macPrivateKey: Uint8Array;
};

function x25519(privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  if (privateKey.length !== 32 || publicKey.length !== 32) {
    throw new Error("X25519 keys must be 32 bytes");
  }
  return diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, privateKey]), format: "der", type: "pkcs8" }),
    publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, publicKey]), format: "der", type: "spki" }),
  });
}

function deriveKeyV1(shared: Buffer, macPublicKey: Uint8Array, phonePublicKey: Uint8Array): Buffer {
  const info = Buffer.concat([macPublicKey, phonePublicKey]);
  return Buffer.from(hkdfSync("sha256", shared, SALT_V1, info, 32));
}

function deriveKeyV2(
  pqPushSecret: Uint8Array,
  x25519Shared: Buffer,
  pushSalt: Uint8Array,
  macPublicKey: Uint8Array,
  phonePublicKey: Uint8Array,
): Buffer {
  const ikm = Buffer.concat([pqPushSecret, x25519Shared]);
  try {
    const salt = Buffer.concat([SALT_V2, pushSalt]);
    const info = Buffer.concat([macPublicKey, phonePublicKey]);
    return Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));
  } finally {
    ikm.fill(0);
  }
}

/**
 * Seal UTF-8 plaintext (the notification JSON) for one phone.
 * Uses Envelope v2 (hybrid PQ-seeded + X25519 + per-push salt). Without a
 * 32-byte `pqPushSecret` this throws `PeerNotPostQuantumError`, unless the
 * classical emergency switch allows Envelope v1.
 */
export function sealPushContent(input: {
  plaintext: string;
  itemId: string;
  keys: PushSealingKeys;
  phonePublicKey: Uint8Array;
  pqPushSecret?: Uint8Array;
}): string {
  const { keys, phonePublicKey, pqPushSecret } = input;
  const shared = x25519(keys.macPrivateKey, phonePublicKey);
  const nonce = randomBytes(NONCE_BYTES);

  try {
    if (pqPushSecret) {
      if (pqPushSecret.length !== SEALED_PUSH_PQ_SECRET_BYTES) {
        throw new Error(`pqPushSecret must be ${SEALED_PUSH_PQ_SECRET_BYTES} bytes`);
      }
      const pushSalt = randomBytes(PUSH_SALT_BYTES);
      const key = deriveKeyV2(pqPushSecret, shared, pushSalt, keys.macPublicKey, phonePublicKey);
      try {
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(Buffer.from(input.itemId, "utf8"));
        const ciphertext = Buffer.concat([cipher.update(input.plaintext, "utf8"), cipher.final()]);
        return Buffer.concat([
          Buffer.from([SEALED_PUSH_VERSION_PQ]),
          keys.macPublicKey,
          pushSalt,
          nonce,
          ciphertext,
          cipher.getAuthTag(),
        ]).toString("base64url");
      } finally {
        key.fill(0);
      }
    }

    if (!allowClassical("push")) {
      throw new PeerNotPostQuantumError({
        channel: "push",
        peer: "this phone",
        reason: "no post-quantum push secret from a hybrid ML-KEM-768 pairing session",
        upgrade: "update the Scout app on the phone and reconnect it to this machine",
      });
    }
    const key = deriveKeyV1(shared, keys.macPublicKey, phonePublicKey);
    try {
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(input.itemId, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(input.plaintext, "utf8"), cipher.final()]);
      return Buffer.concat([
        Buffer.from([SEALED_PUSH_VERSION]),
        keys.macPublicKey,
        nonce,
        ciphertext,
        cipher.getAuthTag(),
      ]).toString("base64url");
    } finally {
      key.fill(0);
    }
  } finally {
    shared.fill(0);
  }
}

/**
 * The phone's side, in TypeScript: used by tests and as the reference the
 * Swift extension mirrors. Opens both Envelope v1 (classical) and Envelope v2
 * (hybrid PQ-seeded). Throws when malformed, from an unexpected Mac, or
 * authentication fails.
 */
export function openPushContent(input: {
  sealed: string;
  itemId: string;
  phonePrivateKey: Uint8Array;
  phonePublicKey: Uint8Array;
  expectedMacPublicKey?: Uint8Array;
  pqPushSecret?: Uint8Array;
}): string {
  const bytes = Buffer.from(input.sealed, "base64url");
  const version = bytes[0];

  if (version === SEALED_PUSH_VERSION) {
    if (!allowClassical("push")) {
      throw new PeerNotPostQuantumError({
        channel: "push",
        peer: "the sending machine",
        reason: "it sealed this push with classical Envelope v1",
      });
    }
    if (bytes.length < V1_HEADER_BYTES + TAG_BYTES) {
      throw new Error("Unsupported sealed push envelope");
    }
    const macPublicKey = bytes.subarray(1, 33);
    if (input.expectedMacPublicKey && !Buffer.from(input.expectedMacPublicKey).equals(macPublicKey)) {
      throw new Error("Sealed push is from an unexpected Mac");
    }
    const nonce = bytes.subarray(33, V1_HEADER_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const ciphertext = bytes.subarray(V1_HEADER_BYTES, bytes.length - TAG_BYTES);
    const key = deriveKeyV1(x25519(input.phonePrivateKey, macPublicKey), macPublicKey, input.phonePublicKey);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(input.itemId, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  if (version === SEALED_PUSH_VERSION_PQ) {
    if (bytes.length < V2_HEADER_BYTES + TAG_BYTES) {
      throw new Error("Unsupported sealed push envelope");
    }
    if (!input.pqPushSecret || input.pqPushSecret.length !== SEALED_PUSH_PQ_SECRET_BYTES) {
      throw new Error("Missing 32-byte pqPushSecret for v2 sealed push envelope");
    }
    const macPublicKey = bytes.subarray(1, 33);
    if (input.expectedMacPublicKey && !Buffer.from(input.expectedMacPublicKey).equals(macPublicKey)) {
      throw new Error("Sealed push is from an unexpected Mac");
    }
    const pushSalt = bytes.subarray(33, 33 + PUSH_SALT_BYTES);
    const nonce = bytes.subarray(33 + PUSH_SALT_BYTES, V2_HEADER_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const ciphertext = bytes.subarray(V2_HEADER_BYTES, bytes.length - TAG_BYTES);
    const shared = x25519(input.phonePrivateKey, macPublicKey);
    let key: Buffer | undefined;
    try {
      key = deriveKeyV2(
        input.pqPushSecret,
        shared,
        pushSalt,
        macPublicKey,
        input.phonePublicKey,
      );
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(Buffer.from(input.itemId, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } finally {
      shared.fill(0);
      key?.fill(0);
    }
  }

  throw new Error("Unsupported sealed push envelope");
}

// ---------------------------------------------------------------------------
// Pairing keys on disk
// ---------------------------------------------------------------------------

/** This instance's pairing home (~/.scout/pairing for prod), where the pairing bridge keeps its keys. */
export function defaultPairingDir(): string {
  return resolveOpenScoutPairingHome();
}

function hexBytes(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) return null;
  return Uint8Array.from(Buffer.from(value, "hex"));
}

/** The Mac's pairing identity, or null when this Mac has never paired. */
export function loadPushSealingKeys(pairingDir = defaultPairingDir()): PushSealingKeys | null {
  const path = join(pairingDir, "identity.json");
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { publicKey?: unknown; privateKey?: unknown };
    const macPublicKey = hexBytes(data.publicKey);
    const macPrivateKey = hexBytes(data.privateKey);
    return macPublicKey && macPrivateKey ? { macPublicKey, macPrivateKey } : null;
  } catch {
    return null;
  }
}

/**
 * The trusted phone behind a push registration: its deviceId is the first 16
 * hex characters of the phone's static key. Returns null when no trusted peer
 * matches, or when the prefix is ambiguous.
 */
export function findTrustedPhoneKeyForDevice(
  deviceId: string,
  pairingDir = defaultPairingDir(),
): Uint8Array | null {
  const prefix = deviceId.trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(prefix)) return null;
  const path = join(pairingDir, "trusted-peers.json");
  if (!existsSync(path)) return null;
  try {
    const peers = pairingTrustOwner(pairingDir).read().peers;
    const matches = peers
      .map((peer) => (typeof peer.publicKey === "string" ? peer.publicKey.toLowerCase() : ""))
      .filter((key) => key.startsWith(prefix));
    return matches.length === 1 ? hexBytes(matches[0]) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Agent notifications
// ---------------------------------------------------------------------------

const unsealedNoted = new Set<string>();

function noteUnsealedForDevice(deviceId: string): void {
  if (unsealedNoted.has(deviceId)) return;
  unsealedNoted.add(deviceId);
  console.warn(
    `[openscout-runtime] push for device ${deviceId.slice(0, 8)}… goes out with generic text only: `
    + "there is no post-quantum push secret for it yet (it arrives with the next post-quantum pairing session), and classical sealing is off from Scout 0.7.2.",
  );
}

/** What the relay accepts for `sealed`; APNs caps the whole push at 4 KB. */
export const MAX_SEALED_PUSH_CHARS = 2800;

/**
 * Seal an agent notification for the phone behind one push registration.
 * Returns null when this Mac has no pairing identity, the device isn't a
 * trusted phone, or there is no post-quantum push secret for it (classical
 * v1 sealing is off from Scout 0.7.2); the push then goes out with its
 * generic text only. A record
 * too large for one push is sealed as its lock-screen text instead.
 */
export function sealAgentNotificationForDevice(
  notification: AgentNotification,
  deviceId: string,
  options: { keys?: PushSealingKeys | null; pairingDir?: string; pqPushSecret?: Uint8Array } = {},
): string | null {
  const keys = options.keys === undefined ? loadPushSealingKeys(options.pairingDir) : options.keys;
  if (!keys) return null;
  const phonePublicKey = findTrustedPhoneKeyForDevice(deviceId, options.pairingDir);
  if (!phonePublicKey) return null;
  // The secret the pairing bridge kept from the latest post-quantum session
  // with this phone (pairing-security/push-secrets.ts).
  const pqPushSecret = options.pqPushSecret
    ?? loadPushSecret(Buffer.from(phonePublicKey).toString("hex"), options.pairingDir ?? defaultPairingDir())
    ?? undefined;
  if (!pqPushSecret && !allowClassical("push")) {
    noteUnsealedForDevice(deviceId);
    return null;
  }

  const seal = (record: AgentNotification) => sealPushContent({
    plaintext: JSON.stringify(sealedAgentNotification(record)),
    itemId: record.itemId,
    keys,
    phonePublicKey,
    pqPushSecret,
  });
  const preview = agentNotificationPreview(notification);
  const { v, itemId, sender, project, host, level, createdAt, route } = notification;
  const asText = (title: string, body?: string): AgentNotification => ({
    v, itemId, sender, project, host, level, createdAt, route,
    view: "text",
    title,
    ...(body ? { body } : {}),
  });

  // Richest first; each rung drops detail until the envelope fits one push.
  const candidates = [
    notification,
    ...(preview.body ? [asText(preview.title, preview.body)] : []),
    asText(preview.title),
    asText("Open in Scout"),
  ];
  for (const record of candidates) {
    const sealed = seal(clampAgentNotification(record));
    if (sealed.length <= MAX_SEALED_PUSH_CHARS) return sealed;
  }
  return null;
}
