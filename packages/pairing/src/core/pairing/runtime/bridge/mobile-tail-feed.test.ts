import { expect, test } from "bun:test";
import type { openScoutBrokerEventStream } from "@openscout/runtime/client";
import type { Bridge } from "./bridge.ts";
import { followMobileTail } from "./mobile-tail-feed.ts";
import { bridgeRouter } from "./router.ts";

const event = {
  id: "line", ts: 42, source: "codex", sessionId: "s", pid: 12, parentPid: null, project: "p",
  cwd: "", harness: "unattributed", kind: "tool", summary: "name", raw: { output: "private body" },
};
const page = (op: string, revision: number, events = [event], drop = 0) =>
  "event: tail.page\ndata: " + JSON.stringify({ op, revision, events, drop }) + "\n\n";

function source(text: string) {
  let opened = 0, closed = 0;
  const deps = {
    url: () => "http://127.0.0.1",
    open: (async (_base: string, path: string) => {
      expect(path).toBe("/v1/tail/stream?projection=sessions&format=page&limit=2");
      opened++;
      return {
        ok: true, contentType: "text/event-stream", close: () => { closed++; },
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(Buffer.from(text.slice(0, 6)));
            ctrl.enqueue(Buffer.from(text.slice(6)));
            ctrl.close();
          },
        }),
      };
    }) as typeof openScoutBrokerEventStream,
  };
  return { deps, counts: () => ({ opened, closed }) };
}

test("one bridge stream forwards only approved display fields and stops on a missed change", async () => {
  const s = source(page("reset", 1) + page("append", 2) + page("pulse", 2, []) + page("append", 4, [event], 1));
  const values = [];
  for await (const item of followMobileTail(2, undefined, s.deps)) values.push(item);
  expect(values.map(v => v.op)).toEqual(["reset", "append", "pulse"]);
  expect(JSON.stringify(values)).not.toMatch(/private body|raw/);
  expect(s.counts()).toEqual({ opened: 1, closed: 1 });
});

test("reject old firehose frames, invalid offsets and wrong first frames, then release immediately on cancel", async () => {
  for (const text of ["event: ready\ndata: {}\n\n", page("append", 1), page("reset", 1, [event], 2)]) {
    const s = source(text);
    expect((await followMobileTail(2, undefined, s.deps).next()).done).toBe(true);
    expect(s.counts().closed).toBe(1);
  }
  const s = source(page("reset", 1) + page("append", 2));
  const feed = followMobileTail(2, undefined, s.deps);
  expect((await feed.next()).done).toBe(false);
  await feed.return();
  expect(s.counts().closed).toBe(1);
  await followMobileTail(2, AbortSignal.abort(), s.deps).next();
  expect(s.counts().opened).toBe(1);
});

test("only encrypted trusted native peers can subscribe", async () => {
  const caller = (peerScope: "full" | "browser", trustedPeer: boolean) => bridgeRouter.createCaller({
    bridge: {} as Bridge, cwd: "", deviceId: "test", secureTransport: true, trustedPeer, peerScope,
  });
  await expect(caller("full", false).mobile.tailChanges({ limit: 20 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const denied = await caller("browser", true).mobile.tailChanges({ limit: 20 });
  await expect(denied.next()).rejects.toMatchObject({ code: "FORBIDDEN" });
});
