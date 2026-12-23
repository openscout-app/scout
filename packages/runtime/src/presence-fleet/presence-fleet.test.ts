import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AgentEndpoint, NodeDefinition } from "@openscout/protocol";
import {
  aggregateFleetProviderQuotas,
  EphemeralPresenceBus,
  FollowupQueueError,
  PresenceBusError,
  SessionFollowupQueueService,
  presenceLaneSha256Hex,
} from "./index.js";

describe("aggregateFleetProviderQuotas", () => {
  test("aggregates local and healthy peer quotas while degrading offline peers cleanly", async () => {
    const now = 1_770_000_000_000;
    const endpoints: Record<string, AgentEndpoint> = {
      ep_local: {
        id: "ep_local",
        agentId: "agent.codex",
        nodeId: "node.local",
        harness: "codex",
        transport: "codex_app_server",
        state: "idle",
        metadata: {
          lastSeenAt: now - 5_000,
          providerMeta: {
            observeQuota: {
              capturedAt: now - 10_000,
              windows: [
                {
                  id: "w1",
                  provider: "openai",
                  label: "5h",
                  usedPercent: 22,
                },
              ],
            },
          },
        },
      },
    };
    const peers: NodeDefinition[] = [
      { id: "node.local", meshId: "mesh-1", name: "studio", advertiseScope: "mesh", registeredAt: now - 60_000 },
      { id: "node.peer-a", meshId: "mesh-1", name: "peer-a", advertiseScope: "mesh", brokerUrl: "https://peer-a.example:43110", registeredAt: now - 60_000, lastSeenAt: now - 2_000 },
      { id: "node.peer-b", meshId: "mesh-1", name: "peer-b", advertiseScope: "mesh", brokerUrl: "https://peer-b.example:43110", registeredAt: now - 60_000, lastSeenAt: now - 90_000 },
    ];

    const result = await aggregateFleetProviderQuotas({
      localNodeId: "node.local",
      localNodeName: "studio",
      endpoints,
      peers,
      url: new URL("http://local/v1/fleet/provider-quotas"),
      now,
      fetchPeerQuotas: async (peer) => {
        if (peer.id === "node.peer-b") {
          throw new Error("ECONNREFUSED");
        }
        return {
          schema: "scout.provider-quotas/v1",
          generatedAt: now - 1_000,
          availability: "available",
          refresh: "not_requested",
          windows: [],
          coverage: { endpointsScanned: 2, truncated: false },
          nodeId: peer.id,
          harnesses: [{ harness: "claude", total: 1, online: 1, working: 1, lastSeenAt: now - 1_000 }],
        };
      },
    });

    expect(result.schema).toBe("scout.fleet-provider-quotas/v1");
    expect(result.localNodeId).toBe("node.local");
    expect(result.hosts).toHaveLength(3);
    expect(result.hosts[0]).toMatchObject({ nodeId: "node.local", local: true, reachability: "online" });
    expect(result.hosts[0]!.harnesses[0]).toMatchObject({ harness: "codex", online: 1 });
    expect(result.hosts[1]).toMatchObject({ nodeId: "node.peer-a", local: false, reachability: "online" });
    expect(result.hosts[1]!.harnesses[0]).toMatchObject({ harness: "claude", working: 1 });
    expect(result.hosts[2]).toMatchObject({
      nodeId: "node.peer-b",
      local: false,
      reachability: "offline",
      staleAt: now - 90_000,
      error: "ECONNREFUSED",
    });
  });

  test("skips network probes for stale peers by default and probes them on ?refresh=1", async () => {
    const now = 1_770_000_000_000;
    const probed: string[] = [];
    const peers: NodeDefinition[] = [
      { id: "node.local", meshId: "mesh-1", name: "studio", advertiseScope: "mesh", registeredAt: now - 60_000 },
      { id: "node.fresh", meshId: "mesh-1", name: "fresh", advertiseScope: "mesh", brokerUrl: "https://fresh.example:43110", registeredAt: now - 60_000, lastSeenAt: now - 30_000 },
      { id: "node.stale", meshId: "mesh-1", name: "stale", advertiseScope: "mesh", brokerUrl: "https://stale.example:43110", registeredAt: now - 86_400_000, lastSeenAt: now - 3_600_000 },
    ];
    const fetchPeerQuotas = async (peer: NodeDefinition) => {
      probed.push(peer.id);
      return {
        schema: "scout.provider-quotas/v1" as const,
        generatedAt: now,
        availability: "unknown" as const,
        refresh: "not_requested" as const,
        windows: [],
        coverage: { endpointsScanned: 0, truncated: false },
        nodeId: peer.id,
        harnesses: [],
      };
    };

    const fast = await aggregateFleetProviderQuotas({
      localNodeId: "node.local",
      endpoints: {},
      peers,
      url: new URL("http://local/v1/fleet/provider-quotas"),
      now,
      fetchPeerQuotas,
    });
    expect(probed).toEqual(["node.fresh"]);
    expect(fast.hosts.find((h) => h.nodeId === "node.stale")).toMatchObject({
      reachability: "offline",
      error: "peer_stale_offline",
    });

    probed.length = 0;
    await aggregateFleetProviderQuotas({
      localNodeId: "node.local",
      endpoints: {},
      peers,
      url: new URL("http://local/v1/fleet/provider-quotas?refresh=1"),
      now,
      fetchPeerQuotas,
    });
    expect(probed).toEqual(["node.fresh", "node.stale"]);
  });
});

describe("SessionFollowupQueueService", () => {
  test("enforces FIFO ordering, idempotency conflicts, authGeneration checks, and immediate share revocation", () => {
    const db = new Database(":memory:");
    let authGen = 1;
    let clock = 10_000;
    const queue = new SessionFollowupQueueService({
      hostNodeId: "node.local",
      database: db,
      currentAuthGeneration: () => authGen,
      now: () => (clock += 100),
    });

    const first = queue.enqueue({
      sessionId: "sess-1",
      requestId: "req-1",
      body: "First collaborator follow-up",
      actorId: "person.guest",
      shareId: "shr-1",
    });
    expect(first.replayed).toBe(false);
    expect(first.item.position).toBe(1);

    // Identical requestId replays idempotently
    const replay = queue.enqueue({
      sessionId: "sess-1",
      requestId: "req-1",
      body: "First collaborator follow-up",
      actorId: "person.guest",
      shareId: "shr-1",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.item.id).toBe(first.item.id);

    // Same requestId with changed body rejects with 409
    let conflict: unknown;
    try {
      queue.enqueue({
        sessionId: "sess-1",
        requestId: "req-1",
        body: "Tampered body",
        actorId: "person.guest",
        shareId: "shr-1",
      });
    } catch (err) {
      conflict = err;
    }
    expect(conflict).toBeInstanceOf(FollowupQueueError);
    expect((conflict as FollowupQueueError).status).toBe(409);

    const second = queue.enqueue({
      sessionId: "sess-1",
      requestId: "req-2",
      body: "Operator follow-up",
      actorId: "operator",
    });
    expect(second.item.position).toBe(2);

    // Bump authGeneration: dequeueNextValid skips stale guest share turn and dispatches operator turn
    authGen = 2;
    const dispatched = queue.dequeueNextValid("sess-1");
    expect(dispatched?.id).toBe(second.item.id);
    expect(dispatched?.state).toBe("dispatched");

    const all = queue.list("sess-1", { includeSettled: true });
    expect(all[0]).toMatchObject({ id: first.item.id, state: "cancelled", cancelReason: "auth_generation_revoked" });

    // Immediate share revocation cancels queued share-bound turns
    queue.enqueue({
      sessionId: "sess-1",
      requestId: "req-3",
      body: "Another guest turn",
      actorId: "person.guest",
      shareId: "shr-2",
    });
    expect(queue.cancelForShare("shr-2")).toBe(1);
    expect(queue.list("sess-1")).toHaveLength(0);
    db.close();
  });
});

describe("EphemeralPresenceBus", () => {
  test("enforces zero audit writes, tab caps, privacy filters, revocation fencing, and atomic submit-together", () => {
    const db = new Database(":memory:");
    let authGen = 1;
    let clock = 50_000;
    const bus = new EphemeralPresenceBus({
      defaultTtlMs: 10_000,
      maxTabsPerPrincipal: 2,
      currentAuthGeneration: () => authGen,
      now: () => clock,
    });
    const queue = new SessionFollowupQueueService({
      hostNodeId: "node.local",
      database: db,
      currentAuthGeneration: () => authGen,
      now: () => clock,
    });

    // Enforce maxTabsPerPrincipal = 2 (evicts oldest tab)
    for (const tab of ["tab-1", "tab-2", "tab-3"]) {
      clock += 10;
      const pub = bus.publish({
        principalId: "operator",
        tabIncarnation: tab,
        resourceKind: "session",
        resourceId: "sess-1",
      });
      expect(pub.accepted).toBe(true);
      expect(pub.auditRowsWritten).toBe(0);
    }
    const afterCap = bus.snapshot({ viewerPrincipalId: "operator", resourceKind: "session", resourceId: "sess-1" });
    expect(afterCap.participants.map((p) => p.tabIncarnation)).toEqual(["tab-2", "tab-3"]);
    expect(afterCap.auditRowsWritten).toBe(0);

    // Private lanes stay private; anchors on unviewable resources are dropped
    const opDraft = "Let's test edge cases";
    const guestDraft = "I will add regression assertions";
    bus.publish({
      principalId: "operator",
      tabIncarnation: "tab-3",
      resourceKind: "session",
      resourceId: "sess-1",
      anchor: { surface: "diff", resourceId: "private-doc", revision: "rev-2", line: 12 },
      lane: {
        laneId: "lane-op",
        revision: 1,
        content: opDraft,
        contentSha256: presenceLaneSha256Hex(opDraft),
        activity: "typing",
        shared: true,
      },
    });
    bus.publish({
      principalId: "person.guest",
      tabIncarnation: "guest-tab-1",
      resourceKind: "session",
      resourceId: "sess-1",
      shareId: "shr-1",
      lane: {
        laneId: "lane-guest-private",
        revision: 1,
        content: "Private scratchpad",
        contentSha256: presenceLaneSha256Hex("Private scratchpad"),
        activity: "dictating",
        shared: false,
      },
    });

    const guestView = bus.snapshot({
      viewerPrincipalId: "person.guest",
      resourceKind: "session",
      resourceId: "sess-1",
      canViewResource: (_kind, id) => id === "sess-1",
    });
    const opEntryFromGuest = guestView.participants.find((p) => p.tabIncarnation === "tab-3")!;
    expect(opEntryFromGuest.anchor).toBeUndefined();
    expect(opEntryFromGuest.lane?.content).toBe(opDraft);

    const opView = bus.snapshot({
      viewerPrincipalId: "operator",
      resourceKind: "session",
      resourceId: "sess-1",
    });
    const guestEntryFromOp = opView.participants.find((p) => p.principalId === "person.guest")!;
    expect(guestEntryFromOp.lane).toBeUndefined();

    // Publish shared guest lane and test atomic submitTogether (stale revision -> 409, fresh -> 200)
    bus.publish({
      principalId: "person.guest",
      tabIncarnation: "guest-tab-1",
      resourceKind: "session",
      resourceId: "sess-1",
      shareId: "shr-1",
      lane: {
        laneId: "lane-guest",
        revision: 2,
        content: guestDraft,
        contentSha256: presenceLaneSha256Hex(guestDraft),
        activity: "idle",
        shared: true,
      },
    });

    let staleErr: unknown;
    try {
      bus.submitTogether(
        {
          sessionId: "sess-1",
          requestId: "together-1",
          resourceKind: "session",
          resourceId: "sess-1",
          lanes: [
            { actorId: "operator", laneId: "lane-op", revision: 1, contentSha256: presenceLaneSha256Hex(opDraft) },
            { actorId: "person.guest", laneId: "lane-guest", revision: 1, contentSha256: presenceLaneSha256Hex(guestDraft) },
          ],
        },
        queue,
        "operator",
      );
    } catch (err) {
      staleErr = err;
    }
    expect(staleErr).toBeInstanceOf(PresenceBusError);
    expect((staleErr as PresenceBusError).status).toBe(409);
    expect((staleErr as PresenceBusError).code).toBe("lane_revision_stale");

    const merged = bus.submitTogether(
      {
        sessionId: "sess-1",
        requestId: "together-1",
        resourceKind: "session",
        resourceId: "sess-1",
        lanes: [
          { actorId: "operator", laneId: "lane-op", revision: 1, contentSha256: presenceLaneSha256Hex(opDraft) },
          { actorId: "person.guest", laneId: "lane-guest", revision: 2, contentSha256: presenceLaneSha256Hex(guestDraft) },
        ],
      },
      queue,
      "operator",
    );
    expect(merged.ok).toBe(true);
    expect(merged.queued.body).toContain(opDraft);
    expect(merged.queued.body).toContain(guestDraft);

    // Revoking Share immediately drops guest presence and blocks stale resurrection
    authGen = 2;
    expect(bus.revokeShare("shr-1")).toBe(1);
    const resurrected = bus.publish({
      principalId: "person.guest",
      tabIncarnation: "guest-tab-1",
      resourceKind: "session",
      resourceId: "sess-1",
      shareId: "shr-1",
      authGeneration: 1,
    });
    expect(resurrected).toEqual({ accepted: false, reason: "auth_generation_revoked", auditRowsWritten: 0 });

    // Agent presence coin with demo anchor and container-relative pointer
    const agentPub = bus.publish({
      principalId: "agent.codex",
      actorKind: "agent",
      displayName: "Codex",
      harness: "codex",
      tabIncarnation: "run-1",
      resourceKind: "project",
      resourceId: "proj-1",
      frameId: "frame-demo",
      anchor: { surface: "demo", resourceId: "demo-1", revision: "rev-1", frameId: "frame-demo", normX: 0.5, normY: 0.4 },
      pointer: { containerId: "demo-stage", normX: 0.5, normY: 0.4 },
      activity: "working",
    });
    expect(agentPub.accepted).toBe(true);
    expect(agentPub.auditRowsWritten).toBe(0);
    expect(agentPub.state).toMatchObject({
      actorKind: "agent",
      harness: "codex",
      frameId: "frame-demo",
      activity: "working",
      pointer: { containerId: "demo-stage", normX: 0.5, normY: 0.4 },
    });
    db.close();
  });

  test("cancel, requeue, hasQueued, and dispatchNext deliver or safely requeue on failure", async () => {
    const db = new Database(":memory:");
    const queue = new SessionFollowupQueueService({
      hostNodeId: "node-a",
      database: db,
    });

    expect(queue.hasQueued("sess-drain")).toBe(false);
    const first = queue.enqueue({
      sessionId: "sess-drain",
      requestId: "req-drain-1",
      body: "First queued prompt",
      actorId: "operator",
    }).item;
    const second = queue.enqueue({
      sessionId: "sess-drain",
      requestId: "req-drain-2",
      body: "Second queued prompt",
      actorId: "person.guest",
      shareId: "shr-active",
    }).item;
    expect(queue.hasQueued("sess-drain")).toBe(true);

    // Cancelling one item leaves the other intact
    const cancelled = queue.cancel("sess-drain", second.id, "operator_cancelled");
    expect(cancelled?.state).toBe("cancelled");
    expect(cancelled?.cancelReason).toBe("operator_cancelled");
    expect(queue.cancel("sess-drain", second.id)).toBeNull();
    expect(queue.list("sess-drain").map((item) => item.id)).toEqual([first.id]);

    // Transient delivery failure restores item back to queued
    const failed = await queue.dispatchNext("sess-drain", {
      deliver: async () => ({ ok: false, detail: "temporarily unreachable" }),
    });
    expect(failed.dispatched).toBe(false);
    expect(failed.reason).toBe("delivery_failed");
    expect(failed.item?.state).toBe("queued");
    expect(queue.hasQueued("sess-drain")).toBe(true);

    // Subsequent delivery succeeds and drains the queue
    const deliveredBodies: string[] = [];
    const ok = await queue.dispatchNext("sess-drain", {
      deliver: async (item) => {
        deliveredBodies.push(item.body);
        return { ok: true, receipt: { id: "rcpt-1" } };
      },
    });
    expect(ok.dispatched).toBe(true);
    expect(ok.item?.state).toBe("dispatched");
    expect(deliveredBodies).toEqual(["First queued prompt"]);
    expect(queue.hasQueued("sess-drain")).toBe(false);

    const empty = await queue.dispatchNext("sess-drain", {
      deliver: async () => ({ ok: true }),
    });
    expect(empty).toEqual({ dispatched: false, item: null, reason: "empty" });
    db.close();
  });
});
