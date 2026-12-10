import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import { WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { meshRouteTierFor } from "./mesh-route-matrix.js";
import { DesignSweepCoordinator } from "./vercel-board/design-sweep.js";

class FakeResponse extends EventEmitter {
  body = "";
  destroyed = false;
  headers: Record<string, string> | undefined;
  status: number | undefined;
  writableEnded = false;

  writeHead(status: number, headers: Record<string, string> = {}): void {
    this.status = status;
    this.headers = headers;
  }

  write(chunk: string): void {
    this.body += chunk;
  }

  end(chunk?: string): void {
    if (chunk) this.body += chunk;
    this.writableEnded = true;
  }
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function createRouter(workSweeps: BrokerWorkSweepService) {
  const deps = {
    host: "127.0.0.1",
    port: 43110,
    nodeId: "node-1",
    meshId: "mesh-1",
    operatorActorId: "operator",
    brokerService: {},
    workSweeps,
    runtime: {
      snapshot: () => ({ nodes: {}, conversations: {} }),
      recentEvents: () => [],
      collaborationRecord: () => undefined,
      flightForInvocation: () => undefined,
      deleteEndpoint: () => {},
      upsertAgentIdentity: () => {},
      upsertEndpoint: () => {},
      listEndpoints: () => [],
      listMessages: () => [],
    },
    persistStore: async () => {},
    ensureRuntimeReady: async () => {},
    deliverMessage: async () => ({ ok: true }),
    handleCommand: async () => ({ ok: true }),
    handleInvocationRequest: async () => ({ ok: true }),
    recordFlight: async () => {},
    listReadCursorsForConversation: () => [],
    resolveReadCursor: async () => null,
    recordReadCursor: async () => {},
    setConversationTitle: async () => null,
  } as unknown as BrokerHttpRouterDeps;
  return createBrokerHttpRouter(deps);
}

async function httpJson<T>(
  routed: ReturnType<typeof createBrokerHttpRouter>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const req = new PassThrough() as PassThrough & {
    headers: Record<string, string>;
    method: string;
    url: string;
    transportContext: { transport: "loopback"; operator: true };
  };
  req.headers = { host: "127.0.0.1:43110", "content-type": "application/json" };
  req.method = method;
  req.url = path;
  req.transportContext = { transport: "loopback", operator: true };
  const res = new FakeResponse();
  const pending = routed(req as never, res as never);
  if (body !== undefined) {
    req.end(JSON.stringify(body));
  } else {
    req.end();
  }
  await pending;
  return {
    status: res.status ?? 0,
    body: (res.body ? JSON.parse(res.body) : null) as T,
  };
}

describe("BrokerWorkSweepService HTTP entry point (/v1/work/sweeps)", () => {
  test("stays strictly local in the mesh route tier matrix", () => {
    expect(meshRouteTierFor("GET", "/v1/work/sweeps")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/sweeps")).toBe("local");
    expect(meshRouteTierFor("GET", "/v1/work/sweeps/sweep-1")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/sweeps/sweep-1/evidence")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/sweeps/sweep-1/approve")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/sweeps/sweep-1/revision")).toBe("local");
  });

  test("runs a full calibration-gated design sweep end-to-end through HTTP routes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-sweeps-http-"));
    const db = new Database(":memory:");
    migrateControlPlaneDatabaseSchema(db);
    try {
      const pokedConnections: string[] = [];
      const registry = new WorkLifecycleRegistry(join(dir, "lifecycles"));
      const coordinator = new DesignSweepCoordinator({ database: db });
      const workSweeps = new BrokerWorkSweepService(
        coordinator,
        { lifecycles: () => registry.list() },
        (connectionId) => {
          pokedConnections.push(connectionId);
        },
      );
      const routed = createRouter(workSweeps);

      // 1. Start sweep via POST /v1/work/sweeps
      const started = await httpJson<{
        run: { id: string; state: string; lifecycleId: string };
        params: { representativePage: string; pages: Array<{ pageKey: string; workId: string }> };
        representativeWorkId: string;
        enqueuedTaskKey: string;
      }>(routed, "POST", "/v1/work/sweeps", {
        runId: "sweep-http-1",
        connectionId: "local",
        channel: "design",
        brief: "Tighten card density and typography",
        representativePage: "/overview",
        pages: [
          { pageKey: "/overview", route: "/overview", title: "Overview" },
          { pageKey: "/settings", route: "/settings", title: "Settings" },
          { pageKey: "/inbox", route: "/inbox", title: "Inbox" },
        ],
      });
      expect(started.status).toBe(200);
      expect(started.body.run.id).toBe("sweep-http-1");
      expect(started.body.run.lifecycleId).toBe("scout.design-sweep");
      expect(pokedConnections).toEqual(["local"]);

      // Only the representative page should be queued in vercel_board_outbox before calibration approval.
      const outboxBeforeApproval = db
        .query("SELECT * FROM vercel_board_outbox")
        .all();
      expect(outboxBeforeApproval).toHaveLength(1);

      // 2. List sweeps via GET /v1/work/sweeps
      const listed = await httpJson<{ sweeps: Array<{ run: { id: string }; calibrationOpen: boolean; evidenceCount: number }> }>(
        routed,
        "GET",
        "/v1/work/sweeps?connectionId=local&state=active",
      );
      expect(listed.status).toBe(200);
      expect(listed.body.sweeps).toHaveLength(1);
      expect(listed.body.sweeps[0]?.calibrationOpen).toBe(false);
      expect(listed.body.sweeps[0]?.evidenceCount).toBe(4);

      // 3. Record round 1 after_screenshot proof via POST /v1/work/sweeps/:runId/evidence
      const round1Proof = sha("overview-after-round-1");
      const ev1 = await httpJson<{ evidence: { id: string; round: number; sha256: string } }>(
        routed,
        "POST",
        "/v1/work/sweeps/sweep-http-1/evidence",
        {
          pageKey: "/overview",
          kind: "after_screenshot",
          ref: "file:///tmp/overview-r1.png",
          sha256: round1Proof,
        },
      );
      expect(ev1.status).toBe(200);
      expect(ev1.body.evidence.round).toBe(1);
      expect(ev1.body.evidence.sha256).toBe(round1Proof);

      // 4. Stale approval (mismatched digest) returns 409 without poking outbox
      const staleApprove = await httpJson<{ status: string; reason: string }>(
        routed,
        "POST",
        "/v1/work/sweeps/sweep-http-1/approve",
        {
          pageKey: "/overview",
          round: 1,
          proofKind: "after_screenshot",
          expectedProofSha256: sha("wrong-digest"),
        },
      );
      expect(staleApprove.status).toBe(409);
      expect(staleApprove.body.status).toBe("stale");
      expect(pokedConnections).toEqual(["local"]);

      // 5. Request revision on round 1 -> advances to round 2 and queues follow-up
      const rev1 = await httpJson<{ status: string; nextRound: number }>(
        routed,
        "POST",
        "/v1/work/sweeps/sweep-http-1/revision",
        {
          pageKey: "/overview",
          round: 1,
          proofKind: "after_screenshot",
          expectedProofSha256: round1Proof,
          note: "Increase header contrast",
        },
      );
      expect(rev1.status).toBe(200);
      expect(rev1.body.status).toBe("revision_requested");
      expect(rev1.body.nextRound).toBe(2);
      expect(pokedConnections).toEqual(["local", "local"]);

      // 6. Round 1 approval is now stale (409)
      const staleRound1 = await httpJson<{ status: string }>(
        routed,
        "POST",
        "/v1/work/sweeps/sweep-http-1/approve",
        {
          pageKey: "/overview",
          round: 1,
          proofKind: "after_screenshot",
          expectedProofSha256: round1Proof,
        },
      );
      expect(staleRound1.status).toBe(409);
      expect(staleRound1.body.status).toBe("stale");

      // 7. Record round 2 proof and approve with directionSummary -> unlocks siblings
      const round2Proof = sha("overview-after-round-2");
      const ev2 = await httpJson<{ evidence: { id: string; round: number } }>(
        routed,
        "POST",
        "/v1/work/sweeps/sweep-http-1/evidence",
        {
          pageKey: "/overview",
          kind: "after_screenshot",
          ref: "file:///tmp/overview-r2.png",
          sha256: round2Proof,
          supersedePriorForKind: true,
        },
      );
      expect(ev2.status).toBe(200);
      expect(ev2.body.evidence.round).toBe(2);

      const approved = await httpJson<{
        status: string;
        calibrationOpened: boolean;
        siblingOutboxRow: { payloadJson: string } | null;
        direction: { id: string } | null;
      }>(routed, "POST", "/v1/work/sweeps/sweep-http-1/approve", {
        pageKey: "/overview",
        round: 2,
        proofKind: "after_screenshot",
        expectedProofSha256: round2Proof,
        directionSummary: "Use 12px dense rows and strong hairline borders",
        note: "Looks sharp, roll out to remaining pages",
      });
      expect(approved.status).toBe(200);
      expect(approved.body.status).toBe("approved");
      expect(approved.body.calibrationOpened).toBe(true);
      expect(approved.body.siblingOutboxRow).toBeTruthy();
      expect(approved.body.direction?.id).toBeTruthy();
      expect(pokedConnections).toEqual(["local", "local", "local"]);

      // 8. Detail endpoint reflects open calibration, lifecycle preset, and all evidence
      const detail = await httpJson<{
        calibrationOpen: boolean;
        lifecycle: { lifecycle: { id: string } } | null;
        evidence: Array<{ kind: string; round: number }>;
      }>(routed, "GET", "/v1/work/sweeps/sweep-http-1");
      expect(detail.status).toBe(200);
      expect(detail.body.calibrationOpen).toBe(true);
      expect(detail.body.lifecycle?.lifecycle.id).toBe("scout.design-sweep");
      expect(detail.body.evidence.some((entry) => entry.kind === "direction")).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
