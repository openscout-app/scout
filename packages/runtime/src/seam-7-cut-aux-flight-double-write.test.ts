import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConversationDefinition, FlightRecord, InvocationRequest } from "@openscout/protocol";
import { openSpineKernel, type SpineKernel } from "./spine/index.js";
import { SpineBrokerStore } from "./spine-broker-store.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];
const auxStores: SQLiteControlPlaneStore[] = [];

afterEach(() => {
  for (const aux of auxStores.splice(0)) {
    try { aux.close(); } catch {}
  }
  for (const kernel of kernels.splice(0)) {
    try { kernel.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Seam 7 PR 2: cut aux.recordFlight double-write + reconcile open aux flights on boot", () => {
  test("flight.record writes Spine flight, Spine thread_event, and aux budget_usage_events without writing aux flights", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam7-flight-cut-"));
    tempDirs.push(dir);
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    const aux = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"), { auxOnly: true });
    auxStores.push(aux);
    const store = new SpineBrokerStore({ kernel, aux });

    const conv: ConversationDefinition = {
      id: "conv-flt-cut",
      kind: "direct",
      title: "Direct",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: "node-1",
      participantIds: ["operator", "agent-1"],
    };
    const inv: InvocationRequest = {
      id: "inv-flt-cut-1",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      action: "consult",
      task: "compute",
      conversationId: conv.id,
      messageId: "msg-1",
      collaborationRecordId: "work-flt-cut-1",
      ensureAwake: true,
      stream: false,
      createdAt: 1_700_000_000_000,
    };
    const runningFlight: FlightRecord = {
      id: "flt-cut-1",
      invocationId: inv.id,
      requesterId: "operator",
      targetAgentId: "agent-1",
      state: "running",
      summary: "Working",
      startedAt: 1_700_000_001_000,
    };
    const doneFlight: FlightRecord = {
      ...runningFlight,
      state: "completed",
      summary: "Done",
      completedAt: 1_700_000_003_000,
      metadata: {
        harness: "claude",
        model: "claude-haiku-4-5",
        usage: {
          inputTokens: 500,
          outputTokens: 120,
          totalTokens: 620,
          costUsd: 0.001,
        },
      },
    };

    await store.commitEntries(
      [
        { kind: "conversation.upsert", conversation: conv },
        { kind: "invocation.record", invocation: inv },
        { kind: "flight.record", flight: runningFlight },
        { kind: "flight.record", flight: doneFlight },
      ],
      async () => {},
    );

    // Authoritative Spine flight updated cleanly.
    expect(store.getFlight(doneFlight.id)?.state).toBe("completed");

    // Spine thread_events recorded both flight transitions.
    const events = await store.listThreadEvents({ conversationId: conv.id, afterSeq: 0 });
    expect(events.filter((e) => e.kind === "flight.updated")).toHaveLength(2);

    // Aux flights received ZERO rows (double-write cut).
    expect(aux.readerDb.query<{ count: number }>("SELECT COUNT(*) AS count FROM flights").get()!.count).toBe(0);

    // Aux budget_usage_events STILL received the flight's token usage!
    const budgetRow = aux.readerDb.query<{
      flight_id: string;
      work_id: string | null;
      input_tokens: number | null;
      output_tokens: number | null;
    }>(
      "SELECT flight_id, work_id, input_tokens, output_tokens FROM budget_usage_events WHERE flight_id = ?1",
    ).get(doneFlight.id);
    expect(budgetRow).toEqual({
      flight_id: doneFlight.id,
      work_id: "work-flt-cut-1",
      input_tokens: 500,
      output_tokens: 120,
    });
  });

  test("boot settles any legacy open aux flights from Spine so they never freeze open", () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam7-reconcile-"));
    tempDirs.push(dir);
    const spinePath = join(dir, "spine.sqlite");
    const auxPath = join(dir, "control-plane.sqlite");

    // Seed legacy open aux flights (one completed in Spine, one missing from Spine).
    const seedAux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    seedAux.writerDb.query(
      `INSERT INTO flights (id, invocation_id, requester_id, target_agent_id, state, started_at)
       VALUES (?1, ?2, 'operator', 'agent-legacy', 'running', 1700000000000)`,
    ).run("flt-completed-in-spine", "inv-1");
    seedAux.writerDb.query(
      `INSERT INTO flights (id, invocation_id, requester_id, target_agent_id, state, started_at)
       VALUES (?1, ?2, 'operator', 'agent-legacy', 'waking', 1700000001000)`,
    ).run("flt-orphaned-in-aux", "inv-2");
    seedAux.close();

    const kernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    const mirror = kernel.createShadowMirror();
    mirror.mirrorEntries([
      {
        kind: "flight.record",
        flight: {
          id: "flt-completed-in-spine",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "agent-legacy",
          state: "completed",
          startedAt: 1_700_000_000_000,
          completedAt: 1_700_000_005_000,
        },
      },
    ]);

    const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    auxStores.push(aux);
    new SpineBrokerStore({ kernel, aux });

    const rows = aux.readerDb.query<{ id: string; state: string; completed_at: number | null }>(
      "SELECT id, state, completed_at FROM flights ORDER BY id ASC",
    ).all();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      id: "flt-completed-in-spine",
      state: "completed",
      completed_at: 1_700_000_005_000,
    });
    expect(rows[1]!.id).toBe("flt-orphaned-in-aux");
    expect(rows[1]!.state).toBe("cancelled");
    expect(rows[1]!.completed_at).not.toBeNull();
  });
});
