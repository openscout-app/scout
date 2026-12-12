import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { generateKeyPair, NoiseHandshake, SecureTransport } from "@openscout/runtime/pairing-security";

import type { Bridge } from "./bridge.ts";
import { connectToRelay, detectHandshakePattern, isScoutRelay } from "./relay-client.ts";
import { resolveManagedRelayCredential } from "./relay-credential.ts";

/**
 * A relay the bridge connects out to, as mobile-relay.ts is: it records what
 * the bridge sends and speaks for the clients in the room. No handshake runs
 * here, so the machine's trust store is never read or written.
 */
function fakeRelay() {
  const fromBridge: unknown[] = [];
  let bridge: { send(data: string): void } | null = null;
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const server = Bun.serve({
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("Expected WebSocket upgrade", { status: 426 })),
    websocket: {
      open(socket) {
        bridge = socket;
        opened();
      },
      message(_socket, message) {
        fromBridge.push(JSON.parse(String(message)));
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}/v1/relay`,
    ready,
    fromBridge,
    fromClient(clientId: string, payload: string) {
      bridge?.send(JSON.stringify({ phase: "relay", event: "message", clientId, payload }));
    },
    raw(data: string) {
      bridge?.send(data);
    },
    stop: () => server.stop(true),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function bridgeOn(relay: ReturnType<typeof fakeRelay>) {
  const connection = connectToRelay(relay.url, generateKeyPair(), {} as Bridge, {});
  cleanups.push(() => connection.disconnect(), relay.stop);
  return connection;
}

test("a client whose session the bridge no longer holds is told to shake hands again", async () => {
  const relay = fakeRelay();
  bridgeOn(relay);
  await relay.ready;

  // A frame from a session the bridge lost when it dropped off the relay and came back.
  relay.fromClient("client-a", JSON.stringify({ phase: "transport", payload: "AAAA" }));
  await wait(50);

  expect(relay.fromBridge).toEqual([
    { phase: "relay", event: "close", clientId: "client-a", code: 4002, reason: "Transport reset" },
  ]);
});

test("a relay without client ids gets no close it can't route", async () => {
  const relay = fakeRelay();
  bridgeOn(relay);
  await relay.ready;

  relay.raw(JSON.stringify({ phase: "transport", payload: "AAAA" }));
  await wait(50);

  expect(relay.fromBridge).toEqual([]);
});

test("detectHandshakePattern distinguishes XXhfs, IKhfs, and classical XX/IK", () => {
  const b64 = (n: number) => Buffer.alloc(n, 0x42).toString("base64");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", pattern: "XXhfs", payload: b64(1216) }))).toBe("XXhfs");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", pattern: "IKhfs", payload: b64(1280) }))).toBe("IKhfs");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", payload: b64(1216) }))).toBe("XXhfs");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", payload: b64(1280) }))).toBe("IKhfs");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", payload: b64(32) }))).toBe("XX");
  expect(detectHandshakePattern(JSON.stringify({ phase: "handshake", payload: b64(96) }))).toBe("IK");
});

test("relay bridge accepts live XXhfs and IKhfs handshakes and refuses classical XX with 4008", async () => {
  const relay = fakeRelay();
  const bridgeIdentity = generateKeyPair();
  const peerKey = generateKeyPair();
  const connection = connectToRelay(relay.url, bridgeIdentity, {} as Bridge, {}, {
    authorizePeer: () => false, // completes handshake without touching host trust store
  });
  cleanups.push(() => connection.disconnect(), relay.stop);
  await relay.ready;

  // 1) Live XXhfs handshake over the relay (previously failed with "unexpected handshake pattern XXhfs for IK responder").
  let xxhfsReady = false;
  let xxhfsError: Error | null = null;
  let cursor = 0;
  const xxhfsClient = new SecureTransport(
    { send: (frame) => relay.fromClient("xxhfs-client", typeof frame === "string" ? frame : new TextDecoder().decode(frame)) },
    "initiator",
    peerKey,
    {
      onReady: () => { xxhfsReady = true; },
      onMessage: () => {},
      onError: (err) => { xxhfsError = err; },
    },
    { pattern: "XXhfs", trustOnComplete: false, skipTrustWrite: () => true },
  );

  for (let i = 0; i < 40 && !xxhfsReady && !xxhfsError; i++) {
    await wait(15);
    while (cursor < relay.fromBridge.length) {
      const msg = relay.fromBridge[cursor++] as { event?: string; clientId?: string; payload?: string };
      if (msg.clientId === "xxhfs-client" && msg.event === "message" && msg.payload) {
        xxhfsClient.receive(msg.payload);
      }
    }
  }
  expect(xxhfsError).toBeNull();
  expect(xxhfsReady).toBe(true);
  expect(xxhfsClient.isPostQuantum()).toBe(true);

  // 2) Live IKhfs handshake over the relay.
  let ikhfsReady = false;
  let ikhfsError: Error | null = null;
  const ikhfsClient = new SecureTransport(
    { send: (frame) => relay.fromClient("ikhfs-client", typeof frame === "string" ? frame : new TextDecoder().decode(frame)) },
    "initiator",
    peerKey,
    {
      onReady: () => { ikhfsReady = true; },
      onMessage: () => {},
      onError: (err) => { ikhfsError = err; },
    },
    { pattern: "IKhfs", remoteStaticKey: bridgeIdentity.publicKey, trustOnComplete: false, skipTrustWrite: () => true },
  );

  for (let i = 0; i < 40 && !ikhfsReady && !ikhfsError; i++) {
    await wait(15);
    while (cursor < relay.fromBridge.length) {
      const msg = relay.fromBridge[cursor++] as { event?: string; clientId?: string; payload?: string };
      if (msg.clientId === "ikhfs-client" && msg.event === "message" && msg.payload) {
        ikhfsClient.receive(msg.payload);
      }
    }
  }
  expect(ikhfsError).toBeNull();
  expect(ikhfsReady).toBe(true);
  expect(ikhfsClient.isPostQuantum()).toBe(true);

  // 3) Classical XX initiator is refused with phase:error + single close code 4008 (never 4002).
  const classicalStart = new NoiseHandshake("XX", "initiator", peerKey).writeMessage();
  relay.fromClient("classical-client", JSON.stringify({
    phase: "handshake",
    payload: Buffer.from(classicalStart).toString("base64"),
  }));
  await wait(80);
  const classicalFrames = relay.fromBridge
    .filter((m: any) => m.clientId === "classical-client") as Array<{ event?: string; code?: number; payload?: string }>;
  const errorFrame = classicalFrames.find((m) => m.event === "message");
  expect(errorFrame?.payload).toContain("peer_not_post_quantum");
  const closeFrames = classicalFrames.filter((m) => m.event === "close");
  expect(closeFrames.map((m) => m.code)).toEqual([4008]);
});

test("the relay reads a post-quantum phone's advertised pattern, not the size of its first message", () => {
  const first = (bytes: number, pattern?: string) =>
    JSON.stringify({ phase: "handshake", payload: btoa("x".repeat(bytes)), ...(pattern ? { pattern } : {}) });
  // An XXhfs first message carries the 1184-byte ML-KEM-768 key.
  expect(detectHandshakePattern(first(1216, "XXhfs"))).toBe("XXhfs");
  expect(detectHandshakePattern(first(1300, "IKhfs"))).toBe("IKhfs");
  // Without an advertised pattern the size still decides.
  expect(detectHandshakePattern(first(32))).toBe("XX");
  expect(detectHandshakePattern(first(96))).toBe("IK");
  expect(detectHandshakePattern(JSON.stringify({ phase: "transport", payload: "AA==" }))).toBeNull();
});

test("only the canonical Scout WSS endpoint may request a managed host credential", () => {
  expect(isScoutRelay("wss://mesh.oscout.net/v1/relay")).toBe(true);
  expect(isScoutRelay("wss://mesh.oscout.net/v1/relay?room=abc&role=bridge")).toBe(true);
  expect(isScoutRelay("ws://mesh.oscout.net/v1/relay")).toBe(false);
  expect(isScoutRelay("wss://evil.example/v1/relay")).toBe(false);
  expect(isScoutRelay("wss://user:pass@mesh.oscout.net/v1/relay")).toBe(false);
  expect(isScoutRelay("wss://mesh.oscout.net/other")).toBe(false);
  expect(isScoutRelay("not-a-url")).toBe(false);
});

test("resolveManagedRelayCredential loads inline, keychain, and mode-0600 bridge credentials safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-relay-cred-"));
  const supportDir = join(root, "state");
  const homeDir = join(root, "home");
  mkdirSync(supportDir, { recursive: true });
  mkdirSync(join(homeDir, ".openscout", "mesh"), { recursive: true });

  try {
    // 1. Direct mode-0600 token file fallback when no mcp-bridge.json exists.
    const directTokenPath = join(supportDir, "mcp-bridge.token");
    writeFileSync(directTokenPath, "osbr_direct_token_123\n", { mode: 0o600 });
    expect(await resolveManagedRelayCredential(supportDir, homeDir)).toBe("osbr_direct_token_123");

    // 2. World-readable token file is refused.
    rmSync(directTokenPath);
    const badPermPath = join(homeDir, ".openscout", "mesh", "bridge.token");
    writeFileSync(badPermPath, "osbr_bad_perms\n", { mode: 0o644 });
    expect(await resolveManagedRelayCredential(supportDir, homeDir)).toBeNull();

    // 3. mcp-bridge.json referencing Keychain service resolves through Keychain reader.
    writeFileSync(
      join(supportDir, "mcp-bridge.json"),
      JSON.stringify({
        relayUrl: "https://mesh.oscout.net",
        tokenKeychainService: "app.openscout.bridge.test",
      }),
      { mode: 0o600 },
    );
    const keychainToken = await resolveManagedRelayCredential(
      supportDir,
      homeDir,
      async (service) => (service === "app.openscout.bridge.test" ? "osbr_keychain_secret_456" : null),
    );
    if (process.platform === "darwin") {
      expect(keychainToken).toBe("osbr_keychain_secret_456");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("relay client ignores relay_pong frames without routing them as Noise payloads", async () => {
  const relay = fakeRelay();
  bridgeOn(relay);
  await relay.ready;

  relay.raw("{\"v\":1,\"kind\":\"relay_pong\"}");
  await wait(40);

  expect(relay.fromBridge).toEqual([]);
});

test("managed Scout relay reports an enrollment error instead of dialing unauthenticated when credential is missing", async () => {
  const errors: string[] = [];
  let connected = false;
  const connection = connectToRelay("wss://mesh.oscout.net/v1/relay", generateKeyPair(), {} as Bridge, {
    loadRelayCredential: async () => null,
    events: {
      onConnected: () => {
        connected = true;
      },
      onError: ({ error }) => {
        errors.push(error.message);
      },
    },
  });
  cleanups.push(() => connection.disconnect());

  await wait(50);
  expect(connected).toBe(false);
  expect(errors).toEqual(["Enroll this computer to use Scout relay."]);
});
