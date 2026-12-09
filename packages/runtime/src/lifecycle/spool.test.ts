import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { lifecycleLastEvent, lifecycleTail, onLifecycle, setProcessStartedAt, processStartedAt } from "./index.js";
import { hookMetaFromHeaders, resolveRawLifecycle } from "./raw.js";
import { isScoutOwnedTurn, noteScoutFlight, resetScoutFlights } from "./scout-flights.js";
import { LIFECYCLE_SPOOL_MAX_AGE_MS, LIFECYCLE_SPOOL_STALE_PART_MS, parseSpoolFile, replayLifecycleSpool, type SpooledEvent } from "./spool.js";

afterEach(() => { setProcessStartedAt(processStartedAt); resetScoutFlights(); });

const SECOND = 1_800_000_000;
const NOW = SECOND * 1000 + 5_000;

async function spoolWith(files: Array<{ name: string; body: string; at: number }>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scout-spool-"));
  for (const file of files) {
    const path = join(dir, file.name);
    await writeFile(path, file.body);
    await utimes(path, file.at / 1000, file.at / 1000);
  }
  return dir;
}

test("replays in the order events happened, restores the hook's header, and empties the spool", async () => {
  const dir = await spoolWith([
    // Written last (its post timed out) but started first: second, then pid, decide the order.
    { name: `${SECOND}.10.claude.PreToolUse.json`, body: 'v=2 pid=77 agent=scout.main\n{"n":1}', at: SECOND * 1000 + 900 },
    { name: `${SECOND}.20.claude.PostToolUse.json`, body: 'v=2 pid=77 agent=\n{"n":2}', at: SECOND * 1000 + 100 },
    { name: `${SECOND + 1}.5.claude.Stop.json`, body: "v=2 pid= agent=\nnot json", at: NOW },
    { name: `${SECOND + 1}.6.claude.Stop.json.part`, body: "{}", at: NOW },
    { name: "notes.txt", body: "x", at: NOW },
  ]);
  try {
    const seen: SpooledEvent[] = [];
    expect(await replayLifecycleSpool(dir, async event => { seen.push(event); }, NOW)).toEqual({ replayed: 3, dropped: 0 });
    expect(seen.map(event => [event.point, event.input, event.meta])).toEqual([
      ["PreToolUse", { n: 1 }, { eventId: `${SECOND}.10`, hookVersion: 2, pid: 77, agent: "scout.main" }],
      ["PostToolUse", { n: 2 }, { eventId: `${SECOND}.20`, hookVersion: 2, pid: 77 }],
      ["Stop", null, { eventId: `${SECOND + 1}.5`, hookVersion: 2 }],
    ]);
    expect(seen[2]!.inputError).toBeDefined();
    // The time stays inside the second the event happened.
    expect(seen.map(event => event.at)).toEqual([SECOND * 1000 + 900, SECOND * 1000 + 100, SECOND * 1000 + 1999]);
    // A fresh staging file and files that are not events are left alone; the spool is private.
    expect((await readdir(dir)).sort()).toEqual([`${SECOND + 1}.6.claude.Stop.json.part`, "notes.txt"]);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a file with no header line is all input", () => {
  expect(parseSpoolFile('{"a":1}', "1.2")).toEqual({ meta: { eventId: "1.2" }, input: { a: 1 } });
});

test("drops events past the age limit and staging files a dead hook left", async () => {
  const old = SECOND - LIFECYCLE_SPOOL_MAX_AGE_MS / 1000 - 1;
  const dir = await spoolWith([
    { name: `${old}.1.claude.Stop.json`, body: "{}", at: old * 1000 },
    { name: `${SECOND}.2.claude.Stop.part`, body: "{", at: NOW - LIFECYCLE_SPOOL_STALE_PART_MS - 1 },
  ]);
  try {
    let dispatched = 0;
    expect(await replayLifecycleSpool(dir, async () => { dispatched++; }, NOW)).toEqual({ replayed: 0, dropped: 1 });
    expect(dispatched).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a file that cannot be read stays for the next sweep", async () => {
  const name = `${SECOND}.1.claude.Stop.json`;
  const dir = await mkdtemp(join(tmpdir(), "scout-spool-"));
  const target = join(dir, "..", `${basename(dir)}-target.json`);
  try {
    // A link whose target is missing fails to read for any user, root included.
    await symlink(target, join(dir, name));
    let dispatched = 0;
    expect(await replayLifecycleSpool(dir, async () => { dispatched++; }, NOW)).toEqual({ replayed: 0, dropped: 0 });
    expect(await readdir(dir)).toEqual([name]);
    await writeFile(target, '{"session_id":"s"}');
    expect(await replayLifecycleSpool(dir, async () => { dispatched++; }, NOW)).toEqual({ replayed: 1, dropped: 0 });
    expect(dispatched).toBe(1);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(target, { force: true }); }
});

test("a missing spool replays nothing", async () => {
  expect(await replayLifecycleSpool(join(tmpdir(), "scout-spool-missing-" + crypto.randomUUID()), async () => {})).toEqual({ replayed: 0, dropped: 0 });
});

test("an event posted and then replayed under the same id is recorded once", async () => {
  const session = "dup-" + crypto.randomUUID();
  const eventId = `${SECOND}.${Math.floor(Math.random() * 1e6)}`;
  const resolved = resolveRawLifecycle("claude", "Stop", "node")!;
  await onLifecycle({ ...resolved, input: { session_id: session }, nodeId: "node", meta: { eventId } });
  await onLifecycle({ ...resolved, input: { session_id: session }, nodeId: "node", meta: { eventId }, replayedAt: SECOND * 1000 });
  const events = lifecycleTail().filter(event => event.sessionId === session);
  expect(events).toHaveLength(1);
  expect(events[0]!.id).toBe(`lce-hook-claude-${eventId}`);
});

test("a replayed event keeps when it happened, and the last observation does not move back", async () => {
  const resolved = resolveRawLifecycle("claude", "StopFailure", "node")!;
  expect(resolved.point).toBe("turnFailed");
  const session = "replay-" + crypto.randomUUID();
  await onLifecycle({ ...resolved, input: { session_id: session, error: "live" }, nodeId: "node" });
  const live = lifecycleLastEvent("claude", "turnFailed")!;
  await onLifecycle({ ...resolved, input: { session_id: session, error: "overloaded" }, nodeId: "node", replayedAt: 1_234 });
  expect(lifecycleTail().find(event => event.sessionId === session && event.replayed)).toMatchObject({ at: 1_234, point: "turnFailed", payload: { error: "overloaded" } });
  expect(lifecycleLastEvent("claude", "turnFailed")).toBe(live);
});

test("a live event whose body did not arrive leaves its id for the spooled copy", async () => {
  const session = "body-" + crypto.randomUUID();
  const eventId = `${SECOND}.${Math.floor(Math.random() * 1e6)}`;
  const resolved = resolveRawLifecycle("claude", "Stop", "node")!;
  await onLifecycle({ ...resolved, input: null, inputError: new Error("body cut off"), nodeId: "node", meta: { eventId } });
  await onLifecycle({ ...resolved, input: { session_id: session }, nodeId: "node", meta: { eventId }, replayedAt: SECOND * 1000 });
  expect(lifecycleTail().filter(event => event.sessionId === session).map(event => event.id)).toEqual([`lce-hook-claude-${eventId}`]);
});

test("a replayed turn is Scout's only inside the recorded time of one of the session's flights", () => {
  const flight = (id: string, state: "running" | "completed", startedAt: number, completedAt?: number) =>
    ({ id, state, output: null, summary: null, sessionId: "s", metadata: {}, startedAt, ...(completedAt ? { completedAt } : {}) }) as never;
  const turn = { harness: "claude" as const, point: "turnEnd" as const, sessionId: "s" };
  // Scout first hears of the flight a second after it started; the operator's turn ended two seconds before.
  noteScoutFlight({ previous: null, flight: flight("a", "running", 100_000), nodeId: "n", now: 101_000 });
  expect(isScoutOwnedTurn(turn, 98_000)).toBe(false);
  expect(isScoutOwnedTurn(turn, 100_500)).toBe(true);
  noteScoutFlight({ previous: null, flight: flight("a", "completed", 100_000, 110_000), nodeId: "n", now: 110_000 });
  noteScoutFlight({ previous: null, flight: flight("b", "running", 500_000), nodeId: "n", now: 500_000 });
  // The harness's copy of the flight's turn lands just after the broker's record of it.
  expect(isScoutOwnedTurn(turn, 112_000)).toBe(true);
  // A later flight does not erase the first one's time, and the gap between them is the operator's.
  expect(isScoutOwnedTurn(turn, 121_000)).toBe(false);
  expect(isScoutOwnedTurn(turn, 300_000)).toBe(false);
  expect(isScoutOwnedTurn(turn, 600_000)).toBe(true);
});

test("hook metadata names the session process once, at session start, and the Scout agent", async () => {
  const lookups: number[] = [];
  setProcessStartedAt(async pid => { lookups.push(pid); return "Tue Dec  8 10:00:00 2026"; });
  const meta = hookMetaFromHeaders({ "x-openscout-hook": "2", "x-openscout-pid": "4242", "x-openscout-agent": "scout.main" })!;
  expect(meta).toEqual({ hookVersion: 2, pid: 4242, agent: "scout.main" });
  const session = "meta-" + crypto.randomUUID();
  await onLifecycle({ ...resolveRawLifecycle("claude", "SessionStart", "node")!, input: { session_id: session }, nodeId: "node", meta });
  await onLifecycle({ ...resolveRawLifecycle("claude", "PreToolUse", "node")!, input: { session_id: session, tool_name: "Read" }, nodeId: "node", meta });
  await onLifecycle({ ...resolveRawLifecycle("claude", "SessionStart", "node")!, input: { session_id: session }, nodeId: "node", meta, replayedAt: 5 });
  const events = lifecycleTail().filter(event => event.sessionId === session);
  expect(events.map(event => [event.point, event.process, event.agent, event.hookVersion])).toEqual([
    ["sessionStart", { pid: 4242, startedAt: "Tue Dec  8 10:00:00 2026" }, "scout.main", 2],
    ["toolBefore", { pid: 4242 }, "scout.main", 2],
    // A replayed pid may belong to another process by now, so it is not looked up.
    ["sessionStart", { pid: 4242 }, "scout.main", 2],
  ]);
  expect(lookups).toEqual([4242]);
});

test("hook metadata reads the event id and ignores missing and malformed headers", () => {
  expect(hookMetaFromHeaders({ "x-openscout-event": "1800000000.42" })).toEqual({ eventId: "1800000000.42" });
  expect(hookMetaFromHeaders({})).toBeUndefined();
  expect(hookMetaFromHeaders({ "x-openscout-pid": "12; rm", "x-openscout-hook": "-1", "x-openscout-agent": "  ", "x-openscout-event": "../x" })).toBeUndefined();
});

test("the real process lookup names this process", async () => {
  expect(await processStartedAt(process.pid)).toMatch(/\d{4}$/);
});
