import { afterEach, expect, test } from "bun:test";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";
import { IntegrationSlackEffectStore } from "./integration-slack-effects.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function fixture() {
  const database = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  cleanups.push(() => database.close?.());
  let now = 1000;
  let revision = 1;
  const store = new IntegrationSlackEffectStore(database, { currentBindingRevision: () => revision, now: () => now });
  const effect = (eventId = "Ev1", step = "result", threadTs = "100.1") =>
    ({ operationId: "op", eventId, step, channelId: "C1", threadTs, bindingRevision: revision });
  const key = (eventId = "Ev1", step = "result") => {
    const id = { operationId: "op", eventId, step };
    return { ...id, bindingRevision: revision, attemptNonce: store.get(id)?.attemptNonce ?? "missing" };
  };
  return { database, store, effect, key, advance: (ms: number) => { now += ms; }, rebind: () => { revision += 1; } };
}

test("reserves before send and replays the confirmed response without a second post", () => {
  const f = fixture();
  expect(f.store.reserve(f.effect()).outcome).toBe("reserved");
  expect(f.store.confirm({ ...f.key(), responseTs: "200.1" }).state).toBe("confirmed");
  const replay = f.store.reserve(f.effect());
  expect(replay).toMatchObject({ outcome: "confirmed", responseTs: "200.1" });
  expect(f.store.confirm({ ...f.key(), responseTs: "200.1" }).responseTs).toBe("200.1");
  expect(() => f.store.confirm({ ...f.key(), responseTs: "300.1" })).toThrow(expect.objectContaining({ code: "slack_effect_conflict" }));
  expect(f.database.query("SELECT * FROM slack_effect").all()).toHaveLength(1);
});

test("a second reservation of an in-flight effect does not grant another post", () => {
  const f = fixture();
  f.store.reserve(f.effect());
  expect(f.store.reserve(f.effect()).outcome).toBe("in_flight");
  expect(() => f.store.reserve({ ...f.effect(), threadTs: "999.1" })).toThrow(expect.objectContaining({ code: "slack_effect_conflict" }));
});

test("serializes outbound effects per thread until the earlier step closes", () => {
  const f = fixture();
  f.store.reserve(f.effect("Ev1", "progress"));
  const blocked = f.store.reserve(f.effect("Ev2", "result"));
  expect(blocked).toMatchObject({ outcome: "blocked", blockedBy: { eventId: "Ev1", step: "progress", state: "reserved" } });
  expect(f.store.get({ operationId: "op", eventId: "Ev2", step: "result" })).toBeUndefined();
  // Another thread in the same operation is independent.
  expect(f.store.reserve(f.effect("Ev3", "result", "500.1")).outcome).toBe("reserved");

  f.store.markUnknown(f.key("Ev1", "progress"));
  expect(f.store.reserve(f.effect("Ev2", "result")).outcome).toBe("blocked");

  f.store.reconcile({ ...f.key("Ev1", "progress"), resolution: { posted: true, responseTs: "150.1" } });
  expect(f.store.reserve(f.effect("Ev2", "result")).outcome).toBe("reserved");
});

test("the database refuses two open effects in one thread", () => {
  const f = fixture();
  f.store.reserve(f.effect("Ev1"));
  expect(() => f.database.query("INSERT INTO slack_effect VALUES ('op','Ev9','result','C1','100.1',1,'reserved',NULL,1,'nonce')").run()).toThrow();
});

test("an unknown post is never replaced automatically and binds a response only by reconcile", () => {
  const f = fixture();
  f.store.reserve(f.effect());
  f.store.markUnknown(f.key());
  expect(f.store.reserve(f.effect()).outcome).toBe("unknown");
  expect(() => f.store.confirm({ ...f.key(), responseTs: "200.1" })).toThrow(expect.objectContaining({ code: "slack_effect_unknown" }));
  expect(() => f.store.fail(f.key())).toThrow(expect.objectContaining({ code: "slack_effect_unknown" }));
  expect(f.store.get(f.key())).toMatchObject({ state: "unknown", responseTs: null });

  const reconciled = f.store.reconcile({ ...f.key(), resolution: { posted: true, responseTs: "200.1" } });
  expect(reconciled).toMatchObject({ state: "confirmed", responseTs: "200.1" });
  expect(() => f.store.reconcile({ ...f.key(), resolution: { posted: true, responseTs: "201.1" } })).toThrow(expect.objectContaining({ code: "slack_effect_conflict" }));
  expect(f.store.markUnknown(f.key()).state).toBe("confirmed");
});

test("a definite failure, or an unknown post reconciled as not posted, may be reserved again", () => {
  const f = fixture();
  f.store.reserve(f.effect());
  const first = f.key();
  f.store.fail(first);
  expect(() => f.store.confirm({ ...f.key(), responseTs: "200.1" })).toThrow(expect.objectContaining({ code: "slack_effect_failed" }));
  expect(f.store.reserve(f.effect()).outcome).toBe("reserved");

  expect(f.key().attemptNonce).not.toBe(first.attemptNonce);
  expect(() => f.store.confirm({ ...first, responseTs: "200.2" })).toThrow(expect.objectContaining({ code: "slack_effect_stale_attempt" }));
  expect(() => f.store.reconcile({ ...first, resolution: { posted: false } })).toThrow(/superseded/);
  f.store.markUnknown(f.key());
  f.store.reconcile({ ...f.key(), resolution: { posted: false } });
  expect(f.store.get(f.key())?.state).toBe("failed");
  expect(f.store.reserve(f.effect()).outcome).toBe("reserved");
});

test("a stale binding cannot reserve, confirm or fail, and only reconcile releases its thread", () => {
  const f = fixture();
  const stale = f.effect();
  f.store.reserve(stale);
  f.rebind();
  expect(() => f.store.reserve(stale)).toThrow(expect.objectContaining({ code: "binding_changed" }));
  expect(() => f.store.confirm({ ...f.key(), bindingRevision: 1, responseTs: "200.1" })).toThrow(expect.objectContaining({ code: "binding_changed" }));
  // The current binding cannot confirm an effect reserved under the old one either.
  expect(() => f.store.confirm({ ...f.key(), responseTs: "200.1" })).toThrow(expect.objectContaining({ code: "binding_changed" }));
  expect(() => f.store.fail(f.key())).toThrow(expect.objectContaining({ code: "binding_changed" }));
  expect(f.store.reserve(f.effect("Ev2")).outcome).toBe("blocked");

  expect(() => f.store.reconcile({ ...f.key(), bindingRevision: 1, resolution: { posted: false } })).toThrow(expect.objectContaining({ code: "binding_changed" }));
  f.store.reconcile({ ...f.key(), resolution: { posted: false } });
  expect(() => f.store.reserve(f.effect())).toThrow(expect.objectContaining({ code: "binding_changed" }));
  expect(f.store.reserve(f.effect("Ev2"))).toMatchObject({ outcome: "reserved", effect: { bindingRevision: 2 } });
});

test("rejects malformed fields and transitions without a reservation", () => {
  const f = fixture();
  expect(() => f.store.reserve({ ...f.effect(), threadTs: "not-a-ts" })).toThrow(expect.objectContaining({ code: "invalid_slack_effect" }));
  expect(() => f.store.reserve({ ...f.effect(), extra: true })).toThrow(expect.objectContaining({ code: "invalid_slack_effect" }));
  expect(() => f.store.confirm({ ...f.key(), responseTs: "200.1" })).toThrow(expect.objectContaining({ code: "slack_effect_not_reserved" }));
});

test("lists open effects for recovery and prunes only closed ones", () => {
  const f = fixture();
  f.store.reserve(f.effect("Ev1", "result", "100.1"));
  f.store.reserve(f.effect("Ev2", "result", "200.1"));
  f.store.markUnknown(f.key("Ev2"));
  f.store.reserve(f.effect("Ev3", "result", "300.1"));
  f.store.confirm({ ...f.key("Ev3"), responseTs: "301.1" });
  expect(f.store.listOpen("op").map(e => [e.eventId, e.state])).toEqual([["Ev1", "reserved"], ["Ev2", "unknown"]]);
  f.advance(10_000);
  expect(f.store.prune("op", 5_000)).toBe(0);
  expect(f.store.reserve(f.effect("Ev3", "result", "300.1"))).toMatchObject({ outcome: "confirmed", responseTs: "301.1" });
  f.advance(31 * 86_400_000);
  expect(f.store.prune("op", 5_000)).toBe(1);
  expect(f.database.query("SELECT event_id FROM slack_effect ORDER BY event_id").all()).toEqual([{ event_id: "Ev1" }, { event_id: "Ev2" }]);
});

test("migrates legacy attempts once and preserves their nonce on reopen", () => {
  const f = fixture();
  f.store.reserve(f.effect());
  f.database.exec("ALTER TABLE slack_effect DROP COLUMN attempt_nonce");
  const migrated = new IntegrationSlackEffectStore(f.database, { currentBindingRevision: () => 1 });
  const nonce = migrated.get(f.key())!.attemptNonce;
  expect(nonce.length).toBeGreaterThan(0);
  const again = new IntegrationSlackEffectStore(f.database, { currentBindingRevision: () => 1 });
  expect(again.get(f.key())).toMatchObject({ state: "reserved", attemptNonce: nonce });
});
