import { afterEach, describe, expect, test } from "bun:test";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { MeshAccessStore } from "../mesh-access-store.js";
import { accessRevocationTarget } from "../mesh-access.js";
import { accessTestFixture } from "../test-helpers/access-fixture.test.ts";
import { ShareCustodyError, ShareCustodyService, type ShareAuthChangeEvent } from "./service.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  cleanups.push(() => db.close?.());
  return db;
}

function installAccess(db: ControlPlaneSqliteTransactionalDatabase) {
  const f = accessTestFixture();
  const store = new MeshAccessStore(db, f.audience);
  store.importPolicy(f.policy, true, f.now);
  store.enroll({ networkId: f.policy.networkId, agentIds: ["fabric"], projects: [] }, new Set(), new Set(["fabric"]));
  store.importGrant(f.grant, f.now);
  return { f, store };
}

describe("ShareCustodyService & Share-bound grant confinement", () => {
  test("blocks external Share creation when protected ingress is unenforced", () => {
    const db = createDb();
    const service = new ShareCustodyService({
      hostNodeId: "host-a",
      database: db,
      isProtectedIngressEnforced: () => false,
    });

    expect(service.readiness().ready).toBe(false);
    let caught: unknown;
    try {
      service.createShare({
        networkId: "net-1",
        resource: { kind: "show", id: "show-1" },
        subjectPrincipalId: "person-bea",
        accessGrantRef: "issuer:grant-1",
        can: ["view"],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ShareCustodyError);
    expect((caught as ShareCustodyError).status).toBe(409);
    expect((caught as ShareCustodyError).code).toBe("protected_ingress_required");
  });

  test("enforces downward scope, fork exclusion, private override, sandbox requirement, distinct cancel, and immediate revocation", () => {
    const db = createDb();
    const { f, store } = installAccess(db);
    const now = f.now;
    const grantRef = accessRevocationTarget(f.grant.issuerId, f.grant.id);
    const events: ShareAuthChangeEvent[] = [];
    const service = new ShareCustodyService({
      hostNodeId: "host-a",
      database: db,
      meshAccessStore: store,
      isProtectedIngressEnforced: () => true,
      now: () => now,
    });
    service.onAuthChange((ev) => events.push(ev));

    // Rejects raw filesystem paths as project IDs.
    expect(() =>
      service.createShare({
        networkId: f.policy.networkId,
        resource: { kind: "project", id: "/tmp/some-repo" },
        subjectPrincipalId: f.grant.subjectId,
        accessGrantRef: "issuer:grant-path",
        can: ["view"],
      }),
    ).toThrow("canonical project ID");

    // Rejects prompt without enforced sandboxRequire unless unsandboxed is explicit.
    expect(() =>
      service.createShare({
        networkId: f.policy.networkId,
        resource: { kind: "project", id: "project.1234" },
        subjectPrincipalId: f.grant.subjectId,
        accessGrantRef: "issuer:grant-no-sandbox",
        can: ["view", "prompt"],
      }),
    ).toThrow("sandboxRequire");

    const share = service.createShare({
      requestId: "req-create-1",
      networkId: f.policy.networkId,
      resource: { kind: "project", id: "project.1234" },
      subjectPrincipalId: f.grant.subjectId,
      accessGrantRef: grantRef,
      can: ["view", "comment", "prompt"],
      sandboxRequire: {
        boundary: ["container"],
        filesystem: "project_worktree",
        hostLoopbackReachable: false,
      },
    });

    // Idempotent create replay returns exact same record.
    expect(
      service.createShare({
        requestId: "req-create-1",
        networkId: f.policy.networkId,
        resource: { kind: "project", id: "project.1234" },
        subjectPrincipalId: f.grant.subjectId,
        accessGrantRef: grantRef,
        can: ["view"],
      }).id,
    ).toBe(share.id);

    // Post-share session allowed when sandbox is enforced.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "prompt",
        target: { kind: "session", id: "sess-new", projectId: "project.1234", createdAt: now + 1000 },
        resolvedSandboxEnforced: true,
      }).allowed,
    ).toBe(true);

    // Denied if runtime fails to enforce sandbox boundary.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "prompt",
        target: { kind: "session", id: "sess-new", projectId: "project.1234", createdAt: now + 1000 },
        resolvedSandboxEnforced: false,
      }),
    ).toMatchObject({ allowed: false, reason: "sandbox_boundary_not_enforced" });

    // Distinct cancel authority is denied unless explicitly granted.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "cancel",
        target: { kind: "session", id: "sess-new", projectId: "project.1234", createdAt: now + 1000 },
      }),
    ).toMatchObject({ allowed: false, reason: "share_missing_capability:cancel" });

    // Pre-share session excluded.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "view",
        target: { kind: "session", id: "sess-old", projectId: "project.1234", createdAt: now - 5000 },
      }),
    ).toMatchObject({ allowed: false, reason: "session_predates_share" });

    // Session forked from pre-share/private parent excluded.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "view",
        target: {
          kind: "session",
          id: "sess-fork",
          projectId: "project.1234",
          createdAt: now + 1000,
          forkedFromPrivateOrPrior: true,
        },
      }),
    ).toMatchObject({ allowed: false, reason: "session_forked_from_private_or_prior" });

    // Explicit privateToHost overrides project Share.
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "view",
        target: {
          kind: "session",
          id: "sess-priv",
          projectId: "project.1234",
          createdAt: now + 1000,
          privateToHost: true,
        },
      }),
    ).toMatchObject({ allowed: false, reason: "resource_private_to_host" });

    // Immediate revocation bumps authGeneration and notifies listeners.
    const genBefore = service.currentAuthGeneration();
    const revoked = service.revokeShare(share.id, { denyGrantLocally: true });
    expect(revoked.revokedAt).toBeDefined();
    expect(service.currentAuthGeneration()).toBeGreaterThan(genBefore);
    expect(events.some((e) => e.reason === "revoked" && e.shareId === share.id)).toBe(true);
    expect(
      service.evaluate({
        shareId: share.id,
        principalId: f.grant.subjectId,
        capability: "view",
        target: { kind: "session", id: "sess-new", projectId: "project.1234", createdAt: now + 1000 },
      }),
    ).toMatchObject({ allowed: false, reason: "grant_locally_denied" });
  });

  test("closes coarse-grant bypass: Share-bound grant is refused by legacy unscoped RPC and emits event-driven auth changes", () => {
    const db = createDb();
    const { f, store } = installAccess(db);
    let now = f.now;

    const proof = store.verifyDelegation(f.delegation, f.now);
    const resource = { agentId: "fabric" };

    // Before Share binding, legacy unscoped check passes.
    expect(store.allowed(proof, "request", resource, f.now, false, { excludeShareBoundGrants: true })).toBe(true);

    // Presence / audit-free check writes zero audit rows.
    const auditBefore = db.query<{ c: number }>("SELECT COUNT(*) AS c FROM mesh_access_audit").get()!.c;
    const resolved = store.resolveAllowedGrant(proof, "discover", resource, f.now, { audit: false });
    expect(resolved).toEqual({
      allowed: true,
      grantId: f.grant.id,
      grantIssuerId: f.grant.issuerId,
      shareBound: false,
    });
    const auditAfter = db.query<{ c: number }>("SELECT COUNT(*) AS c FROM mesh_access_audit").get()!.c;
    expect(auditAfter).toBe(auditBefore);

    // Binding the grant to a Share via ShareCustodyService makes legacy unscoped RPC refuse it!
    const custody = new ShareCustodyService({
      hostNodeId: "host-a",
      database: db,
      meshAccessStore: store,
      isProtectedIngressEnforced: () => true,
      now: () => now,
    });
    const authEvents: ShareAuthChangeEvent[] = [];
    custody.onAuthChange((ev) => authEvents.push(ev));

    const grantRef = accessRevocationTarget(f.grant.issuerId, f.grant.id);
    const boundShare = custody.createShare({
      networkId: f.policy.networkId,
      resource: { kind: "show", id: "show-only-1" },
      subjectPrincipalId: f.grant.subjectId,
      accessGrantRef: grantRef,
      can: ["view"],
    });

    // Legacy unscoped RPC MUST now refuse this Share-bound grant!
    expect(store.allowed(proof, "request", resource, f.now, false, { excludeShareBoundGrants: true })).toBe(false);
    expect(store.allowed(proof, "message", resource, f.now, false, { excludeShareBoundGrants: true })).toBe(false);
    expect(store.isGrantShareBound(f.policy.networkId, grantRef)).toBe(true);

    // Even if a wire payload replays a stale time, the host decides when the grant expires.
    const request = {
      shareId: boundShare.id,
      principalId: f.grant.subjectId,
      capability: "view",
      target: { kind: "show", id: "show-only-1" },
      now: f.now,
    } as const;
    const view = (shareId = boundShare.id) => custody.evaluate({ ...request, shareId });
    expect(view().allowed).toBe(true);
    now = f.grant.expiresAt;
    expect(view()).toMatchObject({ allowed: false, reason: "grant_not_valid" });
    now = f.now;

    const offline = new ShareCustodyService({ hostNodeId: "host-a", database: db, now: () => now });
    expect(offline.evaluate(request)).toMatchObject({ allowed: false, reason: "grant_unknown" });
    offline.dispose();
    const unbacked = custody.createShare({
      networkId: f.policy.networkId,
      resource: { kind: "show", id: "show-only-1" },
      subjectPrincipalId: f.grant.subjectId,
      accessGrantRef: accessRevocationTarget(f.grant.issuerId, "never-imported"),
      can: ["view"],
    });
    expect(view(unbacked.id)).toMatchObject({ allowed: false, reason: "grant_unknown" });

    // Denying the person withdraws the Share too.
    store.revoke(f.policy.networkId, "principal", f.grant.subjectId, f.now);
    expect(view()).toMatchObject({ allowed: false, reason: "grant_revoked" });
    store.unrevoke(f.policy.networkId, "principal", f.grant.subjectId, f.now);
    expect(view().allowed).toBe(true);

    const genBeforeRevoke = custody.currentAuthGeneration();
    store.revoke(f.policy.networkId, "grant", grantRef, f.now);
    expect(custody.currentAuthGeneration()).toBeGreaterThan(genBeforeRevoke);
    expect(authEvents.some((e) => e.reason === "mesh_access_changed")).toBe(true);
    expect(view()).toMatchObject({ allowed: false, reason: "grant_revoked" });
    custody.dispose();
  });
});
