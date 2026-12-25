import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isolateOpenScoutUserDataForTests } from "./test-user-data-isolation.ts";

isolateOpenScoutUserDataForTests();

import type { ActorIdentity, AgentEndpoint, NodeDefinition, ScoutSessionHandle } from "@openscout/protocol";
import { parseScoutComposerRouteTarget } from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { BrokerDeliveryRouter } from "./broker-delivery-routing.js";
import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import {
  forwardSessionAddressLookup,
  MESH_SESSION_RESOLVE_PATH,
  resolveSessionAddressForPeer,
  type SessionAddressForwardDeps,
} from "./broker-session-address-forward.js";
import type { MeshPeerFetch } from "./mesh-peer-client.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

// Two runtimes, one HTTP hop. `arts-mini` is the asking broker; `mini` owns
// the sessions and serves the real broker HTTP router. The mesh peer client's
// request signing is covered by its own tests; here the transport is plain
// fetch so the forwarding contract is what is under test.
const LOCAL = "arts-mini-openscout";
const OWNER = "mini-openscout";
const MESH = "openscout";

function node(id: string, name: string, brokerUrl?: string): NodeDefinition {
  return { id, meshId: MESH, name, hostName: name, advertiseScope: "mesh", registeredAt: 1, ...(brokerUrl ? { brokerUrl } : {}) };
}

function sessionActor(id: string): ActorIdentity {
  return { id, kind: "session", displayName: id, handle: id, metadata: { cardless: true, handle: id } };
}

function endpoint(id: string, agentId: string, nodeId: string, nativeSessionId: string): AgentEndpoint {
  return {
    id,
    agentId,
    nodeId,
    harness: "claude",
    transport: "claude_stream_json",
    state: "active",
    projectRoot: "/repo",
    cwd: "/repo",
    metadata: { cardless: true, handle: agentId, nativeSessionId },
  };
}

const ownedOne = endpoint("ep.owner.one", "session-owner-one", OWNER, "native-owner-one");
const ownedTwo = endpoint("ep.owner.two", "session-owner-two", OWNER, "native-owner-two");
const handleOne = runtimeSessionHandleForEndpoint(ownedOne)! as ScoutSessionHandle;
const handleTwo = runtimeSessionHandleForEndpoint(ownedTwo)! as ScoutSessionHandle;
const MISSING = "sess.ffffffffffffffffffff" as ScoutSessionHandle;

const ownerRuntime = createInMemoryControlRuntime({}, { localNodeId: OWNER });
let ownerServer: Server;
let ownerUrl = "";
let ownerRequests = 0;
/** A listener that accepts a request and never answers. */
let stalledServer: Server;
let stalledUrl = "";
/** A port nothing listens on. */
let closedUrl = "";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

beforeAll(async () => {
  await ownerRuntime.upsertNode(node(OWNER, "mini"));
  await ownerRuntime.upsertNode(node(LOCAL, "arts-mini.local"));
  for (const item of [ownedOne, ownedTwo]) {
    await ownerRuntime.upsertActor(sessionActor(item.agentId));
    await ownerRuntime.upsertEndpoint(item);
  }
  const routed = createBrokerHttpRouter({
    host: "127.0.0.1",
    port: 0,
    nodeId: OWNER,
    meshId: MESH,
    operatorActorId: "operator",
    runtime: ownerRuntime,
    brokerService: { baseUrl: "http://owner.test" },
    webControl: { corsHeaders: () => ({}) },
    knownInvocations: new Map(),
    resolveMeshSessionAddress: (input) =>
      resolveSessionAddressForPeer(ownerRuntime.peek() as RuntimeSnapshot, OWNER, input, { isStale: () => false }),
  } as unknown as BrokerHttpRouterDeps);
  ownerServer = createServer((request, response) => {
    ownerRequests += 1;
    void routed(request as never, response as never);
  });
  ownerUrl = await listen(ownerServer);

  stalledServer = createServer(() => {});
  stalledUrl = await listen(stalledServer);

  const closed = createServer(() => {});
  closedUrl = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
});

afterAll(async () => {
  for (const server of [ownerServer, stalledServer]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const plainFetch: MeshPeerFetch = (baseUrl, path, init) =>
  fetch(`${baseUrl}${path}`, init as RequestInit);

async function asker(options: {
  ownerBrokerUrl?: string;
  trusted?: boolean;
  timeoutMs?: number;
  peerFetch?: MeshPeerFetch;
  forwarding?: boolean;
} = {}) {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: LOCAL });
  await runtime.upsertNode(node(LOCAL, "arts-mini.local"));
  await runtime.upsertNode(node(OWNER, "mini", options.ownerBrokerUrl));
  const wakes: string[] = [];
  const deps: SessionAddressForwardDeps = {
    localNodeId: LOCAL,
    meshId: MESH,
    nodes: () => runtime.peek().nodes,
    isTrustedPeer: () => options.trusted ?? true,
    isReachable: (peer) => Boolean(peer.brokerUrl),
    hasAgent: (agentId) => Boolean(runtime.peek().agents[agentId]),
    peerFetch: options.peerFetch ?? plainFetch,
    registry: {
      upsertActor: (actor) => runtime.upsertActor(actor),
      upsertEndpoint: (item) => runtime.upsertEndpoint(item),
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  };
  const router = new BrokerDeliveryRouter({
    runtimeSnapshot: () => runtime.peek() as RuntimeSnapshot,
    nodeId: LOCAL,
    isInactiveLocalAgent: () => false,
    // Any call here would be a local wake for a foreign-host address.
    wakeExactHarnessSession: async (input) => {
      wakes.push(input.nativeSessionId);
      return { ok: false, reason: "session_unknown", detail: "not found" };
    },
    ...(options.forwarding === false
      ? {}
      : { forwardSessionAddressLookup: (input) => forwardSessionAddressLookup(deps, input) }),
  });
  const resolve = (address: string) => router.resolveWithImplicitProjectAgent(
    { target: parseScoutComposerRouteTarget(address) },
    { reason: "test" },
  );
  return { runtime, router, resolve, wakes };
}

/** No session came into being anywhere: nothing was woken, started, or adopted. */
function expectNoSessionCreated(local: Awaited<ReturnType<typeof asker>>) {
  expect(local.wakes).toEqual([]);
  expect(Object.keys(local.runtime.peek().endpoints)).toEqual([]);
  expect(Object.keys(local.runtime.peek().actors)).toEqual([]);
  expect(Object.keys(ownerRuntime.peek().endpoints).sort()).toEqual(["ep.owner.one", "ep.owner.two"]);
}

describe("an unprojected session address is forwarded to its owning host", () => {
  test("the owner's exact session resolves, and only that session is adopted", async () => {
    const local = await asker({ ownerBrokerUrl: ownerUrl });
    const before = ownerRequests;
    const result = await local.resolve(`${handleOne}@mini`);
    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.session.endpoint.id).toBe("ep.owner.one");
      expect(result.session.nodeId).toBe(OWNER);
      expect(result.session.actorId).toBe("session-owner-one");
    }
    // One lookup, one row: the owner's other session never crossed hosts.
    expect(ownerRequests - before).toBe(1);
    expect(Object.keys(local.runtime.peek().endpoints)).toEqual(["ep.owner.one"]);
    expect(Object.keys(local.runtime.peek().actors)).toEqual(["session-owner-one"]);
    expect(local.wakes).toEqual([]);

    // The adopted row is a projection now, so the next ask needs no hop.
    const again = await local.resolve(`session:${handleOne}@mini`);
    expect(again.kind).toBe("resolved_session");
    expect(ownerRequests - before).toBe(1);
  });

  test("a session missing on the owner is a deterministic not-found, never a fresh session", async () => {
    const local = await asker({ ownerBrokerUrl: ownerUrl });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await local.resolve(`${MISSING}@mini`);
      expect(result).toMatchObject({
        kind: "unknown",
        label: `session:${MISSING}@mini`,
        sessionWakeReason: "session_not_found_on_owner",
      });
    }
    expectNoSessionCreated(local);
  });

  test("an offline owning host fails closed without a network call", async () => {
    const local = await asker();
    const before = ownerRequests;
    const result = await local.resolve(`${handleOne}@mini`);
    expect(result).toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_offline" });
    expect(ownerRequests).toBe(before);
    expectNoSessionCreated(local);
  });

  test("an owning host that refuses connections fails closed as unreachable", async () => {
    const local = await asker({ ownerBrokerUrl: closedUrl });
    const result = await local.resolve(`${handleOne}@mini`);
    expect(result).toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_unreachable" });
    expectNoSessionCreated(local);
  });

  test("an owning host that does not answer in time fails closed as unreachable", async () => {
    const local = await asker({ ownerBrokerUrl: stalledUrl, timeoutMs: 150 });
    const started = Date.now();
    const result = await local.resolve(`${handleOne}@mini`);
    expect(result).toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_unreachable" });
    expect(Date.now() - started).toBeLessThan(3_000);
    expectNoSessionCreated(local);
  });

  test("session_host_not_projected is kept only when forwarding cannot be attempted", async () => {
    const disabled = await asker({ ownerBrokerUrl: ownerUrl, forwarding: false });
    expect(await disabled.resolve(`${handleOne}@mini`))
      .toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_not_projected" });
    expectNoSessionCreated(disabled);

    const untrusted = await asker({ ownerBrokerUrl: ownerUrl, trusted: false });
    const before = ownerRequests;
    expect(await untrusted.resolve(`${handleOne}@mini`))
      .toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_not_projected" });
    expect(ownerRequests).toBe(before);
    expectNoSessionCreated(untrusted);

    // A peer on an older Scout has no lookup route.
    const older = await asker({
      ownerBrokerUrl: ownerUrl,
      peerFetch: async () => new Response("{}", { status: 404 }),
    });
    expect(await older.resolve(`${handleOne}@mini`))
      .toMatchObject({ kind: "unknown", sessionWakeReason: "session_host_not_projected" });
    expectNoSessionCreated(older);
  });

  test("an answer that is not the asked session on that host is rejected", async () => {
    const substituted = await asker({
      ownerBrokerUrl: ownerUrl,
      peerFetch: async () => Response.json({ ok: true, address: `${handleOne}@mini`, reachability: "live", endpoint: ownedTwo }),
    });
    expect(await substituted.resolve(`${handleOne}@mini`))
      .toMatchObject({ kind: "unknown", sessionWakeReason: "session_owner_response_invalid" });
    expectNoSessionCreated(substituted);

    const foreign = await asker({
      ownerBrokerUrl: ownerUrl,
      peerFetch: async () => Response.json({
        ok: true, address: `${handleOne}@mini`, reachability: "live", endpoint: { ...ownedOne, nodeId: "other-openscout" },
      }),
    });
    expect(await foreign.resolve(`${handleOne}@mini`))
      .toMatchObject({ kind: "unknown", sessionWakeReason: "session_owner_response_invalid" });
    expectNoSessionCreated(foreign);
  });

  test("a thread fork key never falls back to the remote parent session", async () => {
    const local = await asker({ ownerBrokerUrl: ownerUrl });
    const result = await local.router.resolveWithImplicitProjectAgent(
      { target: { kind: "session_id", sessionId: handleOne, host: "mini", forkKey: "thread-1" } },
      { reason: "test" },
    );
    expect(result).toMatchObject({ kind: "unknown", sessionWakeReason: "session_fork_unavailable" });
    expect(local.wakes).toEqual([]);
  });
});

describe("the owner answers a lookup from its own registry only", () => {
  const ask = (body: unknown) => fetch(`${ownerUrl}${MESH_SESSION_RESOLVE_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  test("a known handle returns that session's endpoint and actor", async () => {
    const response = await ask({ handle: handleTwo, host: "mini" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      address: `${handleTwo}@mini`,
      reachability: "live",
      endpoint: { id: "ep.owner.two", nodeId: OWNER },
      actor: { id: "session-owner-two" },
    });
  });

  test("a host label that names another node is refused", async () => {
    const response = await ask({ handle: handleOne, host: "arts-mini" });
    expect(await response.json()).toMatchObject({ ok: false, reason: "session_host_mismatch" });
  });

  test("an unknown handle is a miss and registers nothing", async () => {
    const response = await ask({ handle: MISSING, host: "mini" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, reason: "session_not_found_on_owner" });
    expect(Object.keys(ownerRuntime.peek().endpoints).sort()).toEqual(["ep.owner.one", "ep.owner.two"]);
  });

  test("a request without a handle or host is a 400", async () => {
    expect((await ask({ handle: handleOne })).status).toBe(400);
  });
});
