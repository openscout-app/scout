import { describe, expect, test } from "bun:test";
import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type NodeDefinition,
  type ObservedSessionBrief,
  type ObservedSessionRadar,
} from "@openscout/protocol";

import {
  MESH_SESSION_BRIEF_PATH,
  MESH_SESSION_RADAR_PATH,
  parseCanonicalSessionRef,
  readObservedSessionBriefOnMachine,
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
    ).rejects.toThrow("predates cross-host peek");

    await expect(
      readObservedSessionBriefOnMachine("remote-box", new URLSearchParams({ ref: "sess-1" }), {
        inventory: INVENTORY,
        peerFetch: async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
        readLocalBrief: async () => sampleBrief(LOCAL_NODE.id),
      }),
    ).rejects.toThrow("scout mesh trust");
  });
});
