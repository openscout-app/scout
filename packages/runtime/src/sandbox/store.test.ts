import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("enforces revision CAS across two connections on the same generation and preserves disjoint heartbeats", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-sbx-store-"));
    const dbPath = join(dir, "leases.sqlite");
    const connA = new SandboxLeaseStore(dbPath);
    const connB = new SandboxLeaseStore(dbPath);
    try {
      const created = await makeLease(connA, "lease-cas", 1_000);
      expect(created.revision).toBe(1);

      // Connection A updates resourceId without bumping generation -> revision becomes 2.
      const updatedA = connA.transition("lease-cas", 1, {
        expectedRevision: 1,
        resourceId: "ctr-cas-1",
      });
      expect(updatedA.revision).toBe(2);

      // Connection B with stale expectedRevision=1 on the same generation is rejected.
      expect(() =>
        connB.transition("lease-cas", 1, {
          expectedRevision: 1,
          state: "running",
        }),
      ).toThrow(SandboxLeaseError);

      // Heartbeat uses column-specific update and does not clobber resourceId.
      const pulsed = connB.heartbeat("lease-cas", 1, 20_000);
      expect(pulsed.resourceId).toBe("ctr-cas-1");
      expect(pulsed.revision).toBe(3);
    } finally {
      connA.close();
      connB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("heartbeats extend expiresAt up to maxLifetimeMs and claimForReclaim fences out stale heartbeats", async () => {
    const store = new SandboxLeaseStore(":memory:");
    try {
      await makeLease(store, "lease-ttl", 1_000);
      const pulsed = store.heartbeat("lease-ttl", 1, 90_000);
      // maxLifetimeMs = 120_000 from createdAt 1_000 => capped at 121_000 (not 90_000 + 60_000 = 150_000)
      expect(pulsed.expiresAt).toBe(121_000);
      expect(store.listExpired(100_000, "node-1")).toEqual([]);
      expect(store.listExpired(121_000, "node-1").map((l) => l.leaseId)).toEqual(["lease-ttl"]);

      // Not yet expired at 100_000 -> claimForReclaim refuses.
      expect(
        store.claimForReclaim({
          leaseId: "lease-ttl",
          expectedGeneration: 1,
          provider: "oci",
          now: 100_000,
        }),
      ).toBeNull();

      // Expired at 121_000 -> claimForReclaim atomically moves to reclaiming & bumps generation.
      const claimed = store.claimForReclaim({
        leaseId: "lease-ttl",
        expectedGeneration: 1,
        provider: "oci",
        now: 121_000,
      });
      expect(claimed?.state).toBe("reclaiming");
      expect(claimed?.generation).toBe(2);

      // Stale generation heartbeat and even new-generation heartbeat in `reclaiming` state both fail.
      expect(() => store.heartbeat("lease-ttl", 1, 122_000)).toThrow(SandboxLeaseError);
      expect(() => store.heartbeat("lease-ttl", 2, 122_000)).toThrow(SandboxLeaseError);
    } finally {
      store.close();
    }
  });
});
