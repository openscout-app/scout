import { describe, expect, test } from "bun:test";
import type { NodeDefinition } from "@openscout/protocol";
import { resolveScoutMachines } from "./machine-selector.ts";

const mini = { id: "arts-mini-openscout", name: "arts-mini", hostName: "arts-mini.local" } as NodeDefinition;
const archie = { id: "archie-openscout", name: "archie", hostName: "archie.local" } as NodeDefinition;

describe("machine selector", () => {
  test("matches id, name, hostname and a short token, case-insensitively", () => {
    for (const ref of ["arts-mini-openscout", "arts-mini", "arts-mini.local", "MINI"]) {
      expect(resolveScoutMachines([mini, archie], ref)).toEqual([mini]);
    }
  });
  test("keeps every ambiguous name/token match distinct; exact ids and names win", () => {
    const other = { ...mini, id: "other-mini-id", name: "other-mini", hostName: "other-mini.local" };
    expect(resolveScoutMachines([mini, other], "mini")).toEqual([mini, other]);
    const sameName = { ...other, name: mini.name, hostName: mini.hostName };
    expect(resolveScoutMachines([mini, sameName], "arts-mini")).toEqual([mini, sameName]);
    expect(resolveScoutMachines([mini, sameName], mini.id)).toEqual([mini]);
    expect(() => resolveScoutMachines([mini], "missing")).toThrow("Unknown machine");
    expect(resolveScoutMachines([mini, { ...other, name: "mini" }], "mini")[0]?.id).toBe(other.id);
  });

  test("matches derived session host labels like laptop-local for laptop-local-openscout", () => {
    const laptop = {
      id: "laptop-local-openscout",
      meshId: "openscout",
      name: "laptop.local",
      hostName: "laptop.local",
    } as NodeDefinition;
    expect(resolveScoutMachines([mini, laptop], "laptop-local")).toEqual([laptop]);
    expect(resolveScoutMachines([mini, laptop], "LAPTOP-LOCAL.")).toEqual([laptop]);
    expect(resolveScoutMachines([mini, laptop], "laptop.local")).toEqual([laptop]);
  });

  test("prefers live nodes over dormant duplicates sharing a name or brokerUrl", () => {
    const now = Date.now();
    const dormantAt = now - 75 * 24 * 60 * 60 * 1000;
    const liveDesktop = {
      id: "desktop-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "https://192.0.2.20:43110",
      lastSeenAt: now - 1_000,
    } as NodeDefinition;
    const dormantDesktop = {
      id: "desktop-local-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "https://192.0.2.20:43110",
      lastSeenAt: dormantAt,
    } as NodeDefinition;
    // Exact derived session label wins directly.
    expect(resolveScoutMachines([dormantDesktop, liveDesktop], "desktop", { now })).toEqual([liveDesktop]);
    // Explicit probe by id or label still selects the dormant node.
    expect(resolveScoutMachines([dormantDesktop, liveDesktop], "desktop-local", { now })).toEqual([dormantDesktop]);
    expect(resolveScoutMachines([dormantDesktop, liveDesktop], "desktop-local-openscout", { now })).toEqual([dormantDesktop]);

    // Same-rank tiebreaker drops dormant duplicates in favor of active nodes.
    const liveAlias = {
      id: "desktop-v2-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "https://192.0.2.21:43110",
      lastSeenAt: now - 1_000,
    } as NodeDefinition;
    expect(resolveScoutMachines([dormantDesktop, liveAlias], "desktop", { now })).toEqual([liveAlias]);
  });
});
