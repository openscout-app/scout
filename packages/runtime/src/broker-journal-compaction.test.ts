import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectFlightRecord } from "@openscout/protocol";
import { FileBackedBrokerJournal, type BrokerJournalEntry } from "./broker-journal.js";
import { BrokerMessageHistory } from "./broker-message-history.js";
import { readMessageRecord } from "./broker-message-records.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const actor = (index: number): BrokerJournalEntry => ({ kind: "actor.upsert", actor: { id: "actor", kind: "agent", displayName: `Actor ${index}` } });
const message = (id: string): BrokerJournalEntry => ({ kind: "message.record", message: {
  id, conversationId: "conversation", actorId: "actor", originNodeId: "node", class: "agent", body: `body-${id}`,
  visibility: "private", policy: "durable", createdAt: 1_700_000_000_000,
} });
async function setup(diskHistory = false, legacy = false) {
  const root = await mkdtemp(join(tmpdir(), "scout-live-compact-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "journal.jsonl");
  const initial = [actor(0), actor(1), actor(2), message("old")];
  if (legacy) await fsPromises.writeFile(path, JSON.stringify(initial[0]) + "\n");
  const history = diskHistory ? await BrokerMessageHistory.create(path) : undefined;
  if (history) cleanup.push(() => history.close());
  const journal = new FileBackedBrokerJournal(path, { messageHistory: history, compactionPolicy: { minimumReclaimBytes: 1 } });
  await journal.load();
  await journal.appendEntries(legacy ? initial.slice(1) : initial);
  return { root, path, journal, history };
}
const compact = { minimumBytes: 0, minimumIntervalMs: 0 };

test("live compaction retains the complete accepted suffix and coalesces overlapping runs", async () => {
  const { journal, path } = await setup();
  await journal.captureReplayBoundary({ barrier: { id: "checkpoint", projectionId: "control-plane", projectionVersion: 1, createdAt: 1 } });
  const capture = journal.captureReplayBoundary.bind(journal);
  let captured!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { captured = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  journal.captureReplayBoundary = async (...args) => { const boundary = await capture(...args); captured(); await gate; return boundary; };
  const running = journal.compactIfNeeded(compact);
  expect(journal.compactIfNeeded(compact)).toBe(running);
  await ready;
  await journal.appendEntries([actor(3), message("late")]);
  release();
  const result = await running;
  expect(result.state).toBe("compacted");
  journal.captureReplayBoundary = capture;
  const entries = await journal.readEntries();
  expect(entries.filter(entry => entry.kind === "actor.upsert")).toHaveLength(2);
  expect(entries.filter(entry => entry.kind === "journal.replay_barrier")).toHaveLength(1);
  const restored = new FileBackedBrokerJournal(path); await restored.load();
  expect(restored.snapshot().actors.actor?.displayName).toBe("Actor 3");
  expect(Object.keys(restored.snapshot().messages).sort()).toEqual(["late", "old"]);
});

test("live compaction drops only records named by committed rotation markers", async () => {
  const { journal, path } = await setup();
  await journal.appendEntries(message("keep"));
  await journal.appendEntries({ kind: "history.rotate", cutoff: 1_800_000_000_000, rotatedAt: 1_800_000_000_000,
    evicted: { messageIds: ["old"], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [] } });
  await journal.compactIfNeeded(compact);
  await journal.appendEntries([actor(4), actor(5), message("old")]);
  // A new version of an old ID written after its marker remains protected.
  expect((await journal.compactIfNeeded(compact)).state).toBe("compacted");
  const restored = new FileBackedBrokerJournal(path); await restored.load();
  expect(Object.keys(restored.snapshot().messages).sort()).toEqual(["keep", "old"]);
});

test("compaction scan budget preserves original bytes and leaves no partial file", async () => {
  const { journal, root, path } = await setup();
  const before = await readFile(path);
  // A scan stops only between frames; one that cannot finish the first frame changes nothing.
  expect((await journal.compactIfNeeded({ ...compact, maxEntries: 0 })).state).toBe("budget");
  expect(await readFile(path)).toEqual(before);
  expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  expect((await journal.compactIfNeeded({ ...compact, maxTrackedKeys: 0 })).state).toBe("budget");
  expect(await readFile(path)).toEqual(before);
});

test("a scan that reaches its key cap folds the prefix it read and the next passes finish the rest", async () => {
  const { journal, path } = await setup();
  const evicted = (id: string) => ({ messageIds: [id], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [] });
  for (let index = 0; index < 8; index++) {
    await journal.appendEntries(message(`m${index}`));
    await journal.appendEntries({ kind: "history.rotate", cutoff: 1_800_000_000_000 + index, rotatedAt: 1_800_000_000_000 + index, evicted: evicted(`m${index}`) });
  }
  await journal.appendEntries(message("tail"));
  const before = Object.keys(journal.snapshot().messages).sort();
  const sizeBefore = (await readFile(path)).byteLength;
  const first = await journal.compactIfNeeded({ ...compact, maxTrackedKeys: 4 });
  expect(first.state).toBe("compacted");
  expect(first.reason.endsWith("_prefix")).toBe(true);
  expect((await readFile(path)).byteLength).toBeLessThan(sizeBefore);
  let passes = 1;
  while (passes < 20 && (await journal.compactIfNeeded({ ...compact, maxTrackedKeys: 4 })).state === "compacted") passes++;
  expect(passes).toBeGreaterThan(1);
  const entries = await journal.readEntries();
  expect(entries.filter(entry => entry.kind === "history.rotate").length).toBeLessThanOrEqual(3);
  expect(entries.filter(entry => entry.kind === "message.record").map(entry => (entry as { message: { id: string } }).message.id))
    .not.toContain("m0");
  const restored = new FileBackedBrokerJournal(path); await restored.load();
  expect(Object.keys(restored.snapshot().messages).sort()).toEqual(before);
});

test("only explicitly archived control events can leave the canonical journal", async () => {
  const { journal } = await setup();
  const events = ["archived", "protected"].map(id => ({ kind: "control.event.record", event: { id, kind: "message.created", actorId: "actor", nodeId: "node", ts: 1, payload: { context: [id] } } }) as BrokerJournalEntry);
  await journal.appendEntries(events);
  await journal.appendEntries({ kind: "history.rotate", cutoff: 100, rotatedAt: 100, evicted: {
    messageIds: [], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [], controlEventIds: ["archived"],
  } });
  expect((await journal.compactIfNeeded(compact)).state).toBe("compacted");
  const retained = (await journal.readEntries()).filter(entry => entry.kind === "control.event.record");
  expect(retained).toEqual([events[1]]);
});

test("disk message history refreshes after atomic journal replacement", async () => {
  const { journal } = await setup(true);
  expect((await readMessageRecord(journal.snapshot().messages, "old"))?.body).toBe("body-old");
  expect((await journal.compactIfNeeded(compact)).state).toBe("compacted");
  await journal.appendEntries(message("later"));
  expect((await readMessageRecord(journal.snapshot().messages, "old"))?.body).toBe("body-old");
  expect((await readMessageRecord(journal.snapshot().messages, "later"))?.body).toBe("body-later");
});

test("receipt markers survive restart compaction until their exact prefix has applied cleanup", async () => {
  const { journal, path } = await setup();
  const evicted = { messageIds: [], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [] };
  const receipt = { partition: "a".repeat(64), records: [], payloadBytes: 0 };
  await journal.appendEntries({ kind: "history.rotate", cutoff: 1, rotatedAt: 1, evicted, publications: [receipt] });
  const cleanupBoundary = await journal.captureReplayBoundary();
  await journal.appendEntries({ kind: "history.rotate", cutoff: 2, rotatedAt: 2, evicted, publications: [receipt] });
  await journal.appendEntries({ kind: "history.rotate", cutoff: 3, rotatedAt: 3, evicted });
  // A generic live or startup compaction cannot certify SQL cleanup.
  await journal.compactIfNeeded(compact);
  expect((await journal.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(3);
  const restored = new FileBackedBrokerJournal(path, { compactionPolicy: { minimumReclaimBytes: 1 } }); await restored.load();
  expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(3);
  // A stale inode proof never authorizes discarding receipts after replacement.
  await restored.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary: cleanupBoundary });
  expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(3);
  const currentBoundary = await restored.captureReplayBoundary();
  await restored.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary: currentBoundary });
  expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(1);
});

test("receipt cleanup rejects a prior rewrite generation even when the filesystem reuses its inode", async () => {
  const { journal, path } = await setup(false, true);
  const realStat = fsPromises.stat;
  const stated = spyOn(fsPromises, "stat").mockImplementation((async (...args: Parameters<typeof fsPromises.stat>) => {
    const source = await realStat(...args);
    return args[0] === path ? Object.assign(source, { dev: 123, ino: 456 }) : source;
  }) as typeof fsPromises.stat);
  const realOpen = fsPromises.open;
  const opened = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
    const file = await realOpen(...args);
    if (args[0] === path && args[1] === "r") {
      const realStat = file.stat.bind(file);
      // Deterministically model Linux inode reuse across both atomic rewrites.
      file.stat = (async (...options: Parameters<typeof file.stat>) =>
        Object.assign(await realStat(...options), { dev: 123, ino: 456 })) as typeof file.stat;
    }
    return file;
  });
  try {
    const evicted = { messageIds: [], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [] };
    const receipt = { partition: "a".repeat(64), records: [], payloadBytes: 0 };
    await journal.appendEntries({ kind: "history.rotate", cutoff: 1, rotatedAt: 1, evicted, publications: [receipt] });
    const legacyBoundary = await journal.captureReplayBoundary();
    expect(legacyBoundary.fileIdentity).toBe("123:456");
    await journal.appendEntries({ kind: "history.rotate", cutoff: 2, rotatedAt: 2, evicted, publications: [receipt] });
    await journal.appendEntries({ kind: "history.rotate", cutoff: 3, rotatedAt: 3, evicted });
    await journal.compactIfNeeded(compact);
    const firstGeneration = await journal.captureReplayBoundary();
    const restored = new FileBackedBrokerJournal(path, { compactionPolicy: { minimumReclaimBytes: 1 } });
    await restored.load();
    // An old receipt-cleanup proof must not gain authority when dev:ino repeats.
    await restored.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary: legacyBoundary });
    expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(3);
    expect(firstGeneration.fileIdentity).toStartWith("123:456:");
    await expect(restored.replay(() => {}, legacyBoundary)).rejects.toThrow("journal_replay_boundary_changed");
    // The same rule applies to proofs captured after the header migration.
    await restored.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary: firstGeneration });
    expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(3);
    const current = await restored.captureReplayBoundary();
    expect(current.fileIdentity).not.toBe(firstGeneration.fileIdentity);
    await expect(restored.replay(() => {}, firstGeneration)).rejects.toThrow("journal_replay_boundary_changed");
    await restored.appendEntries(actor(4));
    expect((await restored.captureReplayBoundary()).fileIdentity).toBe(current.fileIdentity);
    await restored.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary: current });
    expect((await restored.readEntries()).filter(entry => entry.kind === "history.rotate")).toHaveLength(1);
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    expect(lines.filter(line => line.kind === "journal.generation")).toHaveLength(1);
  } finally { opened.mockRestore(); stated.mockRestore(); }
});

test("receipt cleanup byte proof includes blank lines and never authorizes a newer marker", async () => {
  const { journal, path } = await setup();
  await appendFile(path, "\n".repeat(4096));
  const evicted = { messageIds: [], invocationIds: [], flightIds: [], deliveryIds: [], deliveryAttemptIds: [], collaborationEventIds: [] };
  const receipt = { partition: "a".repeat(64), records: [], payloadBytes: 0 };
  await journal.appendEntries({ kind: "history.rotate", cutoff: 1, rotatedAt: 1, evicted, publications: [receipt] });
  const historicalCleanupBoundary = await journal.captureReplayBoundary();
  await journal.appendEntries({ kind: "history.rotate", cutoff: 2, rotatedAt: 2, evicted, publications: [receipt] });
  await journal.appendEntries({ kind: "history.rotate", cutoff: 3, rotatedAt: 3, evicted });
  await journal.compactIfNeeded({ ...compact, historicalCleanupApplied: true, historicalCleanupBoundary });
  expect((await journal.readEntries()).filter(entry => entry.kind === "history.rotate").map(entry => entry.cutoff)).toEqual([2, 3]);
});

test("a scan budget that lands inside a batch keeps every entry of that batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "scout-live-compact-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "journal.jsonl");
  const journal = new FileBackedBrokerJournal(path, { compactionPolicy: { minimumReclaimBytes: 1 } });
  await journal.load();
  const upsert = (id: string, name: string): BrokerJournalEntry => ({ kind: "actor.upsert", actor: { id, kind: "agent", displayName: name } });
  await journal.appendEntries(upsert("a", "1"));
  await journal.appendEntries(upsert("a", "2"));
  await journal.appendEntries([upsert("b", "1"), upsert("c", "1"), upsert("d", "1")]);
  const result = await journal.compactIfNeeded({ ...compact, maxEntries: 3 });
  expect(result.state).toBe("compacted");
  const restored = new FileBackedBrokerJournal(path); await restored.load();
  expect(Object.keys(restored.snapshot().actors).sort()).toEqual(["a", "b", "c", "d"]);
  expect(restored.snapshot().actors.a?.displayName).toBe("2");
});

test("compaction collapses superseded replay barriers per projection stream while preserving explicit retained barriers", async () => {
  const { journal } = await setup();
  for (let i = 1; i <= 5; i++) {
    await journal.captureReplayBoundary({
      barrier: { id: `cp-${i}`, projectionId: "control-plane", projectionVersion: 1, createdAt: i },
    });
  }
  for (let i = 1; i <= 3; i++) {
    await journal.captureReplayBoundary({
      barrier: { id: `js-${i}`, projectionId: "jetstream-publisher", projectionVersion: 1, createdAt: i },
    });
  }

  const report = await journal.compactIfNeeded({ ...compact, retainBarrierIds: new Set(["cp-1"]) });
  expect(report.state).toBe("compacted");
  const barriers = (await journal.readEntries())
    .filter((entry): entry is Extract<BrokerJournalEntry, { kind: "journal.replay_barrier" }> => entry.kind === "journal.replay_barrier")
    .map((entry) => entry.barrier.id);
  expect(barriers).toEqual(["cp-1", "cp-4", "cp-5", "js-2", "js-3"]);
});

test("compaction drops delivery.status.update entries for rotated deliveries and dedupes dispatch jobs and read cursors", async () => {
  const { journal } = await setup();
  await journal.appendEntries([
    {
      kind: "deliveries.record",
      deliveries: [{
        id: "del-1",
        transport: "local_socket",
        reason: "direct_message",
        policy: "must_ack",
        status: "pending",
        bindingId: "b-1",
        targetId: "agent-1",
        targetKind: "agent",
        targetNodeId: "node-1",
        messageId: "old",
        createdAt: 1,
      }],
    },
    { kind: "delivery.status.update", deliveryId: "del-1", status: "sent", updatedAt: 2 },
    { kind: "delivery.status.update", deliveryId: "del-1", status: "acknowledged", updatedAt: 3 },
    {
      kind: "invocation.dispatch_job.record",
      job: {
        id: "job-1",
        invocationId: "inv-1",
        flightId: "flt-1",
        state: "queued",
        attempts: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    },
    {
      kind: "invocation.dispatch_job.record",
      job: {
        id: "job-1",
        invocationId: "inv-1",
        flightId: "flt-1",
        state: "completed",
        attempts: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    },
    {
      kind: "conversation.read_cursor.upsert",
      cursor: { conversationId: "c-1", actorId: "a-1", lastReadMessageId: "m-1", lastReadAt: 1, updatedAt: 1 },
    },
    {
      kind: "conversation.read_cursor.upsert",
      cursor: { conversationId: "c-1", actorId: "a-1", lastReadMessageId: "m-2", lastReadAt: 2, updatedAt: 2 },
    },
    {
      kind: "history.rotate",
      cutoff: 10,
      rotatedAt: 10,
      evicted: {
        messageIds: [],
        invocationIds: [],
        flightIds: [],
        deliveryIds: ["del-1"],
        deliveryAttemptIds: [],
        collaborationEventIds: [],
      },
    },
  ]);

  const report = await journal.compactIfNeeded(compact);
  expect(report.state).toBe("compacted");
  const remaining = await journal.readEntries();
  expect(remaining.filter((e) => e.kind === "delivery.status.update")).toHaveLength(0);
  const jobs = remaining.filter((e): e is Extract<BrokerJournalEntry, { kind: "invocation.dispatch_job.record" }> => e.kind === "invocation.dispatch_job.record");
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.job.state).toBe("completed");
  const cursors = remaining.filter((e): e is Extract<BrokerJournalEntry, { kind: "conversation.read_cursor.upsert" }> => e.kind === "conversation.read_cursor.upsert");
  expect(cursors).toHaveLength(1);
  expect(cursors[0]?.cursor.lastReadMessageId).toBe("m-2");
});

test("flight.record projects metadata fields before event thinning so matching flight.updated events thin by reference", async () => {
  const { journal, path } = await setup();
  const rawFlight = {
    id: "flt-proj-1",
    invocationId: "inv-proj-1",
    requesterId: "operator",
    targetAgentId: "agent-1",
    state: "running" as const,
    summary: "working",
    startedAt: 10,
    metadata: { sessionId: "sess-123", detail: "x".repeat(512) },
  };
  await journal.appendEntries({ kind: "flight.record", flight: rawFlight });
  await journal.appendEntries({
    kind: "control.event.record",
    event: {
      id: "evt-flt-proj-1",
      kind: "flight.updated",
      ts: 11,
      actorId: "agent-1",
      nodeId: "node-1",
      payload: {
        flight: projectFlightRecord(rawFlight),
      },
    },
  });

  const rawLines = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const eventLine = rawLines.find((entry) => entry.kind === "control.event.record");
  expect(eventLine?.payloadRecord).toBeDefined();
  expect(eventLine?.event?.payload?.flight).toBeUndefined();
});
