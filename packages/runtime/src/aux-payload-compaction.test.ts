import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlightRecord, MessageRecord } from "@openscout/protocol";

import {
  AUX_MESSAGE_ENVELOPE_PAGE_SQL,
  AUX_MESSAGE_ENVELOPE_UPDATE_SQL,
  AUX_PAYLOAD_CYCLE_MS,
  AUX_THREAD_PAYLOAD_FLIGHTS_SQL,
  AUX_THREAD_PAYLOAD_MESSAGES_SQL,
  AUX_THREAD_PAYLOAD_PAGE_SQL,
  AUX_THREAD_PAYLOAD_UPDATE_SQL,
  type AuxPayloadStepOptions,
} from "./aux-payload-compaction.js";
import { assertAction, assertPlan } from "./sql-gate.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { SpineFixture } from "./test-helpers/spine-fixture.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const CUTOFF = NOW - 7 * DAY;
const OLD = CUTOFF - DAY;

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) {
    try { closers.pop()!(); } catch {}
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-aux-payload-"));
  roots.push(dir);
  return dir;
}

const dbOf = (store: SQLiteControlPlaneStore) => (store as unknown as { db: Database }).db;

function conversation(id: string, shareMode: "local" | "summary" = "local") {
  return { id, kind: "direct", title: id, participantIds: ["operator", "agent_1"], authorityNodeId: "node_1", visibility: "private", shareMode } as never;
}

function message(id: string, conversationId: string, createdAt: number, metadata?: Record<string, unknown>): MessageRecord {
  return {
    id, conversationId, actorId: "operator", originNodeId: "node_1", class: "agent", body: `body of ${id}`,
    visibility: "private", policy: "durable", createdAt, ...(metadata ? { metadata } : {}),
  };
}

function flight(id: string, startedAt: number): FlightRecord {
  return {
    id, invocationId: `inv_${id}`, requesterId: "operator", targetAgentId: "agent_1", state: "completed",
    summary: "done", output: "the whole answer", startedAt, completedAt: startedAt + 1, metadata: { stage: "final" },
  };
}

function openStore(): { store: SQLiteControlPlaneStore; db: Database; path: string } {
  const path = join(tempDir(), "control-plane.sqlite");
  const store = new SQLiteControlPlaneStore(path, { auxOnly: true });
  closers.push(() => store.close());
  store.upsertConversation(conversation("conv_1"));
  store.upsertConversation(conversation("conv_summary", "summary"));
  return { store, db: dbOf(store), path };
}

function threadEvent(db: Database, id: string, conversationId: string, seq: number, kind: string, ts: number, payload: unknown): void {
  db.query(`INSERT INTO thread_events (id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json)
    VALUES (?1, ?2, 'node_1', ?3, ?4, 'operator', ?5, ?6, NULL)`).run(id, conversationId, seq, kind, ts, JSON.stringify(payload));
}

const payloadOf = (db: Database, id: string) =>
  JSON.parse(db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM thread_events WHERE id = ?1").get(id)!.payload_json);
const none = () => new Set<string>();
const step = (store: SQLiteControlPlaneStore, options: Partial<AuxPayloadStepOptions> & Pick<AuxPayloadStepOptions, "target">) =>
  store.compactPayloadStep({ cutoff: CUTOFF, now: NOW, envelopeHeld: none, ...options });

describe("aux payload compaction", () => {
  test("drops an acceptance envelope only while Spine's message row holds it", () => {
    const { store, db } = openStore();
    const envelope = { version: 1, requestId: "r" };
    store.recordMessage(message("msg_held", "conv_1", NOW, { scoutAcceptance: envelope, keep: { a: [1, 2] } }));
    store.recordMessage(message("msg_only_here", "conv_1", NOW, { scoutAcceptance: envelope }));
    store.recordMessage(message("msg_plain", "conv_1", NOW, { keep: true }));
    const asked: string[][] = [];
    const result = step(store, {
      target: "messages",
      envelopeHeld: (ids) => { asked.push([...ids]); return new Set(["msg_held"]); },
    });

    expect(result).toEqual({ examined: 3, deleted: 1, cycleComplete: true });
    expect(asked).toEqual([["msg_held", "msg_only_here"]]);
    const metadata = db.query<{ id: string; metadata_json: string }, []>("SELECT id, metadata_json FROM messages ORDER BY id").all()
      .map((row) => [row.id, JSON.parse(row.metadata_json)]);
    expect(metadata).toEqual([
      ["msg_held", { keep: { a: [1, 2] } }],
      ["msg_only_here", { scoutAcceptance: envelope }],
      ["msg_plain", { keep: true }],
    ]);
  });

  test("references aged thread payloads, and readers still get the same events", () => {
    const { store, db } = openStore();
    db.exec("DELETE FROM thread_events");
    const kept = message("msg_1", "conv_1", OLD, { keep: true });
    store.recordMessage(kept);
    store.recordFlight(flight("flt_1", OLD));
    db.exec("DELETE FROM thread_events");
    threadEvent(db, "ev_message", "conv_1", 1, "message.posted", OLD, { message: store.readMessages(["msg_1"]).get("msg_1") });
    threadEvent(db, "ev_flight", "conv_1", 2, "flight.updated", OLD, { flight: store.readFlights(["flt_1"]).get("flt_1") });
    // Kept in full: the record is gone, the event is recent, or it is a summary on purpose.
    threadEvent(db, "ev_gone", "conv_1", 3, "message.posted", OLD, { message: message("msg_gone", "conv_1", OLD) });
    threadEvent(db, "ev_other_kind", "conv_1", 4, "collaboration.upserted", OLD, { record: { id: "work_1" } });
    threadEvent(db, "ev_recent", "conv_1", 5, "message.posted", CUTOFF, { message: kept });
    threadEvent(db, "ev_summary", "conv_summary", 1, "message.posted", OLD, { message: { id: "msg_1", actorId: "operator", summary: "short" } });
    const before = [...store.listThreadEvents({ conversationId: "conv_1" }), ...store.listThreadEvents({ conversationId: "conv_summary" })];

    expect(step(store, { target: "thread_events" })).toEqual({ examined: 6, deleted: 2, cycleComplete: true });
    expect(payloadOf(db, "ev_message")).toEqual({ $ref: "message", message: { id: "msg_1" } });
    expect(payloadOf(db, "ev_flight")).toMatchObject({ $ref: "flight", flight: { id: "flt_1", state: "completed", summary: "done" } });
    expect(payloadOf(db, "ev_flight").flight.output).toBeUndefined();
    for (const id of ["ev_gone", "ev_other_kind", "ev_recent", "ev_summary"]) expect(payloadOf(db, id).$ref).toBeUndefined();
    const after = [...store.listThreadEvents({ conversationId: "conv_1" }), ...store.listThreadEvents({ conversationId: "conv_summary" })];
    expect(after).toEqual(before);
  });

  test("resumes across bounded steps, then rests until the next cycle", () => {
    const { store } = openStore();
    for (let n = 0; n < 7; n += 1) store.recordMessage(message(`msg_${n}`, "conv_1", NOW, { scoutAcceptance: { version: 1 } }));
    const envelopeHeld = (ids: readonly string[]) => new Set(ids);
    const run = (now: number) => step(store, { target: "messages", now, maxRows: 3, envelopeHeld });
    expect([run(NOW), run(NOW), run(NOW)].map((result) => [result.examined, result.deleted, result.cycleComplete]))
      .toEqual([[3, 3, false], [3, 3, false], [1, 1, true]]);
    expect(run(NOW + 1).examined).toBe(0);
    expect(run(NOW + AUX_PAYLOAD_CYCLE_MS)).toEqual({ examined: 3, deleted: 0, cycleComplete: false });
  });

  test("does nothing in a store that is not auxiliary to Spine", () => {
    const store = new SQLiteControlPlaneStore(join(tempDir(), "control-plane.sqlite"));
    closers.push(() => store.close());
    expect(step(store, { target: "messages", envelopeHeld: () => { throw new Error("must not ask"); } }).examined).toBe(0);
  });

  test("searches an index in every statement, and a step's statement count does not grow with its rows", () => {
    const { store, db, path } = openStore();
    for (let n = 0; n < 40; n += 1) store.recordMessage(message(`msg_${n}`, "conv_1", OLD, { scoutAcceptance: { version: 1 } }));
    const planner = new Database(path, { readonly: true });
    for (const sql of [AUX_MESSAGE_ENVELOPE_PAGE_SQL, AUX_THREAD_PAYLOAD_PAGE_SQL]) assertPlan(planner, sql, { params: [0, 100] });
    for (const sql of [AUX_MESSAGE_ENVELOPE_UPDATE_SQL, AUX_THREAD_PAYLOAD_MESSAGES_SQL, AUX_THREAD_PAYLOAD_FLIGHTS_SQL]) {
      assertPlan(planner, sql, { params: ['["msg_1"]'] });
    }
    assertPlan(planner, AUX_THREAD_PAYLOAD_UPDATE_SQL, { params: ['{"ev_1":{}}'] });
    planner.close();
    const held = (ids: readonly string[]) => new Set(ids);
    expect(assertAction(db, () => step(store, { target: "messages", envelopeHeld: held }), { statements: 2 }).deleted).toBe(40);
  });
});

test("Spine keeps the acceptance envelope and the aux projection does not", async () => {
  const journal = new SpineFixture(join(tempDir(), "journal"));
  const posted = message("msg_1", "conv_1", 1_000, { scoutAcceptance: { version: 1, requestId: "r" }, keep: true });
  await journal.appendEntries([
    { kind: "conversation.upsert", conversation: conversation("conv_1") },
    { kind: "message.record", message: posted },
  ]);
  expect(journal.getMessage("msg_1")?.metadata).toEqual(posted.metadata!);
  const aux = (journal as unknown as { options: { aux: SQLiteControlPlaneStore } }).options.aux;
  expect(aux.readMessages(["msg_1"]).get("msg_1")?.metadata).toEqual({ keep: true });
});
