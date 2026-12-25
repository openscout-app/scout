import { buildSignedNodeCard, type NodeIdentity, type SignedNodeCard } from "./node-identity.js";

/** How long one signed card is served. A card is valid for 24 hours, so a peer always gets 23 or more. */
export const SIGNED_NODE_CARD_REUSE_MS = 60 * 60 * 1_000;

export type SignedNodeCardFields = Parameters<typeof buildSignedNodeCard>[1];

/**
 * This node's signed card, signed again only when a field changes or the card
 * is an hour old. `GET /v1/node` is public and every peer reads it each minute,
 * as do most CLI commands. One ML-DSA-65 signature takes 9 ms or more of the
 * runtime's only thread, so it must not be made per request.
 */
export function createSignedNodeCardCache(
  identity: () => NodeIdentity,
  deps: { now?: () => number; sign?: typeof buildSignedNodeCard } = {},
): (fields: SignedNodeCardFields) => SignedNodeCard {
  const now = deps.now ?? Date.now;
  const sign = deps.sign ?? buildSignedNodeCard;
  let current: { key: string; card: SignedNodeCard } | undefined;
  return (fields) => {
    const signer = identity();
    const at = now();
    const key = JSON.stringify([signer.publicKey, signer.pqSigning?.publicKey ?? null, fields]);
    // A clock set back would leave a card issued in the future; sign again.
    const age = current ? at - current.card.issuedAt : -1;
    if (!current || current.key !== key || age < 0 || age >= SIGNED_NODE_CARD_REUSE_MS) {
      current = { key, card: sign(signer, fields, at) };
    }
    return structuredClone(current.card);
  };
}
