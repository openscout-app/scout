import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import { forwardMeshMessage, type MeshMessageBundle } from "./mesh-forwarding.js";
import { mkdtempSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, test } from "bun:test";

import {
  createBrokerHttpRouter,
  type BrokerHttpRouterDeps,
} from "./broker-http-router.js";
import {
  PEER_AUTH_HEADERS,
  PEER_AUTH_PQ_HEADERS,
  PeerNonceCache,
  sha256Hex,
  peerRequestSigningPayload,
  verifyPeerRequest,
} from "./mesh-peer-auth.js";
import {
  PeerCardVerificationError,
  PeerCardUnavailableError,
  holdStaleMeshPeers,
  meshKeyHeldNotice,
  trustedMeshPeersForBrokerUrl,
  PeerTlsDowngradeError,
  PeerTlsPinError,
  createMeshPeerFetch,
  type MeshPeerClientDeps,
} from "./mesh-peer-client.js";
import {
  createPinnedHttpsClient,
  type PinnedHttpsClient,
  type PinnedPeer,
} from "./mesh-pinned-https-client.js";
import {
  buildSignedNodeCard,
  loadOrCreateNodeIdentity,
  nodeKeyId,
  verifyNodeSignature,
  type NodeIdentity,
  type SignedNodeCard,
} from "./node-identity.js";
import { loadOrCreateTlsIdentity, type NodeTlsIdentity } from "./node-tls-identity.js";
import {
  ALLOW_CLASSICAL_CRYPTO_ENV,
  PeerNotPostQuantumError,
  listPostQuantumRefusals,
  resetPostQuantumState,
} from "./post-quantum-policy.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const servers = new Set<ReturnType<typeof Bun.serve>>();

async function stopPeerServers() {
  for (const server of servers) {
    await server.stop(true);
  }
  servers.clear();
}

afterEach(stopPeerServers);

function withClassicalCrypto(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    const previous = process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
    process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = "1";
    resetPostQuantumState();
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
      else process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = previous;
      resetPostQuantumState();
    }
  };
}

function freshIdentity(): NodeIdentity {
  return loadOrCreateNodeIdentity(mkdtempSync(join(tmpdir(), "openscout-peer-client-test-")));
}

function peerCard(identity: NodeIdentity, now?: number, tls?: { spkiFingerprint: string }): SignedNodeCard {
  return buildSignedNodeCard(identity, {
    nodeId: "peer-node",
    label: "Peer",
    version: "0.7.2-test",
    capabilities: ["broker"],
    endpoints: [],
    tls,
  }, now);
}

/**
 * §11.1 specifies Ed25519 TLS keys, but Bun's TLS stack cannot serve or verify
 * an Ed25519 leaf certificate, so the live-TLS fixtures here are `ec-p256`.
 * See `mesh-pinned-https-client.test.ts` for the full note.
 */
async function freshTlsIdentity(): Promise<NodeTlsIdentity> {
  return loadOrCreateTlsIdentity(
    mkdtempSync(join(tmpdir(), "openscout-peer-client-tls-test-")),
    { algorithm: "ec-p256" },
  );
}

type CapturedRequest = {
  method: string;
  path: string;
  headers: Headers;
  body: string;
};

/** Minimal ServerResponse stand-in for driving the real router in-process. */
class FakeRouterResponse extends EventEmitter {
  body = "";
  status: number | undefined;

  writeHead(status: number): void {
    this.status = status;
  }

  write(chunk: string): void {
    this.body += chunk;
  }

  end(chunk?: string): void {
    if (chunk) {
      this.body += chunk;
    }
  }
}

function startPeerServer(input: {
  card?: SignedNodeCard | unknown;
  cardStatus?: number;
  onCardRequest?: () => void;
  postResponse?: Response;
  postHandler?: (request: Request, body: string) => Response;
}): { baseUrl: string; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/node") {
        input.onCardRequest?.();
        if (input.cardStatus && input.cardStatus !== 200) {
          return new Response(null, { status: input.cardStatus });
        }
        // The real broker envelope (broker-http-router.ts GET /v1/node):
        // node fields with the signed card nested under `card`, plus gateMode.
        return Response.json({
          id: "peer-node",
          meshId: "openscout",
          name: "Peer",
          card: input.card ?? null,
          gateMode: "verify-warn",
        });
      }
      const body = await request.text();
      requests.push({
        method: request.method,
        path: url.pathname + url.search,
        headers: request.headers,
        body,
      });
      return input.postHandler?.(request, body) ?? input.postResponse ?? Response.json({ ok: true });
    },
  });
  servers.add(server);
  return { baseUrl: `http://127.0.0.1:${server.port}`, requests };
}

/** A real TLS listener that can be stopped independently for fallback tests. */
function startTlsPeerServer(input: {
  tlsIdentity: NodeTlsIdentity;
  /** static card, or a provider when the test rotates it mid-run */
  card?: SignedNodeCard | unknown | (() => unknown);
  cardStatus?: number;
  onCardRequest?: () => void;
}): { baseUrl: string; requests: CapturedRequest[]; stop: () => Promise<void> } {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      key: input.tlsIdentity.keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      cert: input.tlsIdentity.certificatePem,
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/node") {
        input.onCardRequest?.();
        if (input.cardStatus && input.cardStatus !== 200) {
          return new Response(null, { status: input.cardStatus });
        }
        const card = typeof input.card === "function"
          ? (input.card as () => unknown)()
          : input.card;
        return Response.json(card ?? null);
      }
      requests.push({
        method: request.method,
        path: url.pathname + url.search,
        headers: request.headers,
        body: await request.text(),
      });
      return Response.json({ ok: true });
    },
  });
  servers.add(server);
  return {
    baseUrl: `https://127.0.0.1:${server.port}`,
    requests,
    async stop() {
      await server.stop(true);
      servers.delete(server);
    },
  };
}

function makeClient(local: NodeIdentity, deps: Partial<MeshPeerClientDeps> = {}) {
  return createMeshPeerFetch({ loadIdentity: () => local, ...deps });
}

/** A counting `fetchImpl` that proves nothing was ever put on the wire. */
function countingFetch(): { impl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    impl: ((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      return fetch(input as RequestInfo, init);
    }) as typeof fetch,
  };
}

function postJson(client: ReturnType<typeof makeClient>, baseUrl: string, path: string, payload: unknown) {
  return client(baseUrl, path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5_000),
  });
}

describe("mesh peer client", () => {
  test("signs the request when the peer presents a valid node card", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const card = peerCard(peer);
    let cardProbes = 0;
    const { baseUrl, requests } = startPeerServer({ card, onCardRequest: () => { cardProbes += 1; } });

    const response = await postJson(makeClient(local), baseUrl, "/v1/mesh/messages", { hello: "mesh" });

    expect(response.ok).toBe(true);
    expect(cardProbes).toBe(1);
    expect(requests).toHaveLength(1);
    const received = requests[0]!;
    expect(received.method).toBe("POST");
    expect(received.path).toBe("/v1/mesh/messages");

    const signature = received.headers.get(PEER_AUTH_HEADERS.signature);
    const ts = received.headers.get(PEER_AUTH_HEADERS.ts);
    const nonce = received.headers.get(PEER_AUTH_HEADERS.nonce);
    expect(received.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
    expect(signature).toBeTruthy();
    expect(ts).toBeTruthy();
    expect(nonce).toBeTruthy();

    // Signature verifies against the sender's public key with the peer's key
    // ID bound as the destination.
    const payload = peerRequestSigningPayload({
      method: "POST",
      path: "/v1/mesh/messages",
      bodySha256Hex: sha256Hex(received.body),
      destinationKeyId: card.keyId,
      ts: Number(ts),
      nonce: nonce!,
    });
    expect(verifyNodeSignature(local.publicKey, payload, signature!)).toBe(true);

    // End-to-end through the ingress verifier: accepted for the addressed
    // peer, rejected when verified under a different destination.
    const base = {
      method: "POST",
      path: "/v1/mesh/messages",
      body: received.body,
      headers: {
        peer: received.headers.get(PEER_AUTH_HEADERS.peer) ?? undefined,
        ts: ts ?? undefined,
        nonce: nonce ?? undefined,
        signature: signature ?? undefined,
        pqSignature: received.headers.get(PEER_AUTH_PQ_HEADERS.pqSignature) ?? undefined,
        signatureAlgorithm: received.headers.get(PEER_AUTH_PQ_HEADERS.signatureAlgorithm) ?? undefined,
      },
      lookupPeer: () => ({ publicKey: local.publicKey, pqPublicKey: local.pqSigning!.publicKey, tier: "control" as const }),
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    };
    expect(verifyPeerRequest({ ...base, destinationKeyId: card.keyId })).toEqual({
      ok: true,
      principal: { keyId: nodeKeyId(local.publicKey), tier: "control", algorithm: "ed25519+ml-dsa-65" },
    });
    const wrongDestination = verifyPeerRequest({ ...base, destinationKeyId: "f".repeat(64) });
    expect(wrongDestination.ok).toBe(false);
  });

  test("Scout 0.7.2: refuses a peer with no card endpoint (404) before sending anything", async () => {
    resetPostQuantumState();
    const local = freshIdentity();
    const { baseUrl, requests } = startPeerServer({ cardStatus: 404 });
    const failure = await postJson(makeClient(local, { log: () => {} }), baseUrl, "/v1/mesh/messages", { n: 1 })
      .then(() => null, (error) => error);
    expect(failure).toBeInstanceOf(PeerNotPostQuantumError);
    expect(String(failure.message)).toStartWith("peer_not_post_quantum: ");
    expect(String(failure.message)).toContain("run `scout update` on that machine");
    expect(requests).toHaveLength(0);
    expect(listPostQuantumRefusals()[0]).toMatchObject({ channel: "mesh-signature", peer: baseUrl });
    resetPostQuantumState();
  });

  test("Scout 0.7.2: refuses a genuine classical-only card, naming its version", async () => {
    resetPostQuantumState();
    const local = freshIdentity();
    const peer = testNodeIdentity({ classical: true });
    const card = buildSignedNodeCard(peer, { nodeId: "old-node", label: "Old", version: "0.7.0", capabilities: ["broker"], endpoints: [] });
    const { baseUrl, requests } = startPeerServer({ card });
    const failure = await postJson(makeClient(local, { log: () => {} }), baseUrl, "/v1/mesh/messages", { n: 1 })
      .then(() => null, (error) => error);
    expect(failure).toBeInstanceOf(PeerNotPostQuantumError);
    expect(failure.message).toContain("Scout 0.7.0 on Old (old-node) is not post-quantum");
    expect(requests).toHaveLength(0);
    resetPostQuantumState();
  });

  test("hands every verified hybrid card to the key-learning hook", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const card = peerCard(peer);
    const { baseUrl } = startPeerServer({ card });
    const learned: string[] = [];
    await postJson(makeClient(local, { onVerifiedPeerCard: (seen) => { learned.push(seen.keyId); } }), baseUrl, "/v1/mesh/messages", {});
    expect(learned).toEqual([card.keyId]);
  });

  test("retries once with x-openscout-node-card when a peer responds 401 peer_pq_key_unknown", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const remoteCard = peerCard(peer);
    const localCard = buildSignedNodeCard(local, {
      nodeId: "local-node",
      label: "Local",
      version: "0.7.2-test",
      capabilities: ["broker"],
      endpoints: [],
    });
    const { baseUrl, requests } = startPeerServer({
      card: remoteCard,
      postHandler: (request) => {
        if (!request.headers.get("x-openscout-node-card")) {
          return Response.json(
            { error: "peer_pq_key_unknown: this machine has no ML-DSA-65 key on file for Local yet" },
            { status: 401 },
          );
        }
        return Response.json({ ok: true, healed: true });
      },
    });
    const client = makeClient(local, { localNodeCard: () => localCard });
    const response = await postJson(client, baseUrl, "/v1/mesh/messages", { hello: "mesh" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, healed: true });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers.get("x-openscout-node-card")).toBeNull();
    expect(requests[1]!.headers.get("x-openscout-node-card")).toBeTruthy();
    // Retry must use a fresh nonce so it never trips replay protection.
    expect(requests[1]!.headers.get(PEER_AUTH_HEADERS.nonce)).not.toBe(
      requests[0]!.headers.get(PEER_AUTH_HEADERS.nonce),
    );
  });

  test("emergency switch: sends unsigned when the peer has no card endpoint (404), logging once per peer", withClassicalCrypto(async () => {
    const local = freshIdentity();
    const logs: string[] = [];
    let cardProbes = 0;
    const { baseUrl, requests } = startPeerServer({
      cardStatus: 404,
      onCardRequest: () => { cardProbes += 1; },
    });
    const client = makeClient(local, { log: (message) => logs.push(message) });

    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 1 });
    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 2 });

    expect(requests).toHaveLength(2);
    for (const received of requests) {
      expect(received.headers.get(PEER_AUTH_HEADERS.signature)).toBeNull();
      expect(received.headers.get(PEER_AUTH_HEADERS.peer)).toBeNull();
    }
    // The miss is cached: one probe, one debug log, across both requests.
    expect(cardProbes).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("unsigned");
  }));

  test("emergency switch: sends unsigned when the peer returns a legacy (non-card) node payload", withClassicalCrypto(async () => {
    const local = freshIdentity();
    // No `card` field in the envelope at all — a pre-trust-cone build.
    const { baseUrl, requests } = startPeerServer({});

    await postJson(makeClient(local, { log: () => {} }), baseUrl, "/v1/snapshot", {});

    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get(PEER_AUTH_HEADERS.signature)).toBeNull();
  }));

  test("caches the verified peer key ID until the TTL elapses", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    let clock = 1_700_000_000_000;
    const card = peerCard(peer, clock);
    let cardProbes = 0;
    const { baseUrl, requests } = startPeerServer({
      card,
      onCardRequest: () => { cardProbes += 1; },
    });
    const client = makeClient(local, {
      now: () => clock,
      cardCacheTtlMs: 5 * 60 * 1_000,
    });

    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 1 });
    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 2 });
    expect(cardProbes).toBe(1);
    expect(requests.every((request) => request.headers.get(PEER_AUTH_HEADERS.signature))).toBe(true);

    clock += 5 * 60 * 1_000 + 1;
    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 3 });
    expect(cardProbes).toBe(2);
    expect(requests).toHaveLength(3);
  });

  test("refuses to send when the peer card fails verification", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tampered = { ...peerCard(peer), label: "forged-label" };
    const { baseUrl, requests } = startPeerServer({ card: tampered });

    await expect(
      postJson(makeClient(local), baseUrl, "/v1/mesh/messages", { hello: "mesh" }),
    ).rejects.toBeInstanceOf(PeerCardVerificationError);
    expect(requests).toHaveLength(0);
  });

  test("reads the card out of the router's { ...node, card } envelope", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const card = peerCard(peer);
    // §11.9 correction 1: the real router answers with the node definition
    // plus a nested card, not a top-level card (startPeerServer serves that
    // envelope; the router-level regression test below proves the shape).
    const { baseUrl, requests } = startPeerServer({ card });

    await postJson(makeClient(local), baseUrl, "/v1/mesh/messages", { hello: "mesh" });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
  });
  test("still accepts a hypothetical bare top-level card body", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const card = peerCard(peer);
    const sent: Headers[] = [];
    const client = createMeshPeerFetch({
      loadIdentity: () => local,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/node") {
          return Response.json(card);
        }
        sent.push(new Headers(init?.headers));
        return Response.json({ ok: true });
      }) as typeof fetch,
    });

    const response = await client("http://127.0.0.1:54321", "/v1/mesh/messages", {
      method: "POST",
      body: JSON.stringify({ hello: "mesh" }),
    });

    expect(response.ok).toBe(true);
    expect(sent[0]!.get(PEER_AUTH_HEADERS.signature)).toBeTruthy();
  });

  describe("expectedPeerKeyId pinning (enrolled peers)", () => {
    test("signs when the presented card key ID matches the pinned key ID", async () => {
      const local = freshIdentity();
      const peer = freshIdentity();
      const card = peerCard(peer);
      const { baseUrl, requests } = startPeerServer({ card });
      const client = makeClient(local, { expectedPeerKeyId: () => card.keyId });

      await postJson(client, baseUrl, "/v1/mesh/messages", { hello: "mesh" });

      expect(requests).toHaveLength(1);
      expect(requests[0]!.headers.get(PEER_AUTH_HEADERS.signature)).toBeTruthy();
    });

    test("throws when the presented card key ID does not match the pin", async () => {
      const local = freshIdentity();
      const peer = freshIdentity();
      const { baseUrl, requests } = startPeerServer({ card: peerCard(peer) });
      const client = makeClient(local, { expectedPeerKeyId: () => "f".repeat(64) });

      await expect(
        postJson(client, baseUrl, "/v1/mesh/messages", { hello: "mesh" }),
      ).rejects.toBeInstanceOf(PeerCardVerificationError);
      expect(requests).toHaveLength(0);
    });

    test("throws instead of sending unsigned when a pinned peer presents no card", async () => {
      const local = freshIdentity();
      const { baseUrl, requests } = startPeerServer({});
      const client = makeClient(local, {
        expectedPeerKeyId: () => "f".repeat(64),
        log: () => {},
      });

      await expect(
        postJson(client, baseUrl, "/v1/mesh/messages", { hello: "mesh" }),
      ).rejects.toBeInstanceOf(PeerCardVerificationError);
      expect(requests).toHaveLength(0);
    });

    test("throws instead of sending unsigned when a pinned peer's card probe fails", async () => {
      const local = freshIdentity();
      const { baseUrl, requests } = startPeerServer({ cardStatus: 404 });
      const client = makeClient(local, {
        expectedPeerKeyId: () => "f".repeat(64),
        log: () => {},
      });

      await expect(
        postJson(client, baseUrl, "/v1/mesh/messages", { hello: "mesh" }),
      ).rejects.toBeInstanceOf(PeerCardVerificationError);
      expect(requests).toHaveLength(0);
    });
  });

  test("parses the real broker router's GET /v1/node envelope (nested card regression)", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const card = peerCard(peer);
    const node = {
      id: "peer-node",
      meshId: "openscout",
      name: "Peer",
      endpoints: [],
      lastSeenAt: 1,
    };
    // The real router handler also composes the materials reader at startup.
    const routed = createBrokerHttpRouter({
      host: "127.0.0.1",
      port: 43110,
      nodeId: "peer-node",
      meshId: "openscout",
      operatorActorId: "operator",
      brokerService: { readNode: async () => node },
      runtime: { peek: () => ({ endpoints: {} }) },
      meshTrust: {
        enrollment: {},
        rateLimiter: {},
        nodeCard: () => card,
        gateMode: () => "verify-warn",
        persistGrant: () => true,
        peers: null,
      },
    } as unknown as BrokerHttpRouterDeps);

    const request = new PassThrough() as PassThrough & {
      headers: Record<string, string>;
      method: string;
      url: string;
    };
    request.headers = { host: "peer.test" };
    request.method = "GET";
    request.url = "/v1/node";
    const response = new FakeRouterResponse();
    const settled = routed(request as never, response as never);
    request.end();
    await settled;

    expect(response.status).toBe(200);
    const envelope = JSON.parse(response.body) as Record<string, unknown>;
    // The regression: the card rides nested under `card`, never top-level.
    expect(envelope.card).toMatchObject({ keyId: card.keyId });
    expect(envelope.publicKey).toBeUndefined();

    // Feed the router's actual JSON through the client's parse path: a real
    // peer must be classified as carded (signed), not legacy.
    const sent: Headers[] = [];
    const client = createMeshPeerFetch({
      loadIdentity: () => local,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/node") {
          return new Response(response.body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        sent.push(new Headers(init?.headers));
        return Response.json({ ok: true });
      }) as typeof fetch,
    });

    const result = await client("http://127.0.0.1:54321", "/v1/mesh/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "mesh" }),
    });

    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(1);
    const headers = sent[0]!;
    expect(headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
    const signature = headers.get(PEER_AUTH_HEADERS.signature);
    expect(signature).toBeTruthy();
    const payload = peerRequestSigningPayload({
      method: "POST",
      path: "/v1/mesh/messages",
      bodySha256Hex: sha256Hex(JSON.stringify({ hello: "mesh" })),
      destinationKeyId: card.keyId,
      ts: Number(headers.get(PEER_AUTH_HEADERS.ts)),
      nonce: headers.get(PEER_AUTH_HEADERS.nonce)!,
    });
    expect(verifyNodeSignature(local.publicKey, payload, signature!)).toBe(true);
  });
});
describe("mesh peer client — pinned TLS (§11.4)", () => {
  test("pins the card probe and the signed request for an enrolled, pinned peer", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(peer, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, card });

    const response = await postJson(
      makeClient(local, {
        expectedPeerKeyId: () => card.keyId,
        expectedPeerTlsPin: () => tls.spkiFingerprint,
      }),
      baseUrl,
      "/v1/mesh/messages",
      { hello: "mesh" },
    );

    expect(response.ok).toBe(true);
    expect(requests).toHaveLength(1);
    const received = requests[0]!;
    expect(received.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
    const signature = received.headers.get(PEER_AUTH_HEADERS.signature);
    expect(signature).toBeTruthy();
    const payload = peerRequestSigningPayload({
      method: "POST",
      path: "/v1/mesh/messages",
      bodySha256Hex: sha256Hex(received.body),
      destinationKeyId: card.keyId,
      ts: Number(received.headers.get(PEER_AUTH_HEADERS.ts)),
      nonce: received.headers.get(PEER_AUTH_HEADERS.nonce)!,
    });
    expect(verifyNodeSignature(local.publicKey, payload, signature!)).toBe(true);
  });

  test("refuses a pinned peer reached over plain http, without touching the network", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    const { baseUrl, requests } = startPeerServer({
      card: peerCard(peer, undefined, { spkiFingerprint: tls.spkiFingerprint }),
    });
    const spy = countingFetch();

    await expect(
      postJson(
        makeClient(local, {
          fetchImpl: spy.impl,
          expectedPeerTlsPin: () => tls.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { hello: "mesh" },
      ),
    ).rejects.toBeInstanceOf(PeerTlsDowngradeError);
    // Not even the card probe goes out over plaintext for a pinned peer.
    expect(spy.calls).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  test("refuses a pinned peer whose card stops attesting a TLS key", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    // Card is valid and signed, but tls-absent — §11.2's never-clear rule means
    // the durable pin stands and this is a downgrade.
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, card: peerCard(peer) });

    await expect(
      postJson(
        makeClient(local, {
          expectedPeerKeyId: () => nodeKeyId(peer.publicKey),
          expectedPeerTlsPin: () => tls.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { hello: "mesh" },
      ),
    ).rejects.toBeInstanceOf(PeerTlsDowngradeError);
    expect(requests).toHaveLength(0);
  });

  test("refuses when the card's keyId is not the expected keyId over the pinned channel", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(peer, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, card });

    let thrown: unknown;
    try {
      await postJson(
        makeClient(local, {
          expectedPeerKeyId: () => "b".repeat(64),
          expectedPeerTlsPin: () => tls.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { hello: "mesh" },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(PeerCardVerificationError);
    expect((thrown as Error).message).toContain(card.keyId);
    expect(requests).toHaveLength(0);
  });

  test("refuses when the peer serves a TLS key other than the durable pin", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const served = await freshTlsIdentity();
    const pinned = await freshTlsIdentity();
    // The card attests the pinned key, but the listener serves a different one.
    const card = peerCard(peer, undefined, { spkiFingerprint: pinned.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: served, card });

    await expect(
      postJson(
        makeClient(local, {
          expectedPeerKeyId: () => card.keyId,
          expectedPeerTlsPin: () => pinned.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { hello: "mesh" },
      ),
    ).rejects.toBeInstanceOf(PeerTlsPinError);
    expect(requests).toHaveLength(0);
  });

  test("pins an https peer against its own card when there is no durable pin", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(peer, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, card });

    const response = await postJson(makeClient(local), baseUrl, "/v1/mesh/messages", { n: 1 });

    expect(response.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get(PEER_AUTH_HEADERS.signature)).toBeTruthy();
  });

  test("refuses when a card-advertised fingerprint is not the key the peer serves", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const served = await freshTlsIdentity();
    const attested = await freshTlsIdentity();
    // No durable pin: the pin comes from the card, and the card's attestation
    // must still match what the listener proves.
    const card = peerCard(peer, undefined, { spkiFingerprint: attested.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: served, card });

    await expect(
      postJson(makeClient(local), baseUrl, "/v1/mesh/messages", { n: 1 }),
    ).rejects.toBeInstanceOf(PeerTlsPinError);
    expect(requests).toHaveLength(0);
  });

  test("refuses a card that drops TLS after previously advertising it", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    let clock = 1_700_000_000_000;
    let card: SignedNodeCard = peerCard(peer, clock, { spkiFingerprint: tls.spkiFingerprint });
    let cardProbes = 0;
    const { baseUrl, requests } = startTlsPeerServer({
      tlsIdentity: tls,
      card: () => card,
      onCardRequest: () => { cardProbes += 1; },
    });
    const client = makeClient(local, { now: () => clock, cardCacheTtlMs: 60_000 });

    await postJson(client, baseUrl, "/v1/mesh/messages", { n: 1 });
    expect(cardProbes).toBe(1);
    expect(requests).toHaveLength(1);

    // The cached card expires, and the refreshed card drops `tls`. A peer that
    // once advertised TLS never silently reverts (§11.4 rule 1/2).
    clock += 60_001;
    card = peerCard(peer, clock);
    await expect(
      postJson(client, baseUrl, "/v1/mesh/messages", { n: 2 }),
    ).rejects.toBeInstanceOf(PeerTlsDowngradeError);
    expect(cardProbes).toBe(2);
    expect(requests).toHaveLength(1);
  });

  test("a pinned peer never falls back to the unpinned path when its card probe fails", async () => {
    const local = freshIdentity();
    const tls = await freshTlsIdentity();
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, cardStatus: 503 });

    await expect(
      postJson(
        makeClient(local, {
          log: () => {},
          expectedPeerTlsPin: () => tls.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { n: 1 },
      ),
    ).rejects.toBeInstanceOf(PeerTlsDowngradeError);
    expect(requests).toHaveLength(0);
  });

  test("an expected peer never falls back to the legacy unsigned path", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const { baseUrl, requests } = startPeerServer({ cardStatus: 404 });

    await expect(
      postJson(
        makeClient(local, {
          log: () => {},
          expectedPeerKeyId: () => nodeKeyId(peer.publicKey),
        }),
        baseUrl,
        "/v1/mesh/messages",
        { n: 1 },
      ),
    ).rejects.toBeInstanceOf(PeerCardVerificationError);
    expect(requests).toHaveLength(0);
  });

  test("emergency switch: an unpinned, never-enrolled peer still gets the plain http path", withClassicalCrypto(async () => {
    const local = freshIdentity();
    const { baseUrl, requests } = startPeerServer({ cardStatus: 404 });

    const response = await postJson(
      makeClient(local, {
        log: () => {},
        expectedPeerKeyId: () => undefined,
        expectedPeerTlsPin: () => undefined,
      }),
      baseUrl,
      "/v1/mesh/messages",
      { n: 1 },
    );

    expect(response.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get(PEER_AUTH_HEADERS.signature)).toBeNull();
  }));

  test("pin mismatch recovery re-fetches the card, retries once, then fails closed", async () => {
    const local = freshIdentity();
    const peer = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(peer, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const { baseUrl, requests } = startTlsPeerServer({ tlsIdentity: tls, card });

    // The card probe keeps succeeding (the peer still attests the pinned key);
    // only the signed request refuses, which is the compromise/DR shape.
    const attempts: string[] = [];
    const real = createPinnedHttpsClient();
    const stub: PinnedHttpsClient = {
      fetch(url, expected: PinnedPeer, init) {
        attempts.push(url);
        if (url.endsWith("/v1/node")) {
          return real.fetch(url, expected, init);
        }
        return Promise.reject(new PeerTlsPinError(
          "served key does not match the pin",
          new URL(url).origin,
          expected.spkiFingerprint,
          "c".repeat(64),
        ));
      },
      invalidate: () => real.invalidate(new URL(baseUrl).origin),
      close: () => real.close(),
    };

    let thrown: unknown;
    try {
      await postJson(
        makeClient(local, {
          pinnedClient: stub,
          expectedPeerKeyId: () => card.keyId,
          expectedPeerTlsPin: () => tls.spkiFingerprint,
        }),
        baseUrl,
        "/v1/mesh/messages",
        { hello: "mesh" },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(PeerTlsPinError);
    expect((thrown as Error).message).toContain("revoke and re-enroll this peer deliberately");
    // Exactly one recovery round: probe, request, re-probe, retry.
    expect(attempts.filter((url) => url.endsWith("/v1/node"))).toHaveLength(2);
    expect(attempts.filter((url) => url.endsWith("/v1/mesh/messages"))).toHaveLength(2);
    expect(requests).toHaveLength(0);
    real.close();
  });
});


describe("authenticated mesh route fallback", () => {
  test("a dead pinned route falls back with the same identity and one signed POST", async () => {
    const local = freshIdentity();
    const remote = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(remote, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const dead = startTlsPeerServer({ tlsIdentity: tls, card });
    const live = startTlsPeerServer({ tlsIdentity: tls, card });
    expect(dead.baseUrl).not.toBe(live.baseUrl);
    await dead.stop();
    const node: NodeDefinition = { id: "peer-node", meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: dead.baseUrl, meshEntrypoints: [{ kind: "http", url: live.baseUrl }] };
    const grant: TrustedPeerRecord = { keyId: card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: node.id, label: "Peer", tier: "control", grantedVia: "sas", grantedAt: 1, tlsSpkiFingerprint: tls.spkiFingerprint };
    const trustedPeers = (url: string) => trustedMeshPeersForBrokerUrl(url, [node], [grant]);
    expect(trustedPeers(live.baseUrl + "/")).toEqual([grant]);
    const pinned = createPinnedHttpsClient();
    const client = makeClient(local, { pinnedClient: pinned, trustedPeers });
    try {
      const result = await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 });
      expect(result).toEqual({ ok: true });
      expect(dead.requests).toHaveLength(0);
      expect(live.requests).toHaveLength(1);
      const request = live.requests[0]!;
      expect(request.method).toBe("POST");
      expect(request.path).toBe("/v1/mesh/messages");
      const payload = peerRequestSigningPayload({ method: "POST", path: request.path, bodySha256Hex: sha256Hex(request.body), destinationKeyId: card.keyId, ts: Number(request.headers.get(PEER_AUTH_HEADERS.ts)), nonce: request.headers.get(PEER_AUTH_HEADERS.nonce)! });
      expect(verifyNodeSignature(local.publicKey, payload, request.headers.get(PEER_AUTH_HEADERS.signature)!)).toBe(true);
    } finally { pinned.close(); }
  });

  test("a previously reachable pinned route can fail over after its card and TLS anchor are cached", async () => {
    const local = freshIdentity();
    const remote = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(remote, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const first = startTlsPeerServer({ tlsIdentity: tls, card });
    const fallback = startTlsPeerServer({ tlsIdentity: tls, card });
    const node: NodeDefinition = { id: "peer-node", meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: first.baseUrl, meshEntrypoints: [{ kind: "http", url: fallback.baseUrl }] };
    const grant: TrustedPeerRecord = { keyId: card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: node.id, label: "Peer", tier: "control", grantedVia: "sas", grantedAt: 1, tlsSpkiFingerprint: tls.spkiFingerprint };
    const trustedPeers = (url: string) => trustedMeshPeersForBrokerUrl(url, [node], [grant]);
    const pinned = createPinnedHttpsClient();
    const client = makeClient(local, { pinnedClient: pinned, trustedPeers });
    try {
      await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 });
      expect(first.requests).toHaveLength(1);
      await first.stop();
      await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 });
      expect(first.requests).toHaveLength(1);
      expect(fallback.requests).toHaveLength(1);
      expect(fallback.requests[0]!.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
    } finally { pinned.close(); }
  });

  test("an unavailable card never causes an unsigned mutation even without an enrollment", async () => {
    const local = freshIdentity();
    const calls: string[] = [];
    const client = makeClient(local, { fetchImpl: (async (url) => { calls.push(String(url)); throw new Error("connection refused"); }) as typeof fetch });
    await expect(postJson(client, "http://127.0.0.1:54322", "/v1/mesh/messages", {})).rejects.toBeInstanceOf(PeerCardUnavailableError);
    expect(calls).toEqual(["http://127.0.0.1:54322/v1/node"]);
  });

  test("fallback aliases cannot bypass an actual enrolled key or TLS pin mismatch", async () => {
    const local = freshIdentity();
    const remote = freshIdentity();
    const tls = await freshTlsIdentity();
    const card = peerCard(remote, undefined, { spkiFingerprint: tls.spkiFingerprint });
    const peer = startTlsPeerServer({ tlsIdentity: tls, card });
    for (const wrongKey of [true, false]) {
      const node: NodeDefinition = { id: "peer-node", meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: peer.baseUrl, meshEntrypoints: [{ kind: "http", url: "https://must-not-try:43110" }] };
      const grant: TrustedPeerRecord = { keyId: wrongKey ? "f".repeat(64) : card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: node.id, label: "Peer", tier: "control", grantedVia: "sas", grantedAt: 1, tlsSpkiFingerprint: wrongKey ? tls.spkiFingerprint : "f".repeat(64) };
      const seen: string[] = [];
      const trustedPeers = (url: string) => { seen.push(url); return trustedMeshPeersForBrokerUrl(url, [node], [grant]); };
      const pinned = createPinnedHttpsClient();
      const client = makeClient(local, { pinnedClient: pinned, trustedPeers });
      try {
        await expect(forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 })).rejects.toBeInstanceOf(wrongKey ? PeerCardVerificationError : PeerTlsPinError);
        expect(seen.every((url) => url === peer.baseUrl)).toBe(true);
        expect(peer.requests).toHaveLength(0);
      } finally { pinned.close(); }
    }
  });

  test("an unavailable recovery probe cannot downgrade an observed pin mismatch into alias fallback", async () => {
    const local = freshIdentity();
    const card = peerCard(freshIdentity(), undefined, { spkiFingerprint: "a".repeat(64) });
    const first = "https://192.168.18.28:43110";
    const alternative = "https://100.119.71.19:43110";
    const calls: string[] = [];
    let cardReads = 0;
    const client = makeClient(local, {
      expectedPeerKeyId: () => card.keyId,
      expectedPeerTlsPin: () => card.tls!.spkiFingerprint,
      pinnedClient: {
        async fetch(url) {
          calls.push(url);
          if (url.endsWith("/v1/node")) {
            if (++cardReads === 1) return Response.json({ card });
            throw new Error("recovery dial unavailable");
          }
          throw new PeerTlsPinError("served a different TLS key", first, card.tls!.spkiFingerprint, "b".repeat(64));
        },
        async probeFetch() { throw new Error("unpinned request forbidden"); },
        invalidate() {}, close() {},
      },
    });
    const node: NodeDefinition = { id: "peer-node", meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: first, meshEntrypoints: [{ kind: "http", url: alternative }] };
    await expect(forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client })).rejects.toBeInstanceOf(PeerTlsPinError);
    expect(cardReads).toBe(2);
    expect(calls).toEqual([`${first}/v1/node`, `${first}/v1/mesh/messages`, `${first}/v1/node`]);
  });

});

describe("several trusted keys for one peer URL", () => {
  function storeOf(records: TrustedPeerRecord[]) {
    const store = new SQLiteControlPlaneStore(join(mkdtempSync(join(tmpdir(), "openscout-stale-key-test-")), "control-plane.sqlite"));
    for (const record of records) store.upsertTrustedPeer(record);
    return store;
  }

  async function fixture() {
    const tls = await freshTlsIdentity();
    const card = peerCard(freshIdentity(), undefined, { spkiFingerprint: tls.spkiFingerprint });
    const cardReads = { count: 0 };
    const peer = startTlsPeerServer({ tlsIdentity: tls, card, onCardRequest: () => { cardReads.count += 1; } });
    const node: NodeDefinition = { id: card.nodeId, meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: peer.baseUrl };
    const current: TrustedPeerRecord = { keyId: card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: node.id, label: "Peer", tier: "control", grantedVia: "sas", grantedAt: 2, tlsSpkiFingerprint: tls.spkiFingerprint };
    const old: TrustedPeerRecord = { ...current, keyId: "0".repeat(64), publicKey: "old-public-key", fingerprint: "osc1:0000-0000", grantedAt: 1, tlsSpkiFingerprint: "0".repeat(64) };
    return { card, cardReads, peer, node, current, old };
  }

  test("the send goes under the key the peer presents, the node's other key goes on hold, and the operator is told once", async () => {
    const local = freshIdentity();
    const { card, cardReads, peer, node, current, old } = await fixture();
    const store = storeOf([old, current]);
    const notices: string[] = [];
    const pinned = createPinnedHttpsClient();
    const client = makeClient(local, {
      pinnedClient: pinned,
      trustedPeers: (url) => trustedMeshPeersForBrokerUrl(url, [node], store.listTrustedPeers()),
      onConflictResolved: (_url, kept, others) => {
        for (const held of holdStaleMeshPeers(store, kept, others)) notices.push(meshKeyHeldNotice(node.name, held));
      },
    });
    try {
      const result = await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 });
      expect(result).toEqual({ ok: true });
      expect(notices).toEqual([
        "Peer has two keys; one works and is in use, the other (osc1:0000-0000) is on hold. Check it? `scout mesh revoke osc1:0000-0000` drops it; `scout mesh restore osc1:0000-0000` puts it back.",
      ]);
      expect(store.listTrustedPeers().map((record) => record.keyId)).toEqual([current.keyId]);
      // On hold, not revoked: still listed with its state, and can be restored.
      const held = store.listHeldTrustedPeers();
      expect(held.map((record) => record.keyId)).toEqual([old.keyId]);
      expect(held[0]!.hold).toMatchObject({ inUseKeyId: current.keyId, reason: "presented-other-key" });
      expect(held[0]!.revokedAt).toBeUndefined();
      expect(peer.requests).toHaveLength(1);
      const request = peer.requests[0]!;
      const payload = peerRequestSigningPayload({ method: "POST", path: request.path, bodySha256Hex: sha256Hex(request.body), destinationKeyId: card.keyId, ts: Number(request.headers.get(PEER_AUTH_HEADERS.ts)), nonce: request.headers.get(PEER_AUTH_HEADERS.nonce)! });
      expect(verifyNodeSignature(local.publicKey, payload, request.headers.get(PEER_AUTH_HEADERS.signature)!)).toBe(true);

      // The conflict is gone: the next send reuses the verified card and tells no one again.
      const reads = cardReads.count;
      expect(await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 })).toEqual({ ok: true });
      expect(cardReads.count).toBe(reads);
      expect(notices).toHaveLength(1);
      expect(peer.requests).toHaveLength(2);
    } finally { pinned.close(); store.close(); }
  });

  test("a card cached before the peer changed keys never retires the current key", async () => {
    const local = freshIdentity();
    const tls = await freshTlsIdentity();
    const before = peerCard(freshIdentity(), undefined, { spkiFingerprint: tls.spkiFingerprint });
    const after = peerCard(freshIdentity(), undefined, { spkiFingerprint: tls.spkiFingerprint });
    let presenting = before;
    const peer = startTlsPeerServer({ tlsIdentity: tls, card: () => presenting });
    const node: NodeDefinition = { id: before.nodeId, meshId: "mesh", name: "Peer", advertiseScope: "mesh", registeredAt: 1, brokerUrl: peer.baseUrl };
    const record = (card: SignedNodeCard): TrustedPeerRecord => ({ keyId: card.keyId, publicKey: card.publicKey, fingerprint: card.fingerprint, nodeId: node.id, label: "Peer", tier: "control", grantedVia: "sas", grantedAt: 1, tlsSpkiFingerprint: tls.spkiFingerprint });
    const store = storeOf([record(before)]);
    const pinned = createPinnedHttpsClient();
    const client = makeClient(local, {
      pinnedClient: pinned,
      trustedPeers: (url) => trustedMeshPeersForBrokerUrl(url, [node], store.listTrustedPeers()),
      onConflictResolved: (_url, kept, others) => { holdStaleMeshPeers(store, kept, others); },
    });
    try {
      expect(await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 })).toEqual({ ok: true });
      // The peer changes keys and is trusted again without its old record being put on hold.
      presenting = after;
      store.upsertTrustedPeer(record(after));
      expect(await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 })).toEqual({ ok: true });
      expect(store.listTrustedPeers().map((found) => found.keyId)).toEqual([after.keyId]);
      expect(store.listHeldTrustedPeers().map((found) => found.keyId)).toEqual([before.keyId]);
      expect(peer.requests[1]!.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(local.publicKey));
    } finally { pinned.close(); store.close(); }
  });

  test("the send is refused when the peer presents none of the trusted keys", async () => {
    const local = freshIdentity();
    const { peer, node, current, old } = await fixture();
    // The right key with another TLS key is not the key the peer presents.
    const otherPin = { ...current, tlsSpkiFingerprint: "1".repeat(64) };
    const otherKey = { ...old, keyId: "2".repeat(64) };
    for (const records of [[old, otherKey], [old, otherPin]]) {
      const store = storeOf(records);
      let resolved = 0;
      const pinned = createPinnedHttpsClient();
      const client = makeClient(local, {
        pinnedClient: pinned,
        trustedPeers: (url) => trustedMeshPeersForBrokerUrl(url, [node], store.listTrustedPeers()),
        onConflictResolved: () => { resolved += 1; },
      });
      try {
        const refusal = await postJson(client, peer.baseUrl, "/v1/mesh/messages", {}).catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(PeerCardVerificationError);
        expect((refusal as Error).message).toContain("which matches none of the 2 keys this machine trusts for it");
        expect(peer.requests).toHaveLength(0);
        expect(resolved).toBe(0);
        expect(store.listTrustedPeers()).toHaveLength(2);
        expect(store.listHeldTrustedPeers()).toHaveLength(0);
      } finally { pinned.close(); store.close(); }
    }
  });

  test("another node's key for the same URL is passed over, not put on hold", async () => {
    const local = freshIdentity();
    const { peer, node, current } = await fixture();
    const elsewhere: NodeDefinition = { ...node, id: "elsewhere-node", name: "Elsewhere", brokerUrl: "https://elsewhere:43110", meshEntrypoints: [{ kind: "http", url: peer.baseUrl }] };
    const other: TrustedPeerRecord = { ...current, keyId: "3".repeat(64), nodeId: elsewhere.id, label: "Elsewhere", tlsSpkiFingerprint: "3".repeat(64) };
    const store = storeOf([current, other]);
    const pinned = createPinnedHttpsClient();
    const client = makeClient(local, {
      pinnedClient: pinned,
      trustedPeers: (url) => trustedMeshPeersForBrokerUrl(url, [node, elsewhere], store.listTrustedPeers()),
      onConflictResolved: (_url, kept, others) => { holdStaleMeshPeers(store, kept, others); },
    });
    try {
      expect(await forwardMeshMessage(node, {} as MeshMessageBundle, { peerFetch: client, timeoutMs: 500 })).toEqual({ ok: true });
      expect(peer.requests).toHaveLength(1);
      expect(store.listTrustedPeers().map((record) => record.keyId).sort()).toEqual([current.keyId, other.keyId].sort());
      expect(store.listHeldTrustedPeers()).toHaveLength(0);
    } finally { pinned.close(); store.close(); }
  });
});

async function staleCardFixture(options: { cardAgeMs?: number; enrolled?: boolean } = {}) {
  const { PeerTimeoutError } = await import("./mesh-peer-client.js");
  const remote = freshIdentity(), local = freshIdentity();
  let clock = Date.now(), pin: string | undefined = "a".repeat(64), key: string | undefined = nodeKeyId(remote.publicKey);
  const card = peerCard(remote, clock - (options.cardAgeMs ?? 0), { spkiFingerprint: pin });
  if (options.enrolled === false) { pin = undefined; key = undefined; }
  let failure: Error | undefined, sendFailure: Error | undefined, mutate: (() => void) | undefined;
  const sent: Array<{ url: string; channel: PinnedPeer; headers: Headers }> = [], invalidated: string[] = [];
  const readCard = async () => { mutate?.(); if (failure) throw failure; return Response.json(card); };
  const stub: PinnedHttpsClient = {
    fetch: async (url, channel, init) => {
      if (url.endsWith("/v1/node")) return readCard();
      if (sendFailure) throw sendFailure;
      sent.push({ url, channel, headers: new Headers(init?.headers) }); return Response.json({ ok: true });
    }, probeFetch: readCard, invalidate(origin) { invalidated.push(origin); }, close() {},
  };
  const client = createMeshPeerFetch({ loadIdentity: () => local, now: () => clock, cardCacheTtlMs: 100,
    expectedPeerKeyId: () => key, expectedPeerTlsPin: () => pin, pinnedClient: stub });
  await client("https://peer", "/work");
  clock += 101;
  failure = new PeerTimeoutError("response");
  return { client, sent, card, invalidated, local,
    advance(ms: number) { clock += ms; },
    fail(error: Error | undefined) { failure = error; },
    failSend(error: Error) { sendFailure = error; },
    changeTrust(kind: "revoke" | "key" | "pin") { if (kind === "revoke") { key = undefined; pin = undefined; } else if (kind === "key") key = "c".repeat(64); else pin = "b".repeat(64); },
    duringRead(action: () => void) { mutate = action; },
  };
}

test("refresh timeout reuses only the still-enrolled verified card and sends pinned, signed traffic", async () => {
  const f = await staleCardFixture();
  await f.client("https://peer", "/work");
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]!.channel).toEqual({ expectedKeyId: f.card.keyId, spkiFingerprint: f.card.tls!.spkiFingerprint });
  expect(f.sent[1]!.headers.get(PEER_AUTH_HEADERS.peer)).toBe(nodeKeyId(f.local.publicKey));
  expect(f.sent[1]!.headers.get(PEER_AUTH_HEADERS.signature)).toBeTruthy();
  // Reuse never renews the original verification timestamp.
  f.advance(15 * 60_000);
  await expect(f.client("https://peer", "/work")).rejects.toMatchObject({ name: "PeerTimeoutError" });
  expect(f.sent).toHaveLength(2);
});

for (const kind of ["revoke", "key", "pin"] as const) {
  for (const during of [false, true]) {
    test(`stale timeout fallback refuses ${kind} ${during ? "during refresh" : "before refresh"}`, async () => {
      const f = await staleCardFixture();
      if (during) f.duringRead(() => f.changeTrust(kind)); else f.changeTrust(kind);
      await expect(f.client("https://peer", "/work")).rejects.toBeDefined();
      expect(f.sent).toHaveLength(1);
    });
  }
  test(`fresh cache is discarded on ${kind}; a failed new probe never reuses its old binding`, async () => {
    const f = await staleCardFixture();
    f.advance(-101); // Still inside the ordinary cache TTL.
    f.changeTrust(kind);
    await expect(f.client("https://peer", "/work")).rejects.toBeDefined();
    expect(f.sent).toHaveLength(1);
    expect(f.invalidated).toContain("https://peer");
  });
}

test("stale fallback never uses an unbound card, an expired signed card, or a caller abort", async () => {
  const unbound = await staleCardFixture({ enrolled: false });
  await expect(unbound.client("https://peer", "/work")).rejects.toMatchObject({ name: "PeerTimeoutError" });
  expect(unbound.sent).toHaveLength(1);
  const expires = await staleCardFixture({ cardAgeMs: 24 * 60 * 60_000 - 200 });
  expires.advance(100);
  await expect(expires.client("https://peer", "/work")).rejects.toMatchObject({ name: "PeerTimeoutError" });
  expect(expires.sent).toHaveLength(1);
  const aborted = await staleCardFixture(), caller = new AbortController();
  aborted.duringRead(() => caller.abort(new Error("caller stopped")));
  await expect(aborted.client("https://peer", "/work", { signal: caller.signal })).rejects.toThrow("caller stopped");
  expect(aborted.sent).toHaveLength(1);
});

test("non-timeout refresh failure never uses a stale card, and trust refusal erases it", async () => {
  const { PeerTransportError, PeerTimeoutError } = await import("./mesh-peer-client.js");
  const f = await staleCardFixture();
  f.fail(new PeerTransportError("unreachable"));
  const failure = await f.client("https://peer", "/work").catch(error => error);
  expect(failure).toBeInstanceOf(PeerCardUnavailableError);
  expect(failure).toBeInstanceOf(PeerTransportError);
  expect(f.sent).toHaveLength(1);
  f.fail(new PeerTlsPinError("mismatch", "https://peer", "a".repeat(64), "b".repeat(64)));
  await expect(f.client("https://peer", "/work")).rejects.toBeInstanceOf(PeerTlsPinError);
  f.fail(new PeerTimeoutError("response"));
  await expect(f.client("https://peer", "/work")).rejects.toBeInstanceOf(PeerTimeoutError);
  expect(f.sent).toHaveLength(1);
});

test("trust changes during a successful card refresh are checked again before signing", async () => {
  const f = await staleCardFixture();
  f.fail(undefined); f.duringRead(() => f.changeTrust("revoke"));
  await expect(f.client("https://peer", "/work")).rejects.toBeInstanceOf(PeerCardVerificationError);
  expect(f.sent).toHaveLength(1);
});

test("typed recovery timeout cannot erase a pin mismatch or reuse its stale card", async () => {
  const f = await staleCardFixture();
  f.advance(-101); // Force the initial send to use the still-fresh cache.
  f.failSend(new PeerTlsPinError("changed served key", "https://peer", "a".repeat(64), "b".repeat(64)));
  // The recovery probe times out, but the observed pin failure must remain a
  // trust refusal. Routing must not interpret it as an unavailable alias.
  await expect(f.client("https://peer", "/work")).rejects.toBeInstanceOf(PeerTlsPinError);
  expect(f.sent).toHaveLength(1);
  expect(f.invalidated).toContain("https://peer");
});

test("plaintext remote peers are rejected before discovery, even without a pin", async () => {
  let requests = 0;
  const client = makeClient(freshIdentity(), {
    fetchImpl: (async () => { requests++; return Response.json({}); }) as typeof fetch,
  });
  await expect(client("http://peer.test:43110", "/v1/node")).rejects.toThrow("HTTPS");
  expect(requests).toBe(0);
});

describe("shared card reads", () => {
  /** A peer whose card route answers only when released, so callers overlap. */
  function gatedPeer() {
    const identity = testNodeIdentity();
    const seen = { cards: 0, reads: 0, aborted: 0 };
    let release!: (response?: () => Response) => void;
    const gate = new Promise<(() => Response) | undefined>((resolve) => { release = resolve; });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).endsWith("/v1/node")) { seen.reads += 1; return Response.json({ ok: true }); }
      seen.cards += 1;
      const aborted = new Promise<never>((_, reject) => init?.signal?.addEventListener("abort", () => { seen.aborted += 1; reject(init.signal!.reason); }, { once: true }));
      return ((await Promise.race([gate, aborted])) ?? (() => Response.json({ card: peerCard(identity) })))();
    }) as typeof fetch;
    const client = (deps: MeshPeerClientDeps = {}) => createMeshPeerFetch({ loadIdentity: () => testNodeIdentity(), fetchImpl, log: () => {}, ...deps });
    return { identity, seen, release, client };
  }
  const base = "http://127.0.0.1:43110";

  test("requests that start together read and verify one card", async () => {
    const { seen, release, client } = gatedPeer();
    let verified = 0;
    const peerFetch = client({ onVerifiedPeerCard: () => { verified += 1; } });
    const requests = Array.from({ length: 4 }, (_, i) => peerFetch(base, `/v1/mesh/read/${i}`));
    release();
    expect((await Promise.all(requests)).map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect([seen.cards, verified, seen.reads]).toEqual([1, 1, 4]);
  });

  test("a caller that gives up leaves the read to the others; the last one stops it", async () => {
    const first = gatedPeer();
    const [one, two] = [new AbortController(), new AbortController()];
    const peerFetch = first.client();
    const gone = peerFetch(base, "/a", { signal: one.signal });
    const stays = peerFetch(base, "/b", { signal: two.signal });
    one.abort(new Error("first gave up"));
    await expect(gone).rejects.toThrow("first gave up");
    expect(first.seen.aborted).toBe(0);
    first.release();
    expect((await stays).status).toBe(200);

    const second = gatedPeer();
    const alone = new AbortController();
    const only = second.client()(base, "/a", { signal: alone.signal });
    alone.abort(new Error("gave up"));
    await expect(only).rejects.toThrow("gave up");
    expect([second.seen.aborted, second.seen.reads]).toEqual([1, 0]);

    // A caller that had already given up neither starts a read nor joins one.
    const third = gatedPeer();
    await expect(third.client()(base, "/a", { signal: AbortSignal.abort(new Error("already gone")) })).rejects.toThrow("already gone");
    expect(third.seen.cards).toBe(0);
  });

  test("a card that fails refuses every waiting request, and the next request reads again", async () => {
    const { identity, seen, release, client } = gatedPeer();
    const peerFetch = client({ expectedPeerKeyId: () => nodeKeyId(identity.publicKey) });
    const requests = [peerFetch(base, "/a"), peerFetch(base, "/b")];
    release(() => Response.json({ card: peerCard(testNodeIdentity()) }));
    for (const result of await Promise.allSettled(requests)) {
      expect(result.status === "rejected" && result.reason).toBeInstanceOf(PeerCardVerificationError);
    }
    await expect(peerFetch(base, "/c")).rejects.toBeInstanceOf(PeerCardVerificationError);
    expect([seen.cards, seen.reads]).toEqual([2, 0]);
  });

  test("requests that expect different keys do not share a card read", async () => {
    const { identity, seen, release, client } = gatedPeer();
    const keys = [nodeKeyId(identity.publicKey), "f".repeat(64)];
    let next = 0;
    // Each request asks for the trusted key once as it starts, then again before it sends.
    const peerFetch = client({ expectedPeerKeyId: () => keys[Math.min(next++, 1)] });
    const requests = [peerFetch(base, "/a"), peerFetch(base, "/b")];
    release();
    const results = await Promise.allSettled(requests);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect([seen.cards, seen.reads]).toEqual([2, 0]);
  });
});
