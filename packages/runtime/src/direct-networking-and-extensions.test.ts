import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MachineRecord, NodeDefinition } from "@openscout/protocol";

import { BrokerMachineService, type MachineStore } from "./broker-machine-service.ts";
import { BrokerMeshDiscoveryService } from "./broker-mesh-discovery-service.ts";
import { resolveMeshBridgeExtension } from "./mesh-bridge-extension.ts";
import { directNetworkingEnabled, openScoutNetworkServiceEnvironment } from "./open-scout-network.ts";
import {
  findScoutExtension,
  readScoutExtensionSurface,
  scoutExtensionDigest,
} from "./scout-extensions.ts";
import { readOpenScoutSettings, writeOpenScoutSettings } from "./setup.ts";

let root: string;
const originalEnv: Record<string, string | undefined> = {};

function captureEnv(...keys: string[]): void {
  for (const key of keys) {
    if (!(key in originalEnv)) {
      originalEnv[key] = process.env[key];
    }
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-direct-net-ext-"));
  captureEnv(
    "HOME",
    "OPENSCOUT_SUPPORT_DIRECTORY",
    "OPENSCOUT_CONTROL_HOME",
    "OPENSCOUT_RELAY_HUB",
    "OPENSCOUT_DIRECT_NETWORKING",
    "OPENSCOUT_EXTENSIONS_HOME",
    "SCOUT_HOME",
  );
  process.env.HOME = root;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
  process.env.OPENSCOUT_CONTROL_HOME = join(root, "control");
  process.env.OPENSCOUT_RELAY_HUB = join(root, "relay");
  delete process.env.OPENSCOUT_DIRECT_NETWORKING;
  delete process.env.OPENSCOUT_EXTENSIONS_HOME;
  delete process.env.SCOUT_HOME;
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function createMemoryMachineStore(): MachineStore {
  const map = new Map<string, MachineRecord>();
  return {
    listMachines: () => [...map.values()],
    machine: (id) => map.get(id),
    upsertMachine: (machine) => { map.set(machine.id, machine); },
    deleteMachine: (id) => map.delete(id),
    updateMachineAnnotations: (id, input) => {
      const existing = map.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...input };
      map.set(id, updated);
      return updated;
    },
  };
}

function createExtensionFixture(
  verb: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): { env: NodeJS.ProcessEnv; dir: string; extensionsRoot: string } {
  const extensionsRoot = join(root, "extensions");
  const dir = join(extensionsRoot, verb);
  mkdirSync(join(dir, "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "bin", `scout-${verb}`), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(full, content, { mode: 0o600 });
  }
  writeFileSync(join(dir, "extension.json"), JSON.stringify(manifest), { mode: 0o600 });
  chmodSync(extensionsRoot, 0o700);
  chmodSync(dir, 0o700);
  return {
    extensionsRoot,
    dir,
    env: {
      ...process.env,
      HOME: root,
      OPENSCOUT_EXTENSIONS_HOME: extensionsRoot,
    },
  };
}

describe("direct networking boundary", () => {
  test("defaults fresh hosts to hosted-first (direct networking off), honors legacy opt-in and env overrides", async () => {
    const defaults = await readOpenScoutSettings();
    expect(defaults.network.directNetworking.enabled).toBe(false);
    expect(directNetworkingEnabled()).toBe(false);

    // Raw legacy settings.json with discoveryEnabled=true and no directNetworking field stays opted in,
    // even across unrelated writeOpenScoutSettings() calls.
    mkdirSync(join(root, "support"), { recursive: true });
    writeFileSync(
      join(root, "support", "settings.json"),
      JSON.stringify({ network: { openScoutNetwork: { discoveryEnabled: true } } }),
      "utf8",
    );
    expect(directNetworkingEnabled()).toBe(true);
    const afterUnrelatedWrite = await writeOpenScoutSettings({
      voice: { realtimeEnabled: true },
    });
    expect(afterUnrelatedWrite.network.directNetworking.enabled).toBe(true);
    expect(directNetworkingEnabled()).toBe(true);

    // Explicit directNetworking.enabled=false stored by writeOpenScoutSettings takes precedence over legacy discoveryEnabled.
    await writeOpenScoutSettings({
      network: {
        openScoutNetwork: { discoveryEnabled: true },
        directNetworking: { enabled: false },
      },
    });
    expect(directNetworkingEnabled()).toBe(false);

    // Service environment does not inject OPENSCOUT_PAIRING_RELAY_URL so it never overrides explicit pairing config.json.
    await writeOpenScoutSettings({
      network: {
        openScoutNetwork: { discoveryEnabled: false, keepPairingRelayRunning: true },
      },
    });
    expect(openScoutNetworkServiceEnvironment({}).OPENSCOUT_PAIRING_RELAY_URL).toBeUndefined();
    expect(openScoutNetworkServiceEnvironment({}).OPENSCOUT_MESH_RENDEZVOUS_URL).toBeUndefined();

    await writeOpenScoutSettings({
      network: {
        directNetworking: { enabled: true },
      },
    });
    expect(directNetworkingEnabled()).toBe(true);
    expect(directNetworkingEnabled({ OPENSCOUT_DIRECT_NETWORKING: "0" })).toBe(false);
    expect(directNetworkingEnabled({ OPENSCOUT_DIRECT_NETWORKING: "1" })).toBe(true);
  });

  test("BrokerMachineService keeps passive local roster when direct discovery is disabled", async () => {
    const localNode: NodeDefinition = {
      id: "local-node",
      meshId: "openscout",
      name: "workstation",
      hostName: "workstation.local",
      advertiseScope: "local",
      registeredAt: Date.now(),
    };
    const service = new BrokerMachineService({
      store: createMemoryMachineStore(),
      nodes: () => ({ [localNode.id]: localNode }),
      localNodeId: localNode.id,
      localHostName: "workstation.local",
      directDiscoveryEnabled: () => false,
    });

    const report = await service.list({ refresh: true });
    expect(report.sources.tailscale).toEqual({
      available: false,
      running: false,
      backendState: null,
      peerCount: 0,
    });
    expect(report.sources.lan).toEqual({
      scannedAt: null,
      mdnsEnabled: false,
      serviceCount: 0,
      neighborCount: 0,
    });
    expect(report.machines.some((m) => m.isSelf)).toBe(true);
  });

  test("display reads share a durable roster during discovery and a forced scan follows it once", async () => {
    const store = createMemoryMachineStore();
    const saved = {
      id: "saved", name: "saved", pinned: true, identityKeys: [], lastSeenAt: Date.now(),
    } as unknown as MachineRecord;
    store.upsertMachine(saved);
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const attempts: boolean[] = [];
    let now = 1_000;
    const service = new BrokerMachineService({
      store, nodes: () => ({}), localNodeId: "self", now: () => now,
      directDiscoveryEnabled: () => false,
      collect: async (options) => {
        expect(options?.includeDirectDiscovery).toBe(false);
        attempts.push(options?.refresh ?? false);
        started.resolve();
        await gate.promise;
        return [];
      },
    });

    const first = await Promise.all([service.list(), service.list()]);
    expect(first[0]).toMatchObject({ machines: [saved], refreshing: true, stale: true, observedAt: null });
    expect(first[1]).toEqual(first[0]);
    await started.promise;
    service.annotate(saved.id, { displayName: "renamed" });
    expect((await service.list()).machines[0]?.displayName).toBe("renamed");
    const waiting = service.list({ wait: true });
    const forced = [service.scan({ refresh: true }), service.list({ refresh: true })];
    expect(attempts).toHaveLength(1);
    gate.resolve();
    expect((await waiting).observedAt).toBe(now);
    await Promise.all(forced);
    // Neither the passive nor the explicit pass may enable direct discovery.
    expect(attempts).toEqual([false, false]);
    expect((await service.list()).machines[0]?.displayName).toBe("renamed");
    now += 30_000;
    expect(await service.list()).toMatchObject({ refreshing: true, stale: true, observedAt: 1_000 });
    expect((await service.list({ wait: true })).observedAt).toBe(now);
    expect(attempts).toHaveLength(3);
    service.forget(saved.id);
    expect((await service.list()).machines).toEqual([]);
    await service.list({ wait: true });
  });

  test("BrokerMeshDiscoveryService skips candidate probing when direct discovery is off while refreshing liveness only on authoritative syncs", async () => {
    let discoverCalls = 0;
    let clock = 1_000_000;
    let authoritative = true;
    const fetchedPeerUrls: string[] = [];
    const upsertedAgents: string[] = [];
    const onlineNotifications: string[] = [];
    const nodes: Record<string, NodeDefinition> = {
      "trusted-peer-1": {
        id: "trusted-peer-1",
        meshId: "openscout",
        name: "peer-host",
        advertiseScope: "mesh",
        brokerUrl: "https://peer.example.test:43110",
        registeredAt: clock,
        lastSeenAt: clock,
      },
    };

    const service = new BrokerMeshDiscoveryService({
      nodeId: "local-node",
      brokerUrl: "http://127.0.0.1:43110",
      defaultPort: 43110,
      meshId: "openscout",
      seedUrls: [],
      nodeLocalProductAgentIds: new Set(),
      runtime: {
        snapshot: () => ({
          nodes: { ...nodes },
          actors: {},
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
          bindings: {},
          collaboration: {},
        }),
        agent: () => undefined,
      },
      upsertNode: async (node) => { nodes[node.id] = node; },
      upsertAgent: async (agent) => { upsertedAgents.push(agent.id); },
      notifyPeerOnline: (id) => { onlineNotifications.push(id); },
      trustedPeerNodeIds: () => new Set(["trusted-peer-1"]),
      directDiscoveryEnabled: () => false,
      now: () => clock,
      discoverNodes: async () => {
        discoverCalls += 1;
        return { discovered: [], probes: ["https://probe.example.test"] };
      },
      fetchPeerAgents: async (url) => {
        fetchedPeerUrls.push(url);
        if (!authoritative) {
          return { authoritative: false, agents: [] };
        }
        return {
          authoritative: true,
          agents: [
            {
              id: "remote-agent-1",
              kind: "agent",
              displayName: "Remote Agent",
              handle: "remote-agent",
              labels: [],
              metadata: {},
              agentClass: "general",
              capabilities: [],
              wakePolicy: "on_demand",
              homeNodeId: "trusted-peer-1",
              authorityNodeId: "trusted-peer-1",
              advertiseScope: "mesh",
            },
          ],
        };
      },
    });

    const r1 = await service.discoverPeers();
    expect(discoverCalls).toBe(0);
    expect(r1).toEqual({ discovered: [], probes: [] });
    expect(fetchedPeerUrls).toEqual(["https://peer.example.test:43110"]);
    expect(upsertedAgents).toEqual(["remote-agent-1"]);

    // Advance past 24 hours with authoritative syncs at 23h and 25h: peer liveness stays fresh.
    clock += 23 * 60 * 60 * 1000;
    await service.discoverPeers();
    expect(nodes["trusted-peer-1"]!.lastSeenAt).toBe(clock);

    clock += 2 * 60 * 60 * 1000;
    await service.discoverPeers();
    expect(fetchedPeerUrls).toHaveLength(3);
    expect(nodes["trusted-peer-1"]!.lastSeenAt).toBe(clock);
    const lastHealthySeenAt = clock;
    const healthyNotifications = onlineNotifications.length;

    // Non-authoritative failure (e.g. HTTP 403/503/malformed JSON) must NOT renew liveness or notify online.
    authoritative = false;
    clock += 60 * 60 * 1000;
    await service.discoverPeers();
    expect(nodes["trusted-peer-1"]!.lastSeenAt).toBe(lastHealthySeenAt);
    expect(onlineNotifications).toHaveLength(healthyNotifications);
  });

  test("disabling direct networking does not refuse the mesh-bridge extension", () => {
    const fixture = createExtensionFixture("mesh", {
      api: 1,
      command: "bin/scout-mesh",
      version: "0.4.0",
    });
    const envWithDirectOff = { ...fixture.env, OPENSCOUT_DIRECT_NETWORKING: "0" };
    expect(directNetworkingEnabled(envWithDirectOff)).toBe(false);
    expect(resolveMeshBridgeExtension(envWithDirectOff).state).toBe("ready");
  });
});

describe("extension app.surfaces contract", () => {
  test("validates settings/nav surfaces, reads HTML at trust time, and hashes surface bytes", () => {
    const fixture = createExtensionFixture(
      "sample",
      {
        api: 1,
        command: "bin/scout-sample",
        version: "1.0.0",
        summary: "Sample extension",
        app: {
          version: 1,
          surfaces: [
            {
              id: "settings-panel",
              title: "Sample Settings",
              placement: "settings",
              group: "Reach",
              entry: "web/settings.html",
            },
            {
              id: "overview",
              title: "Sample Overview",
              placement: "nav",
              entry: "web/overview.html",
            },
          ],
        },
      },
      {
        "web/settings.html": "<!doctype html><p>v1</p>",
        "web/overview.html": "<!doctype html><p>overview</p>",
      },
    );

    const ext = findScoutExtension("sample", fixture.env);
    expect(ext?.refused).toBeUndefined();
    expect(ext?.app?.version).toBe(1);
    expect(ext?.app?.surfaces.map((s) => ({ id: s.id, placement: s.placement, entryRelative: s.entryRelative }))).toEqual([
      { id: "settings-panel", placement: "settings", entryRelative: "web/settings.html" },
      { id: "overview", placement: "nav", entryRelative: "web/overview.html" },
    ]);

    const loaded = readScoutExtensionSurface("sample", "settings-panel", fixture.env);
    expect(loaded?.html).toBe("<!doctype html><p>v1</p>");

    const digestBefore = scoutExtensionDigest(ext!);
    writeFileSync(join(fixture.dir, "web/settings.html"), "<!doctype html><p>v2</p>", { mode: 0o600 });
    const digestAfter = scoutExtensionDigest(ext!);
    expect(digestAfter).not.toBe(digestBefore);

    // Re-resolution at read time blocks removed extensions even if caller cached metadata.
    writeFileSync(join(fixture.dir, "extension.json"), JSON.stringify({ disabled: true }), { mode: 0o600 });
    expect(readScoutExtensionSurface("sample", "settings-panel", fixture.env)).toBeUndefined();
  });

  test("refuses unsupported app version, unsupported placement, path traversal, and escaping symlinks", () => {
    const badVersion = createExtensionFixture("badver", {
      api: 1,
      command: "bin/scout-badver",
      app: { version: 2, surfaces: [{ id: "s", title: "S", placement: "settings", entry: "web/a.html" }] },
    }, { "web/a.html": "<p>hi</p>" });
    expect(findScoutExtension("badver", badVersion.env)?.refusalReason).toBe("incompatible");

    const badPlacement = createExtensionFixture("badplace", {
      api: 1,
      command: "bin/scout-badplace",
      app: { version: 1, surfaces: [{ id: "s", title: "S", placement: "slot", entry: "web/a.html" }] },
    }, { "web/a.html": "<p>hi</p>" });
    expect(findScoutExtension("badplace", badPlacement.env)?.refusalReason).toBe("incompatible");

    const traversal = createExtensionFixture("badpath", {
      api: 1,
      command: "bin/scout-badpath",
      app: { version: 1, surfaces: [{ id: "s", title: "S", placement: "settings", entry: "../outside.html" }] },
    });
    expect(findScoutExtension("badpath", traversal.env)?.refusalReason).toBe("refused");

    const outsideFile = join(root, "outside.html");
    writeFileSync(outsideFile, "<p>secret</p>", { mode: 0o600 });
    const symlinked = createExtensionFixture("badlink", {
      api: 1,
      command: "bin/scout-badlink",
      app: { version: 1, surfaces: [{ id: "s", title: "S", placement: "settings", entry: "web/escape.html" }] },
    });
    mkdirSync(join(symlinked.dir, "web"), { recursive: true, mode: 0o700 });
    symlinkSync(outsideFile, join(symlinked.dir, "web/escape.html"));
    expect(findScoutExtension("badlink", symlinked.env)?.refusalReason).toBe("refused");
  });

  test("validates mcp server args and mcp-app ui:// surfaces, and refuses malformed mcp metadata", () => {
    const validMcpApp = createExtensionFixture("floor", {
      api: 1,
      command: "bin/scout-floor",
      version: "0.1.0",
      mcp: { args: ["mcp", "--readonly"] },
      app: {
        version: 1,
        surfaces: [
          {
            id: "floor",
            title: "Floor",
            placement: "nav",
            kind: "mcp-app",
            resourceUri: "ui://floor/room.html",
          },
        ],
      },
    });

    const ext = findScoutExtension("floor", validMcpApp.env);
    expect(ext?.refused).toBeUndefined();
    expect(ext?.mcp).toEqual({ args: ["mcp", "--readonly"] });
    expect(ext?.app?.surfaces[0]).toMatchObject({
      id: "floor",
      title: "Floor",
      placement: "nav",
      kind: "mcp-app",
      resourceUri: "ui://floor/room.html",
    });
    expect(readScoutExtensionSurface("floor", "floor", validMcpApp.env)).toBeUndefined();
    expect(scoutExtensionDigest(ext!)).toHaveLength(64);

    const missingMcp = createExtensionFixture("nomcp", {
      api: 1,
      command: "bin/scout-nomcp",
      app: {
        version: 1,
        surfaces: [{ id: "room", title: "Room", placement: "nav", kind: "mcp-app", resourceUri: "ui://nomcp/room.html" }],
      },
    });
    expect(findScoutExtension("nomcp", missingMcp.env)?.refusalReason).toBe("corrupt");

    const badShellArgs = createExtensionFixture("badargs", {
      api: 1,
      command: "bin/scout-badargs",
      mcp: { args: ["mcp; rm -rf /"] },
    });
    expect(findScoutExtension("badargs", badShellArgs.env)?.refusalReason).toBe("corrupt");

    const badUri = createExtensionFixture("baduri", {
      api: 1,
      command: "bin/scout-baduri",
      mcp: { args: ["mcp"] },
      app: {
        version: 1,
        surfaces: [{ id: "room", title: "Room", placement: "nav", kind: "mcp-app", resourceUri: "https://example.com/app.html" }],
      },
    });
    expect(findScoutExtension("baduri", badUri.env)?.refusalReason).toBe("corrupt");

    const traversalUri = createExtensionFixture("travuri", {
      api: 1,
      command: "bin/scout-travuri",
      mcp: { args: ["mcp"] },
      app: {
        version: 1,
        surfaces: [{ id: "room", title: "Room", placement: "nav", kind: "mcp-app", resourceUri: "ui://travuri/../escape.html" }],
      },
    });
    expect(findScoutExtension("travuri", traversalUri.env)?.refusalReason).toBe("corrupt");

    const badKind = createExtensionFixture("badkind", {
      api: 1,
      command: "bin/scout-badkind",
      mcp: { args: ["mcp"] },
      app: {
        version: 1,
        surfaces: [{ id: "room", title: "Room", placement: "nav", kind: "react-bundle", resourceUri: "ui://badkind/room.html" }],
      },
    });
    expect(findScoutExtension("badkind", badKind.env)?.refusalReason).toBe("incompatible");
  });
});
