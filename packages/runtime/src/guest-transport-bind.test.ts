import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Database } from "bun:sqlite";

import { handleBrokerGuestRoute } from "./broker-guest-http-routes.ts";
import { GuestGrantStore } from "./guest-access.ts";
import { createMeshBindController } from "./mesh-bind-controller.ts";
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createHttpServer();
    server.listen(0, "127.0.0.1", () => {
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
  test("POST /v1/guest-grants ensures guest TLS transport before signing bootstrap.card", async () => {
    const grants = createGrantStore();
    const identity = testNodeIdentity();
    const keyId = nodeKeyId(identity.publicKey);
    const guestIdentity = testNodeIdentity();

    let bound = false;
    let ensureCalls = 0;
    const res = new FakeResponse();

    const handled = await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-1",
        clientPublicKey: guestIdentity.publicKey,
        clientPqPublicKey: guestIdentity.pqPublicKey,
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
          ensureCalls += 1;
          bound = true;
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
      },
    );

    expect(handled).toBe(true);
    expect(ensureCalls).toBe(1);
    expect(res.status).toBe(200);
    expect(res.json.bootstrap.card.endpoints).toEqual(["https://100.64.0.20:43110"]);
    expect(res.json.bootstrap.card.tls.spkiFingerprint).toBe("a".repeat(64));
  });

  test("POST /v1/guest-grants still installs grant cleanly if transport bind is deferred", async () => {
    const grants = createGrantStore();
    const identity = testNodeIdentity();
    const keyId = nodeKeyId(identity.publicKey);
    const guestIdentity = testNodeIdentity();
    const res = new FakeResponse();

    await handleBrokerGuestRoute(
      makeLoopbackPostRequest("/v1/guest-grants", {
        requestId: "req-muse-deferred",
        clientPublicKey: guestIdentity.publicKey,
        clientPqPublicKey: guestIdentity.pqPublicKey,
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
    expect(grants.list()).toHaveLength(1);
  });

  test("createMeshBindController skips mDNS broadcasting when mdnsAllowed returns false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-guest-tls-mdns-"));
    tempDirs.push(dir);
    const port = await freePort();
    let mdnsCreated = 0;

    const controller = createMeshBindController({
      port,
      keyId: "b".repeat(64),
      handleHttp: (_req, res) => { res.end("ok"); },
      loopbackBrokerUrl: `http://127.0.0.1:${port}`,
      supportDirectory: dir,
      addressPollMs: 0,
      resolveTlsAddresses: () => ["127.0.0.1"],
      mdnsAllowed: () => false,
      mdnsResponderFactory: () => {
        mdnsCreated += 1;
        throw new Error("mDNS must not be constructed when mdnsAllowed is false");
      },
    });

    try {
      const state = await controller.applyScope("mesh");
      expect(state.scope).toBe("mesh");
      expect(state.tlsAddresses).toEqual(["127.0.0.1"]);
      expect(state.tlsSpkiFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(state.mdnsAdvertising).toBe(false);
      expect(mdnsCreated).toBe(0);
    } finally {
      await controller.stop();
    }
  });
});
