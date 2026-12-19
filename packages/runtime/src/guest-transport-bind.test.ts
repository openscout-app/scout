import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Database } from "bun:sqlite";

import { handleBrokerGuestRoute } from "./broker-guest-http-routes.ts";
import { GuestGrantStore } from "./guest-access.ts";
import { createMeshBindController, meshBindConfigPath, readPersistedAdvertiseScope } from "./mesh-bind-controller.ts";
import { buildSignedNodeCard, nodeKeyId } from "./node-identity.ts";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.ts";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createGrantStore(): GuestGrantStore {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE guest_grants (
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
  return new GuestGrantStore(db as never);
}

class FakeResponse extends EventEmitter implements RuntimeHttpResponseLike {
  status = 0;
  body = "";
  writableEnded = false;
  destroyed = false;
  writeHead(statusCode: number) { this.status = statusCode; return this; }
  write(chunk: unknown) { this.body += String(chunk); return true; }
  end(chunk?: unknown) { if (chunk !== undefined) this.body += String(chunk); this.writableEnded = true; return this; }
  get json(): Record<string, any> { return JSON.parse(this.body) as Record<string, any>; }
}

function makeLoopbackPostRequest(path: string, body: unknown): RuntimeHttpRequestLike {
  const text = JSON.stringify(body);
  return Object.assign(Readable.from([Buffer.from(text)]), {
    method: "POST",
    url: path,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) },
    socket: { remoteAddress: "127.0.0.1" },
    transportContext: { transport: "loopback" as const },
  }) as unknown as RuntimeHttpRequestLike;
}

/**
 * A port that is free on `host`. Pass the address the listener will use: a port
 * another process holds on every interface still reads as free on loopback.
 */
function freePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer();
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("no port"));
        return;
      }
      server.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

describe("automatic guard-protected guest TLS binding", () => {
  test("POST /v1/guest-grants binds TLS before signing hybrid bootstrap.card, reports transportReady, and reconciles on revoke/expiry", async () => {
    const grants = createGrantStore();
    const identity = testNodeIdentity();
    const keyId = nodeKeyId(identity.publicKey);
    const guestIdentity = testNodeIdentity();
    let now = 1_700_000_000_000;

    let bound = false;
    let ensureCalls = 0;
    let revokeCalls = 0;

    const deps = {
      grants,
      nodeId: "node-macbook",
      nodeKeyId: keyId,
      now: () => now,
      ensureGuestTransport: async () => {
        ensureCalls += 1;
        bound = true;
      },
      onGuestGrantRevoked: async () => {
        revokeCalls += 1;
        if (!grants.hasActiveGrant(now)) bound = false;
      },
      nodeCard: () =>
        buildSignedNodeCard(identity, {
          nodeId: "node-macbook",
          label: "MacBook",
          version: "0.8.4",
          capabilities: ["broker"],
          endpoints: bound ? ["https://100.64.0.20:43110"] : ["http://127.0.0.1:43110"],
          ...(bound ? { tls: { spkiFingerprint: "a".repeat(64) } } : {}),
        }),
      listAgents: () => [{ id: "scoutbot", displayName: "Scoutbot" }],
      ensureGuestActor: async () => {},
      openThread: async () => ({} as any),
      postMessage: async () => {},
      invoke: async () => {},
      existingInvocation: () => undefined,
      flightForInvocation: () => undefined,
    };

    const installRes = new FakeResponse();
    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-1",
        clientPublicKey: guestIdentity.publicKey,
        clientPqPublicKey: guestIdentity.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["scoutbot"],
        expiresAt: now + 3_600_000,
      }),
      installRes,
      new URL("http://127.0.0.1:43110/v1/guest-grants"),
      "POST",
      deps,
    );

    expect(installRes.status).toBe(200);
    expect(ensureCalls).toBe(1);
    expect(installRes.json.transportReady).toBe(true);
    expect(installRes.json.grant.postQuantum).toBe(true);
    expect(installRes.json.bootstrap.card.endpoints).toEqual(["https://100.64.0.20:43110"]);
    expect(installRes.json.bootstrap.card.tls.spkiFingerprint).toBe("a".repeat(64));
    expect(grants.hasActiveGrant(now)).toBe(true);

    // Natural expiry: idempotent retry returns 200 (expired) without reopening guest TLS.
    bound = false;
    now += 4_000_000;
    const expiredRetryRes = new FakeResponse();
    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-1",
        clientPublicKey: guestIdentity.publicKey,
        clientPqPublicKey: guestIdentity.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["scoutbot"],
        expiresAt: now + 3_600_000,
      }),
      expiredRetryRes,
      new URL("http://127.0.0.1:43110/v1/guest-grants"),
      "POST",
      deps,
    );
    expect(expiredRetryRes.status).toBe(200);
    expect(expiredRetryRes.json.created).toBe(false);
    expect(expiredRetryRes.json.grant.status).toBe("expired");
    expect(ensureCalls).toBe(1);
    expect(expiredRetryRes.json.transportReady).toBe(false);

    // Install a fresh grant, then revoke it and verify reconciliation stands down guest-only TLS.
    const secondGuest = testNodeIdentity();
    const secondRes = new FakeResponse();
    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-2",
        clientPublicKey: secondGuest.publicKey,
        clientPqPublicKey: secondGuest.pqSigning!.publicKey,
        label: "Muse 2",
        allowedTargets: ["scoutbot"],
        expiresAt: now + 3_600_000,
      }),
      secondRes,
      new URL("http://127.0.0.1:43110/v1/guest-grants"),
      "POST",
      deps,
    );
    expect(secondRes.status).toBe(200);
    expect(ensureCalls).toBe(2);
    expect(bound).toBe(true);

    const revokeRes = new FakeResponse();
    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants/revoke", { requestId: "req-muse-2" }),
      revokeRes,
      new URL("http://127.0.0.1:43110/v1/guest-grants/revoke"),
      "POST",
      deps,
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeCalls).toBe(1);
    expect(bound).toBe(false);
    expect(grants.hasActiveGrant(now)).toBe(false);

    // Re-installing a revoked request fails with 409 and does not reopen guest TLS.
    const revokedRetryRes = new FakeResponse();
    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-2",
        clientPublicKey: secondGuest.publicKey,
        clientPqPublicKey: secondGuest.pqSigning!.publicKey,
        label: "Muse 2",
        allowedTargets: ["scoutbot"],
        expiresAt: now + 3_600_000,
      }),
      revokedRetryRes,
      new URL("http://127.0.0.1:43110/v1/guest-grants"),
      "POST",
      deps,
    );
    expect(revokedRetryRes.status).toBe(409);
    expect(ensureCalls).toBe(2);
  });

  test("POST /v1/guest-grants reports transportReady=false when transport bind is deferred", async () => {
    const grants = createGrantStore();
    const identity = testNodeIdentity();
    const keyId = nodeKeyId(identity.publicKey);
    const guestIdentity = testNodeIdentity();
    const res = new FakeResponse();

    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-deferred",
        clientPublicKey: guestIdentity.publicKey,
        clientPqPublicKey: guestIdentity.pqSigning!.publicKey,
        label: "Muse",
        allowedTargets: ["scoutbot"],
        expiresAt: Date.now() + 3_600_000,
      }),
      res,
      new URL("http://127.0.0.1:43110/v1/guest-grants"),
      "POST",
      {
        grants,
        nodeId: "node-macbook",
        nodeKeyId: keyId,
        ensureGuestTransport: async () => {
          throw new Error("non-prod instance mesh fence");
        },
        nodeCard: () =>
          buildSignedNodeCard(identity, {
            nodeId: "node-macbook",
            label: "MacBook",
            version: "0.8.4",
            capabilities: ["broker"],
            endpoints: ["http://127.0.0.1:43110"],
          }),
        listAgents: () => [{ id: "scoutbot", displayName: "Scoutbot" }],
        ensureGuestActor: async () => {},
        openThread: async () => ({} as any),
        postMessage: async () => {},
        invoke: async () => {},
        existingInvocation: () => undefined,
        flightForInvocation: () => undefined,
      },
    );

    expect(res.status).toBe(200);
    expect(res.json.created).toBe(true);
    expect(res.json.transportReady).toBe(false);
    expect(grants.list()).toHaveLength(1);
  });

  test("guest transport does not persist mesh-bind.json, suppresses mDNS on non-loopback binds, stands down on expiry/revoke, and preserves explicit operator mesh scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-guest-tls-lifecycle-"));
    tempDirs.push(dir);
    const port = await freePort("0.0.0.0");
    let activeGuest = true;
    let allowMdns = false;
    let mdnsCreated = 0;

    const controller = createMeshBindController({
      port,
      keyId: "b".repeat(64),
      handleHttp: (_req, res) => { res.end("ok"); },
      loopbackBrokerUrl: `http://127.0.0.1:${port}`,
      supportDirectory: dir,
      addressPollMs: 0,
      env: { OPENSCOUT_MDNS_ENABLED: "1" },
      // Bind 0.0.0.0 (non-loopback) so the mDNS path is exercised end-to-end.
      resolveTlsAddresses: () => ["0.0.0.0"],
      resolveGuestTlsAddresses: () => ["0.0.0.0"],
      hasActiveGuestGrant: () => activeGuest,
      mdnsAllowed: () => allowMdns,
      mdnsResponderFactory: () => {
        mdnsCreated += 1;
        return {
          publish() {
            return { stop() {} };
          },
          unpublishAll() {},
          find() {
            return { on() {}, stop() {} };
          },
          destroy() {},
        };
      },
    });

    try {
      // Starting in local operator scope leaves no listener and persists "local".
      await controller.start("local");
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Activating ephemeral guest transport opens non-loopback TLS WITHOUT mDNS
      // (even if mdnsAllowed were true) and keeps operator scope at "local".
      allowMdns = true;
      const guestState = await controller.setGuestTransportActive(true);
      expect(guestState.scope).toBe("local");
      expect(guestState.transportMode).toBe("guest");
      expect(guestState.guestTransportActive).toBe(true);
      expect(guestState.tlsAddresses).toEqual(["0.0.0.0"]);
      expect(guestState.hasNonLoopbackListener).toBe(true);
      expect(guestState.tlsSpkiFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(guestState.mdnsAdvertising).toBe(false);
      expect(mdnsCreated).toBe(0);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Natural expiry stands down guest-only TLS on refreshAddresses().
      activeGuest = false;
      const afterExpiry = await controller.refreshAddresses();
      expect(afterExpiry.scope).toBe("local");
      expect(afterExpiry.transportMode).toBe("local");
      expect(afterExpiry.guestTransportActive).toBe(false);
      expect(afterExpiry.tlsAddresses).toEqual([]);
      expect(existsSync(meshBindConfigPath(dir))).toBe(true);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Explicit operator mesh join still persists "mesh", honors mdnsAllowed=false,
      // and starts mDNS once mdnsAllowed flips true and refreshAddresses() runs.
      allowMdns = false;
      const meshState = await controller.applyScope("mesh");
      expect(meshState.scope).toBe("mesh");
      expect(meshState.transportMode).toBe("mesh");
      expect(readPersistedAdvertiseScope(dir)).toBe("mesh");
      expect(meshState.mdnsAdvertising).toBe(false);
      expect(mdnsCreated).toBe(0);

      allowMdns = true;
      const afterMdnsEnabled = await controller.refreshAddresses();
      expect(afterMdnsEnabled.mdnsAdvertising).toBe(true);
      expect(mdnsCreated).toBe(1);

      // Operator leaving mesh while a guest grant is active reports scope="local",
      // stops mDNS, and keeps guest-only TLS alive.
      activeGuest = true;
      await controller.setGuestTransportActive(true);
      const afterLeaveWithGuest = await controller.applyScope("local");
      expect(afterLeaveWithGuest.scope).toBe("local");
      expect(afterLeaveWithGuest.transportMode).toBe("guest");
      expect(afterLeaveWithGuest.mdnsAdvertising).toBe(false);
      expect(afterLeaveWithGuest.tlsAddresses).toEqual(["0.0.0.0"]);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Re-joining mesh and turning guest transport off preserves operator mesh.
      await controller.applyScope("mesh");
      const afterGuestOff = await controller.setGuestTransportActive(false);
      expect(afterGuestOff.scope).toBe("mesh");
      expect(afterGuestOff.transportMode).toBe("mesh");
      expect(afterGuestOff.tlsAddresses).toEqual(["0.0.0.0"]);
    } finally {
      await controller.stop();
    }
  });

  test("transient guest TLS initialization failure preserves demand and recovers automatically on refreshAddresses()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-guest-tls-retry-"));
    tempDirs.push(dir);
    const port = await freePort();
    let activeGuest = true;
    let tlsAttempts = 0;

    const controller = createMeshBindController({
      port,
      keyId: "c".repeat(64),
      handleHttp: (_req, res) => { res.end("ok"); },
      loopbackBrokerUrl: `http://127.0.0.1:${port}`,
      supportDirectory: dir,
      addressPollMs: 0,
      resolveTlsAddresses: () => ["127.0.0.1"],
      resolveGuestTlsAddresses: () => ["127.0.0.1"],
      hasActiveGuestGrant: () => activeGuest,
      loadTlsIdentity: async () => {
        tlsAttempts += 1;
        if (tlsAttempts === 1) {
          throw new Error("transient tls init failure");
        }
        const { loadOrCreateTlsIdentity } = await import("./node-tls-identity.ts");
        return loadOrCreateTlsIdentity(dir, { nodeKeyId: "c".repeat(64), algorithm: "ec-p256" });
      },
    });

    try {
      await controller.start("local");
      await expect(controller.setGuestTransportActive(true)).rejects.toThrow("transient tls init failure");
      expect(tlsAttempts).toBe(1);
      expect(controller.getState().scope).toBe("local");
      expect(controller.getState().guestTransportActive).toBe(true);
      expect(controller.getState().tlsAddresses).toEqual([]);

      // Next poll retries automatically and brings up guest-only TLS.
      const recovered = await controller.refreshAddresses();
      expect(tlsAttempts).toBe(2);
      expect(recovered.scope).toBe("local");
      expect(recovered.transportMode).toBe("guest");
      expect(recovered.tlsAddresses).toEqual(["127.0.0.1"]);
      expect(recovered.tlsSpkiFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(readPersistedAdvertiseScope(dir)).toBe("local");

      // Once grants expire, refreshAddresses stands down cleanly.
      activeGuest = false;
      const stoodDown = await controller.refreshAddresses();
      expect(stoodDown.transportMode).toBe("local");
      expect(stoodDown.tlsAddresses).toEqual([]);
    } finally {
      await controller.stop();
    }
  });
});
