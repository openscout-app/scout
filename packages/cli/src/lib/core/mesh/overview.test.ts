import { describe, expect, test } from "bun:test";
import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import type { MeshNodeStateReport } from "@openscout/runtime/mesh";
import { loadScoutMeshOverview, renderScoutMeshOverviewLines } from "./overview.ts";
import type { ScoutRecentDeps } from "./recent.ts";

const mini = { id: "arts-mini-openscout", meshId: "openscout", name: "arts-mini", brokerUrl: "http://mini:43110" } as NodeDefinition;
const archie = { id: "archie-openscout", meshId: "openscout", name: "archie", brokerUrl: "http://archie:43110" } as NodeDefinition;
const hutch = { id: "hutch-openscout", meshId: "openscout", name: "hutch", brokerUrl: "http://hutch:43110" } as NodeDefinition;

function report(node: NodeDefinition, extra: Partial<MeshNodeStateReport> = {}): MeshNodeStateReport {
  return {
    kind: "mesh-node-state", version: 1, nodeId: node.id, name: node.name, hostName: null, meshId: "openscout",
    capabilities: [], observedAt: 1,
    workload: { total: 1, working: 0, available: 1, offline: 0, truncated: false },
    roster: [], sessions: { total: 0, truncated: false, items: [] },
    work: { total: 0, running: 0, truncated: false, items: [] },
    ...extra,
  };
}

function deps(peers: Record<string, MeshNodeStateReport | Error>): ScoutRecentDeps {
  return {
    timeoutMs: 50,
    readLocal: async (path) => {
      if (path === "/v1/node") return mini;
      if (path === "/v1/mesh/nodes") return { [archie.id]: archie, [hutch.id]: hutch };
      if (path === "/v1/mesh/node-state") return report(mini, { workload: { total: 3, working: 2, available: 0, offline: 1, truncated: false } });
      throw new Error(path);
    },
    peerFetch: async (url) => {
      const answer = peers[url];
      if (!answer || answer instanceof Error) throw answer ?? new Error("refused");
      return Response.json(answer);
    },
  };
}

describe("mesh overview", () => {
  test("names each machine by its --on label, lists projects, and gives the exact ask", async () => {
    const overview = await loadScoutMeshOverview({}, deps({
      "http://archie:43110": report(archie, {
        projects: { total: 2, truncated: false, items: [
          { root: "/home/guest/renders/arsenal-x", name: "arsenal-x", agents: 1, liveSessions: 1 },
          { root: "/home/guest/dev/peal", name: "peal", agents: 1, liveSessions: 0 },
        ] },
      }),
      "http://hutch:43110": new Error("node-state HTTP 403 (denied or unsupported)"),
    }));

    expect(overview.machines.map((machine) => [machine.host, machine.local, machine.reach])).toEqual([
      ["arts-mini", true, "answering"],
      ["archie", false, "answering"],
      ["hutch", false, "no_answer"],
    ]);
    const archieRow = overview.machines[1]!;
    if (archieRow.reach !== "answering") throw new Error("archie should answer");
    expect(archieRow.startWork).toBe('scout ask --on archie --project /home/guest/renders/arsenal-x --harness codex "<brief>"');
    const hutchRow = overview.machines[2]!;
    if (hutchRow.reach !== "no_answer") throw new Error("hutch should not answer");
    expect(hutchRow.next).toBe("scout mesh doctor");

    const lines = renderScoutMeshOverviewLines(overview);
    expect(lines[0]).toBe("arts-mini (this machine): 2 working");
    expect(lines[1]).toBe("archie: quiet · projects: arsenal-x, peal");
    expect(lines[2]).toContain("hutch: no answer");
    expect(lines.at(-1)).toContain("Never ssh in");
  });

  test("shows each machine's load, recent memory pressure, disk and heavy work", async () => {
    const overview = await loadScoutMeshOverview({ machine: "archie", askCheck: false }, deps({
      "http://archie:43110": report(archie, { machine: {
        observedAt: 1_000_000,
        cpu: { cores: 10, load: [28.02, 20, 14] },
        memory: { totalBytes: 1, pressure: "normal", availablePercent: 63, swapUsedBytes: 0, recent: { pressure: "critical", lastAt: 880_000 } },
        disk: { freeBytes: 16 * 1024 ** 3, totalBytes: 228 * 1024 ** 3 },
        work: [{ tool: "xcodebuild", harness: "claude", projectRoot: "/code/web-app", cores: 5.2, memoryBytes: 1, runningForMs: 1 }],
      } }),
    }));
    expect(renderScoutMeshOverviewLines(overview)[0]).toBe("archie: quiet · load 28.0 on 10 cores · memory normal now, critical 2 min ago"
      + " · 16 GB disk free · running xcodebuild 5.2 cores (web-app)");
  });

  test("a machine with a key on hold says so once, with the commands, and asks are not blocked", async () => {
    const box = { id: "box-node", meshId: "openscout", name: "box", brokerUrl: "http://box:43110" } as NodeDefinition;
    const key = (keyId: string, fingerprint: string): TrustedPeerRecord => ({
      keyId, publicKey: `public-${keyId}`, fingerprint, nodeId: box.id, label: "box", tier: "control", grantedVia: "sas", grantedAt: 1,
    });
    const inUse = key("1".repeat(64), "osc1:1111-1111");
    const held = { ...key("0".repeat(64), "osc1:0000-0000"), hold: { at: 1, inUseKeyId: inUse.keyId, reason: "presented-other-key" as const } };
    const overview = await loadScoutMeshOverview({}, {
      timeoutMs: 50,
      readLocal: async (path) => {
        if (path === "/v1/node") return mini;
        if (path === "/v1/mesh/nodes") return { [box.id]: box };
        if (path === "/v1/mesh/node-state") return report(mini);
        if (path === "/v1/trust/peers") return { peers: [inUse], held: [held] };
        throw new Error(path);
      },
      peerFetch: async () => Response.json(report(box)),
    });

    const row = overview.machines.find((machine) => machine.host === "box")!;
    if (row.reach !== "answering") throw new Error("box should answer");
    expect(row.ask).toEqual({ status: "ready" });
    expect(row.heldKeys).toEqual([{
      keyId: held.keyId,
      fingerprint: held.fingerprint,
      inUseKeyId: inUse.keyId,
      revoke: "scout mesh revoke osc1:0000-0000",
      restore: "scout mesh restore osc1:0000-0000",
    }]);
    expect(overview.machines.find((machine) => machine.local)?.heldKeys).toBeUndefined();
    expect(renderScoutMeshOverviewLines(overview)).toContain(
      "box: quiet · one key works and is in use, the other (osc1:0000-0000) is on hold. Check it? `scout mesh revoke osc1:0000-0000` drops it; `scout mesh restore osc1:0000-0000` puts it back",
    );
  });

  test("the ask check runs beside the state read, and only for machines that are read", async () => {
    const archieOnly = deps({ [archie.brokerUrl!]: report(archie) });
    const started: string[] = [];
    let askStarted!: () => void;
    const asked = new Promise<void>((resolve) => { askStarted = resolve; });
    const overview = await loadScoutMeshOverview({}, {
      ...archieOnly,
      timeoutMs: 1_000,
      peerFetch: async (url, path) => {
        started.push(`${url}${path}`);
        if (url !== archie.brokerUrl) throw new Error("refused");
        if (path === "/v1/mesh/observers") { askStarted(); return Response.json({}); }
        // Answers only once the ask check has been sent, so checks after reads would time out here.
        await asked;
        return Response.json(report(archie));
      },
      readLocal: async (path, signal) => path === "/v1/trust/peers"
        ? { peers: [], held: [] }
        : archieOnly.readLocal!(path, signal),
    });
    expect(overview.machines.map((machine) => [machine.host, machine.reach, "ask" in machine ? machine.ask : undefined])).toEqual([
      [mini.name, "answering", undefined],
      [archie.name, "answering", { status: "ready" }],
      [hutch.name, "no_answer", undefined],
    ]);
    expect(started.filter((url) => url.endsWith("/v1/mesh/observers")).sort())
      .toEqual([archie, hutch].map((node) => `${node.brokerUrl}/v1/mesh/observers`));

    started.length = 0;
    await loadScoutMeshOverview({ askCheck: false }, { ...archieOnly, peerFetch: async (url, path) => {
      started.push(path);
      return archieOnly.peerFetch!(url, path);
    } });
    expect(started).not.toContain("/v1/mesh/observers");
  });

  test("an older peer without a project list says unknown, not empty", async () => {
    const overview = await loadScoutMeshOverview({ machine: "archie" }, deps({ "http://archie:43110": report(archie) }));
    const row = overview.machines[0]!;
    if (row.reach !== "answering") throw new Error("archie should answer");
    expect(row.projects).toBeUndefined();
    expect(row.startWork).toContain("--project <path on archie>");
  });

  test("never reports quiet when running work or working sessions exist despite workload.working === 0", async () => {
    const overview = await loadScoutMeshOverview({ machine: "archie" }, deps({
      "http://archie:43110": report(archie, {
        workload: { total: 4, working: 0, available: 4, offline: 0, truncated: false },
        sessions: {
          total: 2,
          truncated: false,
          items: [
            { id: "ep-1", agentId: "session-cardless-1", harness: "claude", transport: "claude_stream_json", state: "working", sessionId: "s1", projectRoot: "/repo" },
          ],
        },
        work: { total: 3, running: 3, truncated: false, items: [] },
      }),
    }));

    const row = overview.machines[0]!;
    if (row.reach !== "answering") throw new Error("archie should answer");
    expect(row.activity.working).toBe(3);
    expect(renderScoutMeshOverviewLines(overview)[0]).toBe("archie: 3 working · 2 live sessions");
  });

  test("resolves derived host labels like laptop-local and avoids dormant duplicate collisions", async () => {
    const now = Date.now();
    const laptop = {
      id: "laptop-local-openscout",
      meshId: "openscout",
      name: "laptop.local",
      hostName: "laptop.local",
      brokerUrl: "http://laptop.test:43110",
      lastSeenAt: now - 1_000,
    } as NodeDefinition;
    const liveDesktop = {
      id: "desktop-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "http://desktop.test:43110",
      lastSeenAt: now - 1_000,
    } as NodeDefinition;
    const dormantDesktop = {
      id: "desktop-local-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "http://desktop-old.test:43110",
      lastSeenAt: now - 75 * 24 * 60 * 60 * 1000,
    } as NodeDefinition;

    const customDeps: ScoutRecentDeps = {
      timeoutMs: 50,
      readLocal: async (path) => {
        if (path === "/v1/node") return mini;
        if (path === "/v1/mesh/nodes") {
          return {
            [laptop.id]: laptop,
            [liveDesktop.id]: liveDesktop,
            [dormantDesktop.id]: dormantDesktop,
          };
        }
        if (path === "/v1/mesh/node-state") return report(mini);
        throw new Error(path);
      },
      peerFetch: async (url) => {
        if (url === "http://laptop.test:43110") return Response.json(report(laptop));
        if (url === "http://desktop.test:43110") return Response.json(report(liveDesktop));
        throw new Error(`unexpected peer probe: ${url}`);
      },
    };

    const laptopOverview = await loadScoutMeshOverview({ machine: "laptop-local", askCheck: false }, customDeps);
    expect(laptopOverview.machines.map((m) => [m.host, m.nodeId, m.reach])).toEqual([
      ["laptop-local", laptop.id, "answering"],
    ]);

    const desktopOverview = await loadScoutMeshOverview({ machine: "desktop", askCheck: false }, customDeps);
    expect(desktopOverview.machines.map((m) => [m.host, m.nodeId, m.reach])).toEqual([
      ["desktop", liveDesktop.id, "answering"],
    ]);
  });

  test("requireUnique and skipStale avoid probing unmatched, ambiguous, or stale peers", async () => {
    const peerProbes: string[] = [];
    const localReads: string[] = [];
    const now = Date.now();
    const nodeA = { id: "alpha-openscout", name: "alpha-box", hostName: "alpha-box.local", brokerUrl: "http://alpha.test:43110", lastSeenAt: now } as NodeDefinition;
    const nodeB = { id: "beta-openscout", name: "beta-box", hostName: "beta-box.local", brokerUrl: "http://beta.test:43110", lastSeenAt: now } as NodeDefinition;
    const staleVm = { id: "scout-vm-openscout", name: "scout-vm", hostName: "scout-vm", brokerUrl: "http://stale.test:43110", lastSeenAt: now - 5 * 24 * 60 * 60 * 1000 } as NodeDefinition;
    const uniqueDeps: ScoutRecentDeps = {
      timeoutMs: 50,
      readLocal: async (path) => {
        localReads.push(path);
        if (path === "/v1/node") return nodeA;
        if (path === "/v1/mesh/nodes") return { [nodeA.id]: nodeA, [nodeB.id]: nodeB, [staleVm.id]: staleVm };
        if (path === "/v1/mesh/node-state") return report(nodeA);
        throw new Error(`unexpected local read: ${path}`);
      },
      peerFetch: async (url) => {
        peerProbes.push(url);
        return Response.json(report(nodeB));
      },
    };

    const ambiguous = await loadScoutMeshOverview({ machine: "box", requireUnique: true, skipStale: true }, uniqueDeps);
    expect(ambiguous.machines).toEqual([]);
    expect(peerProbes).toEqual([]);
    expect(localReads).not.toContain("/v1/trust/peers");

    const unmatched = await loadScoutMeshOverview({ machine: "nonexistent", requireUnique: true, skipStale: true }, uniqueDeps);
    expect(unmatched.machines).toEqual([]);
    expect(peerProbes).toEqual([]);

    const staleHit = await loadScoutMeshOverview({ machine: "scout", requireUnique: true, skipStale: true }, uniqueDeps);
    expect(staleHit.machines).toHaveLength(1);
    expect(staleHit.machines[0]?.reach).toBe("no_answer");
    expect(peerProbes).toEqual([]);
  });
});
