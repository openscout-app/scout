import { describe, expect, test } from "bun:test";
import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type NodeDefinition,
  type ObservedSessionBrief,
  type ObservedSessionRadar,
  type ObservedSessionRadarRow,
  type TrustedPeerRecord,
} from "@openscout/protocol";
import { PeerTlsPinError } from "@openscout/runtime/mesh-peer-client";

import { CONTROL_PROBE_PATH } from "./access.ts";
import {
  ALL_HOSTS_RADAR_DEFAULT_LIMIT,
  MESH_SESSION_BRIEF_PATH,
  MESH_SESSION_RADAR_PATH,
  parseCanonicalSessionRef,
  readObservedSessionBriefOnMachine,
  readObservedSessionRadarAllHosts,
  readObservedSessionRadarOnMachine,
} from "./session-brief.ts";

const LOCAL_NODE: NodeDefinition = {
  id: "local-box-openscout",
  meshId: "openscout",
  name: "local-box",
  hostName: "local-box",
  advertiseScope: "mesh",
  brokerUrl: "http://127.0.0.1:43110",
  capabilities: ["broker", "mesh"],
  registeredAt: 1,
};

const REMOTE_NODE: NodeDefinition = {
  id: "remote-box-openscout",
  meshId: "openscout",
  name: "remote-box",
  hostName: "remote-box.local",
  advertiseScope: "mesh",
  brokerUrl: "http://remote-box:43110",
  capabilities: ["broker", "mesh"],
  registeredAt: 1,
};

const INVENTORY = {
  localNode: LOCAL_NODE,
  knownNodes: { [REMOTE_NODE.id]: REMOTE_NODE },
};

function sampleRadar(nodeId: string): ObservedSessionRadar {
  return {
    schema: OBSERVED_SESSION_RADAR_SCHEMA,
    nodeId,
    scannedAt: 1_000,
    availability: "available",
    totalMatched: 1,
    truncated: false,
    sessions: [],
  };
}

function sampleBrief(nodeId: string): ObservedSessionBrief {
  return {
    schema: OBSERVED_SESSION_BRIEF_SCHEMA,
    identity: { nodeId, harness: "claude", nativeSessionId: "sess-1" },
    links: [],
    title: "Demo",
    cwd: "/workspace/app",
    activity: { state: "idle", lastActivityAt: 1_000, ageSeconds: 10, activeTool: null },
    workspace: {
      available: false,
      repoRoot: null,
      repoName: null,
      branch: null,
      headCommit: null,
      dirtyFiles: [],
      changedCount: 0,
      ahead: null,
      behind: null,
    },
    goal: "Check peer brief",
    latestIntent: "Ready",
    recentActions: [],
    touchedFiles: [],
    blockers: [],
    coverage: {
      transcriptBytes: 100,
      headTailTruncated: false,
      gitAvailable: false,
      redacted: true,
      scannedAt: 1_000,
    },
  };
}

describe("parseCanonicalSessionRef", () => {
  test("parses <nodeId>/<harness>/<nativeSessionId> and ignores paths or plain refs", () => {
    expect(parseCanonicalSessionRef("remote-box-openscout/claude/abc-123")).toEqual({
      nodeId: "remote-box-openscout",
      harness: "claude",
      nativeSessionId: "abc-123",
    });
    expect(parseCanonicalSessionRef("abc-123")).toBeNull();
    expect(parseCanonicalSessionRef("/abs/path/file")).toBeNull();
    expect(parseCanonicalSessionRef("./rel/path/file")).toBeNull();
    expect(parseCanonicalSessionRef("node/BadHarness/id")).toBeNull();
  });
});

describe("cross-host observed session radar and brief", () => {
  test("routes remote radar reads to /v1/mesh/observed-sessions/radar and local reads directly", async () => {
    const calls: string[] = [];
    const peerFetch = async (baseUrl: string, path: string) => {
      calls.push(`${baseUrl}${path}`);
      return new Response(JSON.stringify(sampleRadar(REMOTE_NODE.id)), { status: 200 });
    };

    const remote = await readObservedSessionRadarOnMachine(
      "remote-box",
      new URLSearchParams({ project: "openscout", activeOnly: "1", limit: "10" }),
      {
        inventory: INVENTORY,
        peerFetch,
        readLocalRadar: async () => {
          throw new Error("should not call local");
        },
      },
    );
    expect(remote.nodeId).toBe(REMOTE_NODE.id);
    expect(calls).toEqual([
      `http://remote-box:43110${MESH_SESSION_RADAR_PATH}?project=openscout&activeOnly=1&limit=10`,
    ]);

    let localCalled = false;
    const local = await readObservedSessionRadarOnMachine("local-box", new URLSearchParams(), {
      inventory: INVENTORY,
      peerFetch: async () => {
        throw new Error("should not dial peer");
      },
      readLocalRadar: async () => {
        localCalled = true;
        return sampleRadar(LOCAL_NODE.id);
      },
    });
    expect(localCalled).toBe(true);
    expect(local.nodeId).toBe(LOCAL_NODE.id);
  });

  test("routes remote brief reads, enforces nodeId match, and explains 404/403 cleanly", async () => {
    const calls: string[] = [];
    const ok = await readObservedSessionBriefOnMachine(
      "remote-box",
      new URLSearchParams({ ref: "sess-1" }),
      {
        inventory: INVENTORY,
        peerFetch: async (baseUrl, path) => {
          calls.push(`${baseUrl}${path}`);
          return new Response(JSON.stringify(sampleBrief(REMOTE_NODE.id)), { status: 200 });
        },
        readLocalBrief: async () => {
          throw new Error("should not call local");
        },
      },
    );
    expect(ok.identity.nodeId).toBe(REMOTE_NODE.id);
    expect(calls).toEqual([`http://remote-box:43110${MESH_SESSION_BRIEF_PATH}?ref=sess-1`]);

    await expect(
      readObservedSessionBriefOnMachine("remote-box", new URLSearchParams({ ref: "sess-1" }), {
        inventory: INVENTORY,
        peerFetch: async () => new Response(JSON.stringify(sampleBrief("wrong-node")), { status: 200 }),
        readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
      }),
    ).rejects.toThrow("session brief identity mismatch");

    await expect(
      readObservedSessionBriefOnMachine("remote-box", new URLSearchParams({ ref: "sess-1" }), {
        inventory: INVENTORY,
        peerFetch: async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
        readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
      }),
    ).rejects.toThrow("it runs an older Scout without this read");

    await expect(
      readObservedSessionBriefOnMachine("remote-box", new URLSearchParams({ ref: "sess-1" }), {
        inventory: INVENTORY,
        peerFetch: async () =>
          new Response(JSON.stringify({ error: "forbidden", detail: "grant tier observe does not satisfy control route" }), { status: 403 }),
        readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
      }),
    ).rejects.toThrow("scout mesh grant <this machine's key-id> control");

    await expect(
      readObservedSessionBriefOnMachine("remote-box", new URLSearchParams({ ref: "sess-1" }), {
        inventory: INVENTORY,
        peerFetch: async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
        readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
      }),
    ).rejects.toThrow("scout mesh doctor");
  });
});

function makeNode(id: string, name: string, brokerUrl: string): NodeDefinition {
  return {
    id,
    meshId: "openscout",
    name,
    hostName: `${name}.local`,
    advertiseScope: "mesh",
    brokerUrl,
    capabilities: ["broker", "mesh"],
    registeredAt: Date.now(),
    lastSeenAt: Date.now(),
  };
}

function makeKey(nodeId: string, ch: string): TrustedPeerRecord {
  return {
    nodeId,
    keyId: ch.repeat(64),
    tlsSpkiFingerprint: ch.repeat(64),
  } as TrustedPeerRecord;
}

function makeRow(
  nodeId: string,
  nativeSessionId: string,
  overrides: Partial<ObservedSessionRadarRow> = {},
): ObservedSessionRadarRow {
  return {
    identity: { nodeId, harness: "claude", nativeSessionId },
    links: [],
    title: nativeSessionId,
    cwd: "/workspace/scout",
    repoName: "scout",
    branch: "main",
    activity: {
      state: "idle",
      lastActivityAt: 1_000,
      ageSeconds: 60,
      activeTool: null,
    },
    headline: `Done ${nativeSessionId}`,
    changedFileCount: 0,
    hasBlocker: false,
    goal: `Goal ${nativeSessionId}`,
    blockers: [],
    files: [],
    ...overrides,
  };
}

describe("cross-machine all-hosts session radar", () => {
  test("fans out live across every visible machine with short per-machine limit and groups all four sections", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peerA = makeNode("peer-a-node", "peer-a", "https://peer-a:43110");
    const peerB = makeNode("peer-b-node", "peer-b", "https://peer-b:43110");
    const inventory = {
      localNode: local,
      knownNodes: { [peerA.id]: peerA, [peerB.id]: peerB },
    };

    const queries: string[] = [];
    const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams({ project: "scout" }), {
      inventory,
      trustedPeers: [makeKey(peerA.id, "a"), makeKey(peerB.id, "b")],
      now: () => 5_000,
      readLocalRadar: async (effectiveQuery) => {
        queries.push(`local:${effectiveQuery.toString()}`);
        return {
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          nodeId: local.id,
          scannedAt: 4_900,
          availability: "available",
          sources: [{ harness: "claude", availability: "available", processes: "available" }],
          totalMatched: 5,
          truncated: false,
          sessions: [
            makeRow(local.id, "work-parent", {
              links: [{ kind: "agent", id: "builder" }],
              branch: "feat/radar",
              activity: { state: "working", lastActivityAt: 4_800, ageSeconds: 2, activeTool: "bash" },
              goal: "Implement one-call cross-machine radar",
              headline: "Running unit tests",
              files: ["packages/cli/src/cli/commands/radar.ts", "packages/cli/src/mcp/scout-mcp.ts"],
              changedFileCount: 2,
            }),
            makeRow(local.id, "work-parent:sub-done", {
              parentSessionId: "work-parent",
              subagentId: "sub-done",
              agentNickname: "spec-checker",
              activity: { state: "idle", lastActivityAt: 4_500, ageSeconds: 30, activeTool: null },
              headline: "Verified protocol types",
            }),
            makeRow(local.id, "done-parent", {
              activity: { state: "idle", lastActivityAt: 4_400, ageSeconds: 60, activeTool: null },
              headline: "Finished refactor",
            }),
            makeRow(local.id, "done-parent:sub-1", {
              parentSessionId: "done-parent",
              subagentId: "sub-1",
              agentNickname: "auditor",
              activity: { state: "idle", lastActivityAt: 4_350, ageSeconds: 90, activeTool: null },
              headline: "Checked boundary rules",
            }),
            makeRow(local.id, "done-parent:grandchild", {
              parentSessionId: "done-parent:sub-1",
              subagentId: "grandchild",
              agentNickname: "deep-check",
              activity: { state: "idle", lastActivityAt: 4_300, ageSeconds: 100, activeTool: null },
              headline: "Checked leaf fixture",
            }),
          ],
        };
      },
      peerFetch: async (baseUrl, path) => {
        queries.push(`${baseUrl}${path}`);
        if (baseUrl.includes("peer-a")) {
          return Response.json({
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: peerA.id,
            scannedAt: 4_950,
            availability: "available",
            sources: [
              { harness: "codex", availability: "available", processes: "available" },
              { harness: "claude", availability: "available", processes: "available" },
            ],
            totalMatched: 2,
            truncated: false,
            sessions: [
              makeRow(peerA.id, "wait-deploy", {
                identity: { nodeId: peerA.id, harness: "codex", nativeSessionId: "wait-deploy" },
                repoName: "api",
                branch: "release",
                activity: { state: "waiting_for_approval", lastActivityAt: 4_900, ageSeconds: 10, activeTool: "exec_command" },
                hasBlocker: true,
                blockers: ["Awaiting approval for exec_command: git push origin release"],
              }),
              makeRow(peerA.id, "orphan-sub", {
                identity: { nodeId: peerA.id, harness: "claude", nativeSessionId: "orphan-sub" },
                parentSessionId: "older-parent-outside-window",
                subagentId: "orphan-sub",
                agentNickname: "log-reader",
                activity: { state: "idle", lastActivityAt: 4_200, ageSeconds: 120, activeTool: null },
                headline: "Scanned build logs",
              }),
            ],
          } satisfies ObservedSessionRadar);
        }
        return Response.json({
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          nodeId: peerB.id,
          scannedAt: 4_850,
          availability: "partial",
          sources: [
            { harness: "claude", availability: "available", processes: "available" },
            { harness: "codex", availability: "unavailable", processes: "unavailable" },
          ],
          totalMatched: 11,
          truncated: true,
          sessions: [
            makeRow(peerB.id, "peer-b-work", {
              activity: { state: "working", lastActivityAt: 4_700, ageSeconds: 5, activeTool: "edit" },
              repoName: "web",
              branch: "main",
              goal: "Polish dashboard filters",
              files: ["src/filters.tsx"],
              changedFileCount: 1,
            }),
          ],
        } satisfies ObservedSessionRadar);
      },
    });

    expect(fleet.schema).toBe(OBSERVED_SESSION_FLEET_RADAR_SCHEMA);
    expect(fleet.perMachineLimit).toBe(ALL_HOSTS_RADAR_DEFAULT_LIMIT);
    expect(queries).toContain(`local:project=scout&limit=${ALL_HOSTS_RADAR_DEFAULT_LIMIT}`);
    expect(queries).toContain(`https://peer-a:43110${MESH_SESSION_RADAR_PATH}?project=scout&limit=${ALL_HOSTS_RADAR_DEFAULT_LIMIT}`);
    expect(queries).toContain(`https://peer-b:43110${MESH_SESSION_RADAR_PATH}?project=scout&limit=${ALL_HOSTS_RADAR_DEFAULT_LIMIT}`);

    // 1. Waiting on the operator (with exact approval)
    expect(fleet.waitingOnOperator).toHaveLength(1);
    expect(fleet.waitingOnOperator[0]).toMatchObject({
      host: "peer-a",
      handle: "wait-deploy",
      approval: "Awaiting approval for exec_command: git push origin release",
    });

    // 2. Working now (goal, repo, files)
    expect(fleet.workingNow.map((s) => [s.host, s.handle, s.goal, s.repoName, s.files])).toEqual([
      ["local-box", "builder", "Implement one-call cross-machine radar", "scout", ["packages/cli/src/cli/commands/radar.ts", "packages/cli/src/mcp/scout-mcp.ts"]],
      ["peer-b", "peer-b-work", "Polish dashboard filters", "web", ["src/filters.tsx"]],
    ]);

    // 3. Recently finished (subagents grouped under finished, active, and unseen parents; grandchild collapsed to root)
    expect(fleet.recentlyFinished).toHaveLength(3);
    expect(fleet.recentlyFinished[0]).toMatchObject({
      session: null,
      parent: { host: "local-box", nativeSessionId: "work-parent", handle: "builder", state: "working" },
    });
    expect(fleet.recentlyFinished[0]!.subagents.map((s) => s.handle)).toEqual(["spec-checker"]);

    expect(fleet.recentlyFinished[1]!.session?.identity.nativeSessionId).toBe("done-parent");
    expect(fleet.recentlyFinished[1]!.subagents.map((s) => s.handle)).toEqual(["auditor", "deep-check"]);

    expect(fleet.recentlyFinished[2]).toMatchObject({
      session: null,
      parent: { host: "peer-a", nativeSessionId: "older-parent-outside-window", state: "unseen" },
    });
    expect(fleet.recentlyFinished[2]!.subagents.map((s) => s.handle)).toEqual(["log-reader"]);

    // 4. Can't see: peer-b partial explicitly names missing codex source AND omitted sessions, while still showing peer-b-work above.
    expect(fleet.cantSee).toEqual([
      {
        host: "peer-b",
        nodeId: peerB.id,
        local: false,
        kind: "partial",
        why: "partial: missing codex (unavailable); 10 more matching sessions omitted (showing 1 of 11; per-machine limit 8)",
        missing: [
          "codex (unavailable)",
          "10 more matching sessions omitted (showing 1 of 11; per-machine limit 8)",
        ],
        fix: "scout doctor",
        fixOn: "that machine",
      },
    ]);
  });

  test("reuses diagnoseRefusal and checkAskAccess for can't see across refusals, conflicting keys, pin mismatch, timeouts, and partial/truncated hosts", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peerNotEnrolled = makeNode("n-enroll", "box-enroll", "https://box-enroll:43110");
    const peerObserveOnly = makeNode("n-observe", "box-observe", "https://box-observe:43110");
    const peerOld = makeNode("n-old", "box-old", "https://box-old:43110");
    const peerClock = makeNode("n-clock", "box-clock", "https://box-clock:43110");
    const peerConflict = makeNode("n-conflict", "box-conflict", "https://box-conflict:43110");
    const peerPin = makeNode("n-pin", "box-pin", "https://box-pin:43110");
    const peerTimeout = makeNode("n-slow", "box-slow", "https://box-slow:43110");
    const peerTrunc = makeNode("n-trunc", "box-trunc", "https://box-trunc:43110");
    const peerOldPartial = makeNode("n-old-partial", "box-old-partial", "https://box-old-partial:43110");
    const peerNotScanned = makeNode("n-not-scanned", "box-not-scanned", "https://box-not-scanned:43110");

    const allPeers = [
      peerNotEnrolled, peerObserveOnly, peerOld, peerClock, peerConflict,
      peerPin, peerTimeout, peerTrunc, peerOldPartial, peerNotScanned,
    ];
    const inventory = {
      localNode: local,
      knownNodes: Object.fromEntries(allPeers.map((n) => [n.id, n])),
    };

    const dialed: string[] = [];
    const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams({ limit: "3" }), {
      inventory,
      timeoutMs: 80,
      trustedPeers: [
        makeKey(peerNotEnrolled.id, "1"),
        makeKey(peerObserveOnly.id, "2"),
        makeKey(peerOld.id, "3"),
        makeKey(peerClock.id, "4"),
        makeKey(peerConflict.id, "5"),
        makeKey(peerConflict.id, "6"), // conflicting trusted keys!
        makeKey(peerPin.id, "7"),
        makeKey(peerTimeout.id, "8"),
        makeKey(peerTrunc.id, "9"),
        makeKey(peerOldPartial.id, "a"),
        makeKey(peerNotScanned.id, "b"),
      ],
      readLocalRadar: async () => ({
        schema: OBSERVED_SESSION_RADAR_SCHEMA,
        nodeId: local.id,
        scannedAt: 100,
        availability: "available",
        sources: [{ harness: "claude", availability: "available", processes: "available" }],
        totalMatched: 0,
        truncated: false,
        sessions: [],
      }),
      peerFetch: async (baseUrl, path) => {
        dialed.push(`${baseUrl}${path}`);
        if (baseUrl.includes("box-enroll")) {
          return Response.json({ error: "unauthorized", detail: "peer abc is not enrolled" }, { status: 401 });
        }
        if (baseUrl.includes("box-observe")) {
          return Response.json({ error: "forbidden", detail: "grant tier observe does not satisfy control route" }, { status: 403 });
        }
        if (baseUrl.includes("box-old-partial")) {
          // Older peer returning partial without `sources`
          return Response.json({
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: peerOldPartial.id,
            scannedAt: 100,
            availability: "partial",
            totalMatched: 0,
            truncated: false,
            sessions: [],
          } satisfies ObservedSessionRadar);
        }
        if (baseUrl.includes("box-old")) {
          return Response.json({ error: "forbidden", detail: "route is local-only" }, { status: 403 });
        }
        if (baseUrl.includes("box-clock")) {
          return Response.json({ error: "unauthorized", detail: "timestamp outside acceptable skew" }, { status: 401 });
        }
        if (baseUrl.includes("box-pin")) {
          throw new PeerTlsPinError("pin mismatch", baseUrl, "expected", "actual");
        }
        if (baseUrl.includes("box-slow")) {
          return new Promise<Response>(() => {});
        }
        if (baseUrl.includes("box-trunc")) {
          return Response.json({
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: peerTrunc.id,
            scannedAt: 100,
            availability: "available",
            sources: [{ harness: "codex", availability: "available", processes: "available" }],
            totalMatched: 10,
            truncated: true,
            sessions: [makeRow(peerTrunc.id, "s1"), makeRow(peerTrunc.id, "s2"), makeRow(peerTrunc.id, "s3")],
          } satisfies ObservedSessionRadar);
        }
        if (baseUrl.includes("box-conflict")) {
          // The machine answers under one of its two trusted keys.
          return Response.json({
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: peerConflict.id,
            scannedAt: 100,
            availability: "available",
            sources: [{ harness: "claude", availability: "available", processes: "available" }],
            totalMatched: 0,
            truncated: false,
            sessions: [],
          } satisfies ObservedSessionRadar);
        }
        if (baseUrl.includes("box-not-scanned")) {
          return Response.json({
            schema: OBSERVED_SESSION_RADAR_SCHEMA,
            nodeId: peerNotScanned.id,
            scannedAt: null,
            availability: "not_scanned",
            totalMatched: 0,
            truncated: false,
            sessions: [],
          } satisfies ObservedSessionRadar);
        }
        throw new Error(`unexpected peer ${baseUrl}`);
      },
    });

    const byHost = new Map(fleet.cantSee.map((entry) => [entry.host, entry]));
    expect(fleet.perMachineLimit).toBe(3);

    // Two trusted keys for one machine are the runtime's to settle: it is read, not refused.
    expect(dialed.some((u) => u.includes("box-conflict"))).toBe(true);
    expect(byHost.has("box-conflict")).toBe(false);

    // diagnoseRefusal cases
    expect(byHost.get("box-enroll")).toMatchObject({
      kind: "refused",
      why: "it has not enrolled this machine",
      fix: "scout mesh enroll https://box-enroll:43110",
      then: "scout mesh enroll --approve <id> --tier control",
      fixOn: "this machine",
    });
    expect(byHost.get("box-observe")).toMatchObject({
      kind: "refused",
      why: "it lets this machine read but not ask",
      fix: "scout mesh grant <this machine's key-id> control",
      fixOn: "that machine",
    });
    expect(byHost.get("box-old")).toMatchObject({
      kind: "refused",
      why: "it runs an older Scout without this read",
      fix: "update Scout there",
      fixOn: "that machine",
    });
    expect(byHost.get("box-clock")).toMatchObject({
      kind: "refused",
      why: "its clock and this one disagree",
      fix: "correct the clock on both machines",
      fixOn: "that machine",
    });

    // checkAskAccess TLS pin mismatch (verified via CONTROL_PROBE_PATH)
    expect(dialed.some((u) => u === `https://box-pin:43110${CONTROL_PROBE_PATH}`)).toBe(true);
    expect(byHost.get("box-pin")).toMatchObject({
      kind: "refused",
      why: "its identity does not match the key this machine trusts",
      fix: "scout mesh doctor",
      fixOn: "this machine",
    });

    // Timeout does not waste time probing CONTROL_PROBE_PATH
    expect(dialed.some((u) => u === `https://box-slow:43110${CONTROL_PROBE_PATH}`)).toBe(false);
    expect(byHost.get("box-slow")).toMatchObject({
      kind: "unreachable",
      why: "no answer in 0.08s",
      fix: "scout mesh doctor",
      fixOn: "this machine",
    });

    // Truncated by per-machine limit explains exact omission count + wider command
    expect(byHost.get("box-trunc")).toMatchObject({
      kind: "truncated",
      why: "partial: 7 more matching sessions omitted (showing 3 of 10; per-machine limit 3)",
      fix: "scout radar --on box-trunc --limit 10",
      fixOn: "this machine",
    });

    // Older partial without sources explains why it cannot name missing sources
    expect(byHost.get("box-old-partial")).toMatchObject({
      kind: "partial",
      why: "partial: missing unspecified harness sources (older Scout did not report which sources failed)",
      fix: "update Scout there",
      fixOn: "that machine",
    });

    // not_scanned clearly reported
    expect(byHost.get("box-not-scanned")).toMatchObject({
      kind: "not_scanned",
      why: "session cache has not scanned yet",
      fix: "scout doctor",
      fixOn: "that machine",
    });
  });

  test("reports local radar errors in can't see without discarding answering remote hosts", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peer = makeNode("peer-node", "peer-a", "https://peer-a:43110");
    const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams(), {
      inventory: { localNode: local, knownNodes: { [peer.id]: peer } },
      trustedPeers: [makeKey(peer.id, "a")],
      readLocalRadar: async () => {
        throw new Error("local broker offline");
      },
      peerFetch: async () =>
        Response.json({
          schema: OBSERVED_SESSION_RADAR_SCHEMA,
          nodeId: peer.id,
          scannedAt: 2_000,
          availability: "available",
          sources: [{ harness: "codex", availability: "available", processes: "available" }],
          totalMatched: 1,
          truncated: false,
          sessions: [
            makeRow(peer.id, "remote-active", {
              activity: { state: "working", lastActivityAt: 1_900, ageSeconds: 3, activeTool: "bash" },
              goal: "Build native bundle",
            }),
          ],
        } satisfies ObservedSessionRadar),
    });

    expect(fleet.workingNow).toHaveLength(1);
    expect(fleet.workingNow[0]?.host).toBe("peer-a");
    expect(fleet.cantSee).toEqual([
      {
        host: "local-box",
        nodeId: local.id,
        local: true,
        kind: "unavailable",
        why: "local broker offline",
        fix: "scout doctor",
        fixOn: "this machine",
      },
    ]);
  });

  test("a peer's malformed or foreign session row costs that machine, never the scan", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peer = makeNode("peer-node", "peer-a", "https://peer-a:43110");
    const good = makeRow(peer.id, "ok");
    const bad: unknown[] = [null, {}, makeRow("another-node", "x"), { ...good, links: [null] }, { ...good, activity: null },
      { ...good, activity: { ...good.activity, lastActivityAt: "now" } }, { ...good, agentNickname: 4 }, { ...good, files: [1] },
      { ...good, title: undefined }, { ...good, links: [{ kind: "future", id: "x" }] }, { ...good, activity: { ...good.activity, state: "future" } }];
    for (const row of bad) {
      const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams(), {
        inventory: { localNode: local, knownNodes: { [peer.id]: peer } },
        trustedPeers: [makeKey(peer.id, "a")],
        readLocalRadar: async () => ({ ...sampleRadar(local.id), sessions: [makeRow(local.id, "mine")] }),
        peerFetch: async () => Response.json({ ...sampleRadar(peer.id), sessions: [good, row] }),
      });
      expect(fleet.machines.find((machine) => machine.local)).toMatchObject({ status: "ok", returned: 1 });
      expect(fleet.cantSee).toMatchObject([{ host: "peer-a", why: expect.stringContaining("malformed session") }]);
    }
    const envelopes: object[] = [{ availability: "partial", sources: [null] }, { availability: "partial", sources: {} }, { availability: "unavailable", sources: null },
      { availability: "future" }, { totalMatched: "1" }, { truncated: 1 }, { scannedAt: "now" }];
    for (const envelope of envelopes) {
      const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams(), {
        inventory: { localNode: local, knownNodes: { [peer.id]: peer } },
        trustedPeers: [makeKey(peer.id, "a")],
        readLocalRadar: async () => sampleRadar(local.id),
        peerFetch: async () => Response.json({ ...sampleRadar(peer.id), ...envelope }),
      });
      expect(fleet.cantSee).toMatchObject([{ host: "peer-a", why: expect.stringContaining("malformed") }]);
    }
  });

  test("a folder that only means something here is refused across all hosts", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const read = (project: string) => readObservedSessionRadarAllHosts(new URLSearchParams({ project }), {
      inventory: { localNode: local, knownNodes: {} }, trustedPeers: [], readLocalRadar: async () => sampleRadar(local.id),
    });
    for (const project of [".", "..", "./app", "~", "~/app"]) await expect(read(project)).rejects.toThrow("names a folder on this machine");
    for (const project of ["app", ".github", "/work/app"]) expect((await read(project)).cantSee).toEqual([]);
  });

  test("a peer's error text carries no terminal escapes", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peer = makeNode("peer-node", "peer-a", "https://peer-a:43110");
    const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams(), {
      inventory: { localNode: local, knownNodes: { [peer.id]: peer } },
      trustedPeers: [makeKey(peer.id, "a")],
      readLocalRadar: async () => sampleRadar(local.id),
      peerFetch: async () => Response.json({ detail: "\x1b[2J\x9bboom" }, { status: 500 }),
    });
    expect(fleet.cantSee[0]!.why).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });

  test("a peer's error text carries no token, even one cut in half", async () => {
    const local = makeNode("local-node", "local-box", "http://127.0.0.1:43110");
    const peer = makeNode("peer-node", "peer-a", "https://peer-a:43110");
    const token = `ghp_${"a1".repeat(20)}`;
    for (const detail of [`Authorization: Bearer ${token}`, `${"x".repeat(190)} ${token}`]) {
      const fleet = await readObservedSessionRadarAllHosts(new URLSearchParams(), {
        inventory: { localNode: local, knownNodes: { [peer.id]: peer } },
        trustedPeers: [makeKey(peer.id, "a")],
        readLocalRadar: async () => sampleRadar(local.id),
        peerFetch: async () => Response.json({ detail }, { status: 500 }),
      });
      expect(fleet.cantSee[0]!.why).toContain("500");
      expect(JSON.stringify(fleet)).not.toContain("a1a1");
    }
  });

  test("resolves derived laptop-local labels and ignores dormant duplicates on single-host radar and brief", async () => {
    const now = Date.now();
    const laptop: NodeDefinition = {
      id: "laptop-local-openscout",
      meshId: "openscout",
      name: "laptop.local",
      hostName: "laptop.local",
      advertiseScope: "mesh",
      brokerUrl: "http://laptop.test:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: now - 10_000,
      lastSeenAt: now - 1_000,
    };
    const liveDesktop: NodeDefinition = {
      id: "desktop-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      advertiseScope: "mesh",
      brokerUrl: "http://desktop.test:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: now - 10_000,
      lastSeenAt: now - 1_000,
    };
    const dormantDesktop: NodeDefinition = {
      id: "desktop-local-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      advertiseScope: "mesh",
      brokerUrl: "http://desktop-old.test:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: now - 80 * 24 * 60 * 60 * 1000,
      lastSeenAt: now - 75 * 24 * 60 * 60 * 1000,
    };
    const inventory = {
      localNode: LOCAL_NODE,
      knownNodes: {
        [laptop.id]: laptop,
        [liveDesktop.id]: liveDesktop,
        [dormantDesktop.id]: dormantDesktop,
      },
    };
    const peerFetch = async (url: string, path: string) => {
      if (url === "http://laptop.test:43110") {
        return Response.json(path.startsWith(MESH_SESSION_BRIEF_PATH) ? sampleBrief(laptop.id) : sampleRadar(laptop.id));
      }
      if (url === "http://desktop.test:43110") {
        return Response.json(path.startsWith(MESH_SESSION_BRIEF_PATH) ? sampleBrief(liveDesktop.id) : sampleRadar(liveDesktop.id));
      }
      throw new Error(`unexpected peer fetch: ${url}`);
    };

    const laptopRadar = await readObservedSessionRadarOnMachine("laptop-local", new URLSearchParams(), {
      inventory,
      peerFetch,
      readLocalRadar: async () => sampleRadar(LOCAL_NODE.id),
    });
    expect(laptopRadar.nodeId).toBe(laptop.id);

    const desktopBrief = await readObservedSessionBriefOnMachine("desktop", new URLSearchParams({ ref: "sess-1" }), {
      inventory,
      peerFetch,
      readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
    });
    expect(desktopBrief.identity.nodeId).toBe(liveDesktop.id);
  });
});
