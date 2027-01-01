import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleInvocationReadRoute } from "./broker-dispatch-http-routes.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { readScheduleFlights } from "./spine-broker-store.js";
import { openSpineKernel } from "./spine/index.js";
import type { SpineCommand } from "./spine/types.js";
import { WorkRunStore } from "./work-evidence.js";
import { CommittedRevision } from "./broker-control-stream-service.js";

test("schedule changes become observable after commit and rollback stays quiet", async () => {
  const db = new Database(":memory:");
  try {
    migrateControlPlaneDatabaseSchema(db as never);
    const head = new CommittedRevision(1000);
    const runs = new WorkRunStore(db as never, Date.now, head);
    const before = head.stamp();
    const seen: string[] = [];
    const stop = head.watch(value => seen.push(value));
    const input = { id: "selected", lifecycleId: "workflow", lifecycleVersion: 1,
      lifecycleHash: "v1", rootWorkId: "row" };
    expect(() => runs.transaction(() => {
      runs.createRun(input);
      throw new Error("cancel");
    })).toThrow("cancel");
    await Promise.resolve();
    expect(head.stamp()).toBe(before);
    expect(seen).toEqual([]);
    expect(runs.scheduleRows([input.id])).toEqual([]);
    runs.transaction(() => {
      runs.createRun(input);
      runs.updateRunParams(input.id, { workers: [] });
      expect(head.stamp()).toBe(before);
    });
    expect(head.stamp()).not.toBe(before);
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toEqual([head.stamp()]);
    expect(new CommittedRevision(1000).stamp()).not.toBe(before);
    stop();
    head.publish();
    expect(seen).toHaveLength(1);
  } finally { db.close(); }
});

test("flight observers see committed generations, never a replay, failed batch or detached write", () => {
  const dir = mkdtempSync(join(tmpdir(), "schedule-flight-"));
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local", heartbeatMs: 0 });
  try {
    const flight = (id: string, generation: number, state: string): SpineCommand => ({
      op: "flight.put", idem: id, record: { id, generation, state, invocationId: "inv",
        requesterId: "a", targetActorId: "b", startedAt: 1, updatedAt: generation,
        output: "private", metadata: { workPlanSessionInterrupted: false } },
    } as SpineCommand);
    const read = () => kernel.reader.readInternal(db => readScheduleFlights(db, ["one"]).get("one"));
    const seen: string[] = [];
    const release = kernel.writer.subscribeFlightChanges(id => { seen.push(id + "/" + read()?.state); });
    const first = flight("one", 1, "running");
    kernel.writer.commit(first);
    expect(kernel.writer.commit(first).replayed).toBe(true);
    expect(seen).toEqual(["inv/running"]);
    const second = flight("two", 2, "cancelled");
    expect(() => kernel.writer.commitBatch([second, { ...first, idem: "two" }])).toThrow();
    expect(read()?.state).toBe("running");
    kernel.writer.commit(second);
    expect(seen).toEqual(["inv/running", "inv/cancelled"]);
    expect(read()?.metadata).toEqual({ workPlanSessionInterrupted: false });
    expect(read()).not.toHaveProperty("output");
    release();
    kernel.writer.commit(flight("three", 3, "running"));
    expect(seen).toHaveLength(2);
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only opted-in, authorized event streams receive schedule revisions and lose them on revocation", async () => {
  const head = new CommittedRevision(1000);
  const labels = new CommittedRevision(5000);
  let restricted = false;
  async function connect(query: string, kind: string, scoped = false) {
    const frames: string[] = [];
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      write(frame: string) { frames.push(frame); return true; },
      end() { this.writableEnded = true; this.emit("close"); },
    });
    const request = Object.assign(new EventEmitter(), { transportContext: { scoped } });
    await handleInvocationReadRoute({
      method: "GET", url: new URL("http://localhost/v1/events/stream" + query), request, response,
      localCallerRefused: () => false, access: { principal: { kind }, restricted: () => restricted },
      services: { deps: { workOrchestrator: { scheduleHead: head }, agentRosterService: { labelHead: labels } }, controlStreams: { addEventStream() {} } },
    } as never);
    return { frames, request, response };
  }
  const plain = await connect("", "local_operator");
  const remote = await connect("?schedules=1&rosterLabels=1", "mesh_node");
  const scoped = await connect("?rosterLabels=1", "local_process", true);
  const both = await connect("?schedules=1&rosterLabels=1", "local_operator");
  expect(both.frames).toHaveLength(2);
  expect(both.frames[1]).toContain("event: roster.labels");
  expect(both.frames[1]).toContain(labels.stamp());
  labels.changed();
  await Promise.resolve();
  expect(both.frames[2]).toContain(labels.stamp());
  const local = await connect("?schedules=1", "local_process");
  const gone = await connect("?schedules=1", "local_operator");
  gone.request.emit("close");
  expect(local.frames[0]).toContain("event: schedule.revision");
  expect(local.frames[0]).toContain(head.stamp());
  head.changed();
  head.changed();
  await Promise.resolve();
  expect(local.frames).toHaveLength(2);
  expect(local.frames[1]).toContain(head.stamp());
  head.publish();
  expect(local.frames).toHaveLength(3);
  restricted = true;
  head.publish();
  expect(local.response.writableEnded).toBe(true);
  expect(local.frames).toHaveLength(3);
  expect(gone.frames).toHaveLength(1);
  const length = both.frames.length;
  labels.publish();
  expect(both.response.writableEnded).toBe(true);
  expect(both.frames).toHaveLength(length);
  expect(scoped.frames).toEqual([]);
  expect(remote.frames).toEqual([]);
  expect(plain.frames).toEqual([]);
});
