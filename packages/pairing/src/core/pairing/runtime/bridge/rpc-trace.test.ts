import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

// The trust store requires a host identity outside the pairing directory.
const original = { ...process.env };
const home = mkdtempSync(join(tmpdir(), "scout-rpc-trace-"));
process.env.OPENSCOUT_PAIRING_HOME = join(home, "pairing");
process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "support");
mkdirSync(process.env.OPENSCOUT_PAIRING_HOME, { mode: 0o700 });
const { loadOrCreateNodeIdentity } = await import("@openscout/runtime/mesh/node-identity");
loadOrCreateNodeIdentity(process.env.OPENSCOUT_SUPPORT_DIRECTORY);

const lines: Array<{ category: string; data: any }> = [];
mock.module("./log.ts", () => ({
  log: {
    debug() {},
    warn() {},
    error() {},
    info: (category: string, _msg: string, data?: unknown) => lines.push({ category, data }),
  },
}));

let agentsDelayMs = 0;
const mobileService = await import("../../../mobile/service.ts");
mock.module("../../../mobile/service.ts", () => ({
  ...mobileService,
  getScoutMobileAgents: async () => {
    await new Promise((r) => setTimeout(r, agentsDelayMs));
    return [{ id: "secret-agent-id" }];
  },
  getScoutMobileConversations: async () => {
    throw new Error("boom with secret detail");
  },
}));

const { generateKeyPair, SecureTransport, bytesToHex, saveTrustedPeer } = await import("@openscout/runtime/pairing-security");
const { connectToRelay } = await import("./relay-client.ts");
const { RPC_TRACE_ENV, markRpcIngress, traceSeq } = await import("./rpc-trace.ts");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const traces = () => lines.filter((l) => l.category === "rpc:trace").map((l) => l.data);
const cleanups: Array<() => void> = [];

/** A relay the bridge dials out to, with a real encrypted phone on the other side. */
async function pairedPhone() {
  const fromBridge: Array<{ event?: string; clientId?: string; payload?: string }> = [];
  let bridgeSocket: { send(data: string): void } | null = null;
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => { opened = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("upgrade", { status: 426 })),
    websocket: {
      open(socket) { bridgeSocket = socket; opened(); },
      message(_socket, message) { fromBridge.push(JSON.parse(String(message))); },
    },
  });
  cleanups.push(() => server.stop(true));
  const bridgeKey = generateKeyPair();
  const phoneKey = generateKeyPair();
  saveTrustedPeer({ publicKey: bytesToHex(phoneKey.publicKey), pairedAt: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z" });
  const connection = connectToRelay(`ws://127.0.0.1:${server.port}/v1/relay`, bridgeKey, {
    onEvent: () => () => {},
    listSessions: () => [],
    ensureConfiguredSessions: async () => {},
  } as never, {}, {
    authorizePeer: () => true,
  });
  cleanups.unshift(() => connection.disconnect());
  await ready;

  const received: any[] = [];
  let isReady = false;
  const phone = new SecureTransport(
    { send: (frame) => bridgeSocket!.send(JSON.stringify({ phase: "relay", event: "message", clientId: "phone", payload: typeof frame === "string" ? frame : new TextDecoder().decode(frame) })) },
    "initiator",
    phoneKey,
    { onReady: () => { isReady = true; }, onMessage: (m) => received.push(JSON.parse(m)), onError: (e) => { throw e; } },
    { pattern: "XXhfs", trustOnComplete: false, skipTrustWrite: () => true },
  );
  let cursor = 0;
  const pump = () => {
    while (cursor < fromBridge.length) {
      const msg = fromBridge[cursor++]!;
      if (msg.clientId === "phone" && msg.event === "message" && msg.payload) phone.receive(msg.payload);
    }
  };
  for (let i = 0; i < 60 && !isReady; i++) { await wait(15); pump(); }
  expect(isReady).toBe(true);
  const sendRaw = (text: string) => phone.send(text);
  const call = async (frame: object) => {
    const before = received.length;
    sendRaw(JSON.stringify(frame));
    for (let i = 0; i < 100 && received.length === before; i++) { await wait(10); pump(); }
    return received[received.length - 1];
  };
  const sendControl = () => bridgeSocket!.send(JSON.stringify({
    phase: "relay", event: "message", clientId: "phone", payload: "{}",
  }));
  return { call, sendRaw, sendControl };
}

beforeEach(() => {
  lines.length = 0;
  agentsDelayMs = 0;
  process.env[RPC_TRACE_ENV] = "1";
});
afterEach(() => {
  delete process.env[RPC_TRACE_ENV];
  for (const cleanup of cleanups.splice(0)) cleanup();
});
afterAll(() => {
  for (const key of ["OPENSCOUT_PAIRING_HOME", "OPENSCOUT_SUPPORT_DIRECTORY", RPC_TRACE_ENV]) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  rmSync(home, { recursive: true, force: true });
});

test("a secure tRPC mobile.agents query is timed, answers as before, and leaks nothing", async () => {
  agentsDelayMs = 20;
  const phone = await pairedPhone();
  const reply = await phone.call({ jsonrpc: "2.0", id: 41, method: "query", params: { path: "mobile.agents", input: { query: "private-query" } } });
  expect(reply).toEqual({ id: 41, jsonrpc: "2.0", result: { type: "data", data: [{ id: "secret-agent-id" }] } });

  const [event, ...rest] = traces();
  expect(rest).toHaveLength(0);
  expect(event).toMatchObject({ path: "mobile.agents", seq: 41, transport: "relay", ok: true });
  expect(event.requestBytes).toBeGreaterThan(0);
  expect(event.responseBytes).toBe(Buffer.byteLength(JSON.stringify(reply)));
  expect(event.handlerMs).toBeGreaterThanOrEqual(15);
  expect(event.totalMs).toBeGreaterThanOrEqual(event.handlerMs);
  for (const key of ["ingressMs", "loopWaitMs", "encodeMs", "sendMs", "sentAtMs"]) expect(typeof event[key]).toBe("number");
  const serialized = JSON.stringify(lines);
  for (const secret of ["private-query", "secret-agent-id", "phone"]) expect(serialized).not.toContain(secret);
});

test("a failing mobile.commsConversations query is traced by outcome only and answers as before", async () => {
  const phone = await pairedPhone();
  const reply = await phone.call({ jsonrpc: "2.0", id: 7, method: "query", params: { path: "mobile.commsConversations" } });
  expect(reply.id).toBe(7);
  expect(reply.error).toBeDefined();
  const [event] = traces();
  expect(event).toMatchObject({ path: "mobile.commsConversations", seq: 7, ok: false, responseBytes: 0, sendMs: 0 });
  expect(JSON.stringify(lines)).not.toContain("secret detail");
});

test("only a bounded integer id is kept", async () => {
  expect(traceSeq(5)).toBe(5);
  for (const bad of ["req-1", "user@example.com", -1, 1.5, 2 ** 40, null, undefined]) expect(traceSeq(bad)).toBeUndefined();
  const phone = await pairedPhone();
  await phone.call({ jsonrpc: "2.0", id: "user@example.com", method: "query", params: { path: "mobile.agents" } });
  expect("seq" in traces()[0]).toBe(false);
});

test("is silent when off, for other paths, and for other procedure types", async () => {
  const phone = await pairedPhone();
  delete process.env[RPC_TRACE_ENV];
  expect(markRpcIngress("x")).toBeUndefined();
  const off = await phone.call({ jsonrpc: "2.0", id: 1, method: "query", params: { path: "mobile.agents" } });
  expect(off.result.data).toEqual([{ id: "secret-agent-id" }]);
  process.env[RPC_TRACE_ENV] = "1";
  await phone.call({ jsonrpc: "2.0", id: 2, method: "query", params: { path: "mobile.nope" } });
  await phone.call({ jsonrpc: "2.0", id: 3, method: "mutation", params: { path: "mobile.agents" } });
  await phone.call({ jsonrpc: "2.0", id: 4, method: "query", params: {} });
  expect(traces()).toHaveLength(0);
});

test("a stamp is taken per frame, so concurrent reads each keep their own arrival time", async () => {
  agentsDelayMs = 30;
  const phone = await pairedPhone();
  // An ignored envelope must not donate its length or start time to a read.
  phone.sendControl();
  phone.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: { path: "mobile.agents" } }));
  phone.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "query", params: { path: "mobile.agents" } }));
  for (let i = 0; i < 100 && traces().length < 2; i++) await wait(10);
  expect(traces().map((t) => t.seq).sort()).toEqual([1, 2]);
  for (const event of traces()) expect(event.requestBytes).toBeGreaterThan(2);
});
