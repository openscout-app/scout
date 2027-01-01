import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CollaborationRecord, FlightRecord, InvocationRequest, QuestionRecord, WorkItemRecord } from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { newestWorkFlight } from "./broker-failed-work.js";
import { createBrokerCoreService } from "./broker-core-service.js";
import { createSpineDaemonBridge, type SpineDaemonBridge } from "./spine/daemon-bridge.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { WorkRunStore } from "./work-evidence.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const tempDirs: string[] = [];
const openBridges: SpineDaemonBridge[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openBridges.length > 0) {
    try { openBridges.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeWorkItem(overrides: Partial<WorkItemRecord> & { id: string }): WorkItemRecord {
  const { id, ...rest } = overrides;
  const state = rest.state ?? "open";
  const terminal = state === "done" || state === "cancelled";
  return {
    id,
    kind: "work_item",
    title: `Work ${id}`,
    state,
    acceptanceState: "none",
    createdById: "operator",
    requestedById: "operator",
    ...(terminal ? {} : { ownerId: "agent_1", nextMoveOwnerId: "agent_1" }),
    createdAt: 1_000,
    updatedAt: 1_000,
    ...rest,
  };
}

function makeQuestion(overrides: Partial<QuestionRecord> & { id: string }): QuestionRecord {
  const { id, ...rest } = overrides;
  return {
    id,
    kind: "question",
    title: `Question ${id}`,
    state: "open",
    acceptanceState: "none",
    createdById: "operator",
    askedById: "operator",
    askedOfId: "agent_1",
    nextMoveOwnerId: "agent_1",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...rest,
  };
}

describe("SpineBrokerStore restart hydration and durable health counts", () => {
  test("hydrates collaboration records across restart, keeps historical messages out of RAM, and reports exact durable counts on /health", async () => {
    const dir = makeTempDir("scout-spine-hydration-");
    const auxPath = join(dir, "control-plane.sqlite");

    // Boot 1: persist conversations, messages, invocations, flights, and open + closed collaboration records.
    {
      const aux1 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
      const bridge1 = await createSpineDaemonBridge({
        controlHome: dir,
        nodeId: "node_restart",
        auxStore: aux1,
        endpointGcIntervalMs: 0,
      });
      try {
        const store1 = new SpineBrokerStore({ kernel: bridge1.kernel, aux: aux1 });

        const openWork = makeWorkItem({
          id: "work_open",
          state: "working",
          ownerId: "agent_1",
          nextMoveOwnerId: "agent_1",
          conversationId: "conv_1",
          createdAt: 1_100,
          updatedAt: 1_200,
        });
        const openQuestion = makeQuestion({
          id: "q_open",
          state: "open",
          conversationId: "conv_1",
          createdAt: 1_150,
          updatedAt: 1_250,
        });
        const answeredQuestion = makeQuestion({
          id: "q_answered",
          state: "answered",
          answer: "Use Spine counts",
          answeredAt: 1_260,
          conversationId: "conv_1",
          createdAt: 1_160,
          updatedAt: 1_260,
        });
        const closedWork = makeWorkItem({
          id: "work_done",
          state: "done",
          acceptanceState: "accepted",
          completedAt: 1_300,
          conversationId: "conv_2",
          createdAt: 1_050,
          updatedAt: 1_300,
        });

        await store1.commitEntries(
          [
            {
              kind: "node.upsert",
              node: { id: "node_restart", meshId: "mesh_1", name: "Restart Node", advertiseScope: "local" },
            },
            {
              kind: "actor.upsert",
              actor: { id: "operator", kind: "person", displayName: "Operator", handle: "operator", createdAt: 1_000 },
            },
            {
              kind: "agent.upsert",
              agent: {
                id: "agent_1",
                kind: "agent",
                displayName: "Agent One",
                handle: "agent_1",
                agentClass: "general",
                capabilities: ["chat"],
                wakePolicy: "on_demand",
                homeNodeId: "node_restart",
                authorityNodeId: "node_restart",
                advertiseScope: "local",
                createdAt: 1_000,
              },
            },
            {
              kind: "conversation.upsert",
              conversation: {
                id: "conv_1",
                kind: "direct",
                title: "Direct 1",
                visibility: "private",
                shareMode: "local",
                authorityNodeId: "node_restart",
                participantIds: ["operator", "agent_1"],
                createdAt: 1_000,
              },
            },
            {
              kind: "conversation.upsert",
              conversation: {
                id: "conv_2",
                kind: "direct",
                title: "Direct 2",
                visibility: "private",
                shareMode: "local",
                authorityNodeId: "node_restart",
                participantIds: ["operator", "agent_1"],
                createdAt: 1_001,
              },
            },
            {
              kind: "message.record",
              message: {
                id: "msg_1",
                conversationId: "conv_1",
                actorId: "operator",
                originNodeId: "node_restart",
                class: "agent",
                body: "First durable message",
                visibility: "private",
                policy: "durable",
                createdAt: 1_010,
              },
            },
            {
              kind: "message.record",
              message: {
                id: "msg_2",
                conversationId: "conv_1",
                actorId: "agent_1",
                originNodeId: "node_restart",
                class: "agent",
                body: "Second durable message",
                visibility: "private",
                policy: "durable",
                createdAt: 1_020,
              },
            },
            {
              kind: "message.record",
              message: {
                id: "msg_3",
                conversationId: "conv_2",
                actorId: "operator",
                originNodeId: "node_restart",
                class: "agent",
                body: "Third durable message",
                visibility: "private",
                policy: "durable",
                createdAt: 1_030,
              },
            },
            {
              kind: "invocation.record",
              invocation: {
                id: "inv_1",
                requesterId: "operator",
                requesterNodeId: "node_restart",
                targetAgentId: "agent_1",
                targetNodeId: "node_restart",
                action: "consult",
                task: "Check restart",
                conversationId: "conv_1",
                messageId: "msg_1",
                collaborationRecordId: "work_open",
                ensureAwake: true,
                stream: false,
                createdAt: 1_040,
              },
            },
            {
              kind: "agent.endpoint.upsert",
              endpoint: {
                id: "e", agentId: "agent_1", nodeId: "node_restart", state: "active",
                harness: "codex", transport: "codex_app_server", sessionId: "native",
                metadata: { usageTurnId: "turn", lastSeenAt: 1_095, usage: { inputTokens: 100, planType: "plus" } },
              },
            },
            {
              kind: "flight.record",
              flight: {
                id: "flt_1",
                invocationId: "inv_1",
                requesterId: "operator",
                targetAgentId: "agent_1",
                state: "completed",
                summary: "Done",
                startedAt: 1_045,
                completedAt: 1_090,
                metadata: {
                  dispatchAck: { harness: "codex", sessionId: "native", nativeTurnId: "turn" },
                  usage: { inputTokens: 90, planType: "plus" },
                },
              },
            },
            {
              kind: "flight.record",
              flight: {
                id: "flt_2",
                invocationId: "inv_1",
                requesterId: "operator",
                targetAgentId: "agent_1",
                state: "running",
                summary: "Follow-up running",
                startedAt: 1_100,
              },
            },
            { kind: "collaboration.record", record: openWork },
            { kind: "collaboration.record", record: openQuestion },
            { kind: "collaboration.record", record: answeredQuestion },
            { kind: "collaboration.record", record: closedWork },
          ],
          async () => {},
        );
      } finally {
        bridge1.close();
        aux1.close();
      }
    }

    // Boot 2: fresh Spine + aux + SpineBrokerStore simulating a broker daemon restart.
    const aux2 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    const bridge2 = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_restart",
      auxStore: aux2,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge2);

    try {
      const store2 = new SpineBrokerStore({ kernel: bridge2.kernel, aux: aux2 });
      const working = store2.hydrateWorkingSnapshot();
      // The aux invocation table is empty. A flight receipt must still link
      // to the Spine parent, and a later endpoint replay must enrich it once.
      expect(aux2.listBudgetUsageEvents({ workId: "work_open" })).toMatchObject([
        { invocationId: "inv_1", flightId: "flt_1", totalTokens: 100, billingMode: "subscription" },
      ]);
      const endpoint = {
        id: "e", agentId: "agent_1", nodeId: "node_restart", state: "idle",
        harness: "codex", transport: "codex_app_server", sessionId: "route",
        metadata: {
          usage: { inputTokens: 100, planType: "plus" }, usageTurnId: "turn",
          budgetContext: { sessionId: "native", flightId: "flt_1", invocationId: "inv_1", occurredAt: 1_090 },
        },
      } as const;
      await store2.commitEntries({ kind: "agent.endpoint.upsert", endpoint }, async () => {});
      const changes = () => aux2.writerDb.query("SELECT total_changes() AS writes").get();
      const beforeHeartbeat = changes();
      await store2.commitEntries({ kind: "agent.endpoint.upsert", endpoint: { ...endpoint, state: "active" } }, async () => {});
      expect(changes()).toEqual(beforeHeartbeat);
      await store2.commitEntries({ kind: "agent.endpoint.upsert", endpoint: { ...endpoint, metadata: {
        usage: { outputTokens: 50, billedUsd: 0.02, billingMode: "api" },
        budgetContext: { sessionId: "native", flightId: "flt_2", invocationId: "inv_1", workId: "work_open", occurredAt: 1_101 },
      } } }, async () => {});
      new WorkRunStore(aux2.writerDb as never).createRun({
        id: "run", rootWorkId: "root", lifecycleId: "panel", lifecycleVersion: 1, lifecycleHash: "v1",
        params: { kind: "work_plan", workers: [{ index: 0, stageRole: "worker", label: "worker",
          workId: "work_open", invocationId: "inv_1", flightId: "flt_1" },
          { index: 1, stageRole: "worker", label: "peer", host: "remote", flightId: "remote-flight" }] },
      });
      // After two replacements, the oldest child's additional receipt is
      // reachable only through its retained work identity.
      new WorkRunStore(aux2.writerDb as never).createRun({
        id: "repaired", rootWorkId: "repaired-root", lifecycleId: "pool", lifecycleVersion: 1, lifecycleHash: "v1",
        params: { kind: "work_plan", workers: [{ index: 0, stageRole: "item", label: "worker",
          flightId: "flt_new", reassignedFrom: { flightId: "flt_mid", workId: "work_mid" } }],
          retiredFlightIds: ["flt_1", "flt_mid"], retiredWorkByFlight: { flt_1: "work_open", flt_mid: "work_mid" } },
      });
      expect(await store2.budget({ kind: "workRun", id: "repaired" })).toMatchObject({
        totals: { totalTokens: 150, eventCount: 2 },
      });
      expect(await store2.budget({ kind: "workRun", id: "root" })).toMatchObject({
        totals: { eventCount: 2, totalTokens: 150, billedUsd: 0.02, byBillingMode: { subscription: { totalTokens: 100, billedUsd: 0 } } },
        participants: [
          { flightId: "flt_1", coverage: "observed" }, { flightId: "remote-flight", coverage: "unknown" },
          { role: "lead", coverage: "unknown" },
          { flightId: "flt_2", attempt: "additional", coverage: "observed" },
        ],
      });

      // 1. Persisted collaboration records (open work item, open/answered questions, closed work item) are hydrated.
      expect(Object.keys(working.collaborationRecords).sort()).toEqual([
        "q_answered",
        "q_open",
        "work_done",
        "work_open",
      ]);
      expect(working.collaborationRecords.work_open?.state).toBe("working");
      expect(working.collaborationRecords.q_open?.state).toBe("open");
      expect(working.collaborationRecords.q_answered?.state).toBe("answered");
      expect(working.collaborationRecords.work_done?.state).toBe("done");

      // 2. Historical messages are NOT loaded into RAM.
      expect(Object.keys(working.messages)).toEqual([]);

      // 3. Direct durable counts reflect the exact totals on disk.
      expect(store2.readDurableCounts()).toEqual({
        conversations: 2,
        messages: 3,
        flights: 2,
        collaborationRecords: 4,
      });

      // 4. Wiring into runtime + brokerCoreService reports exact durable counts on /health while RAM messages stay empty.
      const runtime2 = createInMemoryControlRuntime(working, { localNodeId: "node_restart" });
      const service = createBrokerCoreService({
        baseUrl: "http://127.0.0.1:43998",
        nodeId: "node_restart",
        meshId: "mesh_1",
        localNode: working.nodes.node_restart!,
        runtime: runtime2,
        projection: store2,
        journal: store2,
        readDurableCounts: () => store2.readDurableCounts(),
        threadEvents: {
          replay: async () => [],
          snapshot: async (conversationId) => ({
            conversation: working.conversations[conversationId]!,
            latestSeq: 0,
            messages: [],
            collaboration: [],
            activeFlights: [],
          }),
          openWatch: async (req) => ({
            watchId: `${req.watcherId}-w`,
            conversationId: req.conversationId,
            authorityNodeId: "node_restart",
            acceptedAfterSeq: 0,
            latestSeq: 0,
            leaseExpiresAt: 9_999,
            mode: "snapshot_then_stream",
          }),
          renewWatch: async (req) => ({ watchId: req.watchId, leaseExpiresAt: 9_999 }),
          closeWatch: async () => {},
        },
        isReconciledStaleFlightActivityItem: () => false,
        executeCommand: async () => ({ ok: true }),
      });

      const health = await service.readHealth();
      expect(health.counts).toMatchObject({
        conversations: 2,
        messages: 3,
        flights: 2,
        collaborationRecords: 4,
      });
      expect(Object.keys(runtime2.peek().messages)).toEqual([]);

      // 5. Post-restart collaboration event and live collaboration update work seamlessly on hydrated records.
      await runtime2.appendCollaborationEvent({
        id: "evt_post_restart",
        recordId: "work_open",
        recordKind: "work_item",
        kind: "progressed",
        actorId: "agent_1",
        at: 2_000,
        summary: "Resumed after restart",
      });

      const newWork = makeWorkItem({
        id: "work_post_restart",
        state: "open",
        ownerId: "agent_1",
        nextMoveOwnerId: "agent_1",
        createdAt: 2_100,
        updatedAt: 2_100,
      });
      await store2.commitEntries({ kind: "collaboration.record", record: newWork }, async () => {
        await runtime2.upsertCollaboration(newWork);
      });

      expect(runtime2.peek().collaborationRecords.work_post_restart?.title).toBe("Work work_post_restart");
      expect((await service.readHealth()).counts?.collaborationRecords).toBe(5);
    } finally {
      aux2.close();
    }
  });

  test("paginates all open collaboration records beyond default SQLite page limit without truncating open work items or parent chains", async () => {
    const dir = makeTempDir("scout-spine-collab-paging-");
    const auxPath = join(dir, "control-plane.sqlite");

    const openWorkCount = 240; // Exceeds SQLiteControlPlaneStore's default listCollaborationRecords limit (200).
    const openQuestionCount = 20;
    const closedWorkCount = 520; // Exceeds MAX_HYDRATED_RECENT_COLLABORATION_RECORDS (500) so older closed records are bounded.

    {
      const aux1 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
      const bridge1 = await createSpineDaemonBridge({
        controlHome: dir,
        nodeId: "node_page",
        auxStore: aux1,
        endpointGcIntervalMs: 0,
      });
      try {
        const store1 = new SpineBrokerStore({ kernel: bridge1.kernel, aux: aux1 });
        const entries: Array<{ kind: "collaboration.record"; record: CollaborationRecord }> = [];

        // Create an old closed parent record that an open child points to.
        entries.push({
          kind: "collaboration.record",
          record: makeWorkItem({
            id: "work_closed_parent",
            state: "done",
            acceptanceState: "accepted",
            completedAt: 100,
            createdAt: 50,
            updatedAt: 100,
          }),
        });

        // Create older open work items (timestamps 1000..1239) including one referencing the old closed parent.
        for (let i = 0; i < openWorkCount; i++) {
          entries.push({
            kind: "collaboration.record",
            record: makeWorkItem({
              id: `work_open_${String(i).padStart(3, "0")}`,
              state: i % 2 === 0 ? "open" : "waiting",
              ...(i === 0 ? { parentId: "work_closed_parent" } : {}),
              ...(i % 2 === 1 ? { waitingOn: { kind: "actor", label: "operator" }, nextMoveOwnerId: "operator" } : {}),
              createdAt: 1_000 + i,
              updatedAt: 1_000 + i,
            }),
          });
        }

        // Create open questions.
        for (let i = 0; i < openQuestionCount; i++) {
          entries.push({
            kind: "collaboration.record",
            record: makeQuestion({
              id: `q_open_${String(i).padStart(3, "0")}`,
              state: i % 2 === 0 ? "open" : "answered",
              ...(i % 2 === 1 ? { answer: "answered", answeredAt: 2_000 + i } : {}),
              createdAt: 2_000 + i,
              updatedAt: 2_000 + i,
            }),
          });
        }

        // Create 520 NEWER closed records (timestamps 10000..10519) so a naive "recent 500" query would push out every open record.
        for (let i = 0; i < closedWorkCount; i++) {
          entries.push({
            kind: "collaboration.record",
            record: makeWorkItem({
              id: `work_closed_${String(i).padStart(3, "0")}`,
              state: "done",
              acceptanceState: "accepted",
              completedAt: 10_000 + i,
              createdAt: 10_000 + i,
              updatedAt: 10_000 + i,
            }),
          });
        }

        await store1.commitEntries(entries, async () => {});
      } finally {
        bridge1.close();
        aux1.close();
      }
    }

    const aux2 = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    const bridge2 = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_page",
      auxStore: aux2,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge2);

    try {
      const store2 = new SpineBrokerStore({ kernel: bridge2.kernel, aux: aux2 });
      const working = store2.hydrateWorkingSnapshot();

      // Every single open work item and open/answered question must be hydrated despite >500 newer closed records.
      for (let i = 0; i < openWorkCount; i++) {
        expect(working.collaborationRecords[`work_open_${String(i).padStart(3, "0")}`]).toBeDefined();
      }
      for (let i = 0; i < openQuestionCount; i++) {
        expect(working.collaborationRecords[`q_open_${String(i).padStart(3, "0")}`]).toBeDefined();
      }
      // The old closed parent referenced by work_open_000 is also hydrated.
      expect(working.collaborationRecords.work_closed_parent?.state).toBe("done");

      // Durable count reports the exact full table count across all open + closed records.
      const expectedTotal = 1 + openWorkCount + openQuestionCount + closedWorkCount;
      expect(store2.readDurableCounts().collaborationRecords).toBe(expectedTotal);
    } finally {
      aux2.close();
    }
  });

  test("handles aux=null gracefully for hydrateWorkingSnapshot and readDurableCounts", async () => {
    const dir = makeTempDir("scout-spine-no-aux-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_no_aux",
      auxStore: null,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    await store.commitEntries(
      [
        {
          kind: "conversation.upsert",
          conversation: {
            id: "conv_no_aux",
            kind: "direct",
            title: "No Aux",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_no_aux",
            participantIds: ["operator"],
            createdAt: 1_000,
          },
        },
        {
          kind: "message.record",
          message: {
            id: "msg_no_aux",
            conversationId: "conv_no_aux",
            actorId: "operator",
            originNodeId: "node_no_aux",
            class: "agent",
            body: "No aux SQLite",
            visibility: "private",
            policy: "durable",
            createdAt: 1_010,
          },
        },
      ],
      async () => {},
    );

    const working = store.hydrateWorkingSnapshot();
    expect(working.collaborationRecords).toEqual({});
    expect(working.messages).toEqual({});
    expect(store.readDurableCounts()).toEqual({
      conversations: 1,
      messages: 1,
      flights: 0,
      collaborationRecords: 0,
    });
  });

  test("newestFlightForWork finds a Continue successor linked only through metadata", async () => {
    const bridge = await createSpineDaemonBridge({
      controlHome: makeTempDir("scout-spine-newest-work-"), nodeId: "node_work", auxStore: null, endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    const ask = (id: string, createdAt: number, link: Partial<InvocationRequest>): InvocationRequest => ({
      id, requesterId: "operator", requesterNodeId: "node_work", targetAgentId: "agent_a", action: "consult",
      task: id, ensureAwake: true, stream: false, createdAt, ...link,
    });
    const flight = (id: string, invocationId: string, startedAt: number): FlightRecord => ({
      id, invocationId, requesterId: "operator", targetAgentId: "agent_a", state: "completed", output: id,
      startedAt, completedAt: startedAt + 10,
    });
    await store.commitEntries([
      { kind: "invocation.record", invocation: ask("inv_first", 1_000, { collaborationRecordId: "work_1" }) },
      { kind: "flight.record", flight: flight("flt_first", "inv_first", 1_000) },
      { kind: "invocation.record", invocation: ask("inv_next", 2_000, { metadata: { collaborationRecordId: "work_1" } }) },
      { kind: "flight.record", flight: flight("flt_next", "inv_next", 2_000) },
      { kind: "invocation.record", invocation: ask("inv_other", 3_000, { metadata: { collaborationRecordId: "work_2" } }) },
      { kind: "flight.record", flight: flight("flt_other", "inv_other", 3_000) },
    ]);
    expect(store.newestFlightForWork("work_1")?.id).toBe("flt_next");
  });

  test("newestFlightForWork orders exactly as newestWorkFlight over every link shape and tie", async () => {
    const bridge = await createSpineDaemonBridge({
      controlHome: makeTempDir("scout-spine-newest-ties-"), nodeId: "node_work", auxStore: null, endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);
    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    const links: Array<(workId: string) => Partial<InvocationRequest>> = [
      workId => ({ collaborationRecordId: workId }),
      workId => ({ metadata: { collaborationRecordId: workId } }),
      workId => ({ metadata: { workId } }),
      workId => ({ context: { collaborationRecordId: workId } as InvocationRequest["context"] }),
      workId => ({ context: { collaboration: { recordId: workId } } as unknown as InvocationRequest["context"] }),
      workId => ({ collaborationRecordId: "  ", metadata: { workId: ` ${workId} ` } }),
    ];
    const invocations: InvocationRequest[] = [];
    const flights: FlightRecord[] = [];
    let seed = 7;
    const next = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    for (let index = 0; index < 120; index += 1) {
      const workId = `work_${next(6)}`;
      // Few distinct times, so asks tie on creation and flights tie on start.
      const invocation: InvocationRequest = {
        id: `inv_${String(index).padStart(3, "0")}`, requesterId: "operator", requesterNodeId: "node_work",
        targetAgentId: "agent_a", action: "consult", task: "t", ensureAwake: true, stream: false,
        createdAt: 1_000 + next(5) * 100, ...links[next(links.length)]!(workId),
      };
      invocations.push(invocation);
      for (let run = 0, runs = next(3); run < runs; run += 1) {
        const startedAt = next(4) === 0 ? undefined : 1_000 + next(3) * 10;
        flights.push({
          id: `flt_${String(next(1_000)).padStart(3, "0")}_${index}_${run}`, invocationId: invocation.id, requesterId: "operator",
          targetAgentId: "agent_a", state: "completed", ...(startedAt === undefined ? {} : { startedAt }),
        });
      }
    }
    await store.commitEntries([
      ...invocations.map(invocation => ({ kind: "invocation.record" as const, invocation })),
      ...flights.map(flight => ({ kind: "flight.record" as const, flight })),
    ]);
    for (const workId of ["work_0", "work_1", "work_2", "work_3", "work_4", "work_5", "work_none", " work_1"]) {
      expect(store.newestFlightForWork(workId)?.id).toBe(newestWorkFlight(workId, invocations, flights)?.id);
    }
    const resolved = ["work_0", "work_1", "work_2", "work_3", "work_4", "work_5"].filter(workId => store.newestFlightForWork(workId));
    expect(resolved).toHaveLength(6);
  });

  test("listMessages returns exact top-N across multiple conversations and out-of-order timestamps", async () => {
    const dir = makeTempDir("scout-spine-list-messages-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_list",
      auxStore: null,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    const entries: Parameters<SpineBrokerStore["commitEntries"]>[0] = [
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_old",
          kind: "direct",
          title: "Old",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_list",
          participantIds: ["operator", "agent_a"],
          createdAt: 1_000,
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_recent",
          kind: "direct",
          title: "Recent",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_list",
          participantIds: ["operator", "agent_b"],
          createdAt: 2_000,
        },
      },
      {
        kind: "conversation.upsert",
        conversation: {
          id: "conv_other",
          kind: "direct",
          title: "Other",
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_list",
          participantIds: ["agent_a", "agent_b"],
          createdAt: 3_000,
        },
      },
    ];
    for (let i = 0; i < 15; i += 1) {
      entries.push({
        kind: "message.record",
        message: {
          id: `msg_old_${i}`,
          conversationId: "conv_old",
          actorId: "agent_a",
          originNodeId: "node_list",
          class: "agent",
          body: `old ${i}`,
          visibility: "private",
          policy: "durable",
          createdAt: 1_100 + i * 10,
        },
      });
    }
    // Ingest out-of-order timestamps in conv_recent (5_000 then 4_500 then 5_500)
    entries.push(
      {
        kind: "message.record",
        message: {
          id: "msg_recent_mid",
          conversationId: "conv_recent",
          actorId: "agent_b",
          originNodeId: "node_list",
          class: "agent",
          body: "recent mid",
          visibility: "private",
          policy: "durable",
          createdAt: 5_000,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_recent_earlier",
          conversationId: "conv_recent",
          actorId: "agent_b",
          originNodeId: "node_list",
          class: "agent",
          body: "recent earlier",
          visibility: "private",
          policy: "durable",
          createdAt: 4_500,
        },
      },
      {
        kind: "message.record",
        message: {
          id: "msg_recent_newest",
          conversationId: "conv_recent",
          actorId: "agent_b",
          originNodeId: "node_list",
          class: "agent",
          body: "recent newest",
          visibility: "private",
          policy: "durable",
          createdAt: 5_500,
        },
      },
      // Operator authored one message in conv_other where they aren't a member
      {
        kind: "message.record",
        message: {
          id: "msg_authored_other",
          conversationId: "conv_other",
          actorId: "operator",
          originNodeId: "node_list",
          class: "agent",
          body: "authored in other",
          visibility: "private",
          policy: "durable",
          createdAt: 5_200,
        },
      },
    );
    await store.commitEntries(entries, async () => {});

    expect(store.listMessages({ limit: 3 }).map(m => m.id)).toEqual([
      "msg_recent_mid", "msg_authored_other", "msg_recent_newest",
    ]);
    const top3 = store.listMessages({ participantId: "operator", limit: 3 });
    expect(top3.map((m) => m.id)).toEqual([
      "msg_recent_mid",
      "msg_authored_other",
      "msg_recent_newest",
    ]);

    const since5100 = store.listMessages({ participantId: "operator", since: 5_100, limit: 10 });
    expect(since5100.map((m) => m.id)).toEqual([
      "msg_authored_other",
      "msg_recent_newest",
    ]);

    const convTop2 = store.listMessages({ conversationId: "conv_recent", limit: 2 });
    expect(convTop2.map((m) => m.id)).toEqual([
      "msg_recent_mid",
      "msg_recent_newest",
    ]);

    // Two equal timestamps in different conversations. The more recent conversation
    // wins even when its message id falls on the next page of the time index.
    const post = (id: string, conversationId: string, createdAt: number, body: string, status = false) => ({
      kind: "message.record" as const,
      message: { id, conversationId, createdAt, body, actorId: "agent_a", originNodeId: "node_list",
        class: status ? "status" as const : "agent" as const, visibility: "private" as const, policy: "durable" as const,
        ...(status ? { metadata: { source: "broker" } } : {}) },
    });
    const large = "x".repeat(100_000);
    await store.commitEntries([
      post("z", "conv_old", 6_000, "old"),
      post("a", "conv_recent", 6_000, large),
      post("orphan", "conv_missing", 8_000, "unattached"),
    ], async () => {});
    expect(store.listMessages({ limit: 1 })).toMatchObject([{ id: "a", body: large }]);

    // Filter even a blob-backed timeout and continue to the first visible message.
    await store.commitEntries([
      post("timeout", "conv_recent", 7_000, "Scout stopped waiting for a synchronous result" + large, true),
    ], async () => {});
    expect(store.listMessages({ limit: 1, since: 6_000 })).toMatchObject([{ id: "a", body: large }]);
    expect(store.listMessages({ since: 6_000 }).map(m => m.id)).toEqual(["z", "a"]);
    expect(store.listMessages({ since: 6_001 })).toEqual([]);
  });
});

describe("SpineBrokerStore cached durable counts for /health", () => {
  function conversationEntry(id: string) {
    return {
      kind: "conversation.upsert" as const,
      conversation: {
        id,
        kind: "direct" as const,
        title: id,
        visibility: "private" as const,
        shareMode: "local" as const,
        authorityNodeId: "node_health_cache",
        participantIds: ["operator"],
        createdAt: 1_000,
      },
    };
  }
  function messageEntry(id: string, conversationId: string) {
    return {
      kind: "message.record" as const,
      message: {
        id,
        conversationId,
        actorId: "operator",
        originNodeId: "node_health_cache",
        class: "agent" as const,
        body: id,
        visibility: "private" as const,
        policy: "durable" as const,
        createdAt: 1_010,
      },
    };
  }
  const nextTimerTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  test("readHealth serves cached durable counts off the probe's turn and a write invalidates them", async () => {
    const dir = makeTempDir("scout-spine-health-cache-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_health_cache",
      auxStore: null,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const reader = bridge.kernel.reader;
    const countCoreCollections = reader.countCoreCollections.bind(reader);
    let countPasses = 0;
    reader.countCoreCollections = () => {
      countPasses += 1;
      return countCoreCollections();
    };

    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    await store.commitEntries([conversationEntry("conv_hc"), messageEntry("msg_hc_1", "conv_hc")], async () => {});

    const working = store.hydrateWorkingSnapshot();
    const runtime = createInMemoryControlRuntime(working, { localNodeId: "node_health_cache" });
    const service = createBrokerCoreService({
      baseUrl: "http://127.0.0.1:43997",
      nodeId: "node_health_cache",
      meshId: "mesh_1",
      localNode: {
        id: "node_health_cache",
        meshId: "mesh_1",
        name: "node_health_cache",
        advertiseScope: "local",
        registeredAt: 1,
        lastSeenAt: 1,
      },
      runtime,
      projection: store,
      journal: store,
      // As the daemon wires it, minus the one-second write debounce.
      readDurableCounts: () => store.peekDurableCounts({ minRefreshMs: 0 }),
      threadEvents: {
        replay: async () => [],
        snapshot: async (conversationId) => ({
          conversation: working.conversations[conversationId]!,
          latestSeq: 0,
          messages: [],
          collaboration: [],
          activeFlights: [],
        }),
        openWatch: async (req) => ({
          watchId: `${req.watcherId}-w`,
          conversationId: req.conversationId,
          authorityNodeId: "node_health_cache",
          acceptedAfterSeq: 0,
          latestSeq: 0,
          leaseExpiresAt: 9_999,
          mode: "snapshot_then_stream",
        }),
        renewWatch: async (req) => ({ watchId: req.watchId, leaseExpiresAt: 9_999 }),
        closeWatch: async () => {},
      },
      isReconciledStaleFlightActivityItem: () => false,
      executeCommand: async () => ({ ok: true }),
    });

    // The first probe never counts on its own turn; it schedules one pass.
    await service.readHealth();
    expect(countPasses).toBe(0);
    await nextTimerTurn();
    expect(countPasses).toBe(1);

    // A burst of probes with no write reuses that pass.
    for (let i = 0; i < 20; i++) {
      expect((await service.readHealth()).counts?.messages).toBe(1);
    }
    await nextTimerTurn();
    expect(countPasses).toBe(1);

    // A write through the store invalidates the counts: the next probe
    // still answers from the cache, and the pass it schedules sees the write.
    await store.commitEntries(messageEntry("msg_hc_2", "conv_hc"), async () => {});
    expect((await service.readHealth()).counts?.messages).toBe(1);
    expect(countPasses).toBe(1);
    await nextTimerTurn();
    expect(countPasses).toBe(2);
    expect((await service.readHealth()).counts?.messages).toBe(2);
    await nextTimerTurn();
    expect(countPasses).toBe(2);
  });

  test("readDurableCounts recounts only when the head or the write epoch moved", async () => {
    const dir = makeTempDir("scout-spine-count-cache-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_health_cache",
      auxStore: null,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const reader = bridge.kernel.reader;
    const countCoreCollections = reader.countCoreCollections.bind(reader);
    let countPasses = 0;
    reader.countCoreCollections = () => {
      countPasses += 1;
      return countCoreCollections();
    };

    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    await store.commitEntries(conversationEntry("conv_cc"), async () => {});
    expect(store.readDurableCounts().conversations).toBe(1);
    expect(store.readDurableCounts().conversations).toBe(1);
    expect(countPasses).toBe(1);

    await store.commitEntries(conversationEntry("conv_cc_2"), async () => {});
    expect(store.readDurableCounts().conversations).toBe(2);
    expect(countPasses).toBe(2);
  });

  test("listActivityItems hydrates blob-backed large messages via hydrateMessageRow without crashing", async () => {
    const dir = makeTempDir("scout-spine-large-activity-");
    const bridge = await createSpineDaemonBridge({
      controlHome: dir,
      nodeId: "node_large_activity",
      auxStore: null,
      endpointGcIntervalMs: 0,
    });
    openBridges.push(bridge);

    const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
    await store.commitEntries(conversationEntry("conv_la"), async () => {});
    const largeBody = `Lead summary ${"x".repeat(100_000)}`;
    await store.commitEntries(
      {
        kind: "message.record",
        message: {
          id: "msg_large_blob",
          conversationId: "conv_la",
          actorId: "operator",
          originNodeId: "node_large_activity",
          class: "agent",
          body: largeBody,
          visibility: "private",
          policy: "durable",
          createdAt: 1_500,
        },
      },
      async () => {},
    );

    const activity = await store.listActivityItems({ actorId: "operator", limit: 10 });
    const item = activity.find((entry) => entry.messageId === "msg_large_blob");
    expect(item).toBeDefined();
    expect(item?.summary.startsWith("Lead summary xxx")).toBe(true);
    expect(item?.summary.length).toBe(240);
  });
});
