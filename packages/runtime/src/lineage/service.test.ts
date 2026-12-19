import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlightRecord, InvocationRequest, MessageRecord } from "@openscout/protocol";
import { brokerAttributionFromMetadata } from "../broker-attribution.js";
import { BrokerShowStore } from "../broker-show-store.js";
import { LineageProjectionService } from "./service.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("LineageProjectionService, Show eviction tombstones, redacted Shows, and attribution.via", () => {
  test("preserves typed attribution.via through brokerAttributionFromMetadata", () => {
    const parsed = brokerAttributionFromMetadata({
      attribution: {
        actorId: "person.bea",
        rootActorId: "person.bea",
        source: "scoped",
        via: {
          shareId: "share_89f1",
          shareRevision: 2,
          grantId: "grant_1",
          grantIssuerId: "owner_key",
          deviceId: "dev_1",
        },
      },
    });
    expect(parsed?.via).toEqual({
      shareId: "share_89f1",
      shareRevision: 2,
      grantId: "grant_1",
      grantIssuerId: "owner_key",
      deviceId: "dev_1",
    });
  });

  test("retains immutable Show tombstones on eviction and exposes redacted single-revision Show without host paths", async () => {
    const storeDir = createTempDir("scout-show-store-");
    const workDir = createTempDir("scout-show-work-");
    const filePath = join(workDir, "brief.md");
    writeFileSync(filePath, "# Version 1\n", "utf8");

    // Record limit of 2 protects newest per item; committing v1, v2, then v3 evicts v1 cleanly.
    const showStore = new BrokerShowStore(storeDir, "node-a", { records: 2 });
    const v1 = await showStore.show({
      path: filePath,
      currentDirectory: workDir,
      agentId: "agent-1",
      sessionId: "sess-1",
      flightId: "flt-1",
      invocationId: "inv-1",
      title: "Brief v1",
    });

    const redactedV1 = await showStore.redactedVersion(v1.id);
    expect(redactedV1.id).toBe(v1.id);
    expect(redactedV1.sha256).toBe(v1.sha256);
    expect(redactedV1.relativePath).toBe("brief.md");
    expect((redactedV1 as Record<string, unknown>).projectRoot).toBeUndefined();
    expect((redactedV1 as Record<string, unknown>).worktree).toBeUndefined();
    expect((redactedV1 as Record<string, unknown>).sourcePath).toBeUndefined();

    writeFileSync(filePath, "# Version 2\n", "utf8");
    const v2 = await showStore.show({
      path: filePath,
      currentDirectory: workDir,
      agentId: "agent-1",
      sessionId: "sess-1",
      flightId: "flt-2",
      invocationId: "inv-2",
      title: "Brief v2",
    });
    expect(v2.supersedes).toBe(v1.id);

    writeFileSync(filePath, "# Version 3\n", "utf8");
    const v3 = await showStore.show({
      path: filePath,
      currentDirectory: workDir,
      agentId: "agent-1",
      sessionId: "sess-1",
      flightId: "flt-3",
      invocationId: "inv-3",
      title: "Brief v3",
    });
    expect(v3.supersedes).toBe(v2.id);

    // v1 payload is evicted, but its immutable provenance tombstone survives!
    await expect(showStore.get(v1.id)).rejects.toThrow("show_not_found");
    const tombstone = await showStore.tombstone(v1.id);
    expect(tombstone).not.toBeNull();
    expect(tombstone?.id).toBe(v1.id);
    expect(tombstone?.sha256).toBe(v1.sha256);
    expect(tombstone?.flightId).toBe("flt-1");

    // LineageProjectionService resolves evicted Show honestly as `evicted` while keeping verdict + flight lineage!
    const flight: FlightRecord = {
      id: "flt-1",
      invocationId: "inv-1",
      requesterId: "person.bea",
      targetAgentId: "agent-1",
      state: "completed",
      startedAt: 1000,
      completedAt: 2000,
      metadata: {
        parentFlightId: "flt-root-0",
        baseHead: "aaaa1111",
        endHead: "bbbb2222",
        endDirty: false,
        attribution: {
          actorId: "person.bea",
          rootActorId: "person.bea",
          source: "scoped",
          via: { shareId: "share_89f1", shareRevision: 2 },
        },
        executionResolution: {
          sponsor: { nodeId: "node-a", provider: "codex", accountRef: "sub:operator", shareId: "share_89f1" },
        },
      },
    };
    const invocation: InvocationRequest = {
      id: "inv-1",
      requesterId: "person.bea",
      requesterNodeId: "node-a",
      targetAgentId: "agent-1",
      action: "consult",
      task: "Draft brief",
      ensureAwake: true,
      stream: false,
      createdAt: 900,
    };
    const messages: MessageRecord[] = [
      {
        id: "msg-steer-1",
        conversationId: "conv-1",
        originNodeId: "node-a",
        actorId: "operator",
        class: "agent",
        body: "Keep it crisp",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1500,
        metadata: {
          kind: "steer",
          flightId: "flt-1",
          method: "protocol:codex_turn_steer",
          transport: "codex_app_server",
          attribution: { actorId: "operator", rootActorId: "operator", source: "local-admin" },
        },
      },
      {
        id: "msg-verdict-1",
        conversationId: "conv-1",
        originNodeId: "node-a",
        actorId: "person.bea",
        class: "agent",
        body: "Approved",
        visibility: "workspace",
        policy: "durable",
        createdAt: 2100,
        metadata: {
          kind: "verdict",
          verdict: "approved",
          showId: v1.id,
          sha256: v1.sha256,
          flightId: "flt-1",
          attribution: {
            actorId: "person.bea",
            rootActorId: "person.bea",
            source: "scoped",
            via: { shareId: "share_89f1", shareRevision: 2 },
          },
        },
      },
    ];

    const lineage = new LineageProjectionService({
      getFlight: (id) => (id === "flt-1" ? flight : undefined),
      getInvocation: (id) => (id === "inv-1" ? invocation : undefined),
      getWork: () => undefined,
      listMessages: () => messages,
      getShow: async (id) => {
        try { return await showStore.get(id); } catch { return null; }
      },
      getShowTombstone: (id) => showStore.tombstone(id),
    });

    const evictedProjection = await lineage.resolve("show", v1.id);
    expect(evictedProjection.completeness).toBe("evicted");
    expect(evictedProjection.shows[0]).toMatchObject({ showId: v1.id, sha256: v1.sha256, status: "evicted" });
    expect(evictedProjection.requestedBy?.via?.shareId).toBe("share_89f1");
    expect(evictedProjection.parentFlightId).toBe("flt-root-0");
    expect(evictedProjection.sponsoredBy?.nodeId).toBe("node-a");
    expect(evictedProjection.steeredBy).toHaveLength(1);
    expect(evictedProjection.verdicts).toHaveLength(1);
    expect(evictedProjection.verdicts[0]?.boundSha256).toBe(v1.sha256);
    expect(evictedProjection.gitObservation).toEqual({
      baseHead: "aaaa1111",
      endHead: "bbbb2222",
      endDirty: false,
      observedOnly: true,
    });

    const completeProjection = await lineage.resolve("flight", "flt-1");
    expect(completeProjection.completeness).toBe("complete");

    const missingProjection = await lineage.resolve("flight", "flt-unknown");
    expect(missingProjection.completeness).toBe("missing");
    expect(missingProjection.missingReasons).toContain("flight_not_found");
  });
});
