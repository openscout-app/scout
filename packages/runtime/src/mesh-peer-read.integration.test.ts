import { expect, test } from "bun:test";
import type { MeshPeerReadAnswer } from "@openscout/protocol";

import type { SignedNodeCard } from "./node-identity.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

test("a runtime reads an enrolled peer for a local caller, and the peer states the tier it granted", async () => {
  // The peer treats loopback as remote, so only a verified signature admits the reader.
  const [reader, peer] = await Promise.all([broker.startBroker(), broker.startBroker({ protectedLocal: true })]);
  const cardOf = async (url: string) => (await broker.getJson<{ card: SignedNodeCard }>(url, "/v1/node")).card;
  const [readerCard, peerCard] = await Promise.all([cardOf(reader.baseUrl), cardOf(peer.baseUrl)]);
  const grant = (on: string, card: SignedNodeCard, tier: string) => broker.postJson(on, "/v1/trust/grant", {
    keyId: card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: card.nodeId, label: card.nodeId, tier,
    pqSigningPublicKey: card.pqSigning!.publicKey,
  });
  await broker.postJson(reader.baseUrl, "/v1/nodes", {
    id: peer.nodeId, meshId: "openscout", name: "peer", advertiseScope: "mesh", brokerUrl: peer.baseUrl, registeredAt: Date.now(),
  });
  await grant(reader.baseUrl, peerCard, "control");

  const query = (path: string, url = peer.baseUrl) => `/v1/mesh/peer-read?${new URLSearchParams({ url, path })}`;
  const read = (path: string) => broker.getJson<MeshPeerReadAnswer>(reader.baseUrl, query(path));
  expect(await read("/v1/mesh/node-state")).toMatchObject({ outcome: "answered", status: 401 });

  for (const [tier, observers] of [["observe", 403], ["control", 200]] as const) {
    await grant(peer.baseUrl, readerCard, tier);
    const state = await read("/v1/mesh/node-state");
    if (state.outcome !== "answered") throw new Error(`expected an answer, got ${state.outcome}`);
    expect(JSON.parse(state.body)).toMatchObject({ kind: "mesh-node-state", nodeId: peer.nodeId, callerTier: tier });
    expect(await read("/v1/mesh/observers")).toMatchObject({ outcome: "answered", status: observers });
  }

  // The reader makes up no address or route, and a remote caller cannot use the peer's relay.
  expect((await fetch(reader.baseUrl + query("/v1/mesh/node-state", "http://127.0.0.1:9"))).status).toBe(404);
  expect((await fetch(reader.baseUrl + query("/v1/snapshot"))).status).toBe(400);
  expect([401, 403]).toContain((await fetch(peer.baseUrl + query("/v1/mesh/node-state"))).status);

  // One signature serves every read of an unchanged card.
  expect(await cardOf(reader.baseUrl)).toEqual(readerCard);
}, 30_000);
