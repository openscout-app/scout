import { expect, test } from "bun:test";
import { TailSessionProjection } from "./session-projection.js";
import { isSessionSignal, mergeSessionWindow, SESSION_EVENT_LIMIT, sessionSummary, sessionWindow } from "./session-summary.js";
import type { TailEvent } from "./types.js";

function line(ts: number, extra: Partial<TailEvent> = {}): TailEvent {
  return {
    id: String(ts), ts, source: "codex", sessionId: "quiet", pid: 10, parentPid: null, project: "test", cwd: "",
    kind: "assistant", summary: String(ts), harness: "unattributed", ...extra,
  };
}

const flood = Array.from({ length: 5_000 }, (_, i) => line(i + 100, { sessionId: "busy", kind: "tool" }));
test("quiet prompts, replies, children and completion survive a busy peer and repeated counters", () => {
  const quiet = [
    line(1, { kind: "user" }), line(2, { source: "claude", id: "1", raw: { message: { stop_reason: "end_turn" } } }),
    line(3), line(4, { kind: "system", raw: { payload: { type: "task_complete" } } }),
    line(5, { kind: "system" }),
    line(6, { source: "claude", raw: { isSidechain: true, agentId: "child" } }),
  ];
  const rows = sessionWindow([...quiet, ...flood]);
  expect(rows).toHaveLength(SESSION_EVENT_LIMIT);
  expect(rows.slice(0, quiet.length)).toEqual(quiet);
  expect(mergeSessionWindow(rows, quiet.map(e => ({ ...e, id: "disk-" + e.id })))).toBe(rows);
  const abort = line(8, { kind: "system", raw: { payload: { type: "turn_aborted" } } });
  expect(mergeSessionWindow(rows, [abort])).toContainEqual(abort);
});

test("summary keeps lifecycle and classified prompt facts without carrying provider bodies", () => {
  const text = "unbounded raw output".repeat(50_000);
  const result = sessionSummary(line(1, {
    raw: {
      uuid: "unique", isSidechain: true, agentId: "kid",
      payload: { type: "turn_aborted", duration_ms: 7, info: { unbounded: text }, output: text },
      message: { stop_reason: "end_turn", usage: { input_tokens: 5, extra: text }, content: text },
    },
    prompt: { words: "hello", parts: [
      { kind: "paste", text }, { kind: "notice", source: "interrupt", summary: "Stop", text },
    ], harnessOnly: false },
  }));
  expect(result.raw).toEqual({
    uuid: "unique", isSidechain: true, agentId: "kid", payload: { type: "turn_aborted", duration_ms: 7 },
    message: { stop_reason: "end_turn", usage: { input_tokens: 5 } },
  });
  expect(result.prompt?.words).toBe("hello");
  expect(result.prompt?.parts.at(-1)).toMatchObject({ kind: "notice", source: "interrupt" });
  expect(JSON.stringify(result)).not.toContain("unbounded");
});

test("two readers share one seed, keep pushes during replay and release the last watch", async () => {
  const seed = Promise.withResolvers<TailEvent[]>();
  let seeds = 0, starts = 0, stops = 0;
  let push!: (event: TailEvent) => void;
  const view = new TailSessionProjection({
    seed: () => { seeds++; return seed.promise; },
    subscribe(listener) { starts++; push = listener; return () => { stops++; }; },
  });
  const a = view.acquire(), b = view.acquire();
  const first = view.read(120, true), second = view.read(150, true);
  expect(await view.read(100, false)).toMatchObject({ state: "refreshing", events: [] });
  push(line(2)); push(line(3));
  seed.resolve([line(1), line(2, { id: "old" })]);
  expect((await first).events.map(e => e.id)).toEqual(["1", "2", "3"]);
  expect((await second).state).toBe("ready");
  a(); a();
  for (let i = 0; i < 121; i++) {
    push(line(4 + i));
    expect((await view.read(1, false)).events[0]!.ts).toBe(4 + i);
  }
  expect({ seeds, starts, stops }).toEqual({ seeds: 1, starts: 1, stops: 0 });
  b();
  expect(stops).toBe(1);
  expect(await view.read(100, false)).toMatchObject({ state: "unavailable", events: [] });
});

test("an old response cannot populate a reopened scope and a failed seed is repairable", async () => {
  let attempt = 0;
  const slow = Promise.withResolvers<TailEvent[]>();
  const view = new TailSessionProjection({
    seed: async () => {
      if (++attempt === 1) return slow.promise;
      if (attempt === 2) throw Error("offline");
      return [line(9)];
    },
    subscribe: () => () => {},
  });
  const close = view.acquire();
  await Promise.resolve();
  close();
  const stop = view.acquire();
  expect((await view.read(20, true)).state).toBe("unavailable");
  slow.resolve([line(1)]);
  expect((await view.read(20, true)).events.map(e => e.ts)).toEqual([9]);
  stop();
});

test("a hidden completion and a token record survive display filtering without keeping process samples", () => {
  const end = line(1, { kind: "system", summary: "session end", raw: { payload: { type: "task_complete" } } });
  const usage = line(2, { kind: "system", summary: "tokens · 10", raw: { payload: { type: "token_count" } } });
  const process = line(3, { source: "cursor", kind: "system", summary: "process sample" });
  expect([end, usage, process].filter(isSessionSignal)).toEqual([end, usage]);
  expect(sessionSummary(line(4, { prompt: {} as TailEvent["prompt"] })).prompt).toBeUndefined();
});
