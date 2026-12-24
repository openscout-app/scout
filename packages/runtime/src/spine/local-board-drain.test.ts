import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCollaborationRecord, workSwarmRootOf } from "@openscout/protocol";
import { LocalBoardStoreTransport } from "../board-store/local-transport.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { SpineWriter } from "./writer.js";
import { readWorkRow } from "./work-codec.js";
import { checkLocalBoardDrainReady, executeLocalBoardDrain, planLocalBoardDrain } from "./local-board-drain.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  const board = new LocalBoardStoreTransport({ database: db, principal: "p", profile: "dev", now: () => 1234 });
  const opts = { sourceInstance: "one", nodeId: "node", identities: new Map([["p", "owner"], ["p+dev", "actor"]]) };
  cleanups.push(() => db.close?.());
  return { db, board, opts };
}

function stage() {
  const dir = mkdtempSync(join(tmpdir(), "drain-"));
  const writer = new SpineWriter({ dbPath: join(dir, "spine.sqlite"), nodeId: "node" });
  cleanups.push(() => { writer.close(); rmSync(dir, { recursive: true, force: true }); });
  return writer;
}

test("unsettled grants and claimed JSON independently block before target writes", async () => {
  const { db, board, opts } = fixture();
  const task = await board.createTask({ channel: "c", id: "client", text: "Build" });
  const { claim } = await board.claim(task.id, 60);
  const writer = stage();
  const blocked = { ready: false, activeClaims: [task.id] };
  expect(checkLocalBoardDrainReady(db)).toEqual(blocked);
  expect(JSON.stringify(blocked)).not.toContain(claim.token);
  db.exec("UPDATE local_board_messages SET task_json=json_set(task_json,'$.state','ready','$.claim',null)");
  expect(checkLocalBoardDrainReady(db)).toEqual(blocked);
  db.exec("DELETE FROM local_board_claims; UPDATE local_board_messages SET task_json=json_set(task_json,'$.state','claimed')");
  expect(() => executeLocalBoardDrain(db, opts, writer)).toThrow("Settle");
  expect(writer.head().seq).toBe(0);
});

test("all settled states validate; identical titles never drive promotion or ownership", async () => {
  const { board, db, opts } = fixture();
  for (const id of ["ready", "waiting", "blocked", "completed", "failed", "canceled"]) {
    await board.createTask({ id, channel: "c", text: "Same", labels: { for: "reviewer" } });
  }
  db.exec(`UPDATE local_board_messages SET task_json=json_set(task_json,'$.state',client_id,
    '$.epoch',4,'$.reason','failure','$.blocked',json_object('reason','condition'),'$.result','output');
    UPDATE local_board_messages SET task_json=json_set(task_json,'$.needs',json_array(
      (SELECT id FROM local_board_messages WHERE client_id='ready'))) WHERE client_id='waiting'`);
  const first = executeLocalBoardDrain(db, opts);
  expect(first).toEqual(planLocalBoardDrain(db, opts));
  expect(first.records.map(r => r.state)).toEqual(["open", "waiting", "waiting", "done", "waiting", "cancelled"]);
  for (const r of first.records) {
    expect(validateCollaborationRecord(r)).toEqual([]);
    expect(r).toMatchObject({ createdById: "owner", ownerId: "owner", nextMoveOwnerId: "owner", acceptanceState: "none",
      metadata: { localBoard: { epoch: 4, for: "reviewer", claimBlocked: true, result: "output" } } });
  }
  expect(first.records[2]?.waitingOn?.label).toBe("condition");
  expect(first.records[4]?.waitingOn?.label).toBe("failure");
  const key = first.mappings[0]!.oldId;
  const verifiedPromotions = new Map([[key, { sourceInstance: "one", workId: "existing", expectedRev: 0 }]]);
  const plan = planLocalBoardDrain(db, { ...opts, verifiedPromotions });
  expect(plan.records[0]?.id).toBe("existing");
  expect(plan.records[1]?.waitingOn?.targetId).toBe("existing");
  expect(plan.records[1]?.id).toBe(first.records[1]?.id);
  const other = planLocalBoardDrain(db, { ...opts, verifiedPromotions, sourceInstance: "two" });
  expect(other.records[0]?.id).not.toBe("existing");
  expect(other.records[1]?.id).not.toBe(first.records[1]?.id);
  db.exec("UPDATE local_board_messages SET task_json=json_set(task_json,'$.owner','unknown') WHERE client_id='ready'");
  expect(planLocalBoardDrain(db, opts).quarantine).toEqual([key]);
  expect(() => executeLocalBoardDrain(db, opts, stage())).toThrow("quarantined");
});

test("staged replay preserves private channels, redacted threads, ordered batch edges and inert history", async () => {
  const { db, board, opts } = fixture();
  await board.ensureChannel("empty");
  const root = await board.post({ id: "r", text: "deleted secret", channel: "c" });
  const mid = await board.post({ id: "m", text: "middle", re: root.id });
  await board.post({ id: "l", text: "leaf", re: mid.id, labels: { topic: "x" }, noSync: false });
  db.query("UPDATE local_board_messages SET deleted=1 WHERE id=?").run(root.id);
  db.query("UPDATE local_board_events SET payload_json=? WHERE message_id=?").run('{"text":"deleted secret"}', root.id);
  const tasks = await board.createBatch({ id: "batch", channel: "c", tasks: [
    { text: "next", needs: ["first"] }, { text: "before", key: "first" },
  ] });
  const { claim } = await board.claim(tasks[1]!.id, 60);
  await board.complete(tasks[1]!.id, claim, "done");
  const writer = stage();
  const plan = executeLocalBoardDrain(db, opts, writer);
  expect(JSON.stringify(plan)).not.toContain("deleted secret");
  expect(JSON.stringify(plan)).not.toContain(claim.token);
  expect(plan.conversations).toContainEqual(expect.objectContaining({ title: "empty", visibility: "private" }));
  expect(plan.messages[1]).toMatchObject({ actorId: "actor", createdAt: 1234, replyToMessageId: plan.messages[0]!.id,
    threadRootMessageId: plan.tombstones[0]!.messageId, metadata: { localBoard: { labels: { topic: "x" }, noSync: false } } });
  expect(plan.clients[0]?.messageId).toBe(plan.tombstones[0]?.messageId);
  expect(plan.archive[0]?.payload).toBeNull();
  expect(plan.events.map(e => e.kind)).toEqual(["created", "created", "claimed", "done", "reopened"]);
  const [batch, next, before] = plan.records;
  expect(workSwarmRootOf(batch)?.taskWorkIds).toEqual([next!.id, before!.id]);
  const log = writer.db.query<{ id: string }>("SELECT id FROM log WHERE coll='work_event' ORDER BY seq").all();
  expect(log.map(row => row.id)).toEqual(plan.events.map(event => event.id));
  expect(readWorkRow(writer.db, next!.id)?.needs).toEqual([before!.id]);
  expect(plan.readiness.get(next!.id)?.blocked).toBe(false);
  const head = writer.head();
  executeLocalBoardDrain(db, opts, writer);
  expect(writer.head()).toEqual(head);
  await board.post({ channel: "c", id: "late", text: "not in snapshot" });
  expect(() => executeLocalBoardDrain(db, opts, writer)).toThrow("snapshot changed");
  for (const [table, n] of Object.entries({ work: 3, work_event: 5, work_legacy_map: 8, conversation: 2,
    message: 4, flight: 0, delivery: 0, invocation: 0 })) {
    expect(writer.db.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n });
  }
});
