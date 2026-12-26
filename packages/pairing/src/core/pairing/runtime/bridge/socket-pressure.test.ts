import { expect, test } from "bun:test";
import { socketPressure } from "./socket-pressure.ts";

for (const native of [true, false]) {
  test(`slow WebSocket drains in order (${native ? "native" : "without pause methods"})`, async () => {
    const limit = 1024 * 1024;
    const frame = new Uint32Array(16384);
    const count = 256;
    const received: number[] = [];
    let peak = 0, pauses = 0, resumes = 0, waits = 0;
    let supportsPause = false;
    let flow: ReturnType<typeof socketPressure>;
    const done = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) { server.upgrade(req); },
      websocket: {
        backpressureLimit: limit,
        closeOnBackpressureLimit: true,
        open(ws) {
          supportsPause = typeof ws.pause === "function" && typeof ws.resume === "function";
          flow = socketPressure({
            send: (data) => ws.send(data),
            getBufferedAmount: () => ws.getBufferedAmount(),
            ...(native && supportsPause ? {
              pause() { pauses++; ws.pause(); },
              resume() { resumes++; ws.resume(); },
            } : {}),
          }, limit);
        },
        async message(ws) {
          // A synchronous burst outruns the loopback reader until we yield.
          for (let i = 0; i < count; i++) {
            if (flow.blocked) {
              waits++;
              await flow.blocked;
            }
            frame[0] = i;
            flow.send(new Uint8Array(frame.buffer));
            peak = Math.max(peak, ws.getBufferedAmount());
          }
        },
        drain() { flow.drain(); },
        close() { flow.close(); done.reject(new Error("early disconnect")); },
      },
    });
    const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
    client.binaryType = "arraybuffer";
    client.onopen = () => client.send("start");
    client.onmessage = ({ data }) => {
      received.push(new Uint32Array(data)[0]!);
      if (received.length === count) done.resolve();
    };
    try {
      await done.promise;
      expect(received).toEqual(Array.from({ length: count }, (_, i) => i));
      expect(waits).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(limit / 2 + frame.byteLength + 10);
      expect(resumes).toBe(pauses);
      if (native && supportsPause) expect(pauses).toBeGreaterThan(0);
      else expect(pauses).toBe(0);
    } finally {
      client.close();
      server.stop(true);
    }
  });
}

test("client pressure clears below low water or on disconnect without a drain event", async () => {
  const socket = { bufferedAmount: 50, send() {} };
  const flow = socketPressure(socket, 100);
  flow.send("one");
  const blocked = flow.blocked;
  expect(blocked).toBeDefined();
  socket.bufferedAmount = 26;
  flow.drain();
  expect(flow.blocked).toBe(blocked);
  socket.bufferedAmount = 25;
  await blocked;
  expect(flow.blocked).toBeUndefined();
  socket.bufferedAmount = 50;
  flow.send("two");
  const pending = flow.blocked;
  flow.close();
  await pending;
  expect(flow.blocked).toBeUndefined();
});
