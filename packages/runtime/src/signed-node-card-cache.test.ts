import { describe, expect, test } from "bun:test";

import { buildSignedNodeCard, NODE_CARD_TTL_MS, verifySignedNodeCard, type NodeIdentity } from "./node-identity.js";
import { createSignedNodeCardCache, SIGNED_NODE_CARD_REUSE_MS, type SignedNodeCardFields } from "./signed-node-card-cache.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";

const fields: SignedNodeCardFields = { nodeId: "node", label: "Node", version: "0.11.3", capabilities: ["broker"], endpoints: ["https://192.0.2.1:43110"] };

function harness() {
  const state = { now: Date.now(), signatures: 0, identity: testNodeIdentity() as NodeIdentity };
  const card = createSignedNodeCardCache(() => state.identity, {
    now: () => state.now,
    sign: (...input) => { state.signatures += 1; return buildSignedNodeCard(...input); },
  });
  return { state, card };
}

describe("signed node card cache", () => {
  test("many reads cost one signature, and the card still verifies at the end of its reuse", () => {
    const { state, card } = harness();
    const first = card(fields);
    state.now += SIGNED_NODE_CARD_REUSE_MS - 1;
    for (let i = 0; i < 50; i += 1) expect(card(fields)).toEqual(first);
    expect(state.signatures).toBe(1);
    expect(verifySignedNodeCard(first, state.now)).toBe(true);
    expect(first.expiresAt - state.now).toBeGreaterThan(NODE_CARD_TTL_MS - SIGNED_NODE_CARD_REUSE_MS);
  });

  test("a changed field, a changed key, an old card and a clock set back are each signed again", () => {
    const { state, card } = harness();
    card(fields);
    const moved = card({ ...fields, endpoints: ["https://192.0.2.2:43110"], tls: { spkiFingerprint: "a".repeat(64) } });
    expect(moved.endpoints).toEqual(["https://192.0.2.2:43110"]);
    expect(moved.tls).toEqual({ spkiFingerprint: "a".repeat(64) });
    expect(state.signatures).toBe(2);

    state.identity = testNodeIdentity();
    expect(card(fields).publicKey).toBe(state.identity.publicKey);
    expect(state.signatures).toBe(3);

    state.now += SIGNED_NODE_CARD_REUSE_MS;
    expect(card(fields).issuedAt).toBe(state.now);
    expect(state.signatures).toBe(4);

    state.now -= 60_000;
    expect(card(fields).issuedAt).toBe(state.now);
    expect(state.signatures).toBe(5);
  });

  test("a caller that edits its card does not change the next one", () => {
    const { card } = harness();
    card(fields).capabilities.push("forged");
    expect(verifySignedNodeCard(card(fields))).toBe(true);
  });
});
