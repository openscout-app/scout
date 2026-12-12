import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCachedA2AExposureReader,
  getA2AExposureByWorkloadId,
  getA2AExposureRecord,
  listEdgeRoutableA2AExposures,
  readA2AExposureStore,
  removeA2AExposurePolicy,
  resolveA2AExposuresPath,
  upsertA2AExposurePolicy,
} from "./a2a-exposure-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-a2a-exposure-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("a2a-exposure-store", () => {
  test("persists validated exposure policies and prevents duplicate workloadId bindings", () => {
    const dir = makeTempDir();
    const record = upsertA2AExposurePolicy("reviewer", {
      workloadId: "wl_aaaaaaaaaaaaaaaa",
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "read-only",
      offlineQueue: "hub",
    }, { supportDirectory: dir });

    expect(record.agentId).toBe("reviewer");
    expect(getA2AExposureRecord("reviewer", { supportDirectory: dir })?.policy.teamId).toBe("acme");
    expect(getA2AExposureByWorkloadId("wl_aaaaaaaaaaaaaaaa", { supportDirectory: dir })?.agentId).toBe("reviewer");
    expect(listEdgeRoutableA2AExposures({ supportDirectory: dir })).toHaveLength(1);

    // Rejects binding the same immutable workloadId to another agent
    expect(() =>
      upsertA2AExposurePolicy("other-agent", {
        workloadId: "wl_aaaaaaaaaaaaaaaa",
        scope: "owner",
        ownerHandle: "alice",
        slug: "other",
        cardVisibility: "private",
        posture: "read-only",
        offlineQueue: "hub",
      }, { supportDirectory: dir }),
    ).toThrow(/already bound/);

    // Machine-scoped policies are stored locally but excluded from edge-routable list
    upsertA2AExposurePolicy("local-only", {
      workloadId: "wl_bbbbbbbbbbbbbbbb",
      scope: "machine",
      cardVisibility: "private",
      posture: "approve-on-effect",
      offlineQueue: "reject",
    }, { supportDirectory: dir });
    expect(listEdgeRoutableA2AExposures({ supportDirectory: dir })).toHaveLength(1);

    const removed = removeA2AExposurePolicy("reviewer", { supportDirectory: dir });
    expect(removed?.policy.workloadId).toBe("wl_aaaaaaaaaaaaaaaa");
    expect(listEdgeRoutableA2AExposures({ supportDirectory: dir })).toHaveLength(0);
  });

  test("fails closed on corrupt store files and reloads cleanly via cached reader", () => {
    const dir = makeTempDir();
    const path = resolveA2AExposuresPath({ supportDirectory: dir });
    writeFileSync(path, "{ invalid json", "utf8");
    expect(readA2AExposureStore({ supportDirectory: dir })).toEqual({});

    const reader = createCachedA2AExposureReader({ supportDirectory: dir });
    expect(reader.listEdgeRoutable()).toEqual([]);

    upsertA2AExposurePolicy("helper", {
      workloadId: "wl_cccccccccccccccc",
      scope: "owner",
      ownerHandle: "alice",
      slug: "helper",
      cardVisibility: "private",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    }, { supportDirectory: dir });

    expect(reader.forAgent("helper")?.workloadId).toBe("wl_cccccccccccccccc");
    expect(reader.byWorkloadId("wl_cccccccccccccccc")?.agentId).toBe("helper");
    expect(reader.listEdgeRoutable()).toHaveLength(1);
  });
});
