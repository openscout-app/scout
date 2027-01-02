import { contractedWork } from "./test-helpers/contracted-work.js";
import { enforceRunTransition } from "./work-run.js";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execSystemFile } from "./system-probes/exec.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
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
  WorkRunUsage,
  WorkStartResponse,
} from "@openscout/protocol";
import { SCOUT_RUNTIME_CATALOG, validateCollaborationRecord } from "@openscout/protocol";

import { createBrokerHttpRouter } from "./broker-http-router.js";
import {
  BrokerWorkOrchestrator,
  createDaemonWorkFlightCanceller,
  createGitBakeoffWorktreePreparer,
} from "./broker-work-orchestrator.js";
import { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { meshRouteTierFor } from "./mesh-route-matrix.js";
import { DesignSweepCoordinator } from "./vercel-board/design-sweep.js";
import { assertAction } from "./sql-gate.js";
import { readWorkRunUsage } from "./work-run-usage.js";
import { WorkRunStore } from "./work-evidence.js";

function createTestDb() {
  const db = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(db as never);
  return db as never;
}

function createTestRouter(
  workOrchestrator: BrokerWorkOrchestrator,
  workSweeps?: BrokerWorkSweepService,
  extra: Record<string, unknown> = {},
) {
  return createBrokerHttpRouter({
    host: "127.0.0.1",
    port: 43110,
    nodeId: "node-test",
    meshId: "mesh-test",
    operatorActorId: "operator",
    workOrchestrator,
    workSweeps,
    brokerService: {},
    ...extra,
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
  // These calls stand for the operator's signed terminal: /v1/work/start
  // attributes its requester, and only a proven operator may default to it.
  Object.assign(req, { transportContext: path.startsWith("/v1/mesh/")
    ? { transport: "remote", peer: { keyId: "peer-key", tier: "control" } }
    : { transport: "loopback", operator: true } });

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
  test("plan contract gates only the integration root across terminal reconciliation and replay", async () => {
    const runs = new WorkRunStore(createTestDb());
    const deliveries: ScoutDeliverRequest[] = [];
    const roots = new Map<string, WorkItemRecord>();
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local", operatorActorId: "operator", runs,
      getWorkItem: id => roots.get(id),
      upsertWorkItem: async record => { expect(validateCollaborationRecord(record)).toEqual([]); roots.set(record.id, record); },
      acceptDelivery: async req => {
        deliveries.push(req);
        return { kind: "delivery", accepted: true, flight: { id: "flt", invocationId: "inv", state: "queued" } } as ScoutDeliverResponse;
      },
    });
    const router = createTestRouter(orchestrator);
    const start = (runContract: unknown) => callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      mode: "panel", brief: "Integrate", workers: ["codex"], synthesize: false, requestId: "plan", runContract,
    });
    const contract = contractedWork().runContract;
    contract.budgets.deadlineAt = Date.now() + 60000;
    expect((await start({ ...contract, acceptance: { by: "reviewer", required: true } })).status).toBe(400);
    expect((await start(null)).status).toBe(400);
    expect((await start({ ...contract, budgets: { maxTurns: 1, deadlineAt: 1 } })).status).toBe(400);
    expect((await start({ ...contract, mode: "workload", workload: "job" })).status).toBe(400);
    expect(runs.listRuns()).toHaveLength(0);
    expect(deliveries).toHaveLength(0);
    const { body, status } = await start(contract);
    expect(status).toBe(200);
    expect(runs.getRun(body.runId)?.params.runContract).toEqual(contract);
    expect(deliveries[0]?.runContract).toBeUndefined();
    const root = roots.get(body.workId)!;
    expect(root).toMatchObject({ requestedById: "operator", ownerId: "agent-a", runContract: contract });
    expect(() => enforceRunTransition(root, { ...root, acceptanceState: "accepted" }, 100, "operator")).toThrow("not ready");
    roots.set(root.id, { ...root, metadata: { ...root.metadata, runState: { turns: 1 } } });
    await orchestrator.onTerminalFlight({ id: "flt", invocationId: "inv", state: "completed", requesterId: "operator",
      targetAgentId: "agent-a", completedAt: Date.now() }, { metadata: deliveries[0]!.invocationMetadata } as InvocationRequest);
    const review = roots.get(root.id)!;
    expect(review.summary).toContain("task_checkpoint");
    expect(review).toMatchObject({ state: "review", acceptanceState: "pending", nextMoveOwnerId: "agent-a",
      runContract: contract, metadata: { runState: { turns: 1 } } });
    expect(() => enforceRunTransition(review, { ...review, state: "done", acceptanceState: "accepted" }, 101, "operator")).toThrow("run_done_refused");
    expect((await start(contract)).status).toBe(200);
    expect(roots.get(root.id)).toBe(review);
    expect((await start(undefined)).status).toBe(409);
    expect(deliveries).toHaveLength(1);
  });

  test("all new /v1/work/* orchestration routes stay local-only on mesh route matrix", () => {
    expect(meshRouteTierFor("POST", "/v1/work/start")).toBe("local");
    expect(meshRouteTierFor("GET", "/v1/work/plan")).toBe("local");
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

  test("a plan previews its watcher without attaching it, then attaches it before the first worker starts", async () => {
    const runs = new WorkRunStore(createTestDb());
    const order: string[] = [];
    const binding = {
      setup: "watcher", seat: "watcher", every: "1h", everyMs: 3_600_000, session: "fresh" as const, paths: ["src"], anchors: ["STORY.md"],
      projectRoot: "/tmp/project", executionMode: "work" as const, runtime: "claude/opus",
    };
    let refuse = false;
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local", operatorActorId: "operator", runs, defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { order.push(`root:${record.state}`); },
      acceptDelivery: async () => {
        order.push("worker");
        return { kind: "delivery", accepted: true, flight: { id: `flt-${order.length}`, invocationId: "inv", state: "queued" } } as ScoutDeliverResponse;
      },
      watch: {
        bind: async ({ watch }) => {
          if (watch === "missing") throw new Error("no watcher setup \"missing\" in crew.json");
          return binding;
        },
        attachBound: ({ scope }) => {
          if (refuse) throw new Error("the store is closed");
          order.push(`watch:${scope.kind === "mission" ? scope.missionId : scope.kind}`);
          return { id: "role-watch-1" } as never;
        },
      },
    });
    const spec = { brief: "Ship the inbox", mode: "panel" as const, workers: ["codex"], synthesize: false as const, watch: "watcher" };

    const dry = await orchestrator.start({ ...spec, dryRun: true });
    expect(dry.watch).toEqual({ ...binding, assignmentId: null });
    expect(order).toEqual([]);
    expect(runs.listRuns()).toEqual([]);
    await expect(orchestrator.start({ ...spec, watch: "missing" })).rejects.toMatchObject({ status: 400, code: "invalid_watch" });
    expect(order).toEqual([]);

    const started = await orchestrator.start({ ...spec, requestId: "plan-1" });
    expect(order).toEqual(["root:working", `watch:${started.workId}`, "worker"]);
    expect(started.watch).toEqual({ ...binding, assignmentId: "role-watch-1" });
    expect(orchestrator.detail(started.workId)!.watch!.assignmentId).toBe("role-watch-1");
    // A retry neither attaches again nor accepts a different watcher.
    expect((await orchestrator.start({ ...spec, requestId: "plan-1" })).watch!.assignmentId).toBe("role-watch-1");
    expect(order.filter((step) => step.startsWith("watch:"))).toHaveLength(1);
    await expect(orchestrator.start({ ...spec, watch: { every: "2h" }, requestId: "plan-1" })).rejects.toMatchObject({ status: 409 });

    // The work goes on when the watcher cannot be attached, and says so.
    refuse = true;
    const unwatched = await orchestrator.start(spec);
    expect(unwatched).toMatchObject({ state: "active", watch: { assignmentId: null }, warnings: expect.arrayContaining([expect.stringContaining("the store is closed")]) });
  });

  test("a plan records who should answer and who did, and stops only for a name it cannot place", async () => {
    const runs = new WorkRunStore(createTestDb());
    const flights = new Map<string, FlightRecord>();
    const deliveries: ScoutDeliverRequest[] = [];
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local", operatorActorId: "operator", runs, defaultProjectPath: () => "/tmp/project",
      runtimeCatalog: () => SCOUT_RUNTIME_CATALOG,
      readHarnessAccounts: async () => ({
        codex: { label: null, models: [{ id: "gpt-6.3-astra" }] },
        kimi: { label: "kimi-code subscription", models: [{ id: "kimi-code/k3", label: "K3" }] },
      }),
      resolveCrewRole: async (role) => role === "sonnet" ? { role, harness: "codex", model: "gpt-6.3-astra" }
        : role === "haiku" ? { unavailable: 'crew role "haiku" has no available runtime' } : null,
      getFlight: (id) => flights.get(id),
      acceptDelivery: async (req) => {
        deliveries.push(req);
        const flight = { id: `flt-${deliveries.length}`, invocationId: `inv-${deliveries.length}`, state: "running" } as FlightRecord;
        flights.set(flight.id, flight);
        return { kind: "delivery", accepted: true, flight } as ScoutDeliverResponse;
      },
    });
    const plan = (...workers: string[]) => ({ brief: "Review", mode: "panel" as const, workers });

    // A crew role keeps its name, even one that is also a model family.
    const dry = await orchestrator.start({ ...plan("gpt-6.3-astra", "sonnet", "opus", "kimi"), dryRun: true });
    expect(dry.workers.map(({ role, route }) => [role, route!.harness, route!.model, route!.availability])).toEqual([
      [null, "codex", "gpt-6.3-astra", "verified"], ["sonnet", "codex", "gpt-6.3-astra", "verified"],
      [null, "claude", "claude-opus-5-6", "not_verified"], [null, "kimi", null, "not_verified"],
    ]);
    expect(dry.warnings).toEqual(["Not confirmed before launch: opus (claude-opus-5-6 not verified for the account), kimi (model not pinned)."]);

    await expect(orchestrator.start(plan("haiku"))).rejects.toMatchObject({ code: "crew_role_unavailable" });
    await expect(orchestrator.start(plan("k3"))).rejects.toMatchObject({
      status: 400, code: "ambiguous_model_name", message: expect.stringMatching(/\n  kimi  \(.*cannot select a model.*\n  opencode\/opencode-go\/kimi-k3  /),
    });
    await expect(orchestrator.start(plan("minimax"))).rejects.toMatchObject({
      status: 400, code: "unknown_crew_role", message: expect.stringContaining("  opencode/opencode-go/minimax-m3  "),
    });
    expect(deliveries).toHaveLength(0);
    expect(runs.listRuns()).toHaveLength(0);

    const started = await orchestrator.start(plan("gpt-6.3-astra", "opus"));
    expect(started.warnings).toEqual(["Not confirmed before launch: opus (claude-opus-5-6 not verified for the account)."]);
    const settle = async (id: string, model: object) => {
      const flight = { ...flights.get(id)!, state: "completed", metadata: { dispatchAck: { executionResolution: { harness: { resolved: "codex", observed: "codex" }, model } } } } as FlightRecord;
      flights.set(id, flight);
      await orchestrator.onTerminalFlight(flight, { metadata: { workPlanRunId: started.runId, workPlanWorkerIndex: 0, workPlanStageRole: "worker" } } as unknown as InvocationRequest);
    };
    await settle("flt-1", { resolved: "gpt-6.3-astra" });
    expect(orchestrator.detail(started.workId)!.workers[0]!.answered).toMatchObject({ model: null, substituted: false });
    // The harness names its model after the flight completed.
    flights.set("flt-1", { ...flights.get("flt-1")!, metadata: { dispatchAck: { executionResolution: { harness: { resolved: "codex", observed: "codex" }, model: { resolved: "gpt-6.3-astra", observed: "gpt-6.2-sol" } } } } });
    const [answered, waiting] = orchestrator.detail(started.workId)!.workers;
    expect(answered).toMatchObject({ route: { model: "gpt-6.3-astra" }, answered: { model: "gpt-6.2-sol", substituted: true } });
    expect(waiting!.answered ?? null).toBeNull();

    // Handing one worker over plans a new route and leaves the others alone.
    const moved = await orchestrator.reassignWorker(started.workId, 1, { worker: "kimi" });
    expect(moved.run.workers.map(({ route }) => [route!.harness, route!.pinned])).toEqual([["codex", true], ["kimi", false]]);
    const added = await orchestrator.addWorker(started.workId, { worker: "codex/gpt-6.2-sol" });
    expect(added.run.workers.map(({ route }) => route!.availability)).toEqual(["verified", "not_verified", "not_listed"]);
  });

  test("responses name the model a profile or alias resolves to, and dispatch still sends the profile", async () => {
    const runs = new WorkRunStore(createTestDb());
    const deliveries: ScoutDeliverRequest[] = [];
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local", operatorActorId: "operator", runs, defaultProjectPath: () => "/tmp/project",
      // Newer than the bundled catalog, as a refreshed one is.
      runtimeCatalog: () => ({ ...SCOUT_RUNTIME_CATALOG, harnesses: SCOUT_RUNTIME_CATALOG.harnesses.map(harness => ({
        ...harness, models: harness.models.map(model => model.family === "Opus" && model.default ? { ...model, id: "claude-opus-next" } : model),
      })) }),
      acceptDelivery: async req => {
        deliveries.push(req);
        return { kind: "delivery", accepted: true, flight: { id: `flt-${deliveries.length}`, invocationId: "inv", state: "queued" } } as ScoutDeliverResponse;
      },
    });
    const spec = { brief: "Review", mode: "panel" as const, workers: ["opus", "claude/opus/high", "deepseek", "kimi", "@reviewer"], synthesize: "neon" };
    const dry = await orchestrator.start({ ...spec, dryRun: true });
    const named = (result: WorkStartResponse) => [...result.workers, result.synthesizer!].map(worker => [worker.harness, worker.resolvedModel]);
    expect(named(dry)).toEqual([
      ["claude", "claude-opus-next"], ["claude", "claude-opus-next"], ["opencode", "opencode-go/deepseek-v4.1-flash"], ["kimi", null], [null, null], ["antigravity", "gemini-4-neon"],
    ]);
    const started = await orchestrator.start(spec);
    expect(named(started)).toEqual(named(dry));
    expect(deliveries.map(({ target, execution }) => [target?.kind, execution?.model])).toEqual([
      ["runtime_profile", undefined], ["project_path", "opus"], ["runtime_profile", undefined], ["runtime_profile", undefined], ["agent_label", undefined],
    ]);
    expect(JSON.stringify(runs.getRun(started.runId)?.params)).not.toContain("resolvedModel");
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
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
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
    // Each stage carries the swarm's title, so clients need not name it from a prompt.
    expect(started.body.title).toBeTruthy();
    expect(deliveries.map((d) => d.invocationMetadata?.workPlanTitle)).toEqual([started.body.title, started.body.title]);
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

    // A reassigned root without an explicit next move keeps its owner on settlement.
    const root = workItems.get(started.body.workId)!;
    workItems.set(root.id, { ...root, ownerId: "panel-lead", nextMoveOwnerId: undefined });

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
    const usageRouter = createTestRouter(orchestrator, undefined, {
      brokerService: { budget: async ({ id }: { id: string }) => assertAction(db,
        () => readWorkRunUsage(db, id), { statements: 2, rows: 5, bytes: 16384 }) },
    });
    const ledger = db as Database;
    ledger.query(`INSERT INTO budget_usage_events
      (id, scope, source, work_id, flight_id, total_tokens, estimated_usd, occurred_at, created_at) VALUES
      ('a','harness_execution','provider_reported','work-child-1','flt-1',10,0.01,1,1),
      ('b','harness_execution','provider_reported',NULL,'flt-3',20,0.02,2,2),
      ('c','harness_execution','provider_reported',?1,NULL,30,NULL,3,3),
      ('d','harness_execution','provider_session_snapshot','work-child-2',NULL,900,NULL,4,4)`).run(started.body.workId);
    const report = await callRouter<WorkRunUsage>(usageRouter, "GET", `/v1/work/runs/${started.body.runId}?usage=1`);
    expect(report.body).toMatchObject({
      totals: { totalTokens: 60, estimatedUsd: 0.03, billedUsd: null, missingBilledEventCount: 3, unpricedEventCount: 1 },
      participants: [
        { role: "worker", coverage: "observed" }, { role: "worker", coverage: "missing" },
        { role: "synthesizer", coverage: "observed" }, { role: "lead", coverage: "observed" },
      ],
    });
    expect(workItems.get(root.id)).toMatchObject({ state: "done", nextMoveOwnerId: "panel-lead" });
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
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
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
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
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

  test("cancel during paused readFlightReply keeps cancel receipt, detail, SQLite, and root work item in agreement", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();
    const invocations = new Map<string, InvocationRequest>();
    let releaseReply!: () => void;
    let replyEntered!: () => void;
    const replyEnteredPromise = new Promise<void>((resolve) => { replyEntered = resolve; });
    const replyGate = new Promise<void>((resolve) => { releaseReply = resolve; });

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async (req) => {
        const invocation: InvocationRequest = {
          id: "inv-pause-1",
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: "agent-1",
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000,
        };
        invocations.set(invocation.id, invocation);
        return {
          accepted: true,
          invocation,
          flight: {
            id: "flt-pause-1",
            invocationId: invocation.id,
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "running",
            startedAt: 1000,
          },
        } as ScoutDeliverResponse;
      },
      readFlightReply: async () => {
        replyEntered();
        await replyGate;
        return "Late reply text";
      },
    });

    const started = await orchestrator.start({
      brief: "Pause reply vs cancel",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });

    const onTermPromise = orchestrator.onTerminalFlight(
      {
        id: "flt-pause-1",
        invocationId: "inv-pause-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        completedAt: 2000,
      },
      invocations.get("inv-pause-1"),
    );
    await replyEnteredPromise;

    const cancelPromise = orchestrator.cancel(started.runId, "Cancelled while reading reply");
    releaseReply();

    const [, cancelReceipt] = await Promise.all([onTermPromise, cancelPromise]);
    expect(cancelReceipt.state).toBe("cancelled");
    expect(cancelReceipt.alreadyTerminal).toBe(false);
    expect(orchestrator.detail(started.runId)?.state).toBe("cancelled");
    expect(runs.getRun(started.runId)?.state).toBe("cancelled");
    expect(workItems.get(started.workId)?.state).toBe("cancelled");
  });

  test("retrying cancel on a fresh orchestrator reconciles running flights left by an interrupted cancellation", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();

    const orchestrator1 = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async () => ({
        accepted: true,
        flight: {
          id: "flt-crash-1",
          invocationId: "inv-crash-1",
          requesterId: "operator",
          targetAgentId: "agent-1",
          state: "running",
          startedAt: 1000,
        },
      } as ScoutDeliverResponse),
      // Simulate process dying while cancelFlight is in progress (never settles).
      cancelFlight: () => new Promise<boolean>(() => {}),
    });

    const started = await orchestrator1.start({
      brief: "Crash mid-cancel",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });

    // Kick off cancel on orchestrator1 and wait a microtask so SQLite transitions to cancelled
    // while worker 0 is still "running" in persisted params.
    void orchestrator1.cancel(started.runId, "First cancel attempt");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runs.getRun(started.runId)?.state).toBe("cancelled");

    // Fresh orchestrator after restart retries cancel -> MUST interrupt flt-crash-1 and finish cleanup.
    const retriedCancels: string[] = [];
    const orchestrator2 = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      upsertWorkItem: async (record) => { expect(validateCollaborationRecord(record)).toEqual([]); workItems.set(record.id, record); },
      getWorkItem: (id) => workItems.get(id),
      acceptDelivery: async () => ({ accepted: true } as ScoutDeliverResponse),
      cancelFlight: async (flightId) => {
        retriedCancels.push(flightId);
        return true;
      },
    });

    const reconciled = await orchestrator2.cancel(started.runId, "Retry after restart");
    expect(reconciled.alreadyTerminal).toBe(false);
    expect(reconciled.state).toBe("cancelled");
    expect(reconciled.cancelledFlightIds).toEqual(["flt-crash-1"]);
    expect(retriedCancels).toEqual(["flt-crash-1"]);
    expect(orchestrator2.detail(started.runId)?.workers[0]?.state).toBe("cancelled");
    expect(workItems.get(started.workId)?.state).toBe("cancelled");

    // A subsequent cancel after full cleanup is now a true no-op.
    const noop = await orchestrator2.cancel(started.runId, "Already cleaned");
    expect(noop.alreadyTerminal).toBe(true);
    expect(noop.cancelledFlightIds).toEqual([]);
    expect(retriedCancels).toEqual(["flt-crash-1"]);
  });

  test("fresh orchestrator recovers stranded relay stage-2 handoff on both start retry and replayed stage-1 completion", async () => {
    const setupStrandedRelay = async (requestId: string) => {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const invocations = new Map<string, InvocationRequest>();
      let calls = 0;

      const orchestrator1 = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        acceptDelivery: async (req) => {
          calls += 1;
          if (calls === 2) {
            // Simulate process crash after stage-2 queued intent was persisted, before delivery returns.
            return new Promise<ScoutDeliverResponse>(() => {});
          }
          const invocation: InvocationRequest = {
            id: "inv-relay-s1",
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: "agent-1",
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000,
          };
          invocations.set(invocation.id, invocation);
          return {
            accepted: true,
            invocation,
            flight: {
              id: "flt-relay-s1",
              invocationId: invocation.id,
              requesterId: "operator",
              targetAgentId: "agent-1",
              state: "running",
              startedAt: 1000,
            },
          } as ScoutDeliverResponse;
        },
        readFlightReply: (flight) => flight.output ?? null,
      });

      const spec = {
        brief: "Recover relay stage 2",
        mode: "relay" as const,
        workers: ["codex", "claude"],
        requestId,
      };
      const started = await orchestrator1.start(spec);
      const stage1Done: FlightRecord = {
        id: "flt-relay-s1",
        invocationId: "inv-relay-s1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        output: "Stage 1 spec ready",
        completedAt: 2000,
      };

      void orchestrator1.onTerminalFlight(stage1Done, invocations.get("inv-relay-s1"));
      await new Promise((resolve) => setTimeout(resolve, 10));

      const stranded = orchestrator1.detail(started.runId)!;
      expect(stranded.state).toBe("active");
      expect(stranded.workers[0]?.state).toBe("completed");
      expect(stranded.workers[1]?.state).toBe("queued");
      expect(stranded.workers[1]?.flightId).toBeNull();

      return { db, runs, spec, started, stage1Done, stage1Invocation: invocations.get("inv-relay-s1")! };
    };

    // Path A: recover via start() retry with same requestId on a fresh orchestrator.
    {
      const { runs, spec, started } = await setupStrandedRelay("req-relay-recover-start");
      const recoveredDeliveries: ScoutDeliverRequest[] = [];
      const orchestrator2 = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        acceptDelivery: async (req) => {
          recoveredDeliveries.push(req);
          return {
            accepted: true,
            flight: {
              id: "flt-relay-s2-start",
              invocationId: "inv-relay-s2-start",
              requesterId: "operator",
              targetAgentId: "agent-2",
              state: "running",
              startedAt: 3000,
            },
          } as ScoutDeliverResponse;
        },
      });

      const resumed = await orchestrator2.start(spec);
      expect(resumed.runId).toBe(started.runId);
      expect(recoveredDeliveries.length).toBe(1);
      expect(recoveredDeliveries[0]!.body).toContain("Stage 1 spec ready");
      expect(resumed.workers[1]?.flightId).toBe("flt-relay-s2-start");
    }

    // Path B: recover via replayed stage-1 onTerminalFlight on a fresh orchestrator.
    {
      const { runs, started, stage1Done, stage1Invocation } = await setupStrandedRelay("req-relay-recover-replay");
      const recoveredDeliveries: ScoutDeliverRequest[] = [];
      const orchestrator2 = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        acceptDelivery: async (req) => {
          recoveredDeliveries.push(req);
          return {
            accepted: true,
            flight: {
              id: "flt-relay-s2-replay",
              invocationId: "inv-relay-s2-replay",
              requesterId: "operator",
              targetAgentId: "agent-2",
              state: "running",
              startedAt: 3000,
            },
          } as ScoutDeliverResponse;
        },
      });

      await orchestrator2.onTerminalFlight(stage1Done, stage1Invocation);
      expect(recoveredDeliveries.length).toBe(1);
      expect(recoveredDeliveries[0]!.body).toContain("Stage 1 spec ready");
      expect(orchestrator2.detail(started.runId)?.workers[1]?.flightId).toBe("flt-relay-s2-replay");

      // Replaying stage 1 again once stage 2 has a flightId must NOT double-dispatch.
      await orchestrator2.onTerminalFlight(stage1Done, stage1Invocation);
      expect(recoveredDeliveries.length).toBe(1);
    }
  });

  test("changed sweep baseSha, connectionId, role, or lead with same requestId returns 409", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workSweeps = new BrokerWorkSweepService(new DesignSweepCoordinator({ database: db }));
    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      workSweeps,
      defaultProjectPath: () => "/tmp/project",
      acceptDelivery: async () => ({ accepted: true } as ScoutDeliverResponse),
    });

    const router = createTestRouter(orchestrator, workSweeps);
    const baseSpec = {
      brief: "Polish cards",
      mode: "sweep" as const,
      representativePage: "/home",
      pages: ["/home", "/settings"],
      baseSha: "1111111",
      role: "designer",
      lead: "operator",
      connectionId: "local",
      requestId: "sweep-sha-req-1",
    };

    const first = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", baseSpec);
    expect(first.status).toBe(200);
    expect(runs.getRun(first.body.runId)?.baseSha).toBe("1111111");

    for (const override of [
      { baseSha: "2222222" },
      { role: "architect" },
      { lead: "other-lead" },
      { connectionId: "board-2" },
    ]) {
      const conflict = await callRouter<{ error: string; code?: string }>(router, "POST", "/v1/work/start", {
        ...baseSpec,
        ...override,
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.code).toBe("request_id_conflict");
    }

    // Exact retry with same baseSha/role/lead/connectionId still returns the original run.
    const same = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", baseSpec);
    expect(same.status).toBe(200);
    expect(same.body.runId).toBe(first.body.runId);
    expect(runs.getRun(first.body.runId)?.baseSha).toBe("1111111");
  });

  test("failed cancelFlight keeps worker pending so a retry on a fresh orchestrator interrupts it", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const liveFlights = new Map<string, FlightRecord>();
    let cancelAttempts = 0;

    const makeOrchestrator = (throwOnCancel: boolean) =>
      new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        getFlight: (id) => liveFlights.get(id),
        acceptDelivery: async () => {
          const flight: FlightRecord = {
            id: "flt-throw-cancel-1",
            invocationId: "inv-throw-cancel-1",
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "running",
            startedAt: 1000,
          };
          liveFlights.set(flight.id, flight);
          return { accepted: true, flight } as ScoutDeliverResponse;
        },
        cancelFlight: async (flightId) => {
          cancelAttempts += 1;
          if (throwOnCancel) {
            throw new Error("Transient interruption failure");
          }
          const existing = liveFlights.get(flightId);
          if (existing) {
            liveFlights.set(flightId, { ...existing, state: "cancelled", completedAt: 2000 });
          }
          return true;
        },
      });

    const orch1 = makeOrchestrator(true);
    const started = await orch1.start({
      brief: "Cancel failure retry",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });

    // First cancel throws inside cancelFlight -> flight is still running and cleanup remains pending.
    await orch1.cancel(started.runId, "Stop");
    expect(cancelAttempts).toBe(1);
    expect(orch1.detail(started.runId)?.workers[0]?.state).toBe("running");

    // Second cancel on a fresh orchestrator MUST retry interruption instead of returning alreadyTerminal: true.
    const orch2 = makeOrchestrator(false);
    const retried = await orch2.cancel(started.runId, "Stop retry");
    expect(cancelAttempts).toBe(2);
    expect(retried.alreadyTerminal).toBe(false);
    expect(retried.cancelledFlightIds).toEqual(["flt-throw-cancel-1"]);
    expect(orch2.detail(started.runId)?.workers[0]?.state).toBe("cancelled");

    // Third cancel is now an idempotent no-op.
    const settled = await orch2.cancel(started.runId, "Stop again");
    expect(cancelAttempts).toBe(2);
    expect(settled.alreadyTerminal).toBe(true);
  });

  test("fresh orchestrator advances relay stage 2 when stage 1 completed in journal without callback delivery", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const liveFlights = new Map<string, FlightRecord>();
    const deliveries: ScoutDeliverRequest[] = [];

    const makeOrchestrator = () =>
      new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        getFlight: (id) => liveFlights.get(id),
        readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
        acceptDelivery: async (req) => {
          deliveries.push(req);
          const idx = deliveries.length;
          const flight: FlightRecord = {
            id: `flt-missed-cb-${idx}`,
            invocationId: `inv-missed-cb-${idx}`,
            requesterId: "operator",
            targetAgentId: `agent-${idx}`,
            state: "running",
            startedAt: 1000 + idx,
          };
          liveFlights.set(flight.id, flight);
          return { accepted: true, flight } as ScoutDeliverResponse;
        },
      });

    const spec = {
      brief: "Missed callback relay recovery",
      mode: "relay" as const,
      workers: ["codex", "claude"],
      requestId: "req-missed-cb-relay",
    };

    const started = await makeOrchestrator().start(spec);
    expect(deliveries.length).toBe(1);
    expect(started.workers[0]?.flightId).toBe("flt-missed-cb-1");
    expect(started.workers[1]?.state).toBe("planned");

    // Journal marks stage 1 flight completed WITHOUT calling onTerminalFlight (simulating crash before async callback).
    liveFlights.set("flt-missed-cb-1", {
      ...liveFlights.get("flt-missed-cb-1")!,
      state: "completed",
      output: "Stage 1 journaled artifact",
      completedAt: 2000,
    });

    // Fresh orchestrator retrying start(requestId) syncs stage 1 from journal and dispatches stage 2!
    const recovered = await makeOrchestrator().start(spec);
    expect(recovered.runId).toBe(started.runId);
    expect(deliveries.length).toBe(2);
    expect(deliveries[1]!.body).toContain("Stage 1 journaled artifact");
    expect(recovered.workers[0]?.state).toBe("completed");
    expect(recovered.workers[1]?.flightId).toBe("flt-missed-cb-2");
    expect(recovered.workers[1]?.state).toBe("running");
  });

  test("failed terminal root work item write is repaired on both replayed completion and retried start", async () => {
    const setupStaleRoot = async (requestId: string) => {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const workItems = new Map<string, WorkItemRecord>();
      const invocations = new Map<string, InvocationRequest>();
      let failDoneWrite = true;
      let deliveryCount = 0;

      const makeOrchestrator = () =>
        new BrokerWorkOrchestrator({
          nodeId: "node-local",
          operatorActorId: "operator",
          runs,
          defaultProjectPath: () => "/tmp/project",
          getWorkItem: (id) => workItems.get(id),
          upsertWorkItem: async (record) => {
            if (record.state === "done" && failDoneWrite) {
              failDoneWrite = false;
              throw new Error("Transient root work write failure");
            }
            workItems.set(record.id, record);
          },
          acceptDelivery: async (req) => {
            deliveryCount += 1;
            const invocation: InvocationRequest = {
              id: "inv-stale-root-1",
              requesterId: "operator",
              requesterNodeId: "node-local",
              targetAgentId: "agent-1",
              action: "consult",
              task: req.body,
              metadata: req.invocationMetadata,
              createdAt: 1000,
            };
            invocations.set(invocation.id, invocation);
            return {
              accepted: true,
              invocation,
              flight: {
                id: "flt-stale-root-1",
                invocationId: invocation.id,
                requesterId: "operator",
                targetAgentId: "agent-1",
                state: "running",
                startedAt: 1000,
              },
            } as ScoutDeliverResponse;
          },
        });

      const spec = {
        brief: "Repair stale terminal root",
        mode: "panel" as const,
        workers: ["codex"],
        synthesize: false as const,
        requestId,
      };
      const orch1 = makeOrchestrator();
      const started = await orch1.start(spec);
      const doneFlight: FlightRecord = {
        id: "flt-stale-root-1",
        invocationId: "inv-stale-root-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        summary: "Worker completed",
        completedAt: 2000,
      };

      await expect(orch1.onTerminalFlight(doneFlight, invocations.get("inv-stale-root-1"))).rejects.toThrow(
        "Transient root work write failure",
      );
      expect(runs.getRun(started.runId)?.state).toBe("completed");
      expect(workItems.get(started.workId)?.state).toBe("working");

      return {
        makeOrchestrator,
        spec,
        started,
        doneFlight,
        invocation: invocations.get("inv-stale-root-1")!,
        workItems,
        getDeliveryCount: () => deliveryCount,
      };
    };

    // Repair path A: replaying onTerminalFlight repairs root work item to done without re-dispatching.
    {
      const ctx = await setupStaleRoot("req-stale-root-replay");
      await ctx.makeOrchestrator().onTerminalFlight(ctx.doneFlight, ctx.invocation);
      expect(ctx.workItems.get(ctx.started.workId)?.state).toBe("done");
      expect(ctx.getDeliveryCount()).toBe(1);
    }

    // Repair path B: retrying start(requestId) repairs root work item to done without re-dispatching.
    {
      const ctx = await setupStaleRoot("req-stale-root-retry");
      const retried = await ctx.makeOrchestrator().start(ctx.spec);
      expect(retried.state).toBe("completed");
      expect(ctx.workItems.get(ctx.started.workId)?.state).toBe("done");
      expect(ctx.getDeliveryCount()).toBe(1);
    }
  });

  test("createDaemonWorkFlightCanceller retries throwing and false session interruptions until confirmed", async () => {
    for (const mode of ["throw", "false"] as const) {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const flights = new Map<string, FlightRecord>();
      const invocations = new Map<string, InvocationRequest>();
      let interruptAttempts = 0;

      const makeCanceller = () =>
        createDaemonWorkFlightCanceller({
          getFlight: (id) => flights.get(id),
          getCurrentFlightForInvocation: (invId) =>
            Array.from(flights.values()).find((f) => f.invocationId === invId),
          getInvocation: (invId) => invocations.get(invId),
          persistFlight: async (next, guard) => {
            if (guard()) {
              flights.set(next.id, next);
            }
          },
          interruptFlightSession: async () => {
            interruptAttempts += 1;
            if (interruptAttempts === 1) {
              if (mode === "throw") throw new Error("tmux interrupt failed");
              return false;
            }
            return true;
          },
        });

      const makeOrchestrator = () =>
        new BrokerWorkOrchestrator({
          nodeId: "node-local",
          operatorActorId: "operator",
          runs,
          defaultProjectPath: () => "/tmp/project",
          getFlight: (id) => flights.get(id),
          cancelFlight: makeCanceller(),
          acceptDelivery: async (req) => {
            const invocation: InvocationRequest = {
              id: `inv-dc-${mode}`,
              requesterId: "operator",
              requesterNodeId: "node-local",
              targetAgentId: "agent-1",
              action: "consult",
              task: req.body,
              metadata: req.invocationMetadata,
              createdAt: 1000,
            };
            const flight: FlightRecord = {
              id: `flt-dc-${mode}`,
              invocationId: invocation.id,
              requesterId: "operator",
              targetAgentId: "agent-1",
              state: "running",
              startedAt: 1000,
            };
            invocations.set(invocation.id, invocation);
            flights.set(flight.id, flight);
            return { accepted: true, invocation, flight } as ScoutDeliverResponse;
          },
        });

      const orch1 = makeOrchestrator();
      const started = await orch1.start({
        brief: `Daemon canceller ${mode}`,
        mode: "panel",
        workers: ["codex"],
        synthesize: false,
      });

      // First cancel marks journal cancelled with workPlanSessionInterrupted=false,
      // and leaves the worker non-terminal because session interruption failed.
      const firstCancel = await orch1.cancel(started.runId, "Stop");
      expect(interruptAttempts).toBe(1);
      expect(firstCancel.cancelledFlightIds).toEqual([]);
      expect(flights.get(`flt-dc-${mode}`)?.state).toBe("cancelled");
      expect(flights.get(`flt-dc-${mode}`)?.metadata?.workPlanSessionInterrupted).toBe(false);
      expect(orch1.detail(started.runId)?.workers[0]?.state).toBe("running");

      // Retry on a fresh orchestrator interrupts the session and finishes cleanup.
      const orch2 = makeOrchestrator();
      const secondCancel = await orch2.cancel(started.runId, "Retry stop");
      expect(interruptAttempts).toBe(2);
      expect(secondCancel.alreadyTerminal).toBe(false);
      expect(secondCancel.cancelledFlightIds).toEqual([`flt-dc-${mode}`]);
      expect(flights.get(`flt-dc-${mode}`)?.metadata?.workPlanSessionInterrupted).toBe(true);
      expect(orch2.detail(started.runId)?.workers[0]?.state).toBe("cancelled");

      // Third cancel is an idempotent no-op with 0 additional interrupt attempts.
      const thirdCancel = await orch2.cancel(started.runId, "Done");
      expect(interruptAttempts).toBe(2);
      expect(thirdCancel.alreadyTerminal).toBe(true);
    }
  });

  test("unkeyed relay recovers a missed callback via GET /v1/work/runs/:workId and reconcileActiveRuns", async () => {
    const setupUnkeyedRelay = async () => {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const liveFlights = new Map<string, FlightRecord>();
      const deliveries: ScoutDeliverRequest[] = [];

      const makeOrchestrator = () =>
        new BrokerWorkOrchestrator({
          nodeId: "node-local",
          operatorActorId: "operator",
          runs,
          defaultProjectPath: () => "/tmp/project",
          getFlight: (id) => liveFlights.get(id),
          readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
          acceptDelivery: async (req) => {
            deliveries.push(req);
            const idx = deliveries.length;
            const flight: FlightRecord = {
              id: `flt-unkeyed-${idx}`,
              invocationId: `inv-unkeyed-${idx}`,
              requesterId: "operator",
              targetAgentId: `agent-${idx}`,
              state: "running",
              startedAt: 1000 + idx,
            };
            liveFlights.set(flight.id, flight);
            return { accepted: true, flight } as ScoutDeliverResponse;
          },
        });

      // Start WITHOUT requestId (default CLI path).
      const started = await makeOrchestrator().start({
        brief: "Unkeyed relay",
        mode: "relay",
        workers: ["codex", "claude"],
      });
      expect(deliveries.length).toBe(1);

      // Stage 1 completes in journal without callback delivery.
      liveFlights.set("flt-unkeyed-1", {
        ...liveFlights.get("flt-unkeyed-1")!,
        state: "completed",
        output: "Unkeyed stage 1 result",
        completedAt: 2000,
      });

      return { makeOrchestrator, started, deliveries };
    };

    // Path A: polling GET /v1/work/runs/:workId (scout wait <workId>) on a fresh orchestrator recovers stage 2.
    {
      const { makeOrchestrator, started, deliveries } = await setupUnkeyedRelay();
      const freshRouter = createTestRouter(makeOrchestrator());
      const res = await callRouter<WorkRunSummary>(freshRouter, "GET", `/v1/work/runs/${started.workId}`);
      expect(res.status).toBe(200);
      expect(deliveries.length).toBe(2);
      expect(deliveries[1]!.body).toContain("Unkeyed stage 1 result");
      expect(res.body.workers[0]?.state).toBe("completed");
      expect(res.body.workers[1]?.flightId).toBe("flt-unkeyed-2");
      expect(res.body.workers[1]?.state).toBe("running");
    }

    // Path B: daemon startup reconcileActiveRuns() on a fresh orchestrator recovers stage 2 automatically.
    {
      const { makeOrchestrator, started, deliveries } = await setupUnkeyedRelay();
      const freshOrch = makeOrchestrator();
      const reconciled = await freshOrch.reconcileActiveRuns();
      expect(reconciled.length).toBe(1);
      expect(reconciled[0]?.runId).toBe(started.runId);
      expect(deliveries.length).toBe(2);
      expect(deliveries[1]!.body).toContain("Unkeyed stage 1 result");
      expect(freshOrch.detail(started.workId)?.workers[1]?.flightId).toBe("flt-unkeyed-2");
    }
  });

  test("unavailable endpoint on first or retried cancel stays pending and reconcileRun joins in-flight startup", async () => {
    // 1a. Unavailable endpoint on the FIRST cancel must persist workPlanSessionInterrupted=false
    //     and still interrupt once the endpoint becomes reachable on retry.
    {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const flights = new Map<string, FlightRecord>();
      const invocations = new Map<string, InvocationRequest>();
      let endpointAvailable = false;
      let interruptCalls = 0;

      const canceller = createDaemonWorkFlightCanceller({
        getFlight: (id) => flights.get(id),
        getCurrentFlightForInvocation: (invId) =>
          Array.from(flights.values()).find((f) => f.invocationId === invId),
        getInvocation: (invId) => invocations.get(invId),
        persistFlight: async (next, guard) => {
          if (guard()) flights.set(next.id, next);
        },
        classifySessionInterrupt: () => (endpointAvailable ? "interrupt" : "unavailable"),
        interruptFlightSession: async () => {
          interruptCalls += 1;
          return true;
        },
      });

      const orchestrator = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        getFlight: (id) => flights.get(id),
        cancelFlight: canceller,
        acceptDelivery: async (req) => {
          const invocation: InvocationRequest = {
            id: "inv-first-unavail-1",
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: "agent-1",
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000,
          };
          const flight: FlightRecord = {
            id: "flt-first-unavail-1",
            invocationId: invocation.id,
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "running",
            startedAt: 1000,
          };
          invocations.set(invocation.id, invocation);
          flights.set(flight.id, flight);
          return { accepted: true, invocation, flight } as ScoutDeliverResponse;
        },
      });

      const started = await orchestrator.start({
        brief: "Unavailable endpoint on first cancel",
        mode: "panel",
        workers: ["codex"],
        synthesize: false,
      });

      // First cancel while endpoint is unavailable -> stays pending, 0 interrupts attempted.
      const firstCancel = await orchestrator.cancel(started.runId, "Stop while unavailable");
      expect(interruptCalls).toBe(0);
      expect(firstCancel.cancelledFlightIds).toEqual([]);
      expect(flights.get("flt-first-unavail-1")?.metadata?.workPlanSessionInterrupted).toBe(false);
      expect(orchestrator.detail(started.runId)?.workers[0]?.state).toBe("running");

      // Endpoint becomes available -> retry interrupts and confirms cleanup.
      endpointAvailable = true;
      const retryCancel = await orchestrator.cancel(started.runId, "Stop once available");
      expect(interruptCalls).toBe(1);
      expect(retryCancel.cancelledFlightIds).toEqual(["flt-first-unavail-1"]);
      expect(flights.get("flt-first-unavail-1")?.metadata?.workPlanSessionInterrupted).toBe(true);
      expect(orchestrator.detail(started.runId)?.workers[0]?.state).toBe("cancelled");
    }

    // 1b. Pending session interruption + unavailable endpoint on retry must NOT mark workPlanSessionInterrupted=true.
    {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      const flights = new Map<string, FlightRecord>();
      const invocations = new Map<string, InvocationRequest>();
      let endpointAvailable = true;
      let interruptCalls = 0;

      const canceller = createDaemonWorkFlightCanceller({
        getFlight: (id) => flights.get(id),
        getCurrentFlightForInvocation: (invId) =>
          Array.from(flights.values()).find((f) => f.invocationId === invId),
        getInvocation: (invId) => invocations.get(invId),
        persistFlight: async (next, guard) => {
          if (guard()) flights.set(next.id, next);
        },
        classifySessionInterrupt: () => (endpointAvailable ? "interrupt" : "unavailable"),
        interruptFlightSession: async () => {
          interruptCalls += 1;
          return interruptCalls >= 2;
        },
      });

      const orchestrator = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        getFlight: (id) => flights.get(id),
        cancelFlight: canceller,
        acceptDelivery: async (req) => {
          const invocation: InvocationRequest = {
            id: "inv-unavail-1",
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: "agent-1",
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000,
          };
          const flight: FlightRecord = {
            id: "flt-unavail-1",
            invocationId: invocation.id,
            requesterId: "operator",
            targetAgentId: "agent-1",
            state: "running",
            startedAt: 1000,
          };
          invocations.set(invocation.id, invocation);
          flights.set(flight.id, flight);
          return { accepted: true, invocation, flight } as ScoutDeliverResponse;
        },
      });

      const started = await orchestrator.start({
        brief: "Unavailable endpoint retry",
        mode: "panel",
        workers: ["codex"],
        synthesize: false,
      });

      // Attempt 1: interrupt returns false -> pending.
      await orchestrator.cancel(started.runId, "Stop");
      expect(interruptCalls).toBe(1);
      expect(flights.get("flt-unavail-1")?.metadata?.workPlanSessionInterrupted).toBe(false);

      // Endpoint becomes temporarily unavailable -> retry MUST stay pending without flipping to true.
      endpointAvailable = false;
      const unavailableRetry = await orchestrator.cancel(started.runId, "Stop while unavailable");
      expect(interruptCalls).toBe(1);
      expect(unavailableRetry.cancelledFlightIds).toEqual([]);
      expect(flights.get("flt-unavail-1")?.metadata?.workPlanSessionInterrupted).toBe(false);
      expect(orchestrator.detail(started.runId)?.workers[0]?.state).toBe("running");

      // Endpoint returns -> retry interrupts and confirms cleanup.
      endpointAvailable = true;
      const confirmed = await orchestrator.cancel(started.runId, "Stop once reachable");
      expect(interruptCalls).toBe(2);
      expect(confirmed.cancelledFlightIds).toEqual(["flt-unavail-1"]);
      expect(flights.get("flt-unavail-1")?.metadata?.workPlanSessionInterrupted).toBe(true);
      expect(orchestrator.detail(started.runId)?.workers[0]?.state).toBe("cancelled");
    }

    // 2. Calling reconcileRun (GET /v1/work/runs/:id) during paused startup joins startingRuns without double-dispatch.
    {
      const db = createTestDb();
      const runs = new WorkRunStore(db);
      let releaseDelivery!: () => void;
      let deliveryEntered!: () => void;
      const deliveryEnteredPromise = new Promise<void>((resolve) => { deliveryEntered = resolve; });
      const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
      let deliveryCalls = 0;
      const cancelledFlights: string[] = [];

      const orchestrator = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        acceptDelivery: async () => {
          deliveryCalls += 1;
          const idx = deliveryCalls;
          if (idx === 1) {
            deliveryEntered();
            await deliveryGate;
          }
          return {
            accepted: true,
            flight: {
              id: `flt-join-${idx}`,
              invocationId: `inv-join-${idx}`,
              requesterId: "operator",
              targetAgentId: "agent-1",
              state: "running",
              startedAt: 1000,
            },
          } as ScoutDeliverResponse;
        },
        cancelFlight: async (flightId) => {
          cancelledFlights.push(flightId);
          return true;
        },
      });

      const startPromise = orchestrator.start({
        runId: "run-join-startup",
        brief: "Join in-flight startup",
        mode: "panel",
        workers: ["codex"],
        synthesize: false,
      });
      await deliveryEnteredPromise;

      // Status poll via reconcileRun MUST join startingRuns and NOT invoke acceptDelivery a second time.
      const pollPromise = orchestrator.reconcileRun("run-join-startup");
      const cancelPromise = orchestrator.cancel("run-join-startup", "Cancel during poll");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(deliveryCalls).toBe(1);

      releaseDelivery();
      const [, polled, cancelled] = await Promise.all([startPromise, pollPromise, cancelPromise]);
      expect(deliveryCalls).toBe(1);
      expect(polled?.runId).toBe("run-join-startup");
      expect(cancelled.cancelledFlightIds).toEqual(["flt-join-1"]);
      expect(cancelledFlights).toEqual(["flt-join-1"]);
    }
  });

  test("mode bakeoff isolates contenders in real sibling git worktrees and fans in to a side-by-side judge", async () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "scout-bakeoff-"));
    const repoDir = join(sandboxRoot, "demo-repo");
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();
    const deliveries: ScoutDeliverRequest[] = [];
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    try {
      await execSystemFile("git", ["init", "-b", "main", repoDir], { timeoutMs: 10_000 });
      await execSystemFile("git", ["-C", repoDir, "config", "user.email", "test@openscout.app"], { timeoutMs: 10_000 });
      await execSystemFile("git", ["-C", repoDir, "config", "user.name", "Scout Test"], { timeoutMs: 10_000 });
      writeFileSync(join(repoDir, "README.md"), "# Demo\n");
      await execSystemFile("git", ["-C", repoDir, "add", "README.md"], { timeoutMs: 10_000 });
      await execSystemFile("git", ["-C", repoDir, "commit", "-m", "Initial commit"], { timeoutMs: 10_000 });

      const orchestrator = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => repoDir,
        prepareWorkerWorktree: createGitBakeoffWorktreePreparer(),
        upsertWorkItem: async (record) => { workItems.set(record.id, record); },
        getWorkItem: (id) => workItems.get(id),
        readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
        acceptDelivery: async (req) => {
          seq += 1;
          deliveries.push(req);
          const invocation: InvocationRequest = {
            id: `inv-bo-${seq}`,
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: `agent-${seq}`,
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000 + seq,
          };
          invocations.set(invocation.id, invocation);
          return {
            accepted: true,
            invocation,
            flight: {
              id: `flt-bo-${seq}`,
              invocationId: invocation.id,
              requesterId: "operator",
              targetAgentId: invocation.targetAgentId,
              state: "running",
              startedAt: 1000 + seq,
            },
          } as ScoutDeliverResponse;
        },
      });

      // Validation: <2 contenders rejected.
      await expect(
        orchestrator.start({ brief: "Single contender", mode: "bakeoff", workers: ["codex"] }),
      ).rejects.toMatchObject({ status: 400, code: "bakeoff_requires_multiple_workers" });

      // Dry-run previews collision-resistant branches without creating worktrees.
      const dry = await orchestrator.start({
        brief: "Implement fast LRU cache",
        mode: "bakeoff",
        workers: ["codex", "claude"],
        synthesize: "opus",
        runId: "bo-dry-1",
        dryRun: true,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.worktrees).toBe(true);
      expect(dry.workers[0]?.branchName).toMatch(/^scout\/bakeoff\/bo-dry-1-[0-9a-f]{8}\/1-codex$/);
      expect(dry.workers[1]?.branchName).toMatch(/^scout\/bakeoff\/bo-dry-1-[0-9a-f]{8}\/2-claude$/);
      expect(deliveries.length).toBe(0);

      // Named-agent targets cannot bind to local bakeoff worktrees (fail closed unless worktrees: false).
      await expect(
        orchestrator.start({
          brief: "Named agent isolation check",
          mode: "bakeoff",
          workers: ["codex", "@reviewer"],
          worktrees: true,
        }),
      ).rejects.toMatchObject({ status: 400, code: "bakeoff_worktrees_incompatible_target" });

      // Live bake-off creates sibling git worktrees and dispatches contenders targeting their isolated paths.
      const started = await orchestrator.start({
        brief: "Implement fast LRU cache",
        mode: "bakeoff",
        workers: ["codex", "claude"],
        synthesize: "opus",
        runId: "bo-live-1",
      });
      expect(started.mode).toBe("bakeoff");
      expect(started.worktrees).toBe(true);
      expect(deliveries.length).toBe(2);
      const wt1 = started.workers[0]?.worktreePath!;
      const wt2 = started.workers[1]?.worktreePath!;
      expect(wt1).toBeTruthy();
      expect(wt2).toBeTruthy();
      expect(wt1).not.toBe(wt2);
      const realRepoDir = realpathSync(repoDir);
      const realWt1 = realpathSync(wt1);
      const realWt2 = realpathSync(wt2);
      expect(dirname(realWt1)).toBe(dirname(realRepoDir));
      expect(dirname(realWt2)).toBe(dirname(realRepoDir));
      expect(realWt1.startsWith(realRepoDir + sep)).toBe(false);
      expect(realWt2.startsWith(realRepoDir + sep)).toBe(false);
      expect(existsSync(wt1)).toBe(true);
      expect(existsSync(wt2)).toBe(true);
      const delivery0 = deliveries.find((d) => d.invocationMetadata?.workPlanWorkerIndex === 0)!;
      const delivery1 = deliveries.find((d) => d.invocationMetadata?.workPlanWorkerIndex === 1)!;
      expect(delivery0.target).toMatchObject({ kind: "project_path", projectPath: wt1 });
      expect(delivery1.target).toMatchObject({ kind: "project_path", projectPath: wt2 });

      // Complete both contenders -> judge receives both branch names, worktree paths, and outputs.
      const w0 = started.workers[0]!;
      const w1 = started.workers[1]!;
      await orchestrator.onTerminalFlight(
        { id: w0.flightId!, invocationId: w0.invocationId!, requesterId: "operator", targetAgentId: "agent-1", state: "completed", output: "Codex doubly-linked list + Map", completedAt: 2000 },
        invocations.get(w0.invocationId!),
      );
      await orchestrator.onTerminalFlight(
        { id: w1.flightId!, invocationId: w1.invocationId!, requesterId: "operator", targetAgentId: "agent-2", state: "completed", output: "Claude Map insertion-order LRU", completedAt: 2001 },
        invocations.get(w1.invocationId!),
      );
      expect(deliveries.length).toBe(3);
      expect(deliveries[2]!.body).toContain(w0.branchName!);
      expect(deliveries[2]!.body).toContain(w1.branchName!);
      expect(deliveries[2]!.body).toContain("Codex doubly-linked list + Map");
      expect(deliveries[2]!.body).toContain("Claude Map insertion-order LRU");

      // Judge finishes -> root work item becomes done while worktrees stay intact for operator inspection.
      await orchestrator.onTerminalFlight(
        { id: "flt-bo-3", invocationId: "inv-bo-3", requesterId: "operator", targetAgentId: "agent-3", state: "completed", output: "Winner: Contender 2 (cleaner Map LRU).", completedAt: 3000 },
        invocations.get("inv-bo-3"),
      );
      expect(orchestrator.detail(started.runId)?.state).toBe("completed");
      expect(workItems.get(started.workId)?.state).toBe("done");
      expect(existsSync(wt1)).toBe(true);
      expect(existsSync(wt2)).toBe(true);

      // Remote host targets ARE supported in bake-off with worktrees: true — local contender gets a sibling
      // worktree while remote contender carries askWorkspace: "new_worktree" and preserves runtime profiles.
      const mixedDeliveriesBefore = deliveries.length;
      const mixed = await orchestrator.start({
        brief: "Cross-host bakeoff check",
        mode: "bakeoff",
        workers: ["codex", "opus@remote-test"],
        worktrees: true,
        runId: "bo-mixed-1",
      });
      expect(mixed.mode).toBe("bakeoff");
      expect(mixed.worktrees).toBe(true);
      const mixedDeliveries = deliveries.slice(mixedDeliveriesBefore);
      expect(mixedDeliveries).toHaveLength(2);
      const remoteDelivery = mixedDeliveries.find((d) =>
        (d.target?.kind === "runtime_profile" || d.target?.kind === "project_path") && d.target.host === "remote-test",
      );
      expect(remoteDelivery).toBeDefined();
      expect(remoteDelivery?.target).toMatchObject({
        kind: "runtime_profile",
        profile: "opus",
        host: "remote-test",
      });
      expect(remoteDelivery?.invocationMetadata?.askWorkspace).toBe("new_worktree");

      // Distinct run IDs differing only by case get distinct worktrees & branches, and plain directories are refused.
      const preparer = createGitBakeoffWorktreePreparer();
      const wtUpper = await preparer({ runId: "trial-A", workerIndex: 0, label: "codex", projectPath: repoDir });
      const wtLower = await preparer({ runId: "trial-a", workerIndex: 0, label: "codex", projectPath: repoDir });
      expect(wtUpper.worktreePath).not.toBe(wtLower.worktreePath);
      expect(wtUpper.branchName).not.toBe(wtLower.branchName);

      // Re-running preparer on a real registered worktree succeeds idempotently.
      const wtUpperAgain = await preparer({ runId: "trial-A", workerIndex: 0, label: "codex", projectPath: repoDir });
      expect(wtUpperAgain).toEqual(wtUpper);

      // Pre-existing plain directory (not a git worktree) at the target path MUST fail instead of being reused.
      const strayDry = await orchestrator.start({
        brief: "Stray dir check",
        mode: "bakeoff",
        workers: ["codex", "claude"],
        runId: "stray-dir-test",
        dryRun: true,
      });
      const runHashSeg = strayDry.workers[0]!.branchName!.split("/")[2]!;
      const strayPath = join(dirname(realRepoDir), `demo-repo-bakeoff-${runHashSeg}-1-codex`);
      mkdirSync(strayPath, { recursive: true });
      await expect(
        preparer({ runId: "stray-dir-test", workerIndex: 0, label: "codex", projectPath: repoDir }),
      ).rejects.toThrow(/not a (valid|registered) git worktree/);

      // Recovery MUST verify the persisted worktree branch before dispatching (fail instead of dispatching on wrong branch).
      const recoveryDb = createTestDb();
      const recoveryRuns = new WorkRunStore(recoveryDb);
      let recoveryDeliveries = 0;
      // Simulate a crash after both checkouts are durable but before either
      // delivery returns. Slow Git operations must not trigger recovery early.
      async function interruptBakeoff(runs: WorkRunStore, runId: string) {
        const arrived = new Set<number>();
        let ready!: () => void;
        const prepared = new Promise<void>((resolve) => { ready = resolve; });
        const first = new BrokerWorkOrchestrator({
          nodeId: "node-local",
          operatorActorId: "operator",
          runs,
          defaultProjectPath: () => repoDir,
          prepareWorkerWorktree: createGitBakeoffWorktreePreparer(),
          acceptDelivery: (req) => {
            arrived.add(req.invocationMetadata?.workPlanWorkerIndex as number);
            if (arrived.size === 2) ready();
            return new Promise<ScoutDeliverResponse>(() => {});
          },
        });
        const started = first.start({ brief: "Recover worktrees", mode: "bakeoff", workers: ["codex", "claude"], runId });
        await Promise.race([prepared, started]);
        const workers = first.detail(runId)!.workers;
        expect(workers[0]?.worktreePath).toBeTruthy();
        expect(workers[1]?.worktreePath).toBeTruthy();
        return workers[0]!;
      }
      const drifted = await interruptBakeoff(recoveryRuns, "branch-drift-1");
      const driftedWorktree = drifted.worktreePath!;
      await execSystemFile("git", ["-C", driftedWorktree, "checkout", "-b", "different-branch"], { timeoutMs: 10_000 });

      const recoveryOrch2 = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs: recoveryRuns,
        defaultProjectPath: () => repoDir,
        prepareWorkerWorktree: createGitBakeoffWorktreePreparer(),
        acceptDelivery: async (req) => {
          recoveryDeliveries += 1;
          const idx = req.invocationMetadata?.workPlanWorkerIndex as number;
          expect(idx).toBe(1); // Contender 0 MUST fail verification instead of dispatching on different-branch!
          return {
            accepted: true,
            flight: {
              id: `flt-rec-${recoveryDeliveries}`,
              invocationId: `inv-rec-${recoveryDeliveries}`,
              requesterId: "operator",
              targetAgentId: "agent-2",
              state: "running",
              startedAt: 1000,
            },
          } as ScoutDeliverResponse;
        },
      });
      const reconciled = await recoveryOrch2.reconcileRun("branch-drift-1");
      expect(recoveryDeliveries).toBe(1);
      expect(reconciled?.workers[0]?.state).toBe("failed");
      expect(reconciled?.workers[0]?.error).toMatch(/not a (valid|registered) git worktree/);
      expect(reconciled?.workers[1]?.state).toBe("running");

      // Removing a persisted worktree + branch and advancing HEAD MUST fail recovery rather than recreating at the new HEAD.
      const removedDb = createTestDb();
      const removedRuns = new WorkRunStore(removedDb);
      let removedDeliveries = 0;
      const removed = await interruptBakeoff(removedRuns, "removed-wt-1");
      const removedWt = removed.worktreePath!;
      const removedBranch = removed.branchName!;
      await execSystemFile("git", ["-C", repoDir, "worktree", "remove", "--force", removedWt], { timeoutMs: 10_000 });
      await execSystemFile("git", ["-C", repoDir, "branch", "-D", removedBranch], { timeoutMs: 10_000 });
      writeFileSync(join(repoDir, "ADVANCED.txt"), "new head\n");
      await execSystemFile("git", ["-C", repoDir, "add", "ADVANCED.txt"], { timeoutMs: 10_000 });
      await execSystemFile("git", ["-C", repoDir, "commit", "-m", "Advance HEAD"], { timeoutMs: 10_000 });

      const removedOrch2 = new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs: removedRuns,
        defaultProjectPath: () => repoDir,
        prepareWorkerWorktree: createGitBakeoffWorktreePreparer(),
        acceptDelivery: async (req) => {
          removedDeliveries += 1;
          expect(req.invocationMetadata?.workPlanWorkerIndex).toBe(1);
          return {
            accepted: true,
            flight: {
              id: `flt-rem-${removedDeliveries}`,
              invocationId: `inv-rem-${removedDeliveries}`,
              requesterId: "operator",
              targetAgentId: "agent-2",
              state: "running",
              startedAt: 1000,
            },
          } as ScoutDeliverResponse;
        },
      });
      const afterRemoval = await removedOrch2.reconcileRun("removed-wt-1");
      expect(removedDeliveries).toBe(1);
      expect(existsSync(removedWt)).toBe(false);
      expect(afterRemoval?.workers[0]?.state).toBe("failed");
      expect(afterRemoval?.workers[0]?.error).toMatch(/missing; refusing to recreate/);
      expect(afterRemoval?.workers[1]?.state).toBe("running");
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("mode pool enforces concurrency cap, refills slots on completion/failure, and recovers missed callbacks", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const workItems = new Map<string, WorkItemRecord>();
    const liveFlights = new Map<string, FlightRecord>();
    const invocations = new Map<string, InvocationRequest>();
    const deliveries: ScoutDeliverRequest[] = [];
    let seq = 0;

    const makeOrchestrator = () =>
      new BrokerWorkOrchestrator({
        nodeId: "node-local",
        operatorActorId: "operator",
        runs,
        defaultProjectPath: () => "/tmp/project",
        upsertWorkItem: async (record) => { workItems.set(record.id, record); },
        getWorkItem: (id) => workItems.get(id),
        getFlight: (id) => liveFlights.get(id),
        readFlightReply: (flight) => flight.output ?? flight.summary ?? null,
        acceptDelivery: async (req) => {
          seq += 1;
          deliveries.push(req);
          const invocation: InvocationRequest = {
            id: `inv-pool-${seq}`,
            requesterId: "operator",
            requesterNodeId: "node-local",
            targetAgentId: `agent-${seq}`,
            action: "consult",
            task: req.body,
            metadata: req.invocationMetadata,
            createdAt: 1000 + seq,
          };
          const flight: FlightRecord = {
            id: `flt-pool-${seq}`,
            invocationId: invocation.id,
            requesterId: "operator",
            targetAgentId: invocation.targetAgentId,
            state: "running",
            startedAt: 1000 + seq,
          };
          invocations.set(invocation.id, invocation);
          liveFlights.set(flight.id, flight);
          return { accepted: true, invocation, flight } as ScoutDeliverResponse;
        },
      });

    const orch1 = makeOrchestrator();

    // Validation errors.
    await expect(
      orch1.start({ brief: "Empty pool", mode: "pool", items: [] }),
    ).rejects.toMatchObject({ status: 400, code: "pool_requires_items" });
    await expect(
      orch1.start({ brief: "Bad cap", mode: "pool", items: ["a.ts"], concurrency: 0 }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_concurrency" });

    // Start 4 items with concurrency=2 -> only items 0 and 1 dispatch initially.
    const started = await orch1.start({
      brief: "Add unit tests",
      mode: "pool",
      workers: ["codex", "claude"],
      items: ["a.ts", "b.ts", "c.ts", "d.ts"],
      concurrency: 2,
    });
    expect(started.mode).toBe("pool");
    expect(started.concurrency).toBe(2);
    expect(deliveries.length).toBe(2);
    expect(started.workers.map((w) => w.state)).toEqual(["running", "running", "planned", "planned"]);
    expect(deliveries[0]!.body).toContain("a.ts");
    expect(deliveries[1]!.body).toContain("b.ts");

    // Item 0 completes via callback -> item 2 dispatches immediately, item 3 remains planned (cap=2).
    liveFlights.set("flt-pool-1", { ...liveFlights.get("flt-pool-1")!, state: "completed", output: "a.ts tested", completedAt: 2000 });
    await orch1.onTerminalFlight(liveFlights.get("flt-pool-1")!, invocations.get("inv-pool-1"));
    expect(deliveries.length).toBe(3);
    expect(deliveries[2]!.body).toContain("c.ts");
    expect(orch1.detail(started.runId)?.workers.map((w) => w.state)).toEqual(["completed", "running", "running", "planned"]);

    // Simulate missed callback for item 1 -> fresh orchestrator's reconcileRun (GET /v1/work/runs/:workId) refills item 3!
    liveFlights.set("flt-pool-2", { ...liveFlights.get("flt-pool-2")!, state: "completed", output: "b.ts tested", completedAt: 2100 });
    const orch2 = makeOrchestrator();
    const router = createTestRouter(orch2);
    const poll = await callRouter<WorkRunSummary>(router, "GET", `/v1/work/runs/${started.workId}`);
    expect(poll.status).toBe(200);
    expect(deliveries.length).toBe(4);
    expect(deliveries[3]!.body).toContain("d.ts");
    expect(poll.body.workers.map((w) => w.state)).toEqual(["completed", "completed", "running", "running"]);

    // Complete items 2 and 3 -> pool run finishes and root work item becomes done.
    liveFlights.set("flt-pool-3", { ...liveFlights.get("flt-pool-3")!, state: "completed", output: "c.ts tested", completedAt: 2200 });
    liveFlights.set("flt-pool-4", { ...liveFlights.get("flt-pool-4")!, state: "completed", output: "d.ts tested", completedAt: 2300 });
    await orch2.onTerminalFlight(liveFlights.get("flt-pool-3")!, invocations.get("inv-pool-3"));
    await orch2.onTerminalFlight(liveFlights.get("flt-pool-4")!, invocations.get("inv-pool-4"));

    expect(orch2.detail(started.runId)?.state).toBe("completed");
    expect(workItems.get(started.workId)?.state).toBe("done");
  });

  test("pool startup reserves initial slots so early completion of item 1 never double-dispatches item 0", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    let releaseItem0!: () => void;
    let item0Entered!: () => void;
    let item1Entered!: () => void;
    const item0Promise = new Promise<void>((resolve) => { item0Entered = resolve; });
    const item1Promise = new Promise<void>((resolve) => { item1Entered = resolve; });
    const item0Gate = new Promise<void>((resolve) => { releaseItem0 = resolve; });
    const dispatchedWorkerIndices: number[] = [];
    const invocations = new Map<string, InvocationRequest>();
    let seq = 0;

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      acceptDelivery: async (req) => {
        const idx = req.invocationMetadata?.workPlanWorkerIndex as number;
        dispatchedWorkerIndices.push(idx);
        seq += 1;
        const mySeq = seq;
        if (idx === 0) {
          item0Entered();
          await item0Gate;
        }
        const invocation: InvocationRequest = {
          id: `inv-prace-${mySeq}`,
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: `agent-${mySeq}`,
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000 + mySeq,
        };
        const flight: FlightRecord = {
          id: `flt-prace-${mySeq}`,
          invocationId: invocation.id,
          requesterId: "operator",
          targetAgentId: invocation.targetAgentId,
          state: "running",
          startedAt: 1000 + mySeq,
        };
        invocations.set(invocation.id, invocation);
        if (idx === 1) {
          item1Entered();
        }
        return { accepted: true, invocation, flight } as ScoutDeliverResponse;
      },
    });

    const startPromise = orchestrator.start({
      brief: "Pool race check",
      mode: "pool",
      workers: ["codex"],
      items: ["a.ts", "b.ts", "c.ts"],
      concurrency: 2,
    });

    await Promise.all([item0Promise, item1Promise]);
    // Item 1 completes while item 0's acceptDelivery is STILL held!
    const inv1 = Array.from(invocations.values()).find((inv) => inv.metadata?.workPlanWorkerIndex === 1)!;
    await orchestrator.onTerminalFlight(
      { id: "flt-prace-2", invocationId: inv1.id, requesterId: "operator", targetAgentId: "agent-2", state: "completed", completedAt: 2000 },
      inv1,
    );

    // Item 2 should dispatch to refill item 1's slot; item 0 must NEVER be dispatched a second time!
    expect(dispatchedWorkerIndices).toEqual([0, 1, 2]);

    releaseItem0();
    const started = await startPromise;
    expect(dispatchedWorkerIndices).toEqual([0, 1, 2]);
    expect(started.workers[0]?.flightId).toBeTruthy();
    expect(started.workers[1]?.state).toBe("completed");
    expect(started.workers[2]?.flightId).toBeTruthy();
  });
});

describe("Swarm run commands: pause, resume, add, remove, hand off", () => {
  function harness(extra: Partial<ConstructorParameters<typeof BrokerWorkOrchestrator>[0]> = {}) {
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
      followUrlBase: () => "http://127.0.0.1:43120",
      acceptDelivery: async (req) => {
        seq += 1;
        deliveries.push(req);
        const invocation: InvocationRequest = {
          id: `inv-${seq}`,
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: `agent-${seq}`,
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000 + seq,
        };
        invocations.set(invocation.id, invocation);
        return {
          accepted: true,
          invocation,
          flight: {
            id: `flt-${seq}`,
            invocationId: invocation.id,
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
      ...extra,
    });
    const router = createTestRouter(orchestrator);
    const finish = (n: number, state: "completed" | "failed" = "completed") =>
      orchestrator.onTerminalFlight(
        {
          id: `flt-${n}`,
          invocationId: `inv-${n}`,
          requesterId: "operator",
          targetAgentId: `agent-${n}`,
          state,
          summary: `Result ${n}`,
          completedAt: 5000 + n,
        },
        invocations.get(`inv-${n}`),
      );
    return { db, orchestrator, router, deliveries, cancelledFlights, finish };
  }

  type Pause = { run: WorkRunSummary; unchanged: boolean };
  type Change = { run: WorkRunSummary; index: number; cancelledFlightIds: string[]; replayed: boolean };

  test("contracted solo failure and failed write-up each wait for just their own replacement", async () => {
    const roots = new Map<string, WorkItemRecord>();
    const { orchestrator, finish, deliveries } = harness({
      upsertWorkItem: async record => { roots.set(record.id, record); },
      getWorkItem: id => roots.get(id),
    });
    const contract = contractedWork().runContract;
    contract.budgets.deadlineAt = Date.now() + 60_000;
    const { runId, workId } = await orchestrator.start({
      brief: "Verify", items: ["one"], workers: ["codex"], synthesize: "opus", runContract: contract,
    });
    await finish(1, "failed");
    expect(roots.get(workId)).toMatchObject({ state: "waiting", nextMoveOwnerId: "operator" });
    expect(orchestrator.detail(runId)).toMatchObject({ state: "partial", coverage: { gaps: [0], canWaive: false } });
    await orchestrator.reassignWorker(runId, 0, { worker: "claude" });
    await orchestrator.resume(runId);
    await finish(2);
    expect(deliveries).toHaveLength(3);
    await finish(3, "failed");
    expect(orchestrator.detail(runId)).toMatchObject({ state: "partial", coverage: { met: true } });
    expect(roots.get(workId)?.state).toBe("waiting");
    await expect(orchestrator.resume(runId)).rejects.toMatchObject({ code: "work_synthesis_unmet" });
    await orchestrator.reassignWorker(runId, 1, { worker: "codex" });
    await orchestrator.resume(runId);
    await finish(3);
    expect(roots.get(workId)?.state).toBe("working");
    await finish(4);
    expect(deliveries).toHaveLength(4);
    expect(orchestrator.detail(runId)?.state).toBe("completed");
    expect(roots.get(workId)).toMatchObject({ state: "review", nextMoveOwnerId: "agent-a", acceptanceState: "pending" });
  });

  test("three of seven pool items remain partial through synthesis, restart and replay", async () => {
    const runs = new WorkRunStore(createTestDb());
    const roots = new Map<string, WorkItemRecord>();
    const deps = {
      runs,
      upsertWorkItem: async (record: WorkItemRecord) => { roots.set(record.id, record); },
      getWorkItem: (id: string) => roots.get(id),
    };
    const { orchestrator, finish, deliveries } = harness(deps);
    const plan = {
      brief: "Verify requirements", requestId: "coverage", workers: ["codex"],
      items: ["a", "b", "c", "d", "e", "f", "g"], concurrency: 7, synthesize: "opus",
    };
    const { workId, runId } = await orchestrator.start(plan);
    for (let n = 1; n <= 7; n++) await finish(n, n <= 3 ? "completed" : "failed");
    expect(deliveries).toHaveLength(7);
    expect(roots.get(workId)).toMatchObject({
      state: "waiting", nextMoveOwnerId: "operator", waitingOn: { kind: "actor", targetId: "operator" },
    });
    expect(roots.get(workId)?.summary).toContain("Gaps: d, e, f, g");
    const expected = {
      state: "partial",
      coverage: { completed: 3, total: 7, minCompleted: 7, gaps: [3, 4, 5, 6], optionalIndices: [], met: false },
      synthesizer: { state: "planned" },
    };
    expect(orchestrator.detail(workId)).toMatchObject(expected);
    expect(runs.getRun(runId)?.state).toBe("paused");
    const recovered = harness(deps);
    expect(await recovered.orchestrator.reconcileActiveRuns()).toHaveLength(0);
    const replay = await recovered.orchestrator.start(plan);
    expect(replay).toMatchObject(expected);
    expect(replay.workers.map((w) => w.output)).toEqual(plan.items.map((_, i) => `Result ${i + 1}`));
    expect(recovered.orchestrator.list({ state: "completed" })).toHaveLength(0);
    expect(recovered.orchestrator.list({ state: "partial" })).toHaveLength(1);
    await expect(recovered.orchestrator.start({ ...plan, minCompleted: 3 })).rejects.toMatchObject({ status: 409 });
    await expect(recovered.orchestrator.resume(runId)).rejects.toMatchObject({ status: 409 });
    await expect(recovered.orchestrator.reassignWorker(runId, 0, { worker: "claude" })).rejects.toMatchObject({ status: 409 });
    expect(recovered.deliveries).toHaveLength(0);

    // Stage only one replacement. A late callback for the old attempt cannot
    // fill the slot, either before resume or after its successor starts.
    const repair = { worker: "claude", requestId: "repair-d" };
    await orchestrator.reassignWorker(runId, 3, repair);
    await finish(4);
    expect(deliveries).toHaveLength(7);
    await orchestrator.resume(runId);
    expect(deliveries).toHaveLength(8);
    expect(deliveries[7]?.body).toContain("Target item: d");
    await finish(4);
    expect(orchestrator.detail(runId)?.workers[3]).toMatchObject({
      state: "running", flightId: "flt-8", reassignedFrom: { flightId: "flt-4", output: "Result 4" },
    });
    await finish(8);
    expect(orchestrator.detail(runId)?.coverage?.gaps).toEqual([4, 5, 6]);
    expect((await orchestrator.reassignWorker(runId, 3, repair)).replayed).toBe(true);
    expect(deliveries).toHaveLength(8);

    for (const index of [4, 5, 6]) {
      await orchestrator.removeWorker(runId, index, { reason: "Out of scope", actorId: "operator" });
    }
    expect(deliveries).toHaveLength(8);
    await orchestrator.resume(runId);
    expect(deliveries[8]?.invocationMetadata?.workPlanStageRole).toBe("synthesizer");
    await finish(9);
    expect(orchestrator.detail(runId)).toMatchObject({
      state: "completed", coverage: { total: 4, completed: 4, met: true },
    });
    expect(orchestrator.detail(runId)?.coverage?.waivers[0]).toMatchObject({ index: 4, actorId: "operator", reason: "Out of scope" });
    expect(orchestrator.detail(runId)?.workers[4]?.state).toBe("failed");
    expect(roots.get(workId)?.state).toBe("done");
  });

  test("recovery holds a missed failure, repairs an interrupted waiting write and never dispatches synthesis", async () => {
    const runs = new WorkRunStore(createTestDb());
    const roots = new Map<string, WorkItemRecord>();
    const { orchestrator, finish } = harness({
      runs, upsertWorkItem: async (record) => { roots.set(record.id, record); },
    });
    const { runId, workId } = await orchestrator.start({
      brief: "Inspect", items: ["a", "b"], workers: ["codex"], synthesize: "opus",
    });
    await finish(1);
    let interrupt = true;
    const recovered = harness({
      runs,
      getWorkItem: (id) => roots.get(id),
      getFlight: (id) => id === "flt-2" ? {
        id, invocationId: "inv-2", requesterId: "operator", targetAgentId: "agent-2", state: "failed", error: "No capacity",
      } : undefined,
      upsertWorkItem: async (record) => {
        if (interrupt) throw new Error("Interrupted");
        roots.set(record.id, record);
      },
    });
    await expect(recovered.orchestrator.reconcileActiveRuns()).rejects.toThrow("Interrupted");
    interrupt = false;
    expect(await recovered.orchestrator.reconcileRun(runId)).toMatchObject({
      state: "partial", coverage: { gaps: [1], completed: 1 },
    });
    expect(roots.get(workId)?.state).toBe("waiting");
    expect(validateCollaborationRecord(roots.get(workId)!)).toEqual([]);
    expect(recovered.deliveries).toHaveLength(0);
  });

  test("legacy synthesis cannot override gaps or rewrite historical and accepted roots", async () => {
    const runs = new WorkRunStore(createTestDb());
    const roots = new Map<string, WorkItemRecord>();
    const { orchestrator, finish, deliveries } = harness({
      runs, getWorkItem: (id) => roots.get(id), upsertWorkItem: async (record) => { roots.set(record.id, record); },
    });
    const plan = { brief: "Inspect", items: ["a", "b"], workers: ["codex"], synthesize: "opus", requestId: "old" };
    const { runId, workId } = await orchestrator.start(plan);
    await finish(1);
    await finish(2, "failed");
    const synthesized = { ...orchestrator.detail(runId)!.synthesizer, state: "completed", output: "All done" };
    runs.updateRunParams(runId, { synthesisDispatched: true, synthesizer: synthesized, failed: false, coverageHeld: false, rootTerminalSynced: "done" });
    runs.setRunState(runId, "completed");
    const historical = { ...roots.get(workId)!, state: "done" as const, summary: "Historical" };
    roots.set(workId, historical);
    expect((await orchestrator.start(plan)).state).toBe("partial");
    expect(roots.get(workId)).toBe(historical);
    const accepted = { ...historical, acceptanceState: "accepted" as const };
    roots.set(workId, accepted);
    runs.updateRunParams(runId, { rootTerminalSynced: null });
    await orchestrator.reconcileRun(runId);
    expect(roots.get(workId)).toBe(accepted);
    runs.setRunState(runId, "active");
    expect((await orchestrator.reconcileActiveRuns())[0]).toMatchObject({ state: "partial", synthesizer: synthesized });
    expect(roots.get(workId)).toBe(accepted);
    expect(deliveries).toHaveLength(2);
  });

  test("repair replaces any terminal write-up produced before all required assignments arrived", async () => {
    for (const state of ["completed", "failed", "cancelled"] as const) {
      const runs = new WorkRunStore(createTestDb());
      const { orchestrator, finish, deliveries } = harness({ runs });
      const { runId } = await orchestrator.start({ brief: "Inspect", items: ["a", "b"], workers: ["codex"], synthesize: "opus" });
      await finish(1);
      await finish(2, "failed");
      const synthesizer = { ...orchestrator.detail(runId)!.synthesizer, state, flightId: "old-write-up" };
      runs.updateRunParams(runId, { synthesisDispatched: true, synthesizer });
      await orchestrator.reassignWorker(runId, 1, { worker: "claude" });
      await orchestrator.resume(runId);
      await finish(3);
      expect(deliveries).toHaveLength(4);
      expect(orchestrator.detail(runId)!.synthesizer?.flightId).not.toBe("old-write-up");
      await finish(4);
      expect(orchestrator.detail(runId)!.state).toBe("completed");
    }
  });

  test("waivers require a reason and cannot eliminate the last required slot or lower an explicit minimum", async () => {
    for (const minCompleted of [undefined, 2]) {
      const { orchestrator, finish } = harness();
      const { runId } = await orchestrator.start({
        brief: "Inspect", workers: ["codex"], items: ["a", "b"], minCompleted,
      });
      await finish(1, "failed");
      await expect(orchestrator.removeWorker(runId, 0)).rejects.toMatchObject({ status: 400 });
      if (!minCompleted) await orchestrator.removeWorker(runId, 0, { reason: "Drop a" });
      await expect(orchestrator.removeWorker(runId, 1, { reason: "Drop b" })).rejects.toMatchObject({ code: "work_minimum_required" });
    }
  });

  test("optional results never replace a required item; thresholds count only non-optional results", async () => {
    const plan = { brief: "Check", items: ["a", "b", "c"], workers: ["codex"], optionalIndices: [2] };
    for (const [states, minCompleted, expected] of [
      ["yyx", undefined, "completed"], ["yxy", undefined, "partial"], ["yxx", 1, "completed"], ["xxx", 1, "failed"],
    ] as const) {
      const { orchestrator, finish } = harness();
      const start = await orchestrator.start({ ...plan, minCompleted });
      for (let i = 0; i < states.length; i++) await finish(i + 1, states[i] === "y" ? "completed" : "failed");
      expect(orchestrator.detail(start.runId)).toMatchObject({
        state: expected, coverage: { total: 2, minCompleted: minCompleted ?? 2, optionalIndices: [2] },
      });
    }
    const { orchestrator, deliveries } = harness();
    for (const invalid of [{ optionalIndices: [3] }, { optionalIndices: [1, 1] }, { minCompleted: 0 }, { minCompleted: 3 }]) {
      await expect(orchestrator.start({ ...plan, ...invalid })).rejects.toMatchObject({ status: 400 });
    }
    expect(deliveries).toHaveLength(0);
  });

  test("panel and bakeoff accept one result by default but respect a stricter minimum", async () => {
    for (const mode of ["panel", "bakeoff"] as const) {
      for (const minCompleted of [undefined, 2]) {
        const { orchestrator, finish } = harness();
        const start = await orchestrator.start({
          mode, brief: "Opinions", workers: ["codex", "claude"], minCompleted, worktrees: false, synthesize: false,
        });
        await finish(1);
        expect(orchestrator.detail(start.runId)?.state).toBe("active");
        await finish(2, "failed");
        expect(orchestrator.detail(start.runId)?.state).toBe(minCompleted ? "partial" : "completed");
      }
    }
  });

  test("command routes are local-only", () => {
    expect(meshRouteTierFor("POST", "/v1/work/run-1/pause")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/run-1/resume")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/run-1/workers")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/run-1/workers/0/cancel")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/work/run-1/workers/0/reassign")).toBe("local");
  });

  test("pause holds synthesis; finished turns are recorded; resume starts it", async () => {
    const { router, deliveries, finish } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review the parser", mode: "panel", workers: ["codex", "claude"], synthesize: "opus",
    });
    const paused = await callRouter<Pause>(router, "POST", `/v1/work/${started.body.runId}/pause`, { reason: "Hold" });
    expect(paused.status).toBe(200);
    expect(paused.body.run.state).toBe("paused");
    expect(paused.body.run.pausedReason).toBe("Hold");

    const again = await callRouter<Pause>(router, "POST", `/v1/work/${started.body.runId}/pause`, {});
    expect(again.body.unchanged).toBe(true);

    await finish(1);
    await finish(2);
    expect(deliveries.length).toBe(2);
    const held = await callRouter<WorkRunSummary>(router, "GET", `/v1/work/runs/${started.body.runId}`);
    expect(held.body.state).toBe("paused");
    expect(held.body.workers.map((w) => w.state)).toEqual(["completed", "completed"]);

    const resumed = await callRouter<Pause>(router, "POST", `/v1/work/${started.body.runId}/resume`, {});
    expect(resumed.status).toBe(200);
    expect(resumed.body.unchanged).toBe(false);
    expect(resumed.body.run.state).toBe("active");
    expect(resumed.body.run.pausedReason).toBeUndefined();
    expect(deliveries.length).toBe(3);
    expect(deliveries[2]?.invocationMetadata?.workPlanStageRole).toBe("synthesizer");
  });

  test("a member added to a panel is dispatched and synthesis waits for it", async () => {
    const { router, deliveries, finish } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review the parser", mode: "panel", workers: ["codex", "claude"], synthesize: "opus",
    });
    const added = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers`, {
      worker: "codex", requestId: "add-1",
    });
    expect(added.status).toBe(200);
    expect(added.body.index).toBe(2);
    expect(added.body.run.workers).toHaveLength(3);
    expect(added.body.run.workers[2]?.addedAt).toBeGreaterThan(0);
    expect(added.body.run.synthesizer?.index).toBe(3);
    expect(deliveries.length).toBe(3);

    const replay = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers`, {
      worker: "codex", requestId: "add-1",
    });
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.run.workers).toHaveLength(3);

    await finish(1);
    await finish(2);
    expect(deliveries.length).toBe(3);
    await finish(3);
    expect(deliveries.length).toBe(4);
    expect(deliveries[3]?.invocationMetadata?.workPlanStageRole).toBe("synthesizer");
  });

  test("a relay refuses new members and removals", async () => {
    const { router } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Draft then edit", mode: "relay", workers: ["codex", "claude"],
    });
    const added = await callRouter<{ code: string }>(router, "POST", `/v1/work/${started.body.runId}/workers`, { worker: "codex" });
    expect(added.status).toBe(409);
    expect(added.body.code).toBe("work_mode_fixed_members");
    const removed = await callRouter<{ code: string }>(router, "POST", `/v1/work/${started.body.runId}/workers/0/cancel`, {});
    expect(removed.status).toBe(409);
  });

  test("removing a member stops its turn and lets the panel finish without it", async () => {
    const { router, deliveries, cancelledFlights, finish } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review the parser", mode: "panel", workers: ["codex", "claude"], synthesize: "opus",
    });
    const removed = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers/1/cancel`, {
      reason: "Not needed",
    });
    expect(removed.status).toBe(200);
    expect(removed.body.cancelledFlightIds).toEqual(["flt-2"]);
    expect(cancelledFlights).toEqual(["flt-2"]);
    expect(removed.body.run.workers[1]?.state).toBe("cancelled");

    // The removed member's late callback does not count as its answer.
    await finish(2);
    const after = await callRouter<WorkRunSummary>(router, "GET", `/v1/work/runs/${started.body.runId}`);
    expect(after.body.workers[1]?.state).toBe("cancelled");

    const twice = await callRouter<{ code: string }>(router, "POST", `/v1/work/${started.body.runId}/workers/1/cancel`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe("work_member_terminal");

    await finish(1);
    expect(deliveries.length).toBe(3);
    expect(deliveries[2]?.invocationMetadata?.workPlanStageRole).toBe("synthesizer");
  });

  test("a hand-off stops the old turn and carries its summary and link to the new target", async () => {
    const { db, router, deliveries, cancelledFlights, finish } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Draft then edit", mode: "relay", workers: ["codex", "claude"],
    });
    expect(deliveries.length).toBe(1);
    const handed = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers/0/reassign`, {
      worker: "claude", note: "Codex is stuck",
    });
    expect(handed.status).toBe(200);
    expect(cancelledFlights).toEqual(["flt-1"]);
    expect(deliveries.length).toBe(2);
    expect(deliveries[1]?.requestId).not.toBe(deliveries[0]?.requestId);
    expect(deliveries[1]?.body).toContain("Handed off from");
    expect(deliveries[1]?.body).toContain("Operator note: Codex is stuck");
    const member = handed.body.run.workers[0]!;
    expect(member.attempt).toBe(1);
    expect(member.reassignedFrom?.flightId).toBe("flt-1");
    expect(member.flightId).toBe("flt-2");
    expect(readWorkRunUsage(db, started.body.workId)?.participants).toMatchObject([
      { flightId: "flt-2", coverage: "missing" },
      { flightId: "flt-1", attempt: "retired", coverage: "missing" },
      { coverage: "not_started" }, { role: "lead", coverage: "unknown" },
    ]);

    // The old flight's late answer must not advance the relay.
    await finish(1);
    expect(deliveries.length).toBe(2);
    // The new target's answer advances to the next stage.
    await finish(2);
    expect(deliveries.length).toBe(3);
    expect(deliveries[2]?.invocationMetadata?.workPlanWorkerIndex).toBe(1);
  });

  test("a member added while paused waits for resume", async () => {
    const { router, deliveries } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review the parser", mode: "panel", workers: ["codex"],
    });
    await callRouter(router, "POST", `/v1/work/${started.body.runId}/pause`, {});
    const added = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers`, { worker: "claude" });
    expect(added.status).toBe(200);
    expect(added.body.run.workers[1]?.state).toBe("planned");
    expect(deliveries.length).toBe(1);
    const resumed = await callRouter<Pause>(router, "POST", `/v1/work/${started.body.runId}/resume`, {});
    expect(deliveries.length).toBe(2);
    expect(resumed.body.run.workers[1]?.flightId).toBe("flt-2");
  });

  test("a pool takes a new item and runs it when a slot is free", async () => {
    const { router, deliveries, finish } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Fix each file", mode: "pool", workers: ["codex"], items: ["a.ts", "b.ts"], concurrency: 1,
    });
    expect(started.status).toBe(200);
    expect(deliveries.length).toBe(1);
    const needsItem = await callRouter<{ code: string }>(router, "POST", `/v1/work/${started.body.runId}/workers`, {});
    expect(needsItem.status).toBe(400);
    const added = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers`, { item: "c.ts" });
    expect(added.status).toBe(200);
    expect(added.body.run.workers[2]?.item).toBe("c.ts");
    expect(added.body.run.workers[2]?.stageRole).toBe("item");
    expect(deliveries.length).toBe(1);
    await finish(1);
    await finish(2);
    expect(deliveries.length).toBe(3);
    expect(deliveries[2]?.body).toContain("c.ts");
  });

  test("a member added to a bake-off gets its own worktree", async () => {
    const prepared: number[] = [];
    const { router, deliveries } = harness({
      prepareWorkerWorktree: async (input) => {
        prepared.push(input.workerIndex);
        return { worktreePath: `/tmp/wt-${input.workerIndex}`, branchName: `bakeoff/${input.workerIndex}` };
      },
    });
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Try two fixes", mode: "bakeoff", workers: ["codex", "claude"], worktrees: true, baseSha: "abc123",
    });
    expect(started.status).toBe(200);
    const added = await callRouter<Change>(router, "POST", `/v1/work/${started.body.runId}/workers`, { worker: "codex" });
    expect(added.status).toBe(200);
    expect(prepared).toContain(2);
    expect(added.body.run.workers[2]?.worktreePath).toBe("/tmp/wt-2");
    expect(deliveries.length).toBe(3);
  });

  test("commands on a finished run are refused", async () => {
    const { router } = harness();
    const started = await callRouter<WorkStartResponse>(router, "POST", "/v1/work/start", {
      brief: "Review the parser", mode: "panel", workers: ["codex"],
    });
    await callRouter(router, "POST", `/v1/work/${started.body.runId}/cancel`, {});
    const paused = await callRouter<{ code: string }>(router, "POST", `/v1/work/${started.body.runId}/pause`, {});
    expect(paused.status).toBe(409);
    expect(paused.body.code).toBe("work_run_terminal");
    const missing = await callRouter<{ code: string }>(router, "POST", "/v1/work/nope/pause", {});
    expect(missing.status).toBe(404);
  });

  test("createDaemonWorkFlightCanceller forwards remote flight cancellation, follows handoffs, and retries until peer confirms", async () => {
    const db = createTestDb();
    const runs = new WorkRunStore(db);
    const flights = new Map<string, FlightRecord>();
    const currentByInvocation = new Map<string, FlightRecord>();
    const invocations = new Map<string, InvocationRequest>();
    const remoteCalls: Array<{ invocationId: string; flightId: string; reason: string }> = [];
    let remoteAvailable = false;

    const canceller = createDaemonWorkFlightCanceller({
      getFlight: (id) => flights.get(id),
      getCurrentFlightForInvocation: (invId) => currentByInvocation.get(invId),
      getInvocation: (invId) => invocations.get(invId),
      persistFlight: async (next, guard) => {
        if (guard()) {
          flights.set(next.id, next);
          currentByInvocation.set(next.invocationId, next);
        }
      },
      classifySessionInterrupt: (inv) => (inv.targetNodeId && inv.targetNodeId !== "node-local" ? "remote" : "not_needed"),
      interruptFlightSession: async () => {
        throw new Error("local interrupt should not be called for remote flights");
      },
      cancelRemoteFlight: async (inv, flt, reason) => {
        remoteCalls.push({ invocationId: inv.id, flightId: flt.id, reason });
        return remoteAvailable;
      },
    });

    const orchestrator = new BrokerWorkOrchestrator({
      nodeId: "node-local",
      operatorActorId: "operator",
      runs,
      defaultProjectPath: () => "/tmp/project",
      getFlight: (id) => {
        const found = flights.get(id);
        return found ? (currentByInvocation.get(found.invocationId) ?? found) : undefined;
      },
      cancelFlight: canceller,
      acceptDelivery: async (req) => {
        const invocation: InvocationRequest = {
          id: "inv-remote-1",
          requesterId: "operator",
          requesterNodeId: "node-local",
          targetAgentId: "worker-remote",
          targetNodeId: "node-remote",
          action: "consult",
          task: req.body,
          metadata: req.invocationMetadata,
          createdAt: 1000,
        };
        const proxyFlight: FlightRecord = {
          id: "flt-local-proxy",
          invocationId: invocation.id,
          requesterId: "operator",
          targetAgentId: "worker-remote",
          state: "queued",
          startedAt: 1000,
        };
        const handedOffRemoteFlight: FlightRecord = {
          id: "flt-remote-running",
          invocationId: invocation.id,
          requesterId: "operator",
          targetAgentId: "worker-remote",
          state: "running",
          startedAt: 1005,
        };
        invocations.set(invocation.id, invocation);
        flights.set(proxyFlight.id, proxyFlight);
        flights.set(handedOffRemoteFlight.id, handedOffRemoteFlight);
        // Simulate peer handoff: current flight for invocation is now the remote flight.
        currentByInvocation.set(invocation.id, handedOffRemoteFlight);
        return { accepted: true, invocation, flight: proxyFlight } as ScoutDeliverResponse;
      },
    });

    const started = await orchestrator.start({
      brief: "Remote worker cancel forwarding",
      mode: "panel",
      workers: ["codex"],
      synthesize: false,
    });

    // Attempt 1: remote peer is unreachable -> forwards to handed-off flight, keeps cleanup pending.
    const first = await orchestrator.cancel(started.runId, "Stop remote worker");
    expect(remoteCalls).toEqual([{
      invocationId: "inv-remote-1",
      flightId: "flt-remote-running",
      reason: "Stop remote worker",
    }]);
    expect(first.cancelledFlightIds).toEqual([]);
    expect(flights.get("flt-remote-running")?.state).toBe("cancelled");
    expect(flights.get("flt-remote-running")?.metadata?.workPlanSessionInterrupted).toBe(false);

    // Attempt 2: remote peer confirms -> workPlanSessionInterrupted flips true and worker finalizes.
    remoteAvailable = true;
    const second = await orchestrator.cancel(started.runId, "Retry stop remote worker");
    expect(remoteCalls).toHaveLength(2);
    expect(second.cancelledFlightIds).toEqual(["flt-local-proxy"]);
    expect(flights.get("flt-remote-running")?.metadata?.workPlanSessionInterrupted).toBe(true);
    expect(orchestrator.detail(started.runId)?.workers[0]?.state).toBe("cancelled");
  });

  test("flight cancel routes enforce local vs control mesh tiers and pass allowRemoteForward accurately", async () => {
    expect(meshRouteTierFor("POST", "/v1/flights/flt-1/cancel")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/mesh/flights/flt-1/cancel")).toBe("control");

    const seen: Array<{ id: string; reason?: string; invocationId?: string; attribution?: unknown; allowRemoteForward: boolean }> = [];
    const { orchestrator } = harness();
    const router = createTestRouter(orchestrator, undefined, {
      cancelFlight: async (
        id: string,
        options: { reason?: string; invocationId?: string; attribution?: unknown; allowRemoteForward: boolean },
      ) => {
        seen.push({ id, ...options });
        if (id === "missing") return { ok: false, flightId: id, code: "not_found", detail: "not found" };
        return { ok: true, flightId: id, state: "cancelled", interrupted: true, remoteForwarded: options.allowRemoteForward };
      },
    });

    const localRes = await callRouter<{ ok: boolean; state: string; remoteForwarded?: boolean }>(
      router,
      "POST",
      "/v1/flights/flt-remote/cancel",
      { reason: "Operator stop" },
    );
    expect(localRes.status).toBe(200);
    expect(localRes.body).toMatchObject({ ok: true, state: "cancelled", remoteForwarded: true });

    const meshRes = await callRouter<{ ok: boolean; state: string; remoteForwarded?: boolean }>(
      router,
      "POST",
      "/v1/mesh/flights/flt-remote/cancel",
      { reason: "Peer forwarded", invocationId: "inv-remote" },
    );
    expect(meshRes.status).toBe(200);
    expect(meshRes.body).toMatchObject({ ok: true, state: "cancelled", remoteForwarded: false });

    const missingRes = await callRouter<{ ok: boolean; code: string }>(
      router,
      "POST",
      "/v1/flights/missing/cancel",
      {},
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.code).toBe("not_found");

    const operatorAttr = { actorId: "operator", rootActorId: "operator", source: "local-admin" };
    const peerAttr = { actorId: "peer-key", rootActorId: "peer-key", peerKeyId: "peer-key", rootPeerKeyId: "peer-key", source: "unverified" };
    expect(seen).toEqual([
      { id: "flt-remote", reason: "Operator stop", attribution: operatorAttr, allowRemoteForward: true },
      { id: "flt-remote", reason: "Peer forwarded", invocationId: "inv-remote", attribution: peerAttr, allowRemoteForward: false },
      { id: "missing", attribution: operatorAttr, allowRemoteForward: true },
    ]);
  });

  test("flight steer and session interrupt/steer routes enforce local vs control tiers and pass flags accurately", async () => {
    expect(meshRouteTierFor("POST", "/v1/flights/flt-1/steer")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/mesh/flights/flt-1/steer")).toBe("control");
    expect(meshRouteTierFor("POST", "/v1/sessions/sess-1/interrupt")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/mesh/sessions/sess-1/interrupt")).toBe("control");
    expect(meshRouteTierFor("POST", "/v1/sessions/sess-1/steer")).toBe("local");
    expect(meshRouteTierFor("POST", "/v1/mesh/sessions/sess-1/steer")).toBe("control");

    const calls: Array<Record<string, unknown>> = [];
    const { orchestrator } = harness();
    const router = createTestRouter(orchestrator, undefined, {
      cancelFlight: async (id, options) => {
        calls.push({ kind: "cancelFlight", id, ...options });
        return {
          ok: true,
          cancelled: true,
          flightId: id,
          state: "cancelled",
          interrupted: true,
          method: options.force ? "process:sigterm" : "protocol:codex_turn_interrupt",
          transport: "codex_app_server",
        };
      },
      steerFlight: async (id, options) => {
        calls.push({ kind: "steerFlight", id, ...options });
        return {
          ok: true,
          steered: true,
          flightId: id,
          method: "protocol:codex_turn_steer",
          transport: "codex_app_server",
          remoteForwarded: options.allowRemoteForward,
        };
      },
      interruptSession: async (id, options) => {
        calls.push({ kind: "interruptSession", id, ...options });
        return {
          ok: true,
          interrupted: true,
          sessionId: id,
          nodeId: "node-local",
          method: "protocol:claude_stream_interrupt",
          transport: "claude_stream_json",
          cancelledFlightId: "flt-active",
        };
      },
      steerSession: async (id, options) => {
        calls.push({ kind: "steerSession", id, ...options });
        return {
          ok: false,
          steered: false,
          sessionId: id,
          nodeId: "node-local",
          code: "steer_unsupported",
          method: null,
          transport: "claude_stream_json",
          reason: "steer_unsupported",
          detail: "Claude stream-json does not support mid-turn steering.",
        };
      },
    });

    const cancelForce = await callRouter<{ ok: boolean; method: string }>(
      router,
      "POST",
      "/v1/flights/flt-9/cancel",
      { reason: "Hard stop", force: true },
    );
    expect(cancelForce.status).toBe(200);
    expect(cancelForce.body.method).toBe("process:sigterm");

    const steerLocal = await callRouter<{ ok: boolean; steered: boolean; method: string }>(
      router,
      "POST",
      "/v1/flights/flt-9/steer",
      { prompt: "Run unit tests", requesterId: "operator" },
    );
    expect(steerLocal.status).toBe(200);
    expect(steerLocal.body).toMatchObject({ ok: true, steered: true, method: "protocol:codex_turn_steer" });

    const steerEmpty = await callRouter<{ ok: boolean; code: string }>(
      router,
      "POST",
      "/v1/flights/flt-9/steer",
      { prompt: "   " },
    );
    expect(steerEmpty.status).toBe(400);
    expect(steerEmpty.body.code).toBe("invalid_prompt");

    const steerMesh = await callRouter<{ ok: boolean; remoteForwarded?: boolean }>(
      router,
      "POST",
      "/v1/mesh/flights/flt-9/steer",
      { prompt: "Remote steer" },
    );
    expect(steerMesh.status).toBe(200);
    expect(steerMesh.body.remoteForwarded).toBe(false);

    const sessInterrupt = await callRouter<{ ok: boolean; interrupted: boolean; cancelledFlightId: string }>(
      router,
      "POST",
      "/v1/sessions/sess.abc%40peer-a/interrupt",
      { force: true, host: "peer-a", reason: "Stop runaway turn" },
    );
    expect(sessInterrupt.status).toBe(200);
    expect(sessInterrupt.body).toMatchObject({ ok: true, interrupted: true, cancelledFlightId: "flt-active" });

    const sessSteerUnsupported = await callRouter<{ ok: boolean; code: string; reason: string }>(
      router,
      "POST",
      "/v1/mesh/sessions/sess-claude/steer",
      { prompt: "Switch tack" },
    );
    expect(sessSteerUnsupported.status).toBe(409);
    expect(sessSteerUnsupported.body).toMatchObject({ ok: false, code: "steer_unsupported", reason: "steer_unsupported" });

    const op = { actorId: "operator", rootActorId: "operator", source: "local-admin" };
    const peer = { actorId: "peer-key", rootActorId: "peer-key", peerKeyId: "peer-key", rootPeerKeyId: "peer-key", source: "unverified" };
    expect(calls).toEqual([
      { kind: "cancelFlight", id: "flt-9", reason: "Hard stop", force: true, attribution: op, allowRemoteForward: true },
      { kind: "steerFlight", id: "flt-9", prompt: "Run unit tests", attribution: op, allowRemoteForward: true },
      { kind: "steerFlight", id: "flt-9", prompt: "Remote steer", attribution: peer, allowRemoteForward: false },
      { kind: "interruptSession", id: "sess.abc@peer-a", force: true, reason: "Stop runaway turn", host: "peer-a", attribution: op, allowRemoteForward: true },
      { kind: "steerSession", id: "sess-claude", prompt: "Switch tack", attribution: peer, allowRemoteForward: false },
    ]);
  });
});
