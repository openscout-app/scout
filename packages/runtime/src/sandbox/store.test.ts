import { describe, expect, test } from "bun:test";
import { createDefaultSandboxLease } from "./manager.js";
import { HostSandboxProvider } from "./providers/host.js";
import { SandboxLeaseError, SandboxLeaseStore } from "./store.js";

async function makeLease(store: SandboxLeaseStore, leaseId: string, now = 1_000) {
  const host = new HostSandboxProvider();
  const declared = await host.describe({
    leaseId,
    ownerNodeId: "node-1",
    generation: 1,
    profile: "linux-clean",
    config: { provider: "oci" },
  });
  return store.create(
    createDefaultSandboxLease({
      leaseId,
      provider: "oci",
      profile: "linux-clean",
      ownerNodeId: "node-1",
      declared,
      baseCommit: "abc123",
      branch: "scout/reviewer",
      config: { provider: "oci", idleTtlMs: 60_000, maxLifetimeMs: 120_000 },
      now,
    }),
  );
}

describe("SandboxLeaseStore", () => {
  test("creates, reads, and lists active leases", async () => {
    const store = new SandboxLeaseStore(":memory:");
    try {
      const created = await makeLease(store, "lease-1");
      expect(store.get("lease-1")).toEqual(created);
      expect(store.listActive("node-1").map((l) => l.leaseId)).toEqual(["lease-1"]);
    } finally {
      store.close();
    }
  });

  test("enforces monotonic generation fencing on concurrent transitions", async () => {
    const store = new SandboxLeaseStore(":memory:");
    try {
      await makeLease(store, "lease-fence");
      const updated = store.transition("lease-fence", 1, {
        state: "running",
        resourceId: "ctr-1",
        bumpGeneration: true,
      });
      expect(updated.generation).toBe(2);
      expect(updated.state).toBe("running");

      expect(() =>
        store.transition("lease-fence", 1, { state: "capturing", bumpGeneration: true }),
      ).toThrow(SandboxLeaseError);
    } finally {
      store.close();
    }
  });

  test("heartbeats extend expiresAt up to maxLifetimeMs and expired leases surface", async () => {
    const store = new SandboxLeaseStore(":memory:");
    try {
      await makeLease(store, "lease-ttl", 1_000);
      const pulsed = store.heartbeat("lease-ttl", 1, 90_000);
      // maxLifetimeMs = 120_000 from createdAt 1_000 => capped at 121_000 (not 90_000 + 60_000 = 150_000)
      expect(pulsed.expiresAt).toBe(121_000);
      expect(store.listExpired(100_000, "node-1")).toEqual([]);
      expect(store.listExpired(121_000, "node-1").map((l) => l.leaseId)).toEqual(["lease-ttl"]);
    } finally {
      store.close();
    }
  });
});
