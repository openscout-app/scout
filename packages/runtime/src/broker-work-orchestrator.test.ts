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

async function callRouterRaw<T>(
  route: ReturnType<typeof createBrokerHttpRouter>,
  method: string,
  path: string,
  rawPayload: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const req = Readable.from(rawPayload ? [Buffer.from(rawPayload, "utf8")] : []) as IncomingMessage;
  req.method = method;
  req.url = path;
  req.headers = {
    host: "127.0.0.1:43110",
    ...headers,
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

async function callRouter<T>(
  route: ReturnType<typeof createBrokerHttpRouter>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  return callRouterRaw<T>(route, method, path, payload, body !== undefined ? { "content-type": "application/json" } : {});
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

    // Unified list + detail surface sweeps started via /v1/work/start.
    const listRes = await callRouter<{ runs: WorkRunSummary[] }>(router, "GET", "/v1/work/runs?mode=sweep");
    expect(listRes.status).toBe(200);
    expect(listRes.body.runs.map((r) => r.runId)).toEqual(["sweep-unified-1"]);

    const detailRes = await callRouter<WorkRunSummary>(router, "GET", "/v1/work/runs/work-sweep-unified-1");
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.mode).toBe("sweep");
    expect(detailRes.body.runId).toBe("sweep-unified-1");

    // Sweep retries with the same requestId deduplicate and conflicting specs return 409.
    const firstSweep = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Sweep idempotency check",
      mode: "sweep",
      representativePage: "/home",
      pages: ["/home", "/ops"],
      requestId: "sweep-req-1",
    });
    expect(firstSweep.status).toBe(200);

    const retrySweep = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Sweep idempotency check",
      mode: "sweep",
      representativePage: "/home",
      pages: ["/home", "/ops"],
      requestId: "sweep-req-1",
    });
    expect(retrySweep.status).toBe(200);
    expect(retrySweep.body.runId).toBe(firstSweep.body.runId);
    expect(workSweeps.list().length).toBe(2);

    const conflictSweep = await callRouter<{ error: string; code?: string }>(router, "POST", "/v1/work/start", {
      brief: "Different sweep brief",
      mode: "sweep",
      representativePage: "/home",
      pages: ["/home", "/ops"],
      requestId: "sweep-req-1",
    });
    expect(conflictSweep.status).toBe(409);
    expect(conflictSweep.body.code).toBe("request_id_conflict");
  });

  test("cancel during paused startup blocks worker launches and cancels in-flight dispatches", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    let releaseUpsert!: () => void;
    let upsertEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { upsertEntered = resolve; });
    const upsertGate = new Promise<void>((resolve) => { releaseUpsert = resolve; });
    let deliveryCalls = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => {
        if (record.state === "working") {
          upsertEntered();
          await upsertGate;
        }
      },
      acceptDelivery: async () => {
        deliveryCalls += 1;
        return { accepted: true } as ScoutDeliverResponse;
      },
    });

    const startPromise = orchestrator.start({
      runId: "run-cancel-race",
      brief: "Race test",
      mode: "panel",
      workers: ["codex", "claude"],
    });
    await enteredPromise;

    const cancelPromise = orchestrator.cancel("run-cancel-race", "Aborted mid-start");
    releaseUpsert();

    const [started, cancelled] = await Promise.all([startPromise, cancelPromise]);
    expect(deliveryCalls).toBe(0);
    expect(started.state).toBe("cancelled");
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.alreadyTerminal).toBe(false);

    // Also verify cancel during an already-in-flight acceptDelivery waits and cancels the created flight.
    let releaseDelivery!: () => void;
    let deliveryEntered!: () => void;
    const deliveryEnteredPromise = new Promise<void>((resolve) => { deliveryEntered = resolve; });
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const cancelledFlightIds: string[] = [];

    const orchestrator2 = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      acceptDelivery: async (req) => {
        deliveryEntered();
        await deliveryGate;
        return {
          accepted: true,
          flight: {
            id: "flt-inflight-1",
            invocationId: "inv-inflight-1",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "running",
            startedAt: 1000,
          },
          invocation: {
            id: "inv-inflight-1",
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: "agent-1",
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000,
          },
        } as ScoutDeliverResponse;
      },
      cancelFlight: async (flightId) => {
        cancelledFlightIds.push(flightId);
        return true;
      },
    });

    const start2 = orchestrator2.start({
      runId: "run-cancel-inflight",
      brief: "In-flight race",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });
    await deliveryEnteredPromise;
    const cancel2 = orchestrator2.cancel("run-cancel-inflight", "Stop now");
    releaseDelivery();

    const [, cancelResult2] = await Promise.all([start2, cancel2]);
    expect(cancelResult2.state).toBe("cancelled");
    expect(cancelResult2.cancelledFlightIds).toEqual(["flt-inflight-1"]);
    expect(cancelledFlightIds).toEqual(["flt-inflight-1"]);
  });

  test("retried requestId resumes stranded start after upsertRootWorkItem failure", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    let failFirstUpsert = true;
    const deliveries: ScoutDeliverRequest[] = [];

    const makeOrchestrator = () =>
      new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        upsertWorkItem: async () => {
          if (failFirstUpsert) {
            failFirstUpsert = false;
            throw new Error("Transient store failure");
          }
        },
        acceptDelivery: async (req) => {
          deliveries.push(req);
          const idx = deliveries.length;
          return {
            accepted: true,
            flight: {
              id: `flt-recover-${idx}`,
              invocationId: `inv-recover-${idx}`,
              requesterId: "operator",
              targetAgentId: `agent-${idx}`,
              state: "queued",
              startedAt: 1000 + idx,
            },
          } as ScoutDeliverResponse;
        },
      });

    const spec = {
      brief: "Recover stranded startup",
      mode: "panel" as const,
      workers: ["codex", "claude"],
      requestId: "req-recover-1",
    };

    await expect(makeOrchestrator().start(spec)).rejects.toThrow("Transient store failure");
    expect(deliveries.length).toBe(0);

    // Retry on a fresh orchestrator instance resumes and dispatches the planned workers.
    const recovered = await makeOrchestrator().start(spec);
    expect(deliveries.length).toBe(2);
    expect(recovered.state).toBe("active");
    expect(recovered.workers.every((w) => w.flightId !== null && w.state === "queued")).toBe(true);
    expect(runs.listRuns().length).toBe(1);
  });

  test("replayed onTerminalFlight callbacks never finish panel or relay runs early", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async (req) => {
        seq += 1;
        const invId = `inv-replay-${seq}`;
        const fltId = `flt-replay-${seq}`;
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
      readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
    });

    // 1. Panel replay after synthesizer is already running.
    const panel = await orchestrator.start({
      brief: "Panel replay guard",
      mode: "panel",
      workers: ["codex", "claude"],
      synthesize: "opus",
    });

    const w1Done: FlightRecord = {
      id: "flt-replay-1",
      invocationId: "inv-replay-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "completed",
      output: "Worker 1 done",
      completedAt: 2000,
    };
    const w2Done: FlightRecord = {
      id: "flt-replay-2",
      invocationId: "inv-replay-2",
      requesterId: "operator",
      targetAgentId: "agent-2",
      state: "completed",
      output: "Worker 2 done",
      completedAt: 2001,
    };

    await orchestrator.onTerminalFlight(w1Done, invocations.get("inv-replay-1"));
    await orchestrator.onTerminalFlight(w2Done, invocations.get("inv-replay-2"));
    expect(orchestrator.detail(panel.runId)?.state).toBe("active");
    expect(orchestrator.detail(panel.runId)?.synthesizer?.flightId).toBe("flt-replay-3");

    // Replaying worker 1 completion MUST NOT finish the parent while synthesizer is still running.
    await orchestrator.onTerminalFlight(w1Done, invocations.get("inv-replay-1"));
    expect(orchestrator.detail(panel.runId)?.state).toBe("active");
    expect(workItems.get(panel.workId)?.state).toBe("working");

    // 2. Relay replay of stage 1 while stage 2 is still running.
    const relay = await orchestrator.start({
      brief: "Relay replay guard",
      mode: "relay",
      workers: ["codex", "claude"],
    });
    const stage1Done: FlightRecord = {
      id: "flt-replay-4",
      invocationId: "inv-replay-4",
      requesterId: "operator",
      targetAgentId: "agent-4",
      state: "completed",
      output: "Stage 1 output",
      completedAt: 3000,
    };
    await orchestrator.onTerminalFlight(stage1Done, invocations.get("inv-replay-4"));
    expect(orchestrator.detail(relay.runId)?.state).toBe("active");
    expect(orchestrator.detail(relay.runId)?.workers[1]?.flightId).toBe("flt-replay-5");

    // Replaying stage 1 completion MUST NOT settle the relay while stage 2 is running.
    await orchestrator.onTerminalFlight(stage1Done, invocations.get("inv-replay-4"));
    expect(orchestrator.detail(relay.runId)?.state).toBe("active");
    expect(workItems.get(relay.workId)?.state).toBe("working");
  });

  test("concurrent conflicting requestId returns 409 and cancelling completed run preserves done state", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();
    const invocations = new Map<string, InvocationRequest>();
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => { firstEntered = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async (req) => {
        seq += 1;
        if (seq === 1) {
          firstEntered();
          await firstGate;
        }
        const invId = `inv-conc-${seq}`;
        const fltId = `flt-conc-${seq}`;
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
    });

    const firstStart = orchestrator.start({
      brief: "First plan",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
      requestId: "req-concurrent-1",
    });
    await firstEnteredPromise;

    await expect(
      orchestrator.start({
        brief: "Conflicting plan",
        mode: "panel",
        workers: ["codex"],
        synthesize: false,
        requestId: "req-concurrent-1",
      }),
    ).rejects.toMatchObject({ status: 409, code: "request_id_conflict" });

    releaseFirst();
    const started = await firstStart;

    // Finish the single worker -> run becomes completed and root work item becomes done.
    await orchestrator.onTerminalFlight(
      {
        id: "flt-conc-1",
        invocationId: "inv-conc-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        summary: "All good",
        completedAt: 2000,
      },
      invocations.get("inv-conc-1"),
    );
    expect(workItems.get(started.workId)?.state).toBe("done");

    // Cancelling an already-completed run must be a no-op and preserve done state.
    const cancelCompleted = await orchestrator.cancel(started.workId, "Late cancel");
    expect(cancelCompleted.alreadyTerminal).toBe(true);
    expect(cancelCompleted.state).toBe("completed");
    expect(workItems.get(started.workId)?.state).toBe("done");
  });

  test("HTTP validation rejects unknown mode with 400 and malformed/oversized cancel bodies without cancelling", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      acceptDelivery: async () => ({
        accepted: true,
        flight: {
          id: "flt-val-1",
          invocationId: "inv-val-1",
          requesterId: "operator",
          targetAgentId: "agent-1",
          state: "running",
          startedAt: 1000,
        },
      } as ScoutDeliverResponse),
    });

    const router = createTestRouter(orchestrator);

    const badMode = await callRouter<{ error: string; code?: string }>(router, "POST", "/v1/work/start", {
      brief: "Invalid mode check",
      mode: "typo",
      workers: ["codex"],
    });
    expect(badMode.status).toBe(400);
    expect(badMode.body.code).toBe("invalid_work_mode");

    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Valid run",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });
    expect(started.status).toBe(200);

    // Malformed JSON must fail with 400 and NOT cancel the run.
    const malformed = await callRouterRaw<{ error: string }>(
      router,
      "POST",
      `/v1/work/${started.body.workId}/cancel`,
      "{not-json",
      { "content-type": "application/json" },
    );
    expect(malformed.status).toBe(400);
    expect(orchestrator.detail(started.body.runId)?.state).toBe("active");

    // Oversized body (> 16KB) must fail with 413 and NOT cancel the run.
    const oversized = await callRouterRaw<{ error: string }>(
      router,
      "POST",
      `/v1/work/${started.body.workId}/cancel`,
      JSON.stringify({ reason: "x".repeat(20 * 1024) }),
      { "content-type": "application/json" },
    );
    expect(oversized.status).toBe(413);
    expect(orchestrator.detail(started.body.runId)?.state).toBe("active");

    // Empty body is valid and cancels cleanly.
    const emptyCancel = await callRouterRaw<WorkCancelResponse>(
      router,
      "POST",
      `/v1/work/${started.body.workId}/cancel`,
      "",
    );
    expect(emptyCancel.status).toBe(200);
    expect(emptyCancel.body.state).toBe("cancelled");
  });
});
