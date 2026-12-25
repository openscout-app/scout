/** Broker request receipts with Spine as the ledger and the old receipt files as a read-only fallback. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { BrokerRequestReceipts, ProvenRequestFailure, RetryablePreEffectFailure, type BrokerRequestReceiptOptions } from "./broker-request-receipts.js";
import {
  openSpineKernel,
  SPINE_RECEIPT_RETENTION_DEFAULT_MS,
  SPINE_REQUEST_LEDGER_RETENTION_MS,
  SpineRequestLedger,
  type SpineCommand,
  type SpineKernel,
} from "./spine/index.js";
import { createSpineDaemonBridge } from "./spine/daemon-bridge.js";
import { countWork } from "./test-helpers/counted-work.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

function home() {
  const root = mkdtempSync(join(tmpdir(), "scout-request-ledger-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const files = join(root, "request-receipts");
  let kernel: SpineKernel | undefined;
  cleanups.push(() => kernel?.close());
  return {
    root, files,
    fileNames: () => existsSync(files) ? readdirSync(files).sort() : [],
    /** What the runtime does at start: open Spine, then put the receipts on top of it. */
    start(options: { flush?: () => Promise<void> } & BrokerRequestReceiptOptions = {}) {
      kernel?.close();
      kernel = openSpineKernel({ dbPath: join(root, "spine.sqlite"), nodeId: "node_ledger", readerPoolSize: 1 });
      const { flush, ...rest } = options;
      const ledger = new SpineRequestLedger(kernel.writer, flush ? { flush } : {});
      return { kernel, ledger, receipts: new BrokerRequestReceipts(files, { ledger, ...rest }) };
    },
    /** What a build before the Spine ledger did. */
    olderBuild: () => new BrokerRequestReceipts(files),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const mustNotRun = async (): Promise<never> => { throw new Error("a recorded request ran again"); };
const failure = { code: "attachment_unavailable", message: "expired", evidence: "attachment_expired_before_acceptance" };
const receiptRows = (kernel: SpineKernel) =>
  kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM request_receipt WHERE coll = 'broker_request'").get()!.n;

describe("Spine is the single write path", () => {
  test("no outcome writes a receipt file, or even creates the directory", async () => {
    const at = home();
    const { kernel, receipts } = at.start();
    for (let i = 0; i < 25; i++) {
      await receipts.run("operator", `done-${i}`, "deliver", { body: i }, async () => ({ flightId: `flt-${i}` }));
    }
    await expect(receipts.run("operator", "unknown", "deliver", {}, async () => { throw new Error("lost"); })).rejects.toThrow("lost");
    await expect(receipts.run("operator", "retryable", "deliver", {}, async () => { throw new RetryablePreEffectFailure("refused"); })).rejects.toThrow("refused");
    await expect(receipts.run("operator", "failed", "deliver", {}, async () => { throw new ProvenRequestFailure("denied", "denied", "reject-1"); })).rejects.toThrow("denied");
    await receipts.recover("operator", "unknown", "deliver", { flightId: "found" });
    await receipts.closeIfAbsent("operator", "fenced", "deliver", failure);
    await receipts.closeIfAbsent("operator", "fenced", "deliver", failure);

    expect(existsSync(at.files)).toBe(false);
    expect(receiptRows(kernel)).toBe(29);
    expect(kernel.reader.head().seq).toBe(0);
    expect(receipts.status()).toMatchObject({ pendingOperations: 0, pendingBytes: 0 });
  });

  test("a retry after the store reopens returns the recorded result and runs nothing", async () => {
    const at = home();
    const result = { kind: "delivery", flight: { id: "flt-1" }, message: { id: "msg-1", body: "héllo \u2028 ✓" } };
    let runs = 0;
    const execute = async () => { runs++; return result; };
    const first = await at.start().receipts.run("operator", "key", "deliver", { body: "build" }, execute);
    expect(first).toEqual(result);
    for (let restart = 0; restart < 3; restart++) {
      const { kernel, receipts } = at.start();
      const [a, b] = await Promise.all([
        receipts.run("operator", "key", "deliver", { body: "build", traceparent: `span-${restart}` }, execute),
        receipts.run("operator", "key", "deliver", { body: "build" }, execute),
      ]);
      expect(a).toEqual(result);
      expect(b).toEqual(result);
      expect((await receipts.get("operator", "key", "deliver"))).toMatchObject({ state: "done", result });
      await expect(receipts.run("operator", "key", "deliver", { body: "changed" }, execute)).rejects.toThrow("different content");
      expect(receiptRows(kernel)).toBe(1);
    }
    expect(runs).toBe(1);
  });

  test("every unsettled state keeps its meaning across a restart", async () => {
    const at = home();
    const before = at.start().receipts;
    await expect(before.run("op", "lost", "deliver", {}, async () => { throw new Error("crash"); })).rejects.toThrow("crash");
    await expect(before.run("op", "refused", "deliver", {}, async () => { throw new RetryablePreEffectFailure("busy"); })).rejects.toThrow("busy");
    await expect(before.run("op", "denied", "deliver", {}, async () => { throw new ProvenRequestFailure("no", "denied", "reject-1"); })).rejects.toThrow("no");
    await before.closeIfAbsent("op", "fenced", "deliver", failure);

    const after = at.start().receipts;
    await expect(after.run("op", "lost", "deliver", {}, mustNotRun)).rejects.toThrow("request_outcome_unknown");
    expect(await after.run("op", "lost", "deliver", {}, mustNotRun, async () => ({ flightId: "found" }))).toEqual({ flightId: "found" });
    expect(await after.run("op", "refused", "deliver", {}, async () => "accepted")).toBe("accepted");
    await expect(after.run("op", "denied", "deliver", {}, mustNotRun)).rejects.toMatchObject({ code: "denied", evidence: "reject-1" });
    await expect(after.run("op", "fenced", "deliver", {}, mustNotRun)).rejects.toThrow("different content");
  });

  test("broker requests and Spine commands with the same requester, operation and key do not collide", async () => {
    const { kernel, receipts } = home().start();
    const command: SpineCommand = { op: "actor.put", idem: "same", requesterId: "op", record: { id: "a", kind: "agent", displayName: "A" } };
    const committed = kernel.writer.commit(command);
    expect(await receipts.run("op", "same", "actor.put", {}, async () => "broker")).toBe("broker");
    expect(kernel.writer.commit(command)).toEqual({ ...committed, replayed: true });
    expect(await receipts.run("op", "same", "actor.put", {}, mustNotRun)).toBe("broker");
  });

  test("a damaged row fails its own key closed", async () => {
    const { kernel, receipts } = home().start();
    await receipts.run("op", "key", "deliver", {}, async () => "original");
    for (const body of ["", "null", "[]", "{", "{}", '{"state":"absent"}', '{"state":"failed"}']) {
      kernel.writer.db.query("UPDATE request_receipt SET result_json = ?1").run(body);
      await expect(receipts.run("op", "key", "deliver", {}, mustNotRun, mustNotRun)).rejects.toThrow("corrupt request receipt");
      await expect(receipts.get("op", "key", "deliver")).rejects.toThrow("corrupt request receipt");
    }
    expect(await receipts.run("op", "other", "deliver", {}, async () => "unaffected")).toBe("unaffected");
  });

  test("a lookup costs the same in a store ten times larger", async () => {
    const cost = async (n: number) => {
      const { ledger, receipts } = home().start();
      for (let i = 0; i < n; i++) await receipts.run("operator", `key-${i}`, "deliver", { i }, async () => ({ i }));
      return countWork(() => ledger.read({ requesterId: "operator", requestId: "key-7", operation: "deliver" })).work;
    };
    const small = await cost(40), large = await cost(400);
    expect({ statements: small.statements, rows: small.rows }).toEqual({ statements: 1, rows: 1 });
    expect({ statements: large.statements, rows: large.rows, steps: large.steps })
      .toEqual({ statements: small.statements, rows: small.rows, steps: small.steps });
  });
});

describe("receipts reach the disk before anything depends on them", () => {
  test("work waits for the flush, the event loop does not, and waiting saves share one flush", async () => {
    const entered = deferred(), release = deferred();
    let flushes = 0, runs = 0;
    const { receipts } = home().start({ flush: async () => { if (++flushes === 1) { entered.resolve(); await release.promise; } } });
    const requests = Array.from({ length: 20 }, (_, i) =>
      receipts.run("operator", `key-${i}`, "deliver", {}, async () => { runs++; return i; }));
    await entered.promise;
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(runs).toBe(0);
    expect((await receipts.get("operator", "key-3", "deliver"))?.state).toBe("unknown");
    release.resolve();
    expect(await Promise.all(requests)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(runs).toBe(20);
    // 40 saves: 20 reservations and 20 results.
    expect(flushes).toBeLessThanOrEqual(6);
  });

  test("a failed flush runs nothing, and the request stays unknown after a restart", async () => {
    const at = home();
    let broken = true;
    const { receipts } = at.start({ flush: async () => { if (broken) throw new Error("disk flush failed"); } });
    await expect(receipts.run("op", "key", "deliver", {}, mustNotRun)).rejects.toThrow("disk flush failed");
    await expect(receipts.closeIfAbsent("op", "fence", "deliver", failure)).rejects.toThrow("disk flush failed");
    // The fence row exists, but it is not certified until a flush succeeds.
    await expect(receipts.closeIfAbsent("op", "fence", "deliver", failure)).rejects.toThrow("disk flush failed");
    broken = false;
    expect((await receipts.closeIfAbsent("op", "fence", "deliver", failure)).state).toBe("failed");
    await expect(at.start().receipts.run("op", "key", "deliver", {}, mustNotRun)).rejects.toThrow("request_outcome_unknown");
  });
});

describe("receipt files from an older build", () => {
  const snapshot = (at: ReturnType<typeof home>) => at.fileNames().map(name => [name, readFileSync(join(at.files, name)).toString("base64")]);
  /** Older storage maintenance compressed aged receipts in place. */
  const compress = (at: ReturnType<typeof home>) => {
    for (const name of at.fileNames()) {
      const path = join(at.files, name);
      writeFileSync(`${path}.gz`, gzipSync(readFileSync(path)));
      rmSync(path);
    }
  };

  for (const form of ["plain", "compressed"] as const) {
    test(`a ${form} file still answers its retry, and is only read`, async () => {
      const at = home();
      const result = { flightId: "flt-old" };
      const older = at.olderBuild();
      await older.run("op", "done", "deliver", { body: "old" }, async () => result);
      await expect(older.run("op", "lost", "deliver", {}, async () => { throw new Error("crash"); })).rejects.toThrow("crash");
      await expect(older.run("op", "refused", "deliver", {}, async () => { throw new RetryablePreEffectFailure("busy"); })).rejects.toThrow("busy");
      if (form === "compressed") compress(at);
      const before = snapshot(at);

      const { receipts } = at.start();
      expect(await receipts.run("op", "done", "deliver", { body: "old" }, mustNotRun)).toEqual(result);
      expect((await receipts.get("op", "done", "deliver"))).toMatchObject({ state: "done", result });
      await expect(receipts.run("op", "done", "deliver", { body: "new" }, mustNotRun)).rejects.toThrow("different content");
      await expect(receipts.run("op", "lost", "deliver", {}, mustNotRun)).rejects.toThrow("request_outcome_unknown");

      // A receipt that settles now settles in Spine, which then answers first.
      expect(await receipts.recover("op", "lost", "deliver", { flightId: "found" })).toMatchObject({ state: "done" });
      expect(await receipts.run("op", "refused", "deliver", {}, async () => "accepted")).toBe("accepted");
      const restarted = at.start().receipts;
      expect(await restarted.run("op", "lost", "deliver", {}, mustNotRun)).toEqual({ flightId: "found" });
      expect(await restarted.run("op", "refused", "deliver", {}, mustNotRun)).toBe("accepted");
      expect(await restarted.run("op", "fresh", "deliver", {}, async () => "new")).toBe("new");
      expect(snapshot(at)).toEqual(before);
    });

    test(`a damaged ${form} file fails its own key closed`, async () => {
      const at = home();
      await at.olderBuild().run("op", "key", "deliver", {}, async () => "original");
      if (form === "compressed") compress(at);
      const path = join(at.files, at.fileNames()[0]!);
      writeFileSync(path, "not a receipt");
      const { kernel, receipts } = at.start();
      await expect(receipts.run("op", "key", "deliver", {}, mustNotRun)).rejects.toThrow("corrupt request receipt");
      expect(receiptRows(kernel)).toBe(0);
      expect(readFileSync(path, "utf8")).toBe("not a receipt");
    });
  }

  test("a directory that cannot be read never makes a request look new", async () => {
    const at = home();
    writeFileSync(at.files, "not a directory");
    const { receipts } = at.start();
    await expect(receipts.run("op", "key", "deliver", {}, mustNotRun)).rejects.toThrow();
    rmSync(at.files);
    expect(await receipts.run("op", "key", "deliver", {}, async () => "ran once")).toBe("ran once");
  });

  test("the sweep deletes only expired receipt files, a bounded number at a time", async () => {
    const at = home();
    const now = Date.now(), cutoff = now - SPINE_REQUEST_LEDGER_RETENTION_MS;
    const older = at.olderBuild();
    for (let i = 0; i < 12; i++) await older.run("op", `key-${i}`, "deliver", {}, async () => i);
    const names = at.fileNames();
    const age = (name: string, at_: number) => utimesSync(join(at.files, name), at_ / 1000, at_ / 1000);
    names.slice(0, 9).forEach(name => age(name, cutoff - DAY_MS));
    names.slice(9).forEach(name => age(name, cutoff + DAY_MS));
    const stale = `${"a".repeat(64)}.json.gz.tmp-1-2`;
    for (const name of [stale, "notes.txt"]) { writeFileSync(join(at.files, name), "x"); age(name, cutoff - DAY_MS); }

    const { receipts } = at.start();
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(await receipts.sweepFiles({ cutoff, limit: 5, now }));
    // 13 receipt files in passes of 5; then it rests, and a day later looks again.
    expect(runs.map(run => run.examined)).toEqual([5, 5, 3, 0, 0]);
    expect(runs.reduce((sum, run) => sum + run.deleted, 0)).toBe(10);
    expect(at.fileNames()).toEqual([...names.slice(9), "notes.txt"].sort());
    expect((await receipts.sweepFiles({ cutoff, limit: 5, now: now + DAY_MS })).examined).toBe(3);

    rmSync(join(at.files, "notes.txt"));
    expect(await receipts.sweepFiles({ cutoff: now + DAY_MS, limit: 5, now: now + 2 * DAY_MS })).toEqual({ examined: 3, deleted: 3 });
    expect(existsSync(at.files)).toBe(false);
    expect(await receipts.run("op", "later", "deliver", {}, async () => "new")).toBe("new");
  });

  test("the sweep leaves files alone where they are still the ledger", async () => {
    const at = home();
    const older = at.olderBuild();
    await older.run("op", "key", "deliver", {}, async () => "kept");
    expect(await older.sweepFiles({ cutoff: Date.now() + DAY_MS, limit: 100 })).toEqual({ examined: 0, deleted: 0 });
    expect(await at.olderBuild().run("op", "key", "deliver", {}, mustNotRun)).toBe("kept");
  });
});

describe("retention", () => {
  const command = (i: number): SpineCommand =>
    ({ op: "actor.put", idem: `cmd-${i}`, record: { id: `a-${i}`, kind: "agent", displayName: "A" } });

  test("a broker receipt outlives the command window, then expires inside the same batch limit", async () => {
    const { kernel, receipts } = home().start();
    for (let i = 0; i < 6; i++) await receipts.run("op", `key-${i}`, "deliver", {}, async () => i);
    for (let i = 0; i < 4; i++) kernel.writer.commit(command(i));
    const now = Date.now();
    expect(kernel.writer.pruneExpiredReceipts({ now: now + SPINE_RECEIPT_RETENTION_DEFAULT_MS + 1_000 })).toMatchObject({ deleted: 4, hasMore: false });
    expect(kernel.writer.pruneExpiredReceipts({ now: now + SPINE_REQUEST_LEDGER_RETENTION_MS - DAY_MS }).deleted).toBe(0);
    expect(await receipts.run("op", "key-0", "deliver", {}, mustNotRun)).toBe(0);

    kernel.writer.commit(command(9));
    const late = now + SPINE_REQUEST_LEDGER_RETENTION_MS + 60_000;
    expect(kernel.writer.pruneExpiredReceipts({ now: late, limit: 4 })).toMatchObject({ deleted: 4, hasMore: true });
    expect(receiptRows(kernel)).toBe(3);
    expect(kernel.writer.pruneExpiredReceipts({ now: late, limit: 4 })).toMatchObject({ deleted: 3, hasMore: false });
    expect(receiptRows(kernel)).toBe(0);
  });

  test("a longer configured window applies to broker receipts, and zero keeps both forever", async () => {
    for (const [receiptRetentionMs, expected] of [[DAY_MS, 30 * DAY_MS], [90 * DAY_MS, 90 * DAY_MS], [0, 0]] as const) {
      const at = home();
      mkdirSync(at.root, { recursive: true });
      const bridge = await createSpineDaemonBridge({ controlHome: at.root, nodeId: "node_ledger", receiptRetentionMs, endpointGcIntervalMs: 0, receiptPruneIntervalMs: 0, env: {} });
      try { expect(bridge.status().receiptPrune.requestLedgerRetentionMs).toBe(expected); } finally { bridge.close(); }
    }
  });
});
