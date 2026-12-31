import { required } from "../errors.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";

import { createScoutCommandContext } from "../context.ts";
import {
  computeMeshWarnings,
  detectMeshPeerFingerprintMismatches,
  readMeshTailscaleStatus,
  type MeshDoctorReport,
} from "../../lib/core/mesh/service.ts";
import { renderMeshDoctor, renderMeshStatus } from "../../lib/ui/terminal/mesh.ts";
import { runMeshCommand } from "./mesh.ts";

test("mesh help explains dormant hosts, --all and explicit-name access", async () => {
  const lines: string[] = [];
  const context = createScoutCommandContext({ env: {}, stdout: line => lines.push(line) });
  await runMeshCommand(context, ["--help"]);
  const help = lines.join("\n");
  expect(help).toContain("Hosts unseen for 7 days are dormant: hidden from status, doctor and nodes.");
  expect(help).toContain("Add --all to include them. A dormant host still answers to its name.");
});

describe("mesh subcommand --help", () => {
  test.each([
    [["join", "--help"], "scout mesh join"],
    [["join", "-h"], "scout mesh join"],
    [["leave", "--help"], "scout mesh leave"],
    [["announce", "--help"], "scout mesh announce"],
    [["bind", "--help"], "scout mesh bind"],
    [["bind", "mesh", "--help"], "scout mesh bind"],
    [["discover", "--help"], "scout mesh discover"],
    [["doctor", "--help"], "scout mesh doctor"],
    [["status", "--help"], "scout mesh status"],
    [["nodes", "--help"], "scout mesh nodes"],
    [["ping", "--help"], "scout mesh ping"],
    [["help", "join"], "scout mesh join"],
  ] as const)("prints help for %j without broker calls or mutations", async (argv, expected) => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("help must never make network calls");
    }) as unknown as typeof fetch;

    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const context = createScoutCommandContext({
        env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:1" },
        stdout: line => stdout.push(line),
        stderr: line => stderr.push(line),
      });
      await runMeshCommand(context, [...argv]);
      expect(fetchCalls).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout.join("\n")).toContain(expected);
      expect(stdout.join("\n")).toContain("Usage:");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function baseDoctorReport(overrides: Partial<MeshDoctorReport> = {}): MeshDoctorReport {
  const localNode: NodeDefinition = {
    id: "node-local",
    meshId: "openscout",
    name: "workstation",
    hostName: "workstation.local",
    advertiseScope: "mesh",
    brokerUrl: "http://100.64.0.1:43110",
    registeredAt: 1,
  };
  return {
    brokerUrl: "http://127.0.0.1:43110",
    health: {
      baseUrl: "http://127.0.0.1:43110",
      reachable: true,
      ok: true,
      checkedAt: 1,
      transport: "http",
      socketPath: null,
      socketFallbackError: null,
      nodeId: "node-local",
      meshId: "openscout",
      build: null,
      services: null,
      counts: null,
      error: null,
    },
    localNode,
    meshId: "openscout",
    nodes: { "node-local": localNode },
    tailscale: {
      available: true,
      running: true,
      backendState: "Running",
      health: [],
      peers: [],
      onlineCount: 0,
      probeState: "ok",
      binPath: "tailscale",
      error: null,
    },
    trust: {
      available: true,
      keyId: "11".repeat(32),
      fingerprint: "osc1:1111-2222",
      gateMode: "enforce",
      peerCount: 0,
      pendingEnrollments: 0,
      fingerprintMismatches: [],
      error: null,
    },
    warnings: [],
    envVars: {
      meshId: null,
      meshSeeds: null,
      brokerHost: null,
      brokerPort: null,
      brokerUrl: null,
      advertiseScope: null,
      nodeId: null,
      nodeName: null,
      discoveryIntervalMs: null,
      tailscaleBin: null,
      serviceTailscaleBin: null,
    },
    ...overrides,
  };
}

describe("mesh doctor Tailscale binary diagnostics", () => {
  test("names a missing OPENSCOUT_TAILSCALE_BIN path instead of reporting no peers found", async () => {
    const missingBin = "/nonexistent/tailscale-bin/tailscale";
    const tailscale = await readMeshTailscaleStatus({
      env: { OPENSCOUT_TAILSCALE_BIN: missingBin },
      serviceEnv: null,
      exists: () => false,
    });
    expect(tailscale.available).toBe(false);
    expect(tailscale.probeState).toBe("missing_binary");
    expect(tailscale.binPath).toBe(missingBin);
    expect(tailscale.error).toContain(missingBin);

    const report = baseDoctorReport({
      tailscale,
      envVars: { ...baseDoctorReport().envVars, tailscaleBin: missingBin },
    });
    report.warnings = computeMeshWarnings(report.health, report.localNode, report.nodes, tailscale, report.trust);

    const rendered = renderMeshDoctor(report);
    expect(rendered).toContain("probe failed — missing executable");
    expect(rendered).toContain(missingBin);
    expect(rendered).not.toContain("not available (no peers found)");
    expect(rendered).toContain(`OPENSCOUT_TAILSCALE_BIN: ${missingBin}`);
  });

  test("distinguishes a successful Tailscale probe with 0 peers from a failed probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-ts-zero-peers-"));
    try {
      const fixture = join(dir, "status.json");
      writeFileSync(fixture, JSON.stringify({
        BackendState: "Running",
        Health: [],
        Self: { ID: "self-1", HostName: "workstation", TailscaleIPs: ["100.64.0.1"], Online: true },
        Peer: {},
      }));

      const tailscale = await readMeshTailscaleStatus({
        env: { OPENSCOUT_TAILSCALE_STATUS_JSON: fixture },
        serviceEnv: null,
      });
      expect(tailscale.available).toBe(true);
      expect(tailscale.probeState).toBe("ok");
      expect(tailscale.peers).toEqual([]);

      const report = baseDoctorReport({ tailscale });
      report.warnings = computeMeshWarnings(report.health, report.localNode, report.nodes, tailscale, report.trust);
      const rendered = renderMeshDoctor(report);
      expect(rendered).toContain("Status: running (Running) (0 peers)");
      expect(rendered).toContain("Tailscale probe succeeded with 0 peers");
      expect(rendered).not.toContain("probe failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mesh peer trust fingerprint mismatch diagnostics", () => {
  const peer: TrustedPeerRecord = {
    keyId: "aa".repeat(32),
    publicKey: "pub-old",
    fingerprint: "osc1:aaaa-1111",
    nodeId: "node-build-box",
    label: "build-box",
    tier: "control",
    grantedVia: "sas",
    grantedAt: 1,
  };

  const remoteNode: NodeDefinition = {
    id: "node-build-box",
    meshId: "openscout",
    name: "build-box",
    hostName: "build-box.local",
    advertiseScope: "mesh",
    brokerUrl: "http://100.64.0.2:43110",
    registeredAt: 1,
  };

  test("surfaces both recorded and presented fingerprints when a trusted peer presents a different key", () => {
    const mismatches = detectMeshPeerFingerprintMismatches({
      trustedPeers: [peer],
      remoteNodes: [remoteNode],
      presentedCards: new Map([
        ["node-build-box", { keyId: "bb".repeat(32), fingerprint: "osc1:bbbb-2222", url: remoteNode.brokerUrl }],
      ]),
    });

    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({
      peerLabel: "build-box",
      remoteName: "build-box",
      recordedFingerprint: "osc1:aaaa-1111",
      presentedFingerprint: "osc1:bbbb-2222",
      matchedBy: "nodeId",
    });

    const report = baseDoctorReport({
      nodes: { "node-local": required(baseDoctorReport().localNode, "baseDoctorReport().localNode"), "node-build-box": remoteNode },
      trust: {
        ...baseDoctorReport().trust,
        peerCount: 1,
        fingerprintMismatches: mismatches,
      },
    });
    report.warnings = computeMeshWarnings(report.health, report.localNode, report.nodes, report.tailscale, report.trust);

    for (const rendered of [renderMeshDoctor(report), renderMeshStatus(report)]) {
      expect(rendered).toContain("Fingerprint mismatches:");
      expect(rendered).toContain("Recorded:  osc1:aaaa-1111");
      expect(rendered).toContain("Presented: osc1:bbbb-2222");
      expect(rendered).toContain("recorded osc1:aaaa-1111, presented osc1:bbbb-2222");
    }
  });

  test("matches by normalized peer name and ignores matching or revoked peers", () => {
    const renamedNode: NodeDefinition = { ...remoteNode, id: "node-new-id", name: "Build-Box.local" };
    const byName = detectMeshPeerFingerprintMismatches({
      trustedPeers: [{ ...peer, nodeId: undefined }],
      remoteNodes: [renamedNode],
      presentedCards: new Map([
        ["node-new-id", { keyId: "cc".repeat(32), fingerprint: "osc1:cccc-3333" }],
      ]),
    });
    expect(byName).toHaveLength(1);
    expect(byName[0]?.matchedBy).toBe("name");

    expect(detectMeshPeerFingerprintMismatches({
      trustedPeers: [peer],
      remoteNodes: [remoteNode],
      presentedCards: new Map([
        ["node-build-box", { keyId: peer.keyId, fingerprint: peer.fingerprint }],
      ]),
    })).toEqual([]);

    expect(detectMeshPeerFingerprintMismatches({
      trustedPeers: [{ ...peer, revokedAt: 2 }],
      remoteNodes: [remoteNode],
      presentedCards: new Map([
        ["node-build-box", { keyId: "bb".repeat(32), fingerprint: "osc1:bbbb-2222" }],
      ]),
    })).toEqual([]);
  });
});
