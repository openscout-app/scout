import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TrustEnrollmentService,
  buildSignedNodeCard,
  generateNodePqSigningKeyPair,
  loadOrCreateTlsIdentity,
  nodeFingerprint,
  nodeKeyId,
  type NodeIdentity,
  type SignedNodeCard,
} from "@openscout/runtime";
import {
  PeerTlsPinError,
  createPinnedHttpsClient,
} from "@openscout/runtime/mesh/pinned-https-client";

import { required, ScoutCliError } from "../errors.ts";
import {
  normalizeMeshKeyIdInput,
  parseMeshEnrollArgs,
  parseMeshGrantArgs,
  parseMeshPeerTier,
  parseMeshRestoreArgs,
  parseMeshRevokeArgs,
} from "./mesh-trust.ts";
import { renderMeshPeers } from "../../lib/ui/terminal/mesh-trust.ts";
import {
  beginMeshEnrollment,
  confirmMeshEnrollment,
  normalizeSasWords,
  readMeshTrustedPeers,
  resolveMeshEnrollPeerUrls,
  restoreMeshTrustedPeer,
  type MeshTrustFetch,
} from "../../lib/core/mesh/trust-service.ts";

/* ── Keys on hold ── */

describe("mesh keys on hold", () => {
  const inUse = {
    keyId: "1".repeat(64), publicKey: "public-1", fingerprint: "osc1:1111-1111", nodeId: "box-node",
    label: "box", tier: "control" as const, grantedVia: "sas" as const, grantedAt: Date.now(),
  };
  const held = {
    ...inUse, keyId: "0".repeat(64), publicKey: "public-0", fingerprint: "osc1:0000-0000",
    hold: { at: Date.now(), inUseKeyId: inUse.keyId, reason: "presented-other-key" as const },
  };

  test("scout mesh peers shows a held key with its state and both commands", () => {
    const text = renderMeshPeers([inUse, held]);
    expect(text).toContain("1 trusted peer, 1 key on hold (labels are unverified)");
    expect(text).toContain("  box — control, on hold");
    expect(text).toContain("the machine presents key 1111111111111111…, which is in use");
    expect(text).toContain("`scout mesh revoke osc1:0000-0000` drops it; `scout mesh restore osc1:0000-0000` puts it back");
  });

  test("the peer listing reads keys on hold, and restore posts the key ID to the local runtime", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
      if (url.endsWith("/v1/trust/peers")) return Response.json({ peers: [inUse], held: [held] });
      return Response.json({ keyId: held.keyId, state: "restored" });
    }) as MeshTrustFetch;

    const listing = await readMeshTrustedPeers("http://127.0.0.1:43110", fetchImpl);
    expect(listing.peers.map((peer) => peer.keyId)).toEqual([inUse.keyId]);
    expect(listing.held.map((peer) => peer.keyId)).toEqual([held.keyId]);

    await restoreMeshTrustedPeer("http://127.0.0.1:43110", held.keyId, fetchImpl);
    expect(calls.at(-1)).toEqual({ url: "http://127.0.0.1:43110/v1/trust/restore", body: JSON.stringify({ keyId: held.keyId }) });
  });

  test("an older runtime without holds lists none", async () => {
    const fetchImpl = (async () => Response.json({ peers: [inUse] })) as unknown as MeshTrustFetch;
    expect((await readMeshTrustedPeers("http://127.0.0.1:43110", fetchImpl)).held).toEqual([]);
  });
});

/* ── Parsing ── */

describe("mesh trust argument parsing", () => {
  test("normalizeMeshKeyIdInput accepts full hex key IDs case-insensitively", () => {
    expect(normalizeMeshKeyIdInput("A".repeat(64))).toBe("a".repeat(64));
    expect(normalizeMeshKeyIdInput(`  ${"0f".repeat(32)}  `)).toBe("0f".repeat(32));
  });

  test("normalizeMeshKeyIdInput rejects fingerprints and short hex", () => {
    expect(() => normalizeMeshKeyIdInput("osc1:aaaa-bbbb")).toThrow(ScoutCliError);
    expect(() => normalizeMeshKeyIdInput("a".repeat(16))).toThrow(ScoutCliError);
    expect(() => normalizeMeshKeyIdInput("")).toThrow(ScoutCliError);
  });

  test("parseMeshPeerTier accepts observe and control only", () => {
    expect(parseMeshPeerTier("observe")).toBe("observe");
    expect(parseMeshPeerTier("Control")).toBe("control");
    expect(() => parseMeshPeerTier("admin")).toThrow(ScoutCliError);
    expect(() => parseMeshPeerTier("")).toThrow(ScoutCliError);
  });

  test("parseMeshGrantArgs supports the flag form", () => {
    expect(parseMeshGrantArgs([
      "--key-id", "a".repeat(64),
      "--tier", "control",
      "--label", "air",
    ])).toEqual({ keyId: "a".repeat(64), tier: "control", label: "air" });
  });

  test("parseMeshGrantArgs supports the proposal's positional form and --flag=value", () => {
    expect(parseMeshGrantArgs(["a".repeat(64), "observe"])).toEqual({
      keyId: "a".repeat(64),
      tier: "observe",
    });
    expect(parseMeshGrantArgs([`--key-id=${"b".repeat(64)}`, "--tier=control"])).toEqual({
      keyId: "b".repeat(64),
      tier: "control",
    });
  });

  test("parseMeshGrantArgs requires key ID and tier", () => {
    expect(() => parseMeshGrantArgs([])).toThrow(ScoutCliError);
    expect(() => parseMeshGrantArgs(["--key-id", "a".repeat(64)])).toThrow(ScoutCliError);
    expect(() => parseMeshGrantArgs(["--tier", "observe"])).toThrow(ScoutCliError);
    expect(() => parseMeshGrantArgs(["a".repeat(64), "bogus"])).toThrow(ScoutCliError);
  });

  test("parseMeshRevokeArgs takes a key ID or a fingerprint", () => {
    expect(parseMeshRevokeArgs(["a".repeat(64)])).toEqual({ keyId: "a".repeat(64) });
    expect(parseMeshRevokeArgs(["osc1:aaaa-bbbb"])).toEqual({ fingerprint: "osc1:aaaa-bbbb" });
    expect(() => parseMeshRevokeArgs([])).toThrow(ScoutCliError);
    expect(() => parseMeshRevokeArgs(["a".repeat(64), "extra"])).toThrow(ScoutCliError);
  });

  test("parseMeshRestoreArgs takes a key ID or a fingerprint", () => {
    expect(parseMeshRestoreArgs(["A".repeat(64)])).toEqual({ keyId: "a".repeat(64) });
    expect(parseMeshRestoreArgs(["osc1:AAAA-BBBB"])).toEqual({ fingerprint: "osc1:aaaa-bbbb" });
    expect(() => parseMeshRestoreArgs([])).toThrow("usage: scout mesh restore <key-id|fingerprint>");
    expect(() => parseMeshRestoreArgs(["--force"])).toThrow("unknown flag for mesh restore: --force");
  });

  test("parseMeshEnrollArgs with no args lists local enrollments", () => {
    expect(parseMeshEnrollArgs([])).toEqual({ kind: "list" });
  });

  test("parseMeshEnrollArgs parses the initiator form", () => {
    expect(parseMeshEnrollArgs(["http://peer.test:43110"])).toEqual({
      kind: "begin",
      peerUrl: "http://peer.test:43110",
      tier: "observe",
      yes: false,
    });
    expect(parseMeshEnrollArgs(["peer.test:43110", "--tier", "control", "--yes"])).toEqual({
      kind: "begin",
      peerUrl: "peer.test:43110",
      tier: "control",
      yes: true,
    });
  });

  test("parseMeshEnrollArgs routes ssh:// targets to SSH bootstrap with control default", () => {
    expect(parseMeshEnrollArgs(["ssh://air"])).toEqual({
      kind: "ssh",
      target: "ssh://air",
      tier: "control",
    });
    expect(parseMeshEnrollArgs(["ssh://art@air:2222", "--tier", "observe"])).toEqual({
      kind: "ssh",
      target: "ssh://art@air:2222",
      tier: "observe",
    });
  });

  test("parseMeshEnrollArgs parses --approve and --confirm-sas", () => {
    expect(parseMeshEnrollArgs(["--approve", "enroll-1", "--tier", "control"])).toEqual({
      kind: "approve",
      enrollmentId: "enroll-1",
      tier: "control",
    });
    expect(parseMeshEnrollArgs(["--confirm-sas", "one two three four five six"])).toEqual({
      kind: "confirm",
      words: "one two three four five six",
    });
  });

  test("confirm-sas preserves yo-yo in space-, dash- and mixed-separated input", () => {
    const words = "crop yo-yo rich manor guru baton";
    for (const input of [words, "crop-yo-yo-rich-manor-guru-baton", "  CROP-YO-YO rich MANOR guru\tbaton "]) {
      expect(normalizeSasWords(input)).toEqual(words.split(" "));
      expect(parseMeshEnrollArgs(["--confirm-sas", input])).toEqual({ kind: "confirm", words });
    }
    expect(normalizeSasWords("yodel-yo-yo-yoga")).toEqual(["yodel", "yo-yo", "yoga"]);
    expect(() => parseMeshEnrollArgs(["--confirm-sas", "crop yo-yo rich manor guru baton acid"])).toThrow(ScoutCliError);
  });

  test("parseMeshEnrollArgs rejects mixed modes and malformed confirmations", () => {
    expect(() => parseMeshEnrollArgs(["peer.test", "--approve", "x"])).toThrow(ScoutCliError);
    expect(() => parseMeshEnrollArgs(["--confirm-sas", "only three words"])).toThrow(ScoutCliError);
    expect(() => parseMeshEnrollArgs(["--bogus"])).toThrow(ScoutCliError);
  });

  test("normalizeSasWords tolerates dashes, extra spacing, and case", () => {
    expect(normalizeSasWords("  One-Two   three FOUR five\tsix ")).toEqual([
      "one", "two", "three", "four", "five", "six",
    ]);
  });
});

/* ── Enrollment state machine over a stubbed wire ── */

function testIdentity(): NodeIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    version: 1,
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    createdAt: Date.now(),
    pqSigning: generateNodePqSigningKeyPair(),
  };
}

function testCard(identity: NodeIdentity, nodeId: string, label: string): SignedNodeCard {
  return buildSignedNodeCard(identity, {
    nodeId,
    label,
    version: "test",
    capabilities: [],
    endpoints: [`http://${nodeId}.test`],
  });
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type StubbedWire = {
  fetchImpl: MeshTrustFetch;
  grantBodies: unknown[];
  responder: TrustEnrollmentService;
  localCard: SignedNodeCard;
  responderCard: SignedNodeCard;
  tamperSas?: (words: string[]) => string[];
};

function stubbedWire(): StubbedWire {
  const localIdentity = testIdentity();
  const responderIdentity = testIdentity();
  const localCard = testCard(localIdentity, "node-local", "local-node");
  const responderCard = testCard(responderIdentity, "node-peer", "peer-node");
  const responder = new TrustEnrollmentService({
    keyId: nodeKeyId(responderIdentity.publicKey),
    publicKey: responderIdentity.publicKey,
    nodeId: "node-peer",
    fingerprint: nodeFingerprint(responderIdentity.publicKey),
  });
  const grantBodies: unknown[] = [];

  const wire: StubbedWire = {
    fetchImpl: (async (url: unknown, init?: { method?: string; body?: string }) => {
      const target = String(url);
      const body = init?.body ? JSON.parse(init.body) : undefined;
      if (target === "https://broker.test/v1/node") {
        return jsonResponse(200, { card: localCard, gateMode: "verify-warn" });
      }
      if (target === "http://peer.test/v1/trust/enroll/begin") {
        const begun = responder.begin({ card: body.card, commitment: body.commitment });
        return jsonResponse(200, { ...begun, card: responderCard });
      }
      if (target === "http://peer.test/v1/trust/enroll/reveal") {
        const revealed = responder.reveal({
          enrollmentId: body.enrollmentId,
          nonce: body.nonce,
        });
        const words = wire.tamperSas ? wire.tamperSas(revealed.sasWords) : revealed.sasWords;
        return jsonResponse(200, { sasWords: words });
      }
      if (target === "https://broker.test/v1/trust/grant") {
        grantBodies.push(body);
        return jsonResponse(200, { peer: { ...body, grantedVia: "sas", grantedAt: 1 } });
      }
      return jsonResponse(404, { error: "not_found", detail: target });
    }) as MeshTrustFetch,
    grantBodies,
    responder,
    localCard,
    responderCard,
  };
  return wire;
}

describe("mesh enrollment handshake", () => {
  test("begin computes the same SAS words as the responder", async () => {
    const wire = stubbedWire();

    const handshake = await beginMeshEnrollment({
      brokerUrl: "https://broker.test",
      peerUrl: "http://peer.test",
      tier: "control",
      fetchImpl: wire.fetchImpl,
    });

    expect(handshake.enrollmentId).toBeTruthy();
    expect(handshake.words).toHaveLength(6);
    expect(handshake.words).toEqual(wire.responder.list()[0]?.sasWords ?? []);
    expect(handshake.tier).toBe("control");
    expect(handshake.remote.keyId).toBe(wire.responderCard.keyId);
    expect(handshake.local.keyId).toBe(wire.localCard.keyId);
  });

  test("confirm grants the responder's verified card material on the local broker", async () => {
    const wire = stubbedWire();
    const handshake = await beginMeshEnrollment({
      brokerUrl: "https://broker.test",
      peerUrl: "http://peer.test",
      tier: "observe",
      fetchImpl: wire.fetchImpl,
    });

    const peer = await confirmMeshEnrollment(
      "https://broker.test",
      handshake,
      handshake.words.join(" "),
      wire.fetchImpl,
    );

    expect(wire.grantBodies).toEqual([{
      keyId: wire.responderCard.keyId,
      publicKey: wire.responderCard.publicKey,
      pqSigningPublicKey: required(wire.responderCard.pqSigning, "wire.responderCard.pqSigning").publicKey,
      fingerprint: wire.responderCard.fingerprint,
      nodeId: "node-peer",
      label: "peer-node",
      tier: "observe",
    }]);
    expect(peer.keyId).toBe(wire.responderCard.keyId);
  });

  test("confirm accepts a hyphenated EFF word without splitting the local SAS", async () => {
    const wire = stubbedWire();
    const handshake = await beginMeshEnrollment({
      brokerUrl: "https://broker.test", peerUrl: "http://peer.test",
      tier: "observe", fetchImpl: wire.fetchImpl,
    });
    handshake.words = ["crop", "yo-yo", "rich", "manor", "guru", "baton"];
    await expect(confirmMeshEnrollment("https://broker.test", handshake,
      "crop yo yo rich manor guru baton", wire.fetchImpl)).rejects.toThrow("do not match");
    expect(wire.grantBodies).toHaveLength(0);
    const parsed = parseMeshEnrollArgs(["--confirm-sas", "CROP-YO-YO-rich-manor-guru-baton"]);
    if (parsed.kind !== "confirm") throw new Error("expected confirmation");
    await confirmMeshEnrollment("https://broker.test", handshake, parsed.words, wire.fetchImpl);
    expect(wire.grantBodies).toHaveLength(1);
  });

  test("confirm refuses words that do not match the local SAS", async () => {
    const wire = stubbedWire();
    const handshake = await beginMeshEnrollment({
      brokerUrl: "https://broker.test",
      peerUrl: "http://peer.test",
      tier: "observe",
      fetchImpl: wire.fetchImpl,
    });

    await expect(
      confirmMeshEnrollment(
        "https://broker.test",
        handshake,
        "wrong words do not match the sas",
        wire.fetchImpl,
      ),
    ).rejects.toThrow("do not match");
    expect(wire.grantBodies).toEqual([]);
  });

  test("begin aborts when the peer reports different SAS words", async () => {
    const wire = stubbedWire();
    wire.tamperSas = (words) => [...words.slice(0, 5), "zzz"];

    await expect(
      beginMeshEnrollment({
        brokerUrl: "https://broker.test",
        peerUrl: "http://peer.test",
        tier: "observe",
        fetchImpl: wire.fetchImpl,
      }),
    ).rejects.toThrow("different SAS words");
  });

  test("begin fails clearly when the local broker has no node card", async () => {
    const wire = stubbedWire();
    const fetchImpl = (async (url: unknown) => jsonResponse(200, { gateMode: "verify-warn" })) as MeshTrustFetch;

    await expect(
      beginMeshEnrollment({
        brokerUrl: "https://broker.test",
        peerUrl: "http://peer.test",
        tier: "observe",
        fetchImpl,
      }),
    ).rejects.toThrow("node card");
    expect(wire.grantBodies).toEqual([]);
  });
});

test('confirmation normalizes canonical hyphenated dictionary words too', async()=>{
  const handshake={words:['yo-yo','alpha','bravo','charlie','delta','echo'],grant:{keyId:'a'.repeat(64)},tier:'observe'};
  const peer={keyId:'a'.repeat(64)};
  const result=await confirmMeshEnrollment('http://127.0.0.1:1',handshake as Parameters<typeof confirmMeshEnrollment>[1],'YO-YO - ALPHA - BRAVO - CHARLIE - DELTA - ECHO',(async()=>Response.json({peer})) as unknown as typeof fetch);
  expect<unknown>(result).toEqual(peer);
});

describe("mesh enrollment over self-signed HTTPS and host resolution", () => {
  const servers = new Set<ReturnType<typeof Bun.serve>>();
  const clients = new Set<ReturnType<typeof createPinnedHttpsClient>>();
  const tempDirs = new Set<string>();

  afterEach(() => {
    for (const server of servers) {
      server.stop(true);
    }
    servers.clear();
    for (const client of clients) {
      client.close();
    }
    clients.clear();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.clear();
  });

  async function startHttpsEnrollmentPeer(options: { advertisedSpki?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "openscout-mesh-enroll-tls-"));
    tempDirs.add(dir);
    const tlsIdentity = await loadOrCreateTlsIdentity(dir, { algorithm: "ec-p256" });
    const responderIdentity = testIdentity();
    const responderCard = buildSignedNodeCard(responderIdentity, {
      nodeId: "peer-box-openscout",
      label: "peer-box",
      version: "test",
      capabilities: [],
      endpoints: ["https://127.0.0.1:0"],
      tls: { spkiFingerprint: options.advertisedSpki ?? tlsIdentity.spkiFingerprint },
    });
    const responder = new TrustEnrollmentService({
      keyId: nodeKeyId(responderIdentity.publicKey),
      publicKey: responderIdentity.publicKey,
      nodeId: "peer-box-openscout",
      fingerprint: nodeFingerprint(responderIdentity.publicKey),
    });
    const seenPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      tls: {
        key: tlsIdentity.keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
        cert: tlsIdentity.certificatePem,
      },
      async fetch(request) {
        const url = new URL(request.url);
        seenPaths.push(url.pathname);
        const body = await request.json() as Record<string, unknown>;
        if (url.pathname === "/v1/trust/enroll/begin") {
          const begun = responder.begin({
            card: body.card as SignedNodeCard,
            commitment: String(body.commitment),
          });
          return jsonResponse(200, { ...begun, card: responderCard });
        }
        if (url.pathname === "/v1/trust/enroll/reveal") {
          const revealed = responder.reveal({
            enrollmentId: String(body.enrollmentId),
            nonce: String(body.nonce),
          });
          return jsonResponse(200, { sasWords: revealed.sasWords });
        }
        return jsonResponse(404, { error: "not_found" });
      },
    });
    servers.add(server);
    return {
      peerUrl: `https://127.0.0.1:${server.port}`,
      tlsIdentity,
      responderCard,
      responder,
      seenPaths,
    };
  }

  test("begin and confirm succeed over self-signed HTTPS and persist tlsSpkiFingerprint", async () => {
    const peer = await startHttpsEnrollmentPeer();
    const localIdentity = testIdentity();
    const localCard = testCard(localIdentity, "local-box-openscout", "local-box");
    const grantBodies: unknown[] = [];

    const localBroker = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/node") {
          return jsonResponse(200, { card: localCard, gateMode: "verify-enforce" });
        }
        if (url.pathname === "/v1/spine/head") {
          return jsonResponse(200, { nodeId: "local-box-openscout", seq: 1, storeEpoch: "s:1" });
        }
        if (url.pathname === "/v1/spine/nodes") {
          return jsonResponse(200, {
            items: [
              { id: "local-box-openscout", name: "local-box", hostName: "local-box.local" },
              {
                id: "peer-box-openscout",
                name: "peer-box",
                hostName: "peer-box.local",
                brokerUrl: peer.peerUrl,
              },
            ],
            hasMore: false,
          });
        }
        if (url.pathname === "/v1/spine/actor" || url.pathname === "/v1/spine/endpoint") {
          return jsonResponse(200, { items: [], hasMore: false });
        }
        if (url.pathname === "/v1/trust/grant") {
          const body = await request.json();
          grantBodies.push(body);
          return jsonResponse(200, { peer: { ...(body as Record<string, unknown>), grantedVia: "sas", grantedAt: 1 } });
        }
        return jsonResponse(404, { error: "not_found" });
      },
    });
    servers.add(localBroker);

    const brokerUrl = `http://127.0.0.1:${localBroker.port}`;
    // Resolve by discovered host name AND use the default lazy pinned HTTPS client.
    const handshake = await beginMeshEnrollment({
      brokerUrl,
      peerUrl: "peer-box",
      tier: "control",
    });

    expect(handshake.peerUrl).toBe(peer.peerUrl);
    expect(handshake.words).toEqual(peer.responder.list()[0]?.sasWords ?? []);
    expect(handshake.grant.tlsSpkiFingerprint).toBe(peer.tlsIdentity.spkiFingerprint);
    expect(peer.seenPaths).toEqual(["/v1/trust/enroll/begin", "/v1/trust/enroll/reveal"]);

    await confirmMeshEnrollment(brokerUrl, handshake, handshake.words.join(" "));
    expect(grantBodies).toEqual([{
      keyId: peer.responderCard.keyId,
      publicKey: peer.responderCard.publicKey,
      pqSigningPublicKey: required(peer.responderCard.pqSigning, "peer.responderCard.pqSigning").publicKey,
      fingerprint: peer.responderCard.fingerprint,
      nodeId: "peer-box-openscout",
      label: "peer-box",
      tlsSpkiFingerprint: peer.tlsIdentity.spkiFingerprint,
      tier: "control",
    }]);
  });

  test("begin refuses /reveal when the served TLS key does not match responderCard.tls.spkiFingerprint", async () => {
    const wrongPin = "f".repeat(64);
    const peer = await startHttpsEnrollmentPeer({ advertisedSpki: wrongPin });
    const localIdentity = testIdentity();
    const localCard = testCard(localIdentity, "local-box-openscout", "local-box");
    const pinnedClient = createPinnedHttpsClient();
    clients.add(pinnedClient);

    const brokerFetch = (async (url: unknown) => {
      if (String(url) === "https://broker.test/v1/node") {
        return jsonResponse(200, { card: localCard, gateMode: "verify-enforce" });
      }
      return jsonResponse(404, { error: "not_found" });
    }) as MeshTrustFetch;

    await expect(
      beginMeshEnrollment({
        brokerUrl: "https://broker.test",
        peerUrl: peer.peerUrl,
        tier: "control",
        fetchImpl: brokerFetch,
        pinnedHttpsClient: pinnedClient,
      }),
    ).rejects.toThrow(PeerTlsPinError);
    // /reveal must never be called when the TLS pin does not match the signed card.
    expect(peer.seenPaths).toEqual(["/v1/trust/enroll/begin"]);
  });

  test("resolveMeshEnrollPeerUrls resolves discovered names, rejects ambiguity, and defaults unknown hosts to https/http :43110", async () => {
    const discoveredNodes = {
      "self-node": { id: "self-node", name: "studio", hostName: "studio.local", brokerUrl: "https://127.0.0.1:43110" },
      "peer-a": {
        id: "peer-a",
        name: "studio-box.local",
        hostName: "studio-box.local",
        brokerUrl: "https://studio-box.tail.ts.net.:43110",
        meshEntrypoints: [{ kind: "http", url: "https://192.168.1.50:43110" }],
      },
      "dup-1": { id: "dup-1", name: "worker.local", hostName: "worker.local", brokerUrl: "https://10.0.0.1:43110" },
      "dup-2": { id: "dup-2", name: "worker.local", hostName: "worker.local", brokerUrl: "https://10.0.0.2:43110" },
    };
    const nodesFetch = (async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/spine/head") {
        return jsonResponse(200, { nodeId: "self-node", seq: 1, storeEpoch: "s:1" });
      }
      if (url.pathname === "/v1/spine/nodes") {
        return jsonResponse(200, { items: Object.values(discoveredNodes), hasMore: false });
      }
      if (url.pathname === "/v1/spine/actor" || url.pathname === "/v1/spine/endpoint") {
        return jsonResponse(200, { items: [], hasMore: false });
      }
      return jsonResponse(404, { error: "not_found" });
    }) as MeshTrustFetch;

    expect(await resolveMeshEnrollPeerUrls("https://broker.test", "studio-box", nodesFetch, "self-node")).toEqual([
      "https://studio-box.tail.ts.net:43110",
      "https://192.168.1.50:43110",
    ]);

    await expect(
      resolveMeshEnrollPeerUrls("https://broker.test", "worker", nodesFetch, "self-node"),
    ).rejects.toThrow("matches multiple mesh nodes");

    expect(await resolveMeshEnrollPeerUrls("https://broker.test", "192.168.1.99:43110", nodesFetch, "self-node")).toEqual([
      "https://192.168.1.99:43110",
      "http://192.168.1.99:43110",
    ]);

    expect(await resolveMeshEnrollPeerUrls("https://broker.test", "other-host", nodesFetch, "self-node")).toEqual([
      "https://other-host:43110",
      "http://other-host:43110",
    ]);
  });
});
