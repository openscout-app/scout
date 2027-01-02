import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { DeliveryAttempt, DeliveryIntent } from "@openscout/protocol";

// Before the store: the helper counts only the handles opened after it loads.
import { countWork, heaviest } from "./test-helpers/counted-work.js";
import { assertAction, assertPlan, counted, type Budget, type Verdict } from "./sql-gate.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function open() {
  const dir = mkdtempSync(join(tmpdir(), "scout-store-deliveries-"));
  const path = join(dir, "control-plane.sqlite");
  const store = new SQLiteControlPlaneStore(path, { auxOnly: true });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  /**
   * Runs `work` with the store on one plain handle. The store's own handles keep
   * the `query` they first used, so sql-gate would count nothing on them.
   */
  const onPlainHandle = <T>(work: (db: Database) => T): T => {
    const handles = store as unknown as { db: Database; readDb: Database };
    const { db, readDb } = handles;
    const plain = new Database(path);
    Object.assign(handles, { db: plain, readDb: plain });
    try { return work(plain); } finally {
      Object.assign(handles, { db, readDb });
      plain.close();
    }
  };
  return {
    store,
    gate: <T>(read: () => T, budget: Budget, allow?: Verdict[]): T =>
      onPlainHandle((db) => assertAction(db, read, budget, allow)),
    /** The statements one write runs, each found by key. */
    countWrite: (write: () => void): number => onPlainHandle((db) => {
      const { tally } = counted(db, write);
      for (const [sql, { params }] of tally.sql) assertPlan(db, sql, { params });
      return tally.statements;
    }),
    /** Gives each delivery its own creation time, in the order of `ids`. */
    order(ids: string[], start = 1_000): void {
      const put = store.writerDb.query("UPDATE deliveries SET created_at = ?2 WHERE id = ?1");
      ids.forEach((id, index) => put.run(id, start + index));
    },
  };
}

const delivery = (id: string, extra: Partial<DeliveryIntent> = {}): DeliveryIntent => ({
  id, targetId: "worker", targetKind: "agent", transport: "local_socket", reason: "invocation",
  policy: "durable", status: "accepted", ...extra,
});
const attempt = (id: string, extra: Partial<DeliveryAttempt> = {}): DeliveryAttempt => ({
  id, deliveryId: "d1", attempt: 1, status: "sent", createdAt: 1_000, ...extra,
});
const ids = (rows: Iterable<{ id: string }>) => Array.from(rows, (row) => row.id);

describe("SQLite store deliveries", () => {
  test("every column round-trips, and an update keeps metadata and clears the lease", () => {
    const { store, gate, countWrite } = open();
    const full = delivery("full", {
      messageId: "m1", invocationId: "i1", targetNodeId: "node-1", bindingId: "b1",
      leaseOwner: "worker-1", leaseExpiresAt: 1_700_000_000_123, metadata: { first: 1, nested: { list: [1, null] } },
    });
    store.recordDeliveries([full, delivery("bare")]);

    const some = () => store.readDeliveries(["full", "bare", "full", "missing"]);
    expect(() => gate(some, { statements: 0 })).toThrow("statements 1 > 0");
    const read = gate(some, { statements: 1, rows: 2 });
    expect([...read.keys()].sort()).toEqual(["bare", "full"]);
    expect(read.get("full")).toEqual(full);
    expect(read.get("bare")).toEqual(delivery("bare"));

    expect(countWrite(() => store.updateDeliveryStatus("full", "sent", { metadata: { second: 2 } }))).toBe(2);
    const { leaseOwner: _owner, leaseExpiresAt: _expires, ...unleased } = full;
    expect(store.readDeliveries(["full"]).get("full")).toEqual({ ...unleased, status: "sent", metadata: { ...full.metadata, second: 2 } });

    // Seconds become milliseconds, and an update without metadata leaves it alone.
    store.updateDeliveryStatus("full", "deferred", { leaseOwner: "worker-2", leaseExpiresAt: 1_700_000_000 });
    expect(store.readDeliveries(["full"]).get("full")).toMatchObject({
      status: "deferred", leaseOwner: "worker-2", leaseExpiresAt: 1_700_000_000_000, metadata: { ...full.metadata, second: 2 },
    });
    store.updateDeliveryStatus("missing", "sent");
    expect(store.readDeliveries(["missing"]).size).toBe(0);
  });

  test("filters combine, run before the limit, and keep creation order", () => {
    const { store, gate, order } = open();
    store.recordDeliveries([
      delivery("d1", { invocationId: "i1" }),
      delivery("d2", { invocationId: "i1", status: "completed", reason: "direct_message" }),
      delivery("d3", { targetId: "other", transport: "peer_broker" }),
      delivery("d4", { status: "deferred", reason: "mention" }),
      delivery("d5", { status: "pending", reason: "direct_message" }),
    ]);
    // d5 is the oldest, and d3 and d4 share a time, so their ids decide.
    order(["d5", "d1", "d2", "d4"]);
    store.writerDb.exec("UPDATE deliveries SET created_at = 1003 WHERE id = 'd3'");

    type Options = NonNullable<Parameters<typeof store.listDeliveries>[0]>;
    const sorted: Verdict[] = ["sort"];
    // No index leads with transport or reason: those pages walk creation order, and never scan the table.
    const walked: Verdict[] = ["walk", "sort"];
    const cases: [Options, string[], Verdict[]][] = [
      [{}, ["d5", "d1", "d2", "d3", "d4"], walked],
      [{ limit: 2 }, ["d5", "d1"], walked],
      [{ limit: 0 }, [], walked],
      [{ transport: "peer_broker" }, ["d3"], walked],
      [{ reasons: ["direct_message", "mention"] }, ["d5", "d2", "d4"], walked],
      [{ invocationId: "i1" }, ["d1", "d2"], sorted],
      [{ invocationId: "i1", status: "completed" }, ["d2"], sorted],
      [{ status: "accepted" }, ["d1", "d3"], sorted],
      [{ status: "accepted", transport: "peer_broker" }, ["d3"], sorted],
      [{ statuses: ["pending", "deferred"] }, ["d5", "d4"], sorted],
      [{ targetId: "worker" }, ["d5", "d1", "d2", "d4"], sorted],
      [{ targetId: "worker", status: "accepted" }, ["d1"], []],
      [{ targetId: "worker", statuses: ["deferred", "pending", "accepted"], limit: 2 }, ["d5", "d1"], sorted],
      [{ targetId: "worker", statuses: ["pending", "deferred", "accepted"], reasons: ["mention"], limit: 1 }, ["d4"], sorted],
      [{ status: "accepted", statuses: ["pending"] }, [], sorted],
      [{ targetId: "worker", statuses: [] }, [], sorted],
      [{ reasons: [] }, [], walked],
    ];
    for (const [options, expected, allow] of cases) {
      const found = gate(() => store.listDeliveries(options), { statements: 1, rows: expected.length }, allow);
      expect({ options, ids: ids(found) }).toEqual({ options, ids: expected });
    }
  });

  test("a page defaults to 200 deliveries, including non-finite limits", () => {
    const { store } = open();
    store.recordDeliveries(Array.from({ length: 205 }, (_, index) => delivery(`d${index}`)));
    expect(store.listDeliveries()).toHaveLength(200);
    expect(store.listDeliveries({ limit: Number.NaN })).toHaveLength(200);
    expect(store.listDeliveries({ limit: Number.POSITIVE_INFINITY })).toHaveLength(200);
  });

  test("runReplayTransaction exposes uncommitted writes across all four reads and restores reader on rollback", () => {
    const { store } = open();
    store.recordDeliveries([delivery("committed")]);

    expect(() => {
      store.runReplayTransaction(() => {
        store.recordDeliveries([delivery("tx-d1")]);
        store.updateDeliveryStatus("tx-d1", "sent");
        store.recordDeliveryAttempt(attempt("tx-a1", { deliveryId: "tx-d1" }));

        expect(store.readDeliveries(["tx-d1"]).get("tx-d1")?.status).toBe("sent");
        expect(ids(store.listDeliveries({ status: "sent" }))).toEqual(["tx-d1"]);
        expect(store.listDeliveryAttempts("tx-d1")).toHaveLength(1);
        expect(store.readDeliveryAttempts(["tx-a1"]).has("tx-a1")).toBe(true);

        throw new Error("abort replay");
      });
    }).toThrow("abort replay");

    expect(store.readDeliveries(["tx-d1"]).size).toBe(0);
    expect(store.readDeliveryAttempts(["tx-a1"]).size).toBe(0);
    expect(ids(store.listDeliveries())).toEqual(["committed"]);
  });

  test("a target's page in one status costs the same at ten times the deliveries", () => {
    const measure = (count: number) => {
      const { store, order } = open();
      const names = Array.from({ length: count }, (_, index) => `d${String(index).padStart(4, "0")}`);
      store.recordDeliveries(names.map((id) => delivery(id)));
      order(names);
      const { result, work } = countWork(() => store.listDeliveries({ targetId: "worker", status: "accepted", limit: 20 }));
      expect(ids(result)).toEqual(names.slice(0, 20));
      return work;
    };
    const small = measure(40), large = measure(400);
    expect([large.statements, large.rows]).toEqual([small.statements, small.rows]);
    // Steps are null where no system SQLite can be loaded.
    if (small.steps !== null && large.steps! > small.steps * 1.25) {
      throw new Error(`${small.steps} steps at 40, ${large.steps} at 400\n${heaviest(large).join("\n")}`);
    }
  });
});

describe("SQLite store delivery attempts", () => {
  test("lists one delivery's attempts in attempt order, and a repeated id replaces the row", () => {
    const { store, gate, countWrite } = open();
    store.recordDeliveries([delivery("d1"), delivery("d2")]);
    const failed = attempt("a1", { status: "failed", error: "boom", externalRef: "flight-1", metadata: { durationMs: 5 } });
    expect(countWrite(() => store.recordDeliveryAttempt(failed))).toBe(1);
    store.recordDeliveryAttempt(attempt("a3", { attempt: 2, createdAt: 3_000 }));
    store.recordDeliveryAttempt(attempt("a2", { attempt: 2, createdAt: 2_000 }));
    store.recordDeliveryAttempt(attempt("other", { deliveryId: "d2" }));

    // The sort covers one delivery's attempts, found through idx_delivery_attempts_delivery_id.
    const list = (id: string, rows: number) => gate(() => store.listDeliveryAttempts(id), { statements: 1, rows }, ["sort"]);
    expect(list("d1", 3)).toEqual([failed, attempt("a2", { attempt: 2, createdAt: 2_000 }), attempt("a3", { attempt: 2, createdAt: 3_000 })]);
    expect(list("missing", 0)).toEqual([]);

    store.recordDeliveryAttempt(attempt("a1", { attempt: 3, status: "acknowledged", createdAt: 1_700_000_000 }));
    expect(list("d1", 3).at(-1)).toEqual(attempt("a1", { attempt: 3, status: "acknowledged", createdAt: 1_700_000_000_000 }));
  });

  test("reads by id take one statement for any number of ids", () => {
    const { store, gate } = open();
    const count = 900;
    store.recordDeliveries(Array.from({ length: count }, (_, index) => delivery(`d${index}`)));
    store.writerDb.exec(`INSERT INTO delivery_attempts (id, delivery_id, attempt, status, created_at)
      SELECT 'a' || substr(id, 2), id, 1, 'sent', 1000 FROM deliveries`);
    const names = (prefix: string) => Array.from({ length: count }, (_, index) => prefix + index);

    expect(gate(() => store.readDeliveries(names("d")), { statements: 1, rows: count }).size).toBe(count);
    const attempts = gate(() => store.readDeliveryAttempts([...names("a"), "missing"]), { statements: 1, rows: count });
    expect(attempts.size).toBe(count);
    expect(attempts.get("a7")).toEqual(attempt("a7", { deliveryId: "d7" }));
    gate(() => [store.readDeliveries([]), store.readDeliveryAttempts([])], { statements: 0 });
  });
});
