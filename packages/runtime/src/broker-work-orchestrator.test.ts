import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FlightRecord,
  InvocationRequest,
  ScoutDeliverRequest,
  ScoutDeliverResponse,
  WorkCancelResponse,
  WorkItemRecord,
  WorkRunSummary,
  WorkStartResponse,
} from "@openscout/protocol";

import { createBrokerHttpRouter } from "./broker-http-router.js";
import { BrokerWorkOrchestrator } from "./broker-work-orchestrator.js";
import { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { meshRouteTierFor } from "./mesh-route-matrix.js";
import { DesignSweepCoordinator } from "./vercel-board/design-sweep.js";
import { WorkRunStore } from "./work-evidence.js";

function createTestDb() {
  const db = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(db as never);
  return db as never;
}

function createTestRouter(workOrchestrator: BrokerWorkOrchestrator, workSweeps?: BrokerWorkSweepService) {
  return createBrokerHttpRouter({
    host: "127.0.0.1",
    port: 43110,
    nodeId: "node-test",
    meshId: "mesh-test",
    operatorActorId: "operator",
    workOrchestrator,
    workSweeps,
    brokerService: {},
    runtime: {
      snapshot: () => ({ nodes: {}, conversations: {}, endpoints: {} }),
      peek: () => ({ endpoints: {} }),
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
  } as never);
}

async function callRouter<T>(
  route: ReturnType<typeof createBrokerHttpRouter>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []) as IncomingMessage;
  req.method = method;
  req.url = path;
  req.headers = {
    host: "127.0.0.1:43110",
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };

  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader() { return this; },
    getHeader() { return undefined; },
    writeHead(code: number) {
      status = code;
      this.statusCode = code;
      this.headersSent = true;
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  await route(req, res);
  const raw = Buffer.concat(chunks).toString("utf8");
  return { status, body: (raw ? JSON.parse(raw) : {}) as T };
}

describe("BrokerWorkOrchestrator & /v1/work/* routes", () => {
  test("all new /v1/work/* orchestration routes stay local-only on mesh route matrix", () => {
    expect(meshRouteTierFor("POST", "/v1/work/start")).toBe("local");
    expect(meshRouteTierFor("GET", "/v1/work/runs")).toBe("local");
    expect(meshRouteTierFor("GET", "/v1/work/runs/run-1")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/work-1/cancel")).toBe("local");
  });

  test("dry-run resolves auto crew/harnesses without writing records or dispatching", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const deliveries: ScoutDeliverRequest[] = [];
    const upsertedWork: WorkItemRecord[] = [];

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      followUrlBase: () => "http://127.0.0.1:43120",
      acceptDelivery: async (req) => {
        deliveries.push(req);
        return { accepted: true } as ScoutDeliverResponse;
      },
      upsertWorkItem: async (record) => { upsertedWork.push(record); },
      listConfiguredCrewRoles: async () => [],
      listReadyHarnesses: async () => ["claude", "codex", "kimi"],
    });

    const router = createTestRouter(orchestrator);
    const res = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review auth middleware for race conditions",
      dryRun: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.mode).toBe("panel");
    expect(res.body.workers.map((w) => w.harness)).toEqual(["claude", "codex", "kimi"]);
    expect(res.body.synthesizer).not.toBeNull();
    expect(res.body.topology.isSwarm).toBe(true);
    expect(res.body.followUrl).toBe(`http://127.0.0.1:43120/work/${res.body.workId}`);
    expect(deliveries.length).toBe(0);
    expect(upsertedWork.length).toBe(0);
    expect(runs.listRuns().length).toBe(0);
  });

  test("panel + synthesize dispatches workers in parallel, fans in exactly once under concurrent completions, and settles root work", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const deliveries: ScoutDeliverRequest[] = [];
    const workItems = new Map<string, WorkItemRecord>();
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      followUrlBase: () => "http://127.0.0.1:43120",
      upsertWorkItem: async (record) => { workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async (req) => {
        seq += 1;
        deliveries.push(req);
        const invId = `inv-${seq}`;
        const fltId = `flt-${seq}`;
        const childWorkId = `work-child-${seq}`;
        const invocation: InvocationRequest = {
          id: invId,
          requesterId: req.requesterId ?? "operator",
          requesterNodeId: "node-local",
          targetAgentId: `agent-${seq}`,
          action: "consult",
          task: req.body,
          collaborationRecordId: childWorkId,
          metadata: req.invocationMetadata,
          createdAt: 1000 + seq,
        };
        invocations.set(invId, invocation);
        const flight: FlightRecord = {
          id: fltId,
          invocationId: invId,
          requesterId: invocation.requesterId,
          targetAgentId: invocation.targetAgentId,
          state: "queued",
          collaborationRecordId: childWorkId,
          startedAt: 1000 + seq,
        };
        return { kind: "delivery", accepted: true, flight, workItem: { id: childWorkId } } as unknown as ScoutDeliverResponse;
      },
      readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
    });

    const router = createTestRouter(orchestrator);
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Audit token refresh race conditions",
      mode: "panel",
      workers: ["codex/gpt-6.2-astra", "opus"],
      synthesize: "claude",
      requestId: "req-panel-1",
    });

    expect(started.status).toBe(200);
    expect(started.body.workers.length).toBe(2);
    expect(started.body.workers.map((w) => w.flightId)).toEqual(["flt-1", "flt-2"]);
    expect(started.body.synthesizer?.state).toBe("planned");
    expect(workItems.get(started.body.workId)?.state).toBe("working");

    // Idempotent retry with same requestId returns existing run without double-dispatching.
    const retry = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Audit token refresh race conditions",
      mode: "panel",
      workers: ["codex/gpt-6.2-astra", "opus"],
      synthesize: "claude",
      requestId: "req-panel-1",
    });
    expect(retry.status).toBe(200);
    expect(retry.body.runId).toBe(started.body.runId);
    expect(deliveries.length).toBe(2);

    // Conflicting payload on same requestId returns 409.
    const conflict = await callRouter<{ error: string }>(router, "POST", "/v1/work/start", {
      brief: "Different brief",
      mode: "panel",
      workers: ["codex/gpt-6.2-astra", "opus"],
      requestId: "req-panel-1",
    });
    expect(conflict.status).toBe(409);

    // Settle BOTH panel workers concurrently — synthesizer must dispatch exactly once!
    const flt1Done: FlightRecord = {
      id: "flt-1",
      invocationId: "inv-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "completed",
      summary: "Codex found missing mutex",
      output: "Codex verdict: pin host across 401 retry.",
      completedAt: 2000,
    };
    const flt2Done: FlightRecord = {
      id: "flt-2",
      invocationId: "inv-2",
      requesterId: "operator",
      targetAgentId: "agent-2",
      state: "completed",
      summary: "Opus flagged cache eviction",
      output: "Opus verdict: also invalidate settled cache on 401.",
      completedAt: 2001,
    };

    await Promise.all([
      orchestrator.onTerminalFlight(flt1Done, invocations.get("inv-1")),
      orchestrator.onTerminalFlight(flt2Done, invocations.get("inv-2")),
    ]);

    expect(deliveries.length).toBe(3);
    const synthDelivery = deliveries[2]!;
    expect(synthDelivery.body).toContain("Codex verdict: pin host across 401 retry.");
    expect(synthDelivery.body).toContain("Opus verdict: also invalidate settled cache on 401.");
    expect(synthDelivery.workItem?.parentId).toBe(started.body.workId);

    // Complete synthesizer -> root work item becomes done!
    await orchestrator.onTerminalFlight(
      {
        id: "flt-3",
        invocationId: "inv-3",
        requesterId: "operator",
        targetAgentId: "agent-3",
        state: "completed",
        summary: "Synthesized recommendation",
        output: "Both agree on pinning host; Opus adds cache invalidation.",
        completedAt: 3000,
      },
      invocations.get("inv-3"),
    );

    const detailRes = await callRouter<WorkRunSummary>(router, "GET", `/v1/work/runs/${started.body.workId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.state).toBe("completed");
    expect(detailRes.body.synthesizer?.state).toBe("completed");
    expect(workItems.get(started.body.workId)?.state).toBe("done");
  });

  test("relay mode advances stage-by-stage with prior outputs and halts cleanly on failure", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const deliveries: ScoutDeliverRequest[] = [];
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      resolveCrewRole: async (role) => ({ role, harness: role === "architect" ? "claude" : "codex", model: null }),
      acceptDelivery: async (req) => {
        seq += 1;
        deliveries.push(req);
        const invId = `inv-${seq}`;
        const fltId = `flt-${seq}`;
        const invocation: InvocationRequest = {
          id: invId,
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: `agent-${seq}`,
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000 + seq,
        };
        invocations.set(invId, invocation);
        return {
          accepted: true,
          invocation,
          flight: {
            id: fltId,
            invocationId: invId,
            requesterId: "operator",
            targetAgentId: invocation.targetAgentId,
            state: "queued",
            startedAt: 1000 + seq,
          },
        } as ScoutDeliverResponse;
      },
      readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
    });

    const started = await orchestrator.start({
      brief: "Add byte-limit parser",
      mode: "relay",
      workers: ["architect", "worker", "reviewer"],
    });

    expect(deliveries.length).toBe(1);
    expect(started.workers[0]?.state).toBe("queued");
    expect(started.workers[1]?.state).toBe("planned");
    expect(started.workers[2]?.state).toBe("planned");

    // Stage 1 succeeds -> Stage 2 dispatches with Stage 1 output.
    await orchestrator.onTerminalFlight(
      {
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        output: "Spec: parse KB/MB/GB suffixes.",
        completedAt: 2000,
      },
      invocations.get("inv-1"),
    );

    expect(deliveries.length).toBe(2);
    expect(deliveries[1]!.body).toContain("Spec: parse KB/MB/GB suffixes.");

    // Stage 2 fails -> Stage 3 is skipped/cancelled and NEVER dispatched.
    await orchestrator.onTerminalFlight(
      {
        id: "flt-2",
        invocationId: "inv-2",
        requesterId: "operator",
        targetAgentId: "agent-2",
        state: "failed",
        error: "Build failed",
        completedAt: 3000,
      },
      invocations.get("inv-2"),
    );

    expect(deliveries.length).toBe(2);
    const summary = orchestrator.detail(started.runId)!;
    expect(summary.state).toBe("failed");
    expect(summary.workers[2]?.state).toBe("cancelled");
  });

  test("POST /v1/work/:id/cancel cancels active flights and blocks late synthesizer dispatch", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const deliveries: ScoutDeliverRequest[] = [];
    const cancelledFlights: string[] = [];
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      acceptDelivery: async (req) => {
        seq += 1;
        deliveries.push(req);
        const invId = `inv-${seq}`;
        const fltId = `flt-${seq}`;
        const invocation: InvocationRequest = {
          id: invId,
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: `agent-${seq}`,
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000 + seq,
        };
        invocations.set(invId, invocation);
        return {
          accepted: true,
          invocation,
          flight: {
            id: fltId,
            invocationId: invId,
            requesterId: "operator",
            targetAgentId: invocation.targetAgentId,
            state: "running",
            startedAt: 1000 + seq,
          },
        } as ScoutDeliverResponse;
      },
      cancelFlight: async (flightId) => {
        cancelledFlights.push(flightId);
        return true;
      },
    });

    const router = createTestRouter(orchestrator);
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Investigate flaky test",
      mode: "panel",
      workers: ["codex", "claude"],
      synthesize: "opus",
    });

    const cancelled = await callRouter<WorkCancelResponse>(
      router,
      "POST",
      `/v1/work/${started.body.workId}/cancel`,
      { reason: "No longer needed" },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.state).toBe("cancelled");
    expect(cancelled.body.cancelledFlightIds.sort()).toEqual(["flt-1", "flt-2"]);
    expect(cancelledFlights.sort()).toEqual(["flt-1", "flt-2"]);

    // Late completion callbacks after cancel must NOT spawn the synthesizer!
    await orchestrator.onTerminalFlight(
      { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "agent-1", state: "completed", completedAt: 2000 },
      invocations.get("inv-1"),
    );
    await orchestrator.onTerminalFlight(
      { id: "flt-2", invocationId: "inv-2", requesterId: "operator", targetAgentId: "agent-2", state: "completed", completedAt: 2001 },
      invocations.get("inv-2"),
    );
    expect(deliveries.length).toBe(2);
  });

  test("mode sweep delegates cleanly to BrokerWorkSweepService and returns unified WorkStartResponse", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workSweeps = new BrokerWorkSweepService(new DesignSweepCoordinator({ database: db }));
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      workSweeps,
      defaultProjectPath: () => "/tmp/project",
      followUrlBase: () => "http://127.0.0.1:43120",
      acceptDelivery: async () => ({ accepted: true } as ScoutDeliverResponse),
    });

    const router = createTestRouter(orchestrator, workSweeps);
    const res = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Tighten card spacing",
      mode: "sweep",
      representativePage: "/home",
      pages: ["/home", "/settings"],
      runId: "sweep-unified-1",
    });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe("sweep");
    expect(res.body.runId).toBe("sweep-unified-1");
    expect(res.body.workId).toBe("work-sweep-unified-1");
    expect(res.body.topology.isSwarm).toBe(true);
    expect(res.body.topology.sweepRunId).toBe("sweep-unified-1");
    expect(res.body.workers.length).toBe(2);
  });
});
