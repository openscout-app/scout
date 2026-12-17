import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { doctorVersionsCheck } from "./doctor-checks.ts";
import { assessVersionSkew, readMeshBridgeRunningState, staleVersionRows, type VersionSkewInput } from "./version-skew.ts";

const base: VersionSkewInput = {
  latest: "0.10.2",
  cli: { version: "0.10.2", source: "npm" },
  runtime: { version: "0.10.2", source: "npm" },
  extensions: [],
  bridge: null,
};

describe("assessVersionSkew", () => {
  test("names a bridge running a pre-tracking extension build as stale", () => {
    // The Nov 10 case: mesh 0.3.9 with no build record, core at 0.10.x.
    const rows = assessVersionSkew({ ...base,
      extensions: [{ name: "mesh", version: "0.3.9" }],
      bridge: { state: "running", running: true, extensionVersion: "0.3.9", extensionBuild: null, artifactDigest: "abc" } });
    const stale = staleVersionRows(rows);
    expect(stale.map((row) => row.part)).toEqual(["extension mesh", "mesh bridge"]);
    expect(stale[0]!.fix).toBe("scout extensions update mesh --from-release latest");
    expect(stale[1]!.detail).toContain("before Scout recorded extension builds");
  });

  test("a release build behind the latest release is fixed by scout update", () => {
    const rows = assessVersionSkew({ ...base, latest: "0.10.3",
      extensions: [{ name: "mesh", version: "0.10.2", build: { commit: "e8cd50c69623", builtAt: null, channel: "release" } }] });
    expect(rows.find((row) => row.part === "extension mesh")).toMatchObject({ status: "stale", running: "0.10.2 (e8cd50c69623)", latest: "0.10.3", fix: "scout update" });
    expect(rows.find((row) => row.part === "cli")).toMatchObject({ status: "stale", fix: "scout update" });
  });

  test("a checkout build is reported as checkout, and stale only when behind", () => {
    const current = assessVersionSkew({ ...base,
      extensions: [{ name: "mesh", version: "0.10.2", build: { commit: "abcdef1", builtAt: "2026-12-16T00:00:00Z", channel: "checkout" } }] });
    expect(current.find((row) => row.part === "extension mesh")).toMatchObject({ status: "checkout" });
    const behind = assessVersionSkew({ ...base, latest: "0.11.0",
      extensions: [{ name: "mesh", version: "0.10.2", build: { commit: "abcdef1", builtAt: null, channel: "checkout" } }] });
    expect(behind.find((row) => row.part === "extension mesh")?.fix).toContain("packages/mesh-extension build");
  });

  test("a bridge still running an older install than the one on disk needs a restart", () => {
    const build = { commit: null, builtAt: null, channel: "release" as const };
    const rows = assessVersionSkew({ ...base,
      extensions: [{ name: "mesh", version: "0.10.2", build }],
      bridge: { state: "running", running: true, extensionVersion: "0.10.1", extensionBuild: build, artifactDigest: null } });
    expect(rows.find((row) => row.part === "mesh bridge")).toMatchObject({ status: "stale" });
  });

  test("without a latest release nothing is called stale or current", () => {
    const rows = assessVersionSkew({ ...base, latest: null });
    expect(rows.every((row) => row.status === "unknown")).toBe(true);
  });

  test("a core checkout is held, not told to run scout update", () => {
    const rows = assessVersionSkew({ ...base, latest: "0.10.3", cli: { version: "0.10.2", source: "checkout" } });
    expect(rows[0]).toMatchObject({ part: "cli", status: "checkout" });
    expect(rows[0]!.fix).not.toBe("scout update");
  });
});

describe("doctorVersionsCheck", () => {
  test("a stale bridge impairs doctor with the update command", () => {
    const rows = assessVersionSkew({ ...base, extensions: [{ name: "mesh", version: "0.3.9" }] });
    const check = doctorVersionsCheck(rows, null);
    expect(check).toMatchObject({ name: "versions", state: "impaired" });
    expect(check.next).toBe("scout extensions update mesh --from-release latest");
  });

  test("a CLI one release behind still works", () => {
    const check = doctorVersionsCheck(assessVersionSkew({ ...base, latest: "0.10.3" }), null);
    expect(check).toMatchObject({ state: "working", next: "scout update" });
  });

  test("an unreachable registry is inconclusive", () => {
    expect(doctorVersionsCheck(assessVersionSkew({ ...base, latest: null }), "timed out")).toMatchObject({ state: "inconclusive" });
  });

  test("everything current reads as working", () => {
    expect(doctorVersionsCheck(assessVersionSkew(base), null).state).toBe("working");
  });
});

test("readMeshBridgeRunningState reads the supervisor's record", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-state-"));
  try {
    const path = join(dir, "mesh-bridge.json");
    writeFileSync(path, JSON.stringify({ state: "running", pid: 4242, extensionVersion: "0.10.2",
      extensionBuild: { commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", channel: "release" } }));
    expect(readMeshBridgeRunningState(path, () => true)).toMatchObject({ running: true, extensionVersion: "0.10.2",
      extensionBuild: { channel: "release" } });
    expect(readMeshBridgeRunningState(path, () => false)?.running).toBe(false);
    expect(readMeshBridgeRunningState(join(dir, "missing.json"))).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
