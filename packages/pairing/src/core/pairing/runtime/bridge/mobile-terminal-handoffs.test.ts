import { describe, expect, test } from "bun:test";

import type { RexHostStatus } from "@openscout/runtime/setup";

import {
  buildMobileTerminalHandoffs,
  readMobileTerminalHandoffs,
  rexHandoffOffered,
} from "./mobile-terminal-handoffs.ts";

const RUNNING: RexHostStatus = {
  installed: true,
  running: true,
  server: {
    version: "1.0.1",
    apiRevision: 31,
    sessions: 3,
    tailscale: {
      state: "running",
      running: true,
      allowTailnetMembers: false,
      loginName: "you@example.com",
      tailnetName: "example.com",
      dnsName: "rex-host.example.ts.net",
      httpsUrl: "https://rex-host.example.ts.net",
    },
    pairing: null,
    listeners: [{ transport: "unix", admission: "peer_credentials" }],
  },
  remoteClients: [{ kind: "app", platform: "macos", transport: "tailscale", sessions: 2 }],
  tailnetDevices: { audience: "you", total: 41, online: 10 },
};

const STOPPED: RexHostStatus = { installed: true, running: false, server: null, remoteClients: [], tailnetDevices: null };

describe("terminal handoffs", () => {
  test("Rex is offered only when the operator turned it on", () => {
    expect(rexHandoffOffered({})).toBe(false);
    expect(rexHandoffOffered({ rexHandoff: "off" })).toBe(false);
    expect(rexHandoffOffered({ rexHandoff: "on" })).toBe(true);
  });

  test("offers a running Rex with its reach and address, without names or logins", () => {
    const result = buildMobileTerminalHandoffs({ offered: true, rex: RUNNING });
    expect(result).toEqual({
      handoffs: [{
        kind: "rex",
        version: "1.0.1",
        sessions: 3,
        reach: { via: "tailnet", audience: "you", devices: 41, online: 10 },
        address: "https://rex-host.example.ts.net",
      }],
    });
    expect(JSON.stringify(result)).not.toContain("you@example.com");
  });

  test("offers a local-only Rex without a tailnet address", () => {
    const local: RexHostStatus = { ...RUNNING, server: { ...RUNNING.server!, tailscale: null }, tailnetDevices: null };
    expect(buildMobileTerminalHandoffs({ offered: true, rex: local }).handoffs).toEqual([
      { kind: "rex", version: "1.0.1", sessions: 3, reach: { via: "local" }, address: null },
    ]);
  });

  test("offers nothing when Rex is off in Scout or not running", () => {
    expect(buildMobileTerminalHandoffs({ offered: false, rex: RUNNING })).toEqual({ handoffs: [] });
    expect(buildMobileTerminalHandoffs({ offered: true, rex: STOPPED })).toEqual({ handoffs: [] });
  });

  test("does not read Rex at all while the handoff is off", async () => {
    let reads = 0;
    const result = await readMobileTerminalHandoffs({
      loadConfig: () => ({}),
      readRex: async () => {
        reads += 1;
        return RUNNING;
      },
    });
    expect(result).toEqual({ handoffs: [] });
    expect(reads).toBe(0);
  });

  test("reads Rex once the operator turned it on", async () => {
    const result = await readMobileTerminalHandoffs({
      loadConfig: () => ({ rexHandoff: "on" }),
      readRex: async () => RUNNING,
    });
    expect(result.handoffs.map((handoff) => handoff.kind)).toEqual(["rex"]);
  });
});
