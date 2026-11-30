import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { AgentEndpoint, FlightRecord, RuntimeSnapshot } from "@openscout/protocol";

import { MESH_PEER_KEYS_METADATA_KEY } from "./broker-attribution.js";
import { signPeerRequest } from "./mesh-peer-auth.js";
import { nodeFingerprint, nodeKeyId, type NodeIdentity } from "./node-identity.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

/** A broker that treats loopback as remote, with one enrolled control peer. */
async function brokerWithPeer() {
  const h = await broker.startBroker({ protectedLocal: true });
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  const keys = generateKeyPairSync("ed25519");
  const identity: NodeIdentity = {
    version: 1, createdAt: Date.now(),
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
  const keyId = nodeKeyId(identity.publicKey);
  await broker.postJson(h.baseUrl, "/v1/trust/grant", {
    keyId, publicKey: identity.publicKey, fingerprint: nodeFingerprint(identity.publicKey), label: "peer", tier: "control",
  });
  const { card } = await broker.getJson<{ card: { keyId: string } }>(h.baseUrl, "/v1/node");
  const asPeer = async (path: string, input: unknown) => {
    const body = JSON.stringify(input);
    const response = await fetch(`${h.baseUrl}${path}`, { method: "POST", body, headers: {
      "content-type": "application/json",
      ...signPeerRequest(identity, { method: "POST", path, body, destinationKeyId: card.keyId }),
    } });
    return { status: response.status, body: await response.json() as any };
  };
  const snapshot = () => broker.getJson<RuntimeSnapshot>(h.baseUrl, "/v1/snapshot");
  return { h, keyId, asPeer, snapshot };
}

async function askBundle(f: Awaited<ReturnType<typeof brokerWithPeer>>, id: string) {
  const state = await f.snapshot();
  const forged = { attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin",
    peerKeyId: "forged", rootPeerKeyId: "forged" } };
  const anchor = { conversationId: "channel.shared", createdAt: Date.now() };
  return {
    originNode: state.nodes[f.h.nodeId], actors: [state.actors.operator], agents: [state.agents.fabric],
    conversation: state.conversations["channel.shared"], bindings: [],
    message: { ...anchor, id: `msg-${id}`, actorId: "operator", originNodeId: f.h.nodeId, class: "agent", body: "Do it",
      visibility: "workspace", policy: "durable", metadata: forged },
    invocation: { ...anchor, id: `inv-${id}`, messageId: `msg-${id}`, requesterId: "operator", requesterNodeId: f.h.nodeId,
      targetAgentId: "fabric", action: "consult", task: "Do it", ensureAwake: true, stream: false, metadata: forged },
  };
}

test("a verified peer ask keeps the machine on its message, invocation, flight, session and delegated work", async () => {
  const f = await brokerWithPeer();
  const sent = await f.asPeer("/v1/mesh/invocations", await askBundle(f, "peer"));
  expect(sent.status).toBe(200);
  const flight = sent.body.flight as FlightRecord;
  const recorded = { peerKeyId: f.keyId, rootPeerKeyId: f.keyId, source: "unverified" };
  await broker.waitFor(async () => (await f.snapshot()).endpoints["endpoint-test-fabric"],
    endpoint => Boolean((endpoint as AgentEndpoint | undefined)?.metadata?.[MESH_PEER_KEYS_METADATA_KEY]));

  await broker.postJson<any>(f.h.baseUrl, "/v1/invocations", {
    id: "inv-child", requesterId: "fabric", requesterNodeId: f.h.nodeId, targetAgentId: "fabric", action: "consult", task: "Delegated",
    ensureAwake: true, stream: false, createdAt: Date.now(),
    origin: { source: "claimed", runningFlightId: flight.id },
  });
  const local = await broker.postJson<any>(f.h.baseUrl, "/v1/deliver", {
    caller: { actorId: "fabric" }, target: { kind: "agent_id", agentId: "fabric" }, body: "Local", intent: "consult",
  });

  const state = await f.snapshot();
  expect(state.messages["msg-peer"]?.metadata?.attribution).toMatchObject(recorded);
  expect(state.invocations["inv-peer"]?.metadata?.attribution).toMatchObject(recorded);
  expect(state.flights[flight.id]?.metadata?.attribution).toMatchObject(recorded);
  expect(state.endpoints["endpoint-test-fabric"]?.metadata?.[MESH_PEER_KEYS_METADATA_KEY]).toEqual([f.keyId]);
  const childAttribution = state.invocations["inv-child"]?.metadata?.attribution as Record<string, unknown>;
  expect(childAttribution.rootPeerKeyId).toBe(f.keyId);
  expect(childAttribution).not.toHaveProperty("peerKeyId");
  const localAttribution = state.invocations[local.flight.invocationId]?.metadata?.attribution;
  expect(localAttribution).not.toHaveProperty("peerKeyId");
  expect(localAttribution).not.toHaveProperty("rootPeerKeyId");
}, 20_000);

test("a session a verified peer starts keeps the machine, and re-registration does not forget it", async () => {
  const f = await brokerWithPeer();
  const started = await f.asPeer("/v1/mesh/sessions/start", {
    projectPath: f.h.controlHome, harness: "claude", peerKeyId: "forged",
  });
  expect(started.body.ok).toBe(true);
  const endpoint = started.body.endpoint as AgentEndpoint;
  expect(endpoint.metadata).not.toHaveProperty(MESH_PEER_KEYS_METADATA_KEY);
  expect((await f.snapshot()).endpoints[endpoint.id]?.metadata?.[MESH_PEER_KEYS_METADATA_KEY]).toEqual([f.keyId]);

  await broker.postJson(f.h.baseUrl, "/v1/endpoints", { ...endpoint, state: "offline" });
  const after = (await f.snapshot()).endpoints[endpoint.id];
  expect(after?.state).toBe("offline");
  expect(after?.metadata?.[MESH_PEER_KEYS_METADATA_KEY]).toEqual([f.keyId]);
}, 20_000);

test("a mesh request with no verified signature records no machine, whatever its body claims", async () => {
  const h = await broker.startBroker();
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  const snapshot = () => broker.getJson<RuntimeSnapshot>(h.baseUrl, "/v1/snapshot");
  const bundle = await askBundle({ h, snapshot } as never, "unsigned");
  await broker.postJson(h.baseUrl, "/v1/mesh/invocations", bundle);
  const state = await snapshot();
  for (const record of [state.messages["msg-unsigned"], state.invocations["inv-unsigned"]]) {
    expect(record?.metadata?.attribution).toEqual({ actorId: "operator", rootActorId: "operator", source: "unverified" });
  }
}, 20_000);
