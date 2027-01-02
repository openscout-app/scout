import { describe, expect, test } from "bun:test";
import { classifyBrokerEventSlices, createBrokerEventHub } from "./events-wait.ts";

describe("broker SSE event hub (scout_events_wait)", () => {
  test("classifies broker event kinds into targeted dirty slices", () => {
    expect(classifyBrokerEventSlices({ kind: "permission.requested" })).toEqual(["decisions", "overview"]);
    expect(classifyBrokerEventSlices({ kind: "decision.answered" })).toEqual(["decisions", "overview"]);
    expect(classifyBrokerEventSlices({ kind: "flight.updated" })).toEqual(["overview", "board"]);
    expect(classifyBrokerEventSlices({ kind: "work.claimed" })).toEqual(["board", "overview"]);
    expect(classifyBrokerEventSlices({ kind: "session.updated" })).toEqual(["radar", "overview"]);
    expect(classifyBrokerEventSlices({ kind: "message.posted" })).toEqual(["rooms"]);
    expect(classifyBrokerEventSlices({})).toEqual([]);
  });

  test("wakes parked waiters immediately when SSE events arrive and coalesces bursts", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
    });

    const hub = createBrokerEventHub({
      resolveBrokerUrl: () => "http://127.0.0.1:43110",
      coalesceMs: 15,
      fetch: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });

    try {
      const pending = hub.wait({ afterSeq: 0, timeoutMs: 2_000 });
      await new Promise((r) => setTimeout(r, 10));
      controller.enqueue(encoder.encode('data: {"kind":"permission.requested"}\n\n'));
      controller.enqueue(encoder.encode('data: {"kind":"flight.updated"}\n\n'));

      const first = await pending;
      expect(first.live).toBe(true);
      expect(first.timedOut).toBe(false);
      expect(first.seq).toBe(2);
      expect(first.dirty.sort()).toEqual(["board", "decisions", "overview"]);

      // A late caller with an older seq catches up immediately without waiting.
      const catchup = await hub.wait({ afterSeq: 1, timeoutMs: 2_000 });
      expect(catchup.timedOut).toBe(false);
      expect(catchup.seq).toBe(2);
      expect(catchup.dirty.sort()).toEqual(["board", "overview"]);
    } finally {
      hub.close();
    }
  });

  test("returns live: false cleanly when broker SSE stream is unavailable", async () => {
    const hub = createBrokerEventHub({
      resolveBrokerUrl: () => "http://127.0.0.1:1",
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    const res = await hub.wait({ afterSeq: 0, timeoutMs: 2_000 });
    expect(res).toEqual({ seq: 0, dirty: [], live: false, timedOut: false });
    hub.close();
  });
});
