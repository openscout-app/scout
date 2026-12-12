import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HeldComputerAgentConnection, type AgentSocketLike } from "./agent-connection.ts";

type Frame = { id: string; method: string; params: Record<string, string> };

class FakeSocket implements AgentSocketLike {
  sent: Frame[] = [];
  closed = false;
  private listeners: Record<string, Array<(event: { data?: unknown }) => void>> = {};
  constructor(private readonly answer: (frame: Frame, socket: FakeSocket) => void = (frame, socket) => socket.reply(frame.id, { ok: true, result: { echo: frame.method } })) {}
  addEventListener(type: string, listener: (event: { data?: unknown }) => void) { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, data?: unknown) { for (const listener of this.listeners[type] ?? []) listener({ data }); }
  send(data: string) {
    if (this.closed) throw new Error("closed");
    const frame = JSON.parse(data) as Frame;
    this.sent.push(frame);
    queueMicrotask(() => this.answer(frame, this));
  }
  reply(id: string, body: Record<string, unknown>) { this.emit("message", JSON.stringify({ id, ...body })); }
  close() { if (this.closed) return; this.closed = true; this.emit("close"); }
}

function harness(options: { answer?: (frame: Frame, socket: FakeSocket) => void; open?: "open" | "error" | "never"; maxPending?: number } = {}) {
  const sockets: FakeSocket[] = [];
  let token = "token-one";
  const connection = new HeldComputerAgentConnection({
    url: "ws://agent.test",
    connect: () => {
      const socket = new FakeSocket(options.answer);
      sockets.push(socket);
      if (options.open !== "never") queueMicrotask(() => socket.emit(options.open ?? "open"));
      return socket;
    },
    readToken: async () => token,
    connectTimeoutMs: 20,
    defaultTimeoutMs: 30,
    maxPending: options.maxPending,
  });
  return { connection, sockets, setToken: (next: string) => { token = next; } };
}

test("every call goes down one socket, with the token read per call", async () => {
  const h = harness();
  expect(await h.connection.call("ping")).toEqual({ ok: true, result: { echo: "ping" } });
  h.setToken("token-two");
  await Promise.all([h.connection.call("drive.status"), h.connection.call("pointer.click", { x: "1" })]);
  expect(h.sockets).toHaveLength(1);
  expect(h.sockets[0]!.sent.map((frame) => [frame.method, frame.params.authToken])).toEqual([
    ["ping", "token-one"], ["drive.status", "token-two"], ["pointer.click", "token-two"],
  ]);
  expect(h.sockets[0]!.sent[2]!.params).toMatchObject({ x: "1", protocolVersion: "2" });
  expect(h.connection.connected).toBe(true);
});

test("a closed socket tells its owner once and the next call reconnects", async () => {
  const h = harness();
  let closes = 0;
  h.connection.onClose(() => { closes += 1; });
  await h.connection.call("ping");
  h.sockets[0]!.close();
  expect(closes).toBe(1);
  expect(h.connection.connected).toBe(false);
  expect((await h.connection.call("ping")).ok).toBe(true);
  expect(h.sockets).toHaveLength(2);
  expect(closes).toBe(1);
});

test("calls waiting when the socket closes fail as closed, not as a timeout", async () => {
  const h = harness({ answer: (_frame, socket) => socket.close() });
  let closes = 0;
  h.connection.onClose(() => { closes += 1; });
  expect(await h.connection.call("drive.begin")).toMatchObject({ ok: false, failure: "closed" });
  expect(closes).toBe(1);
});

test("a call the agent never answers times out and leaves the socket open", async () => {
  const h = harness({ answer: () => {} });
  let closes = 0;
  h.connection.onClose(() => { closes += 1; });
  expect(await h.connection.call("pointer.click", {}, { timeoutMs: 10 })).toMatchObject({ ok: false, failure: "timeout" });
  expect(closes).toBe(0);
  expect(h.connection.connected).toBe(true);
  // A late answer to a call that already timed out is ignored.
  h.sockets[0]!.reply(h.sockets[0]!.sent[0]!.id, { ok: true });
});

test("no agent is unreachable, whether the connect fails or never finishes", async () => {
  expect(await harness({ open: "error" }).connection.call("ping")).toMatchObject({ ok: false, failure: "unreachable" });
  expect(await harness({ open: "never" }).connection.call("ping")).toMatchObject({ ok: false, failure: "unreachable" });
  const throwing = new HeldComputerAgentConnection({ connect: () => { throw new Error("no socket"); }, readToken: async () => undefined });
  expect(await throwing.call("ping")).toMatchObject({ ok: false, failure: "unreachable" });
});

test("more waiting calls than the bound are refused as busy without being sent", async () => {
  const h = harness({ answer: () => {}, maxPending: 2 });
  const waiting = [h.connection.call("a", {}, { timeoutMs: 15 }), h.connection.call("b", {}, { timeoutMs: 15 })];
  expect(await h.connection.call("c")).toMatchObject({ ok: false, failure: "busy" });
  await Promise.all(waiting);
  expect(h.sockets[0]!.sent.map((frame) => frame.method)).toEqual(["a", "b"]);
  // The bound is on calls in flight, so there is room again once they settle.
  expect((await h.connection.call("d", {}, { timeoutMs: 5 })).failure).toBe("timeout");
});

test("close ends the socket, and only string result fields are kept from an answer", async () => {
  const h = harness({ answer: (frame, socket) => socket.reply(frame.id, { ok: true, result: { status: "ok", count: 3, nested: { a: 1 } }, error: 7 }) });
  expect(await h.connection.call("ping")).toEqual({ ok: true, result: { status: "ok" } });
  let closes = 0;
  h.connection.onClose(() => { closes += 1; });
  h.connection.close();
  expect(h.sockets[0]!.closed).toBe(true);
  expect(closes).toBe(1);
});

test("a real WebSocket: a lease-holding socket stays open across calls and a server close is noticed", async () => {
  const connections = new Set<unknown>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, srv) { return srv.upgrade(request) ? undefined : new Response("expected websocket", { status: 400 }); },
    websocket: {
      open(ws) { connections.add(ws); },
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as Frame;
        if (frame.method === "hang-up") { ws.close(); return; }
        ws.send(JSON.stringify({ id: frame.id, ok: true, result: { method: frame.method, token: frame.params.authToken ?? "" } }));
      },
    },
  });
  const connection = new HeldComputerAgentConnection({ url: `ws://127.0.0.1:${server.port}`, readToken: async () => "tok" });
  let closes = 0;
  connection.onClose(() => { closes += 1; });
  try {
    expect(await connection.call("drive.begin")).toEqual({ ok: true, result: { method: "drive.begin", token: "tok" } });
    expect((await connection.call("pointer.click")).ok).toBe(true);
    expect(connections.size).toBe(1);
    expect(await connection.call("hang-up", {}, { timeoutMs: 2_000 })).toMatchObject({ ok: false, failure: "closed" });
    expect(closes).toBe(1);
    expect((await connection.call("ping")).ok).toBe(true);
    expect(connections.size).toBe(2);
  } finally {
    connection.close();
    server.stop(true);
  }
});

test("an unconfirmed silent Unix socket falls back to TCP and backs off Unix until cooldown expires", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-unix-fallback-"));
  const socketPath = join(dir, "computer.sock");
  writeFileSync(socketPath, "");
  let clock = 10_000;
  const unixSockets: FakeSocket[] = [];
  const tcpSockets: FakeSocket[] = [];
  let unixShouldAnswer = false;
  try {
    const connection = new HeldComputerAgentConnection({
      url: "ws://127.0.0.1:4319",
      socketPath,
      connectUnix: () => {
        const socket = new FakeSocket((frame, s) => {
          if (unixShouldAnswer) s.reply(frame.id, { ok: true, result: { via: "unix" } });
        });
        unixSockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
      connect: () => {
        const socket = new FakeSocket((frame, s) => s.reply(frame.id, { ok: true, result: { via: "tcp" } }));
        tcpSockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
      readToken: async () => "tok",
      unixProbeTimeoutMs: 15,
      unixFallbackCooldownMs: 30_000,
      defaultTimeoutMs: 50,
      now: () => clock,
    });

    // First call hits silent Unix socket, fails over to TCP immediately, and succeeds.
    expect(await connection.call("wm.list")).toEqual({ ok: true, result: { via: "tcp" } });
    expect(unixSockets).toHaveLength(1);
    expect(unixSockets[0]!.closed).toBe(true);
    expect(tcpSockets).toHaveLength(1);

    // Subsequent call stays on TCP without re-opening Unix during cooldown.
    expect(await connection.call("wm.list")).toEqual({ ok: true, result: { via: "tcp" } });
    expect(unixSockets).toHaveLength(1);
    expect(tcpSockets).toHaveLength(1);

    // Once TCP closes and cooldown expires, Unix is retried and used when healthy.
    tcpSockets[0]!.close();
    unixShouldAnswer = true;
    clock += 31_000;
    expect(await connection.call("wm.list")).toEqual({ ok: true, result: { via: "unix" } });
    expect(unixSockets).toHaveLength(2);
    connection.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a confirmed Unix socket stays open on timeout and does not fall back mid-lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-unix-confirmed-"));
  const socketPath = join(dir, "computer.sock");
  writeFileSync(socketPath, "");
  const unixSockets: FakeSocket[] = [];
  const tcpSockets: FakeSocket[] = [];
  try {
    const connection = new HeldComputerAgentConnection({
      url: "ws://127.0.0.1:4319",
      socketPath,
      connectUnix: () => {
        const socket = new FakeSocket((frame, s) => {
          if (frame.method === "ping") s.reply(frame.id, { ok: true, result: { via: "unix" } });
        });
        unixSockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
      connect: () => {
        const socket = new FakeSocket();
        tcpSockets.push(socket);
        queueMicrotask(() => socket.emit("open"));
        return socket;
      },
      readToken: async () => "tok",
      unixProbeTimeoutMs: 15,
      defaultTimeoutMs: 20,
    });

    expect(await connection.call("ping")).toEqual({ ok: true, result: { via: "unix" } });
    expect(await connection.call("slow.op", {}, { timeoutMs: 15 })).toMatchObject({ ok: false, failure: "timeout" });
    expect(unixSockets).toHaveLength(1);
    expect(unixSockets[0]!.closed).toBe(false);
    expect(tcpSockets).toHaveLength(0);
    connection.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
