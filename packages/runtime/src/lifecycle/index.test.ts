import { describe, expect, test } from "bun:test";
import { lifecyclePoints, lifecycleTail, onLifecycle, type LifecycleEvent } from "./index.js";

function event(id: number, point: LifecycleEvent["point"]): LifecycleEvent {
  return { id: `lce-${id}`, point, at: id, harness: "claude", nodeId: "node", sessionId: "session", payload: {} };
}

describe("lifecycle dispatch", () => {
  test("dispatches every empty moment and bounds the in-memory tail", async () => {
    for (let i = 0; i < 1_010; i++) await onLifecycle(event(i, lifecyclePoints[i % lifecyclePoints.length]!));
    const tail = lifecycleTail();
    expect(tail).toHaveLength(1_000);
    expect(tail[0]?.id).toBe("lce-10");
    expect(tail.at(-1)?.id).toBe("lce-1009");
  });
});
