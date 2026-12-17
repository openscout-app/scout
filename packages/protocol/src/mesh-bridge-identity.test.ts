import { describe, expect, test } from "bun:test";

import {
  MESH_BRIDGE_IDENTITY_HEADERS,
  compareScoutVersions,
  meshBridgeIdentityHeaders,
  readMeshBridgeIdentityHeaders,
} from "./mesh-bridge-identity.js";

describe("compareScoutVersions", () => {
  test("orders releases and prereleases", () => {
    expect(compareScoutVersions("0.10.1", "0.10.2")).toBe(-1);
    expect(compareScoutVersions("0.10.2", "0.10.2")).toBe(0);
    expect(compareScoutVersions("v0.11.0", "0.10.9")).toBe(1);
    expect(compareScoutVersions("0.10.2-dev.1", "0.10.2")).toBe(-1);
    expect(compareScoutVersions("0.3.9", "0.10.1")).toBe(-1);
  });

  test("returns null for anything that is not a version", () => {
    expect(compareScoutVersions("latest", "0.10.2")).toBeNull();
  });
});

describe("bridge identity headers", () => {
  test("round-trip through the upgrade request", () => {
    const identity = { version: "0.10.2", commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", protocol: 1, channel: "release" as const };
    const headers = new Headers(meshBridgeIdentityHeaders(identity));
    expect(readMeshBridgeIdentityHeaders((name) => headers.get(name))).toEqual(identity);
  });

  test("a bridge that sends no version predates reporting", () => {
    expect(readMeshBridgeIdentityHeaders(() => null)).toBeNull();
  });

  test("drops malformed fields instead of trusting them", () => {
    const values: Record<string, string> = {
      [MESH_BRIDGE_IDENTITY_HEADERS.version]: "0.10.2",
      [MESH_BRIDGE_IDENTITY_HEADERS.commit]: "not-a-commit",
      [MESH_BRIDGE_IDENTITY_HEADERS.builtAt]: "yesterday",
      [MESH_BRIDGE_IDENTITY_HEADERS.protocol]: "-4",
      [MESH_BRIDGE_IDENTITY_HEADERS.channel]: "nightly",
    };
    expect(readMeshBridgeIdentityHeaders((name) => values[name])).toEqual({
      version: "0.10.2", commit: null, builtAt: null, protocol: 1, channel: "source",
    });
    expect(readMeshBridgeIdentityHeaders(() => "<script>")).toBeNull();
  });
});
