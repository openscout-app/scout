import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { HubProposal, NodeDefinition } from "@openscout/protocol";

import { projectAssistantReadiness, projectConnectionsSnapshot } from "./connections-projection.js";
import { GUEST_GRANTS_SQLITE_SCHEMA, GuestGrantStore, type GuestGrantRecord } from "./guest-access.js";
import { signPeerRequestHybrid } from "./mesh-peer-auth.js";
import { buildSignedNodeCard, nodeFingerprint, nodeKeyId } from "./node-identity.js";
import { OperatorHubStore } from "./operator-hub.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

function sampleGrant(overrides: Partial<GuestGrantRecord> = {}): GuestGrantRecord {
  return {
    id: "grant-1",
    requestId: "req-1",
    keyId: "a".repeat(64),
    publicKey: "pub-key",
    pqPublicKey: "pq-pub-key",
    label: "Muse",
    actorId: "guest.muse",
    allowedTargets: ["scoutbot"],
    ownerHandle: "arach",
    createdAt: 1_000,
    expiresAt: 10_000,
    revokedAt: null,
    lastUsedAt: null,
    ...overrides,
  };
}

describe("Connections projection (pure)", () => {
  test("distinguishes requires_reapproval, waiting_for_transport, ready, connected, expired, and revoked", () => {
    const now = 5_000;
    expect(projectAssistantReadiness(sampleGrant({ pqPublicKey: null, lastUsedAt: null }), true, now, true)).toBe("requires_reapproval");
    expect(projectAssistantReadiness(sampleGrant({ pqPublicKey: null, lastUsedAt: 4_000 }), true, now, true)).toBe("requires_reapproval");
    expect(projectAssistantReadiness(sampleGrant({ pqPublicKey: null, lastUsedAt: null }), true, now, false)).toBe("ready");
    expect(projectAssistantReadiness(sampleGrant({ lastUsedAt: null }), false, now, true)).toBe("waiting_for_transport");
    expect(projectAssistantReadiness(sampleGrant({ lastUsedAt: 4_000 }), false, now, true)).toBe("waiting_for_transport");
    expect(projectAssistantReadiness(sampleGrant({ lastUsedAt: null }), true, now, true)).toBe("ready");
    expect(projectAssistantReadiness(sampleGrant({ lastUsedAt: 4_000 }), true, now, true)).toBe("connected");
    expect(projectAssistantReadiness(sampleGrant({ expiresAt: 4_000 }), true, now, true)).toBe("expired");
    expect(projectAssistantReadiness(sampleGrant({ revokedAt: 3_000 }), true, now, true)).toBe("revoked");
  });

  test("preserves older active grants behind more than 500 historical revoked records", () => {
    const db = new Database(":memory:");
    db.exec(GUEST_GRANTS_SQLITE_SCHEMA);
    const store = new GuestGrantStore(db as never, () => false);
    const baseNow = 1_700_000_000_000;
    const oldIdentity = testNodeIdentity();

    const oldActive = store.install({
      requestId: "req-old-active",
      clientPublicKey: oldIdentity.publicKey,
      clientPqPublicKey: oldIdentity.pqSigning!.publicKey,
      label: "Long-lived Muse",
      allowedTargets: ["scoutbot"],
      expiresAt: baseNow + 7 * 86_400_000,
    }, baseNow).grant;

    // Insert 505 newer revoked grants so list() (LIMIT 500) cannot see oldActive.
    const insert = db.query(`
      INSERT INTO guest_grants (
        id, request_id, key_id, public_key, pq_public_key, label, actor_id,
        allowed_targets_json, owner_handle, created_at, expires_at, revoked_at, last_used_at
      ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, '["scoutbot"]', NULL, ?7, ?8, ?9, NULL)
    `);
    for (let i = 0; i < 505; i += 1) {
      const ts = baseNow + 1_000 + i;
      insert.run(`rev-${i}`, `req-rev-${i}`, `${i.toString(16).padStart(64, "0")}`, "pub", `Old ${i}`, `guest.rev-${i}`, ts, ts + 60_000, ts + 1);
    }

    expect(store.list().some((g) => g.id === oldActive.id)).toBe(false);
    expect(store.hasActiveGrant(baseNow + 2_000)).toBe(true);
    expect(store.byId(oldActive.id)?.id).toBe(oldActive.id);

    const grants = store.listForConnections(baseNow + 2_000);
    expect(grants.some((g) => g.id === oldActive.id)).toBe(true);
    const snapshot = projectConnectionsSnapshot({
      now: baseNow + 2_000,
      localNode: { id: "node-1", meshId: "openscout", name: "MacBook", registeredAt: baseNow },
      nodes: [],
      guestGrants: grants,
    });
    expect(snapshot.access.activeAssistantCount).toBe(1);
    expect(snapshot.assistants[0]?.id).toBe(oldActive.id);
  });

  test("guest-revoke proposalId incorporates proposing principal so separate callers do not collide", () => {
    const store = new OperatorHubStore("/tmp/unused-operator-hub.json");
    const change = { kind: "guest-revoke" as const, grantId: "grant-1" };
    const idFromOperator = store.proposalId(change, "Revoke Muse", "req-1", { kind: "local_operator" });
    const idFromAgent = store.proposalId(change, "Revoke Muse", "req-1", { kind: "local_process", agentId: "codex" } as never);
    expect(idFromOperator).not.toBe(idFromAgent);
  });

  test("projects thisMachine, machines, assistants, access summary, and advancedNetworking without extra state", () => {
    const now = 5_000;
    const identity = testNodeIdentity();
    const keyId = nodeKeyId(identity.publicKey);
    const pin = "b".repeat(64);
    const card = buildSignedNodeCard(identity, {
      nodeId: "node-macbook",
      label: "MacBook Pro",
      version: "0.8.5",
      capabilities: ["broker"],
      endpoints: ["https://100.64.0.20:43110"],
      tls: { spkiFingerprint: pin },
    });

    const localNode: NodeDefinition = {
      id: "node-macbook",
      meshId: "openscout",
      name: "MacBook Pro",
      hostName: "macbook.local",
      brokerUrl: "http://127.0.0.1:43110",
      advertiseScope: "local",
      registeredAt: 1_000,
      lastSeenAt: 4_900,
    };
    const studioNode: NodeDefinition = {
      id: "node-studio",
      meshId: "openscout",
      name: "Mac Studio",
      hostName: "studio.local",
      brokerUrl: "https://100.64.0.21:43110",
      advertiseScope: "mesh",
      registeredAt: 1_000,
      lastSeenAt: 4_800,
    };

    const proposals: HubProposal[] = [
      {
        id: "prop-revoke-1",
        change: { kind: "guest-revoke", grantId: "grant-ready" },
        rationale: "Revoke stale Muse grant",
        proposedBy: { kind: "agent", agentId: "codex" } as never,
        preview: {},
        state: "pending",
      },
      {
        id: "prop-notif-ignored",
        change: { kind: "notifications", patch: { desktopBanners: false } },
        rationale: "Quiet banners",
        proposedBy: { kind: "agent", agentId: "codex" } as never,
        preview: {},
        state: "pending",
      },
    ];

    const snapshot = projectConnectionsSnapshot({
      now,
      localNode,
      nodes: [studioNode, localNode],
      bindState: {
        scope: "local",
        transportMode: "guest",
        guestTransportActive: true,
        endpoints: ["https://100.64.0.20:43110"],
        tlsSpkiFingerprint: pin,
        mdnsAdvertising: false,
      },
      nodeCard: card,
      gateMode: "enforce",
      trustedPeers: [
        {
          keyId: "c".repeat(64),
          publicKey: "peer-pub",
          label: "Mac Studio",
          nodeId: "node-studio",
          tier: "control",
          grantedAt: 1_000,
          revokedAt: null,
          lastSeenAt: 4_800,
        },
      ],
      pendingEnrollments: 1,
      guestGrants: [
        sampleGrant({ id: "grant-connected", requestId: "req-c", label: "Muse Live", lastUsedAt: 4_950 }),
        sampleGrant({ id: "grant-ready", requestId: "req-r", label: "Muse Ready", lastUsedAt: null }),
        sampleGrant({ id: "grant-expired", requestId: "req-e", label: "Old Muse", expiresAt: 4_000 }),
        sampleGrant({ id: "grant-revoked", requestId: "req-v", label: "Revoked Muse", revokedAt: 2_000 }),
      ],
      proposals,
    });

    expect(snapshot.protocol).toBe("scout-connections/1");
    expect(snapshot.thisMachine).toMatchObject({
      nodeId: "node-macbook",
      label: "MacBook Pro",
      keyId,
      fingerprint: nodeFingerprint(identity.publicKey),
      operatorScope: "local",
      transportMode: "guest",
      guestTransportActive: true,
      transportReady: true,
      tlsSpkiFingerprint: pin,
      mdnsAdvertising: false,
      gateMode: "enforce",
    });

    expect(snapshot.machines.map((m) => ({ id: m.id, local: m.local, tier: m.tier }))).toEqual([
      { id: "node-macbook", local: true, tier: "local" },
      { id: "node-studio", local: false, tier: "control" },
    ]);

    expect(snapshot.assistants.map((a) => [a.id, a.readiness])).toEqual([
      ["grant-connected", "connected"],
      ["grant-ready", "ready"],
      ["grant-expired", "expired"],
      ["grant-revoked", "revoked"],
    ]);

    expect(snapshot.access).toEqual({
      activeAssistantCount: 2,
      requiresReapprovalCount: 0,
      waitingForTransportCount: 0,
      readyAssistantCount: 1,
      connectedAssistantCount: 1,
      expiredAssistantCount: 1,
      revokedAssistantCount: 1,
      pendingProposalCount: 1,
      pendingProposals: [
        { id: "prop-revoke-1", kind: "guest-revoke", rationale: "Revoke stale Muse grant", state: "pending" },
      ],
    });

    expect(snapshot.advancedNetworking).toEqual({
      directNetworkingOptedIn: false,
      mdnsAdvertising: false,
      trustedPeerCount: 1,
      pendingEnrollmentCount: 1,
    });
  });

  test("filters dormant untrusted legacy nodes and duplicate broker URLs from machines", () => {
    const now = 1_750_000_000_000;
    const localNode: NodeDefinition = {
      id: "laptop-local-openscout",
      meshId: "openscout",
      name: "laptop.local",
      hostName: "laptop.local",
      brokerUrl: "https://192.0.2.10:43110",
      advertiseScope: "mesh",
      registeredAt: now - 10_000,
      lastSeenAt: now - 500,
    };
    const liveDesktop: NodeDefinition = {
      id: "desktop-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "https://192.0.2.20:43110",
      advertiseScope: "mesh",
      registeredAt: now - 10_000,
      lastSeenAt: now - 1_000,
    };
    const dormantDesktop: NodeDefinition = {
      id: "desktop-local-openscout",
      meshId: "openscout",
      name: "desktop",
      hostName: "desktop.local",
      brokerUrl: "http://192.0.2.50:43110",
      advertiseScope: "mesh",
      registeredAt: now - 80 * 24 * 60 * 60 * 1000,
      lastSeenAt: now - 75 * 24 * 60 * 60 * 1000,
    };
    const snapshot = projectConnectionsSnapshot({
      now,
      localNode,
      nodes: [localNode, liveDesktop, dormantDesktop],
      trustedPeers: [
        {
          keyId: "d".repeat(64),
          label: "desktop",
          nodeId: liveDesktop.id,
          tier: "control",
          lastSeenAt: now - 1_000,
        },
      ],
    });
    expect(snapshot.machines.map((m) => m.id)).toEqual([localNode.id, liveDesktop.id]);
  });
});

describe("GET /v1/connections and guest-revoke proposal lifecycle on live broker-daemon", () => {
  test("projects live guest grant readiness, dry-run previews guest-revoke, and applies only on operator approval", async () => {
    const h = await broker.startBroker();
    await broker.seedBasicConversation(h);
    const muse = testNodeIdentity();
    const node = await broker.getJson<{ id: string; card: { keyId: string } }>(h.baseUrl, "/v1/node");

    // 1. Initial connections snapshot: local scope, zero assistants.
    const initial = await broker.getJson<Record<string, any>>(h.baseUrl, "/v1/connections");
    expect(initial.protocol).toBe("scout-connections/1");
    expect(initial.thisMachine.nodeId).toBe(h.nodeId);
    expect(initial.thisMachine.operatorScope).toBe("local");
    expect(initial.machines[0]).toMatchObject({ id: h.nodeId, local: true });
    expect(initial.assistants).toEqual([]);

    // 2. Guest requests to /v1/connections are refused (local-only route).
    const installed = await broker.postJson<{ grant: { id: string; requestId: string } }>(h.baseUrl, "/v1/guest-grants", {
      requestId: "conn-proj-01",
      clientPublicKey: muse.publicKey,
      clientPqPublicKey: muse.pqSigning!.publicKey,
      label: "Muse",
      allowedTargets: ["fabric"],
    });
    const guestAttempt = await fetch(h.baseUrl + "/v1/connections", {
      headers: signPeerRequestHybrid(muse, {
        method: "GET",
        path: "/v1/connections",
        body: "",
        destinationKeyId: node.card.keyId,
      }),
    });
    expect(guestAttempt.status).toBe(403);

    // 3. Connections snapshot now lists Muse with its scope and readiness.
    const withMuse = await broker.getJson<Record<string, any>>(h.baseUrl, "/v1/connections");
    expect(withMuse.assistants).toHaveLength(1);
    expect(withMuse.assistants[0]).toMatchObject({
      id: installed.grant.id,
      requestId: "conn-proj-01",
      label: "Muse",
      status: "active",
      allowedTargets: ["fabric"],
      postQuantum: true,
    });
    expect(withMuse.access.activeAssistantCount).toBe(1);

    // 4. Dry-run guest-revoke proposal previews revocation WITHOUT revoking the grant.
    const dryRun = await broker.postJson<Record<string, any>>(h.baseUrl, "/v1/hub/proposals", {
      change: { kind: "guest-revoke", grantId: installed.grant.id },
      rationale: "Preview revoking Muse",
      dryRun: true,
    });
    expect(dryRun.preview.before).toMatchObject({ id: installed.grant.id, status: "active" });
    expect(dryRun.preview.after).toMatchObject({ id: installed.grant.id, status: "revoked" });

    // Muse still works after dry-run.
    const whoDuringDryRun = await fetch(h.baseUrl + "/v1/guest/whoami", {
      headers: signPeerRequestHybrid(muse, {
        method: "GET",
        path: "/v1/guest/whoami",
        body: "",
        destinationKeyId: node.card.keyId,
      }),
    });
    expect(whoDuringDryRun.status).toBe(200);

    // 5. Queue a guest-revoke proposal -> visible in /v1/connections pendingProposals; still active until approved!
    const queued = await broker.postJson<{ id: string; state: string }>(h.baseUrl, "/v1/hub/proposals", {
      change: { kind: "guest-revoke", grantId: installed.grant.id },
      rationale: "Revoke Muse after QA",
      requestId: "req-prop-revoke-1",
    });
    expect(queued.state).toBe("pending");

    // Muse making another authenticated request (updating lastUsedAt) must NOT block approving the proposal.
    const whoBeforeApprove = await fetch(h.baseUrl + "/v1/guest/whoami", {
      headers: signPeerRequestHybrid(muse, {
        method: "GET",
        path: "/v1/guest/whoami",
        body: "",
        destinationKeyId: node.card.keyId,
      }),
    });
    expect(whoBeforeApprove.status).toBe(200);

    const withPending = await broker.getJson<Record<string, any>>(h.baseUrl, "/v1/connections");
    expect(withPending.access.pendingProposalCount).toBe(1);
    expect(withPending.access.pendingProposals[0]).toMatchObject({
      id: queued.id,
      kind: "guest-revoke",
      state: "pending",
    });

    // 6. Operator approves the proposal -> grant is revoked, decidedBy is recorded, and subsequent guest requests return 401.
    const approved = await broker.postJson<{ state: string; decidedBy?: { kind: string } }>(h.baseUrl, `/v1/hub/proposals/${queued.id}/approve`, {});
    expect(approved.state).toBe("approved");
    expect(approved.decidedBy).toEqual({ kind: "local_operator" });

    const whoAfterRevoke = await fetch(h.baseUrl + "/v1/guest/whoami", {
      headers: signPeerRequestHybrid(muse, {
        method: "GET",
        path: "/v1/guest/whoami",
        body: "",
        destinationKeyId: node.card.keyId,
      }),
    });
    expect(whoAfterRevoke.status).toBe(401);

    const afterRevoke = await broker.getJson<Record<string, any>>(h.baseUrl, "/v1/connections");
    expect(afterRevoke.access.activeAssistantCount).toBe(0);
    expect(afterRevoke.access.revokedAssistantCount).toBe(1);
    expect(afterRevoke.access.pendingProposalCount).toBe(0);
    expect(afterRevoke.assistants[0]).toMatchObject({ id: installed.grant.id, status: "revoked", readiness: "revoked" });
  }, 20_000);
});
