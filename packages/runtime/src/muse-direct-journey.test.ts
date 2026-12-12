/**
 * Priority 2 permanent compatibility gate for the direct Tailscale Muse → MacBook journey.
 *
 * Exercises the real runtime components together:
 *  - real broker-daemon processes (SQLite persistence, restart, expiry, multi-machine isolation)
 *  - real mesh-bind-controller (delayed Tailscale availability, automatic ephemeral guest TLS 1.3
 *    with X25519MLKEM768 + SPKI pin, restart recovery without mesh join, stand-down on revoke)
 *  - real mesh-ingress-gate (enforce mode, hybrid Ed25519 + ML-DSA-65 signatures)
 *  - real handleBrokerGuestRoute (idempotent interrupted-activation retry, scope enforcement, revoke)
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as tlsConnect } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import type { InvocationRequest, MessageRecord } from "@openscout/protocol";

import { handleBrokerGuestRoute, type BrokerGuestHttpDeps } from "./broker-guest-http-routes.js";
import { GuestGrantStore } from "./guest-access.js";
import { createMeshBindController, readPersistedAdvertiseScope } from "./mesh-bind-controller.js";
import { createMeshIngressGate } from "./mesh-ingress-gate.js";
import { PeerNonceCache, signPeerRequestHybrid } from "./mesh-peer-auth.js";
import {
  buildSignedNodeCard,
  loadOrCreateNodeIdentity,
  nodeKeyId,
  verifySignedNodeCard,
  type NodeIdentity,
  type SignedNodeCard,
} from "./node-identity.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";
import { createBrokerDaemonTestHarness, type BrokerHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("no free port"));
        return;
      }
      server.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function stopBrokerKeepState(harness: BrokerHarness): Promise<void> {
  harness.child.kill();
  const exited = await Promise.race([
    harness.child.exited.then(() => true).catch(() => true),
    Bun.sleep(3_000).then(() => false),
  ]);
  if (!exited) {
    harness.child.kill("SIGKILL");
    await harness.child.exited.catch(() => {});
  }
  await Promise.all(harness.outputDrain);
}

function makeHybridGuestClient(baseUrl: string, identity: NodeIdentity, destinationKeyId: string) {
  return async (method: string, path: string, payload?: unknown) => {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...signPeerRequestHybrid(identity, {
          method,
          path,
          body,
          destinationKeyId,
        }),
      },
      ...(method === "GET" ? {} : { body }),
    });
    const text = await response.text();
    let parsed: Record<string, any> = {};
    try {
      parsed = JSON.parse(text) as Record<string, any>;
    } catch {
      parsed = { raw: text };
    }
    return { status: response.status, body: parsed };
  };
}

function pinnedHttpsJson(input: {
  url: string;
  method: string;
  expectedSpkiFingerprint: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: Record<string, any>; peerSpkiFingerprint: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(input.url);
    const socket = tlsConnect({
      host: parsed.hostname,
      port: Number(parsed.port || "443"),
      rejectUnauthorized: false,
    });
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    socket.on("error", fail);
    socket.on("secureConnect", () => {
      try {
        const rawCert = socket.getPeerCertificate(true)?.raw;
        if (!rawCert) {
          fail(new Error("missing_peer_certificate"));
          return;
        }
        const spkiDer = new X509Certificate(rawCert).publicKey.export({ type: "spki", format: "der" });
        const actualPin = createHash("sha256").update(spkiDer).digest("hex");
        if (actualPin !== input.expectedSpkiFingerprint) {
          fail(new Error(`pin_mismatch:${actualPin}`));
          return;
        }
        // Only write HTTP request bytes AFTER the TLS SPKI pin has verified.
        const bodyText = input.body ?? "";
        const headers: Record<string, string> = {
          host: parsed.host,
          connection: "close",
          ...(bodyText ? { "content-length": String(Buffer.byteLength(bodyText)) } : {}),
          ...input.headers,
        };
        const headLines = [
          `${input.method} ${parsed.pathname}${parsed.search} HTTP/1.1`,
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ].join("\r\n");
        const chunks: Buffer[] = [];
        socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        socket.on("end", () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString("utf8");
          const splitAt = raw.indexOf("\r\n\r\n");
          const headerBlock = splitAt >= 0 ? raw.slice(0, splitAt) : raw;
          const statusLine = headerBlock.slice(0, headerBlock.indexOf("\r\n"));
          const status = Number(statusLine.split(" ")[1] ?? "0");
          let rawBody = splitAt >= 0 ? raw.slice(splitAt + 4) : "";
          if (/^transfer-encoding:\s*chunked\b/im.test(headerBlock)) {
            let decoded = "";
            let pos = 0;
            while (pos < rawBody.length) {
              const lineEnd = rawBody.indexOf("\r\n", pos);
              if (lineEnd < 0) break;
              const size = Number.parseInt(rawBody.slice(pos, lineEnd).trim(), 16);
              if (!Number.isFinite(size) || size <= 0) break;
              decoded += rawBody.slice(lineEnd + 2, lineEnd + 2 + size);
              pos = lineEnd + 2 + size + 2;
            }
            rawBody = decoded;
          }
          let body: Record<string, any> = {};
          try {
            body = JSON.parse(rawBody) as Record<string, any>;
          } catch {
            body = { raw: rawBody };
          }
          resolve({ status, body, peerSpkiFingerprint: actualPin });
        });
        socket.write(headLines + bodyText);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

function openGuestGrantStore(dbPath: string): { db: Database; store: GuestGrantStore } {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_grants (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      key_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      pq_public_key TEXT,
      label TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      allowed_targets_json TEXT NOT NULL,
      owner_handle TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER
    );
  `);
  return { db, store: new GuestGrantStore(db as never, () => false) };
}

describe("Muse → MacBook direct Tailscale journey gate", () => {
  test("real broker-daemon journey survives interrupted activation, daemon restart, scope checks, and revocation", async () => {
    const port = await freePort();
    let h = await broker.startBroker({ port });
    await broker.seedBasicConversation(h);
    await broker.seedHangingReceiver(h, "fabric");

    const muse = testNodeIdentity();
    const nodeBefore = await broker.getJson<{ id: string; card: SignedNodeCard }>(h.baseUrl, "/v1/node");
    expect(verifySignedNodeCard(nodeBefore.card)).toBe(true);

    // 1. Owner approves hybrid PQ grant (local-first, zero mesh join).
    const grantPayload = {
      requestId: "muse-journey-01",
      clientPublicKey: muse.publicKey,
      clientPqPublicKey: muse.pqSigning!.publicKey,
      label: "Muse",
      allowedTargets: ["fabric"],
    };
    const installed = await broker.postJson<{
      created: boolean;
      transportReady: boolean;
      grant: { id: string; actorId: string; postQuantum: boolean; status: string };
      bootstrap: { grantId: string; nodeKeyId: string; card: SignedNodeCard };
    }>(h.baseUrl, "/v1/guest-grants", grantPayload);
    expect(installed.created).toBe(true);
    expect(installed.grant.postQuantum).toBe(true);
    expect(installed.grant.status).toBe("active");
    expect(installed.bootstrap.grantId).toBe(installed.grant.id);
    expect(installed.bootstrap.nodeKeyId).toBe(nodeBefore.card.keyId);
    expect(verifySignedNodeCard(installed.bootstrap.card)).toBe(true);

    // 2. Interrupted activation retry is idempotent and returns the same grant id.
    const retried = await broker.postJson<{
      created: boolean;
      grant: { id: string; actorId: string };
    }>(h.baseUrl, "/v1/guest-grants", grantPayload);
    expect(retried.created).toBe(false);
    expect(retried.grant.id).toBe(installed.grant.id);
    expect(retried.grant.actorId).toBe(installed.grant.actorId);

    // 3. Authenticated whoami + agents, scoped ask + receipt, and out-of-scope refusals.
    let guest = makeHybridGuestClient(h.baseUrl, muse, nodeBefore.card.keyId);
    const who = await guest("GET", "/v1/guest/whoami");
    expect(who.status).toBe(200);
    expect(who.body.node.id).toBe(h.nodeId);
    expect(who.body.grant.id).toBe(installed.grant.id);
    expect(who.body.grant.allowedTargets).toEqual(["fabric"]);
    const agentsBefore = await guest("GET", "/v1/guest/agents");
    expect(agentsBefore.status).toBe(200);
    expect(agentsBefore.body.agents.map((a: { id: string }) => a.id)).toEqual(["fabric"]);

    const deniedTarget = await guest("POST", "/v1/guest/asks", {
      requestId: "muse-denied-target",
      target: "unpermitted.agent",
      task: "Should fail closed",
    });
    expect(deniedTarget.status).toBe(403);
    expect(deniedTarget.body.error).toBe("target_not_allowed");
    expect((await guest("GET", "/v1/messages")).status).toBe(403);

    const askOne = await guest("POST", "/v1/guest/asks", {
      requestId: "muse-ask-before-restart",
      target: "fabric",
      task: "Confirm direct journey before restart.",
    });
    expect(askOne.status).toBe(202);
    const snapOne = await broker.getJson<{ invocations: Record<string, InvocationRequest> }>(h.baseUrl, "/v1/snapshot");
    const invOne = snapOne.invocations[askOne.body.invocationId]!;
    await broker.postJson(h.baseUrl, "/v1/messages", {
      id: "reply-before-restart",
      conversationId: invOne.conversationId,
      actorId: "fabric",
      originNodeId: h.nodeId,
      class: "agent",
      body: "Direct journey acknowledged before restart.",
      replyToMessageId: invOne.messageId,
      audience: { notify: [installed.grant.actorId], reason: "thread_reply" },
      visibility: "private",
      policy: "durable",
      createdAt: Date.now(),
      metadata: { source: "test" },
    });
    const receiptOne = await guest("GET", "/v1/guest/asks/muse-ask-before-restart?wait=1");
    expect(receiptOne.status).toBe(200);
    expect(receiptOne.body.state).toBe("completed");
    expect(receiptOne.body.output).toBe("Direct journey acknowledged before restart.");

    // 4. Real broker daemon restart on the same controlHome (local scope, no mesh join).
    const savedControlHome = h.controlHome;
    await stopBrokerKeepState(h);
    h = await broker.startBroker({ controlHome: savedControlHome, port });
    await broker.seedHangingReceiver(h, "fabric");

    const nodeAfter = await broker.getJson<{ id: string; card: SignedNodeCard }>(h.baseUrl, "/v1/node");
    expect(nodeAfter.card.keyId).toBe(nodeBefore.card.keyId);

    guest = makeHybridGuestClient(h.baseUrl, muse, nodeAfter.card.keyId);
    const whoAfter = await guest("GET", "/v1/guest/whoami");
    expect(whoAfter.status).toBe(200);
    expect(whoAfter.body.grant.id).toBe(installed.grant.id);
    expect(whoAfter.body.grant.allowedTargets).toEqual(["fabric"]);
    const agentsAfter = await guest("GET", "/v1/guest/agents");
    expect(agentsAfter.status).toBe(200);
    expect(agentsAfter.body.agents.map((a: { id: string }) => a.id)).toEqual(["fabric"]);

    const askTwo = await guest("POST", "/v1/guest/asks", {
      requestId: "muse-ask-after-restart",
      target: "fabric",
      task: "Confirm direct journey survives daemon restart.",
    });
    expect(askTwo.status).toBe(202);
    const snapTwo = await broker.getJson<{
      invocations: Record<string, InvocationRequest>;
      messages: Record<string, MessageRecord>;
    }>(h.baseUrl, "/v1/snapshot");
    const invTwo = snapTwo.invocations[askTwo.body.invocationId]!;
    await broker.postJson(h.baseUrl, "/v1/messages", {
      id: "reply-after-restart",
      conversationId: invTwo.conversationId,
      actorId: "fabric",
      originNodeId: h.nodeId,
      class: "agent",
      body: "Direct journey survived daemon restart.",
      replyToMessageId: invTwo.messageId,
      audience: { notify: [installed.grant.actorId], reason: "thread_reply" },
      visibility: "private",
      policy: "durable",
      createdAt: Date.now(),
      metadata: { source: "test" },
    });
    const receiptTwo = await guest("GET", "/v1/guest/asks/muse-ask-after-restart?wait=1");
    expect(receiptTwo.status).toBe(200);
    expect(receiptTwo.body.state).toBe("completed");
    expect(receiptTwo.body.output).toBe("Direct journey survived daemon restart.");

    // 5. Revoke immediately locks out subsequent requests and blocks re-install of the revoked requestId.
    const revoked = await broker.postJson<{ ok: boolean }>(h.baseUrl, "/v1/guest-grants/revoke", {
      grantId: installed.grant.id,
    });
    expect(revoked.ok).toBe(true);
    expect((await guest("GET", "/v1/guest/whoami")).status).toBe(401);
    expect((await guest("GET", "/v1/guest/asks/muse-ask-after-restart")).status).toBe(401);
    expect((await guest("POST", "/v1/guest/asks", {
      requestId: "muse-after-revoke",
      target: "fabric",
      task: "Must be refused",
    })).status).toBe(401);

    const reinstallRevoked = await broker.postJsonStatus(h.baseUrl, "/v1/guest-grants", grantPayload);
    expect(reinstallRevoked.status).toBe(409);
  }, 30_000);

  test("real broker-daemon rejects expired guest grants and keeps expired state immutable on retry", async () => {
    const h = await broker.startBroker();
    await broker.seedBasicConversation(h);
    const muse = testNodeIdentity();
    const node = await broker.getJson<{ card: SignedNodeCard }>(h.baseUrl, "/v1/node");

    const grantPayload = {
      requestId: "muse-expiring-grant",
      clientPublicKey: muse.publicKey,
      clientPqPublicKey: muse.pqSigning!.publicKey,
      label: "Muse short-lived",
      allowedTargets: ["fabric"],
      expiresAt: Date.now() + 1_200,
    };
    const installed = await broker.postJson<{ grant: { id: string; status: string } }>(
      h.baseUrl,
      "/v1/guest-grants",
      grantPayload,
    );
    expect(installed.grant.status).toBe("active");

    const guest = makeHybridGuestClient(h.baseUrl, muse, node.card.keyId);
    expect((await guest("GET", "/v1/guest/whoami")).status).toBe(200);

    // Poll up to a bounded deadline until natural expiry takes effect.
    const deadline = Date.now() + 5_000;
    let expiredStatus = 200;
    while (Date.now() < deadline) {
      expiredStatus = (await guest("GET", "/v1/guest/whoami")).status;
      if (expiredStatus === 401) break;
      await Bun.sleep(100);
    }
    expect(expiredStatus).toBe(401);
    expect((await guest("POST", "/v1/guest/asks", {
      requestId: "muse-after-expiry",
      target: "fabric",
      task: "Must fail after expiry",
    })).status).toBe(401);

    // Idempotent retry reports the existing grant as expired without minting a replacement.
    // Note: `transportReady` reflects the node's current listener card (reconciled on its
    // 10s poll cycle), so listener stand-down on expiry is verified deterministically via
    // controller.refreshAddresses() in the delayed-TLS test below.
    const retryExpired = await broker.postJson<{
      created: boolean;
      grant: { id: string; status: string };
    }>(h.baseUrl, "/v1/guest-grants", {
      ...grantPayload,
      expiresAt: Date.now() + 3_600_000,
    });
    expect(retryExpired.created).toBe(false);
    expect(retryExpired.grant.id).toBe(installed.grant.id);
    expect(retryExpired.grant.status).toBe("expired");
  }, 20_000);

  test("multi-machine isolation: two real broker daemons enforce distinct destinationKeyIds and independent revokes", async () => {
    const [macbook, studio] = await Promise.all([broker.startBroker(), broker.startBroker()]);
    await Promise.all([broker.seedBasicConversation(macbook), broker.seedBasicConversation(studio)]);

    const [macNode, studioNode] = await Promise.all([
      broker.getJson<{ card: SignedNodeCard }>(macbook.baseUrl, "/v1/node"),
      broker.getJson<{ card: SignedNodeCard }>(studio.baseUrl, "/v1/node"),
    ]);
    expect(macNode.card.keyId).not.toBe(studioNode.card.keyId);

    const muse = testNodeIdentity();
    const [macGrant, studioGrant] = await Promise.all([
      broker.postJson<{ grant: { id: string } }>(macbook.baseUrl, "/v1/guest-grants", {
        requestId: "req-macbook",
        clientPublicKey: muse.publicKey,
        clientPqPublicKey: muse.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["fabric"],
      }),
      broker.postJson<{ grant: { id: string } }>(studio.baseUrl, "/v1/guest-grants", {
        requestId: "req-studio",
        clientPublicKey: muse.publicKey,
        clientPqPublicKey: muse.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["fabric"],
      }),
    ]);

    const askMacbook = makeHybridGuestClient(macbook.baseUrl, muse, macNode.card.keyId);
    const askStudio = makeHybridGuestClient(studio.baseUrl, muse, studioNode.card.keyId);
    const crossSignedToStudio = makeHybridGuestClient(studio.baseUrl, muse, macNode.card.keyId);

    expect((await askMacbook("GET", "/v1/guest/whoami")).status).toBe(200);
    expect((await askStudio("GET", "/v1/guest/whoami")).status).toBe(200);
    // Signature bound to macbook's keyId must never verify against studio.
    expect((await crossSignedToStudio("GET", "/v1/guest/whoami")).status).toBe(401);

    // Revoking on studio leaves macbook unaffected.
    await broker.postJson(studio.baseUrl, "/v1/guest-grants/revoke", { grantId: studioGrant.grant.id });
    expect((await askStudio("GET", "/v1/guest/whoami")).status).toBe(401);
    expect((await askMacbook("GET", "/v1/guest/whoami")).status).toBe(200);
    expect(macGrant.grant.id).toBeTruthy();
  }, 25_000);

  test("delayed Tailscale availability binds guest-only TLS 1.3 with SPKI pin, survives restart without mesh join, and stands down on revoke", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-muse-delayed-tls-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "guest-grants.sqlite");
    const tlsPort = await freePort();
    const adminPort = await freePort();

    const nodeIdentity = loadOrCreateNodeIdentity(dir);
    const nodeKey = nodeKeyId(nodeIdentity.publicKey);
    const muse = testNodeIdentity();

    let tailscaleUp = false;
    let tlsHandlerHits = 0;
    let { db, store: grants } = openGuestGrantStore(dbPath);
    const flights = new Map<string, { id: string; invocationId: string; state: string; output?: string }>();
    const invocations = new Map<string, any>();

    const startNodeStack = async () => {
      let controller!: ReturnType<typeof createMeshBindController>;
      const card = (): SignedNodeCard => {
        const state = controller.getState();
        return buildSignedNodeCard(nodeIdentity, {
          nodeId: "node-macbook",
          label: "MacBook",
          version: "0.8.5",
          capabilities: ["broker"],
          endpoints: state.endpoints,
          ...(state.tlsSpkiFingerprint && state.tlsAddresses.length > 0
            ? { tls: { spkiFingerprint: state.tlsSpkiFingerprint } }
            : {}),
        });
      };

      const deps: BrokerGuestHttpDeps = {
        grants,
        nodeId: "node-macbook",
        nodeKeyId: nodeKey,
        nodeCard: card,
        ensureGuestTransport: async () => {
          await controller.setGuestTransportActive(true);
        },
        onGuestGrantRevoked: async () => {
          if (!grants.hasActiveGrant(Date.now())) {
            await controller.setGuestTransportActive(false);
          }
        },
        listAgents: () => [{ id: "scoutbot", displayName: "Scoutbot" }] as never,
        ensureGuestActor: async () => {},
        openThread: async ({ requesterId, targetAgentId }) => ({
          id: `dm.${requesterId}.${targetAgentId}`,
          kind: "direct",
          title: targetAgentId,
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node-macbook",
          participantIds: [requesterId, targetAgentId].sort(),
        }),
        postMessage: async () => {},
        invoke: async (invocation) => {
          invocations.set(invocation.id, invocation);
          const flight = {
            id: `flt-${invocation.id}`,
            invocationId: invocation.id,
            state: "completed",
            output: `MacBook scoutbot answered: ${invocation.task}`,
          };
          flights.set(invocation.id, flight);
          return { flight };
        },
        existingInvocation: (id) => invocations.get(id),
        flightForInvocation: (id) => flights.get(id) as never,
      };

      const gate = createMeshIngressGate({
        mode: "enforce",
        destinationKeyId: nodeKey,
        bootedAt: Date.now(),
        lookupPeer: () => undefined,
        lookupGuest: (guestKeyId) => {
          const active = grants.activeByKeyId(guestKeyId, Date.now());
          return active
            ? { publicKey: active.publicKey, grantId: active.id, ...(active.pqPublicKey ? { pqPublicKey: active.pqPublicKey } : {}) }
            : undefined;
        },
        nonceClaim: new PeerNonceCache(),
        forceRemoteEnforce: () => true,
      });

      const handleHttp = (req: any, res: any) => {
        if (req.socket?.encrypted) tlsHandlerHits += 1;
        void gate.gateHttpRequest(req, res, async (gated) => {
          const url = new URL(gated.url ?? "/", `http://127.0.0.1:${adminPort}`);
          const method = (gated.method ?? "GET").toUpperCase();
          if (!await handleBrokerGuestRoute(gated as never, res, url, method, deps)) {
            res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}');
          }
        });
      };

      controller = createMeshBindController({
        port: tlsPort,
        keyId: nodeKey,
        handleHttp,
        loopbackBrokerUrl: `http://127.0.0.1:${adminPort}`,
        supportDirectory: dir,
        addressPollMs: 0,
        env: { OPENSCOUT_MDNS_ENABLED: "1" },
        hasActiveGuestGrant: () => grants.hasActiveGrant(Date.now()),
        resolveGuestTlsAddresses: () => (tailscaleUp ? ["127.0.0.1"] : []),
      });
      await controller.start("local");
      // Exact broker-daemon.ts boot sequence: re-arm guest-only TLS if SQLite holds an active grant.
      if (grants.hasActiveGrant(Date.now())) {
        await controller.setGuestTransportActive(true);
      }

      const admin = createHttpServer(handleHttp);
      await new Promise<void>((resolve) => admin.listen(adminPort, "127.0.0.1", resolve));
      return {
        controller,
        admin,
        stop: async () => {
          await controller.stop();
          await new Promise<void>((resolve) => admin.close(() => resolve()));
        },
      };
    };

    let stack = await startNodeStack();
    try {
      // Phase 1: Owner approves while Tailscale is offline -> grant saved, transportReady=false, zero mesh join.
      const installBody = {
        requestId: "req-delayed-tailscale",
        clientPublicKey: muse.publicKey,
        clientPqPublicKey: muse.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["scoutbot"],
      };
      const firstInstall = await fetch(`http://127.0.0.1:${adminPort}/v1/guest-grants`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(installBody),
      });
      expect(firstInstall.status).toBe(200);
      const firstJson = await firstInstall.json() as Record<string, any>;
      expect(firstJson.created).toBe(true);
      expect(firstJson.transportReady).toBe(false);
      expect(stack.controller.getState().scope).toBe("local");
      expect(stack.controller.getState().transportMode).toBe("local");
      expect(stack.controller.getState().guestTransportActive).toBe(true);
      expect(stack.controller.getState().mdnsAdvertising).toBe(false);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Phase 2: Tailscale comes online -> controller binds guest-only TLS 1.3 (X25519MLKEM768), still no mesh join/mDNS.
      tailscaleUp = true;
      const boundState = await stack.controller.refreshAddresses();
      expect(boundState.scope).toBe("local");
      expect(boundState.transportMode).toBe("guest");
      expect(boundState.mdnsAdvertising).toBe(false);
      expect(boundState.tlsAddresses).toEqual(["127.0.0.1"]);
      expect(boundState.tlsSpkiFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Phase 3: Reconciler retries POST /v1/guest-grants -> same grantId, transportReady=true, signed card with HTTPS + SPKI pin.
      const retryInstall = await fetch(`http://127.0.0.1:${adminPort}/v1/guest-grants`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(installBody),
      });
      expect(retryInstall.status).toBe(200);
      const retryJson = await retryInstall.json() as Record<string, any>;
      expect(retryJson.created).toBe(false);
      expect(retryJson.grant.id).toBe(firstJson.grant.id);
      expect(retryJson.transportReady).toBe(true);
      expect(verifySignedNodeCard(retryJson.bootstrap.card)).toBe(true);
      const httpsEndpoint: string = retryJson.bootstrap.card.endpoints[0];
      const spkiPin: string = retryJson.bootstrap.card.tls.spkiFingerprint;
      expect(httpsEndpoint).toBe(`https://127.0.0.1:${tlsPort}`);
      expect(spkiPin).toBe(boundState.tlsSpkiFingerprint!);

      // Phase 4: Guest connects over pinned TLS 1.3 + hybrid PQ signatures for whoami and scoped ask.
      const whoHeaders = signPeerRequestHybrid(muse, {
        method: "GET",
        path: "/v1/guest/whoami",
        body: "",
        destinationKeyId: nodeKey,
      });
      const who = await pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/whoami`,
        method: "GET",
        expectedSpkiFingerprint: spkiPin,
        headers: whoHeaders,
      });
      expect(who.status).toBe(200);
      expect(who.body.grant.id).toBe(firstJson.grant.id);
      expect(who.body.grant.allowedTargets).toEqual(["scoutbot"]);
      const agentsTls = await pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/agents`,
        method: "GET",
        expectedSpkiFingerprint: spkiPin,
        headers: signPeerRequestHybrid(muse, {
          method: "GET",
          path: "/v1/guest/agents",
          body: "",
          destinationKeyId: nodeKey,
        }),
      });
      expect(agentsTls.status).toBe(200);
      expect(agentsTls.body.agents.map((a: { id: string }) => a.id)).toEqual(["scoutbot"]);

      // Wrong TLS pin fails closed BEFORE any HTTP request reaches the handler.
      const hitsBeforeMismatch = tlsHandlerHits;
      await expect(pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/whoami`,
        method: "GET",
        expectedSpkiFingerprint: "0".repeat(64),
        headers: signPeerRequestHybrid(muse, {
          method: "GET",
          path: "/v1/guest/whoami",
          body: "",
          destinationKeyId: nodeKey,
        }),
      })).rejects.toThrow("pin_mismatch");
      expect(tlsHandlerHits).toBe(hitsBeforeMismatch);

      const askPayload = JSON.stringify({
        requestId: "tls-ask-1",
        target: "scoutbot",
        task: "Verify pinned TLS ask.",
      });
      const askRes = await pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/asks`,
        method: "POST",
        expectedSpkiFingerprint: spkiPin,
        headers: {
          "content-type": "application/json",
          ...signPeerRequestHybrid(muse, {
            method: "POST",
            path: "/v1/guest/asks",
            body: askPayload,
            destinationKeyId: nodeKey,
          }),
        },
        body: askPayload,
      });
      expect(askRes.status).toBe(202);
      const receiptRes = await pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/asks/tls-ask-1?wait=1`,
        method: "GET",
        expectedSpkiFingerprint: spkiPin,
        headers: signPeerRequestHybrid(muse, {
          method: "GET",
          path: "/v1/guest/asks/tls-ask-1?wait=1",
          body: "",
          destinationKeyId: nodeKey,
        }),
      });
      expect(receiptRes.status).toBe(200);
      expect(receiptRes.body.output).toBe("MacBook scoutbot answered: Verify pinned TLS ask.");

      // Phase 5: Restart node stack in local scope -> guest-only TLS automatically rebinds with same SPKI pin.
      await stack.stop();
      db.close();
      ({ db, store: grants } = openGuestGrantStore(dbPath));
      stack = await startNodeStack();
      expect(stack.controller.getState().scope).toBe("local");
      expect(stack.controller.getState().transportMode).toBe("guest");
      expect(stack.controller.getState().tlsSpkiFingerprint).toBe(spkiPin);
      expect(stack.controller.getState().mdnsAdvertising).toBe(false);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      const whoAfterRestart = await pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/whoami`,
        method: "GET",
        expectedSpkiFingerprint: spkiPin,
        headers: signPeerRequestHybrid(muse, {
          method: "GET",
          path: "/v1/guest/whoami",
          body: "",
          destinationKeyId: nodeKey,
        }),
      });
      expect(whoAfterRestart.status).toBe(200);

      // Phase 6: Revoke stands down guest-only TLS completely and refuses further HTTPS connections.
      const revokeRes = await fetch(`http://127.0.0.1:${adminPort}/v1/guest-grants/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req-delayed-tailscale" }),
      });
      expect(revokeRes.status).toBe(200);
      expect(stack.controller.getState().transportMode).toBe("local");
      expect(stack.controller.getState().tlsAddresses).toEqual([]);
      await expect(pinnedHttpsJson({
        url: `${httpsEndpoint}/v1/guest/whoami`,
        method: "GET",
        expectedSpkiFingerprint: spkiPin,
        headers: signPeerRequestHybrid(muse, {
          method: "GET",
          path: "/v1/guest/whoami",
          body: "",
          destinationKeyId: nodeKey,
        }),
      })).rejects.toThrow();
    } finally {
      await stack.stop();
      db.close();
    }
  }, 20_000);
});
