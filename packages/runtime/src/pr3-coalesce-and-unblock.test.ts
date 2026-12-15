import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.platform === "darwin" ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Agent reference retention", () => {
  test("agentReferenceCount ignores terminal shadow invocations", () => {
    const dir = makeTempDir("scout-agent-ref-");
    const store = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
    try {
      store.upsertNode({ id: "node-1", meshId: "openscout", name: "local", advertiseScope: "local", registeredAt: 1_000 });
      store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
      store.upsertActor({ id: "stale-agent", kind: "agent", displayName: "Stale Agent" });
      store.upsertAgent({
        id: "stale-agent",
        kind: "agent",
        definitionId: "stale-agent",
        displayName: "Stale Agent",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "on_demand",
        homeNodeId: "node-1",
        authorityNodeId: "node-1",
        advertiseScope: "local",
      });
      store.recordInvocation({
        id: "inv-arch-1",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "stale-agent",
        action: "consult",
        task: "old task",
        ensureAwake: true,
        stream: true,
        createdAt: 1_000,
      });
      // Active flightless invocation still protects the agent.
      expect(store.agentReferenceCount("stale-agent")).toBe(1);

      store.recordFlight({
        id: "flt-arch-1",
        invocationId: "inv-arch-1",
        requesterId: "operator",
        targetAgentId: "stale-agent",
        state: "completed",
        summary: "done",
        startedAt: 1_000,
        completedAt: 2_000,
      });
      expect(store.agentReferenceCount("stale-agent")).toBe(0);

      // Relocating archives & deletes the flight while keeping the invocation anchor stub.
    } finally {
      store.close();
    }
  });

});
