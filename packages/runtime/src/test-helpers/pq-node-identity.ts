import { generateKeyPairSync } from "node:crypto";

import { generateNodePqSigningKeyPair, type NodeIdentity } from "../node-identity.js";

/**
 * An in-memory node identity with the hybrid Ed25519 + ML-DSA-65 keys that
 * Scout 0.7.2 requires. Pass `{ classical: true }` for a pre-0.7.2 peer.
 */
export function testNodeIdentity(options: { classical?: boolean } = {}): NodeIdentity {
  const keys = generateKeyPairSync("ed25519");
  return {
    version: 1,
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    createdAt: Date.now(),
    ...(options.classical ? {} : { pqSigning: generateNodePqSigningKeyPair() }),
  };
}

/** The lookup record an enrolled 0.7.2 peer has: its Ed25519 and ML-DSA-65 keys. */
export function enrolledPeerKeys(identity: NodeIdentity) {
  return {
    publicKey: identity.publicKey,
    ...(identity.pqSigning ? { pqPublicKey: identity.pqSigning.publicKey } : {}),
  };
}
