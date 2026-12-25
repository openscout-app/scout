import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import type { ThreadEventEnvelope } from "@openscout/protocol";
import { ThreadEventPlane } from "./thread-events.js";

class FakeResponse extends EventEmitter {
  readonly chunks: Uint8Array[] = [];
  blocked = false;
  destroyed = false;
  writableEnded = false;
  writeHead(): void {}
  write(chunk: Uint8Array): boolean {
    this.chunks.push(chunk);
    return !this.blocked;
  }
  end(): void { this.writableEnded = true; }
  destroy(): void {
    this.destroyed = true;
    this.emit("close");
  }
  events(): string[] {
    return this.chunks.map((chunk) => Buffer.from(chunk).toString("utf8")).filter((text) => text.startsWith("event: thread.event"));
  }
}

const event = (seq: number, body = "hi"): ThreadEventEnvelope => ({
  id: `event-${seq}`, conversationId: "c", authorityNodeId: "local", seq, kind: "message.posted", ts: seq, payload: { body },
}) as unknown as ThreadEventEnvelope;

function setup(options: { backlog?: () => Promise<ThreadEventEnvelope[]>; maxUnreadBytes?: number; drainTimeoutMs?: number } = {}) {
  const plane = new ThreadEventPlane({
    nodeId: "local",
    runtime: { conversation: () => ({ id: "c", authorityNodeId: "local", shareMode: "shared" }) as never },
    projection: {
      oldestThreadSeq: async () => 0, latestThreadSeq: async () => 0, getThreadSnapshot: async () => null,
      listThreadEvents: options.backlog ?? (async () => []),
    },
    maxUnreadBytes: options.maxUnreadBytes, drainTimeoutMs: options.drainTimeoutMs,
  });
  let watchers = 0;
  const open = async () => (await plane.openWatch({ conversationId: "c", watcherNodeId: "n", watcherId: `w${watchers++}` } as never)).watchId;
  const watch = async (response = new FakeResponse()) => {
    await plane.streamWatch(await open(), new EventEmitter() as never, response as never);
    return response;
  };
  return { plane, open, watch };
}

describe("thread event fan-out", () => {
  test("every watcher gets the same encoded frame", async () => {
    const { plane, watch } = setup();
    const watchers = [await watch(), await watch(), await watch()];
    plane.publish([event(1, "naïve\nline")]);
    const frames = watchers.map((watcher) => watcher.chunks.at(-1));
    expect(new Set(frames).size).toBe(1);
    expect(watchers[0]!.events()).toEqual([`event: thread.event\ndata: ${JSON.stringify(event(1, "naïve\nline"))}\n\n`]);
  });

  test("a watcher that stops reading is dropped at the byte limit while others keep receiving", async () => {
    const { plane, watch } = setup({ maxUnreadBytes: 2_000 });
    const slow = await watch(), healthy = await watch();
    slow.blocked = true;
    for (let seq = 1; seq <= 100; seq++) plane.publish([event(seq, "x".repeat(200))]);
    expect(slow.destroyed).toBe(true);
    expect(slow.events().length).toBeLessThan(10);
    expect(healthy.destroyed).toBe(false);
    expect(healthy.events()).toHaveLength(100);
  });

  test("a burst that drains does not count against the next one", async () => {
    const { plane, watch } = setup({ maxUnreadBytes: 2_000 });
    const watcher = await watch();
    for (let seq = 1; seq <= 30; seq++) {
      watcher.blocked = true;
      plane.publish([event(seq, "x".repeat(1_000))]);
      watcher.blocked = false;
      watcher.emit("drain");
    }
    expect(watcher.destroyed).toBe(false);
    expect(watcher.events()).toHaveLength(30);
  });

  test("a watcher that never drains is dropped at the deadline, however few bytes it holds", async () => {
    const { plane, watch } = setup({ drainTimeoutMs: 10 });
    const stalled = await watch();
    stalled.blocked = true;
    plane.publish([event(1)]);
    expect(stalled.destroyed).toBe(false);
    await Bun.sleep(40);
    expect(stalled.destroyed).toBe(true);
    plane.publish([event(2)]);
    expect(stalled.events()).toHaveLength(1);
  });

  test("one failing socket does not stop the publish loop", async () => {
    const { plane, watch } = setup();
    const broken = await watch(), healthy = await watch();
    broken.write = () => { throw new Error("EPIPE"); };
    plane.publish([event(1), event(2)]);
    expect(broken.destroyed).toBe(true);
    expect(healthy.events()).toHaveLength(2);
  });

  test("a large replay is not charged as unread live bytes", async () => {
    const { plane, watch } = setup({ maxUnreadBytes: 2_000, backlog: async () => Array.from({ length: 50 }, (_, i) => event(i + 1, "x".repeat(500))) });
    const response = new FakeResponse();
    response.blocked = true;
    await watch(response);
    plane.publish([event(51)]);
    expect(response.destroyed).toBe(false);
    expect(response.events()).toHaveLength(51);
  });

  test("a watcher that leaves during the replay read is never subscribed", async () => {
    let finishRead!: (events: ThreadEventEnvelope[]) => void;
    const { plane, open } = setup({ backlog: () => new Promise((resolve) => { finishRead = resolve; }) });
    const response = new FakeResponse();
    const streaming = plane.streamWatch(await open(), new EventEmitter() as never, response as never);
    response.destroy();
    finishRead([event(1)]);
    await streaming;
    plane.publish([event(2)]);
    expect(response.chunks).toHaveLength(0);
  });
});
