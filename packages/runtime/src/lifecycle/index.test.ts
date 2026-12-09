import { describe, expect, test } from "bun:test";
import { lifecycleLastEvent, lifecyclePoints, lifecycleTail, onLifecycle, resetLifecycleForTests, type LifecycleEvent } from "./index.js";

function event(id: number, point: LifecycleEvent["point"]): LifecycleEvent {
  return { id: `lce-${id}`, point, at: id, harness: "claude", nodeId: "node", sessionId: "session", payload: {} };
}

describe("lifecycle dispatch", () => {
  test("dispatches every empty moment and bounds the in-memory tail", async () => {
    resetLifecycleForTests();
    for (let i = 0; i < 1_010; i++) await onLifecycle(event(i, lifecyclePoints[i % lifecyclePoints.length]!));
    const tail = lifecycleTail();
    expect(tail).toHaveLength(1_000);
    expect(tail[0]?.id).toBe("lce-10");
    expect(tail.at(-1)?.id).toBe("lce-1009");
    expect(lifecycleLastEvent("claude", "sessionStart")).toBe(1008);
    expect(lifecycleLastEvent("antigravity", "sessionStart")).toBeNull();
  });
});

test("adapter, moment and behavior failures are recorded and contained", async () => {
  const { lifecycleErrors, runBehaviors } = await import("./index.js");
  const { moments } = await import("./moments.js");
  await onLifecycle({ adapter: { harness: "claude", points: {}, silentSafe: {}, toEvent() { throw new Error("adapter broke"); } }, point: "compact", input: {}, nodeId: "node" });
  expect(lifecycleTail().at(-1)?.errors).toMatchObject([{ layer: "adapter", message: "adapter broke" }]);
  const old = moments.turnEnd;
  try {
    moments.turnEnd = async () => { throw new Error("moment broke"); };
    await onLifecycle(event(1011, "turnEnd"));
    expect(lifecycleTail().at(-1)?.errors).toMatchObject([{ layer: "moment", message: "moment broke" }]);
    let continued = false;
    moments.turnEnd = async e => {
      await runBehaviors(e as import("./index.js").LifecycleRecord, [
        { name: "throws", run: async () => { throw new Error("behavior broke"); } },
        { name: "hangs", run: async () => await new Promise<void>(() => {}) },
        { name: "next", run: async () => { continued = true; } },
      ], 10);
    };
    await onLifecycle(event(1012, "turnEnd"));
    expect(continued).toBe(true);
    expect(lifecycleTail().at(-1)?.errors).toMatchObject([{ layer: "behavior:throws", message: "behavior broke" }, { layer: "behavior:hangs", message: "Timed out after 10 ms" }]);
    expect(lifecycleErrors()).toEqual(expect.arrayContaining([expect.objectContaining({ harness: "claude", point: "turnEnd", layer: "behavior:hangs", count: 1 })]));
  } finally { moments.turnEnd = old; }
});

test("repeated adapter errors are counted but rate-limited in the log", async () => {
  const { lifecycleErrors } = await import("./index.js");
  const original = console.error, lines: unknown[][] = [];
  console.error = (...args: unknown[]) => { lines.push(args); };
  try {
    const adapter = { harness: "antigravity" as const, points: {}, silentSafe: {}, toEvent() { throw new Error("bad hook"); } };
    await onLifecycle({ adapter, point: "sessionEnd", input: {}, nodeId: "node" });
    await onLifecycle({ adapter, point: "sessionEnd", input: {}, nodeId: "node" });
    expect(lines).toHaveLength(1);
    expect(lifecycleErrors()).toEqual(expect.arrayContaining([expect.objectContaining({ harness: "antigravity", point: "sessionEnd", layer: "adapter", count: 2 })]));
  } finally { console.error = original; }
});
