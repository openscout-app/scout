import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lifecycleTail, onLifecycle, setProcessStartedAt, processStartedAt } from "./index.js";
import { hookMetaFromHeaders, resolveRawLifecycle } from "./raw.js";
import { LIFECYCLE_SPOOL_MAX_AGE_MS, replayLifecycleSpool, type SpooledEvent } from "./spool.js";

afterEach(() => setProcessStartedAt(processStartedAt));

async function spoolWith(files: Array<{ name: string; body: string; at: number }>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scout-spool-"));
  for (const file of files) {
    const path = join(dir, file.name);
    await writeFile(path, file.body);
    await utimes(path, file.at / 1000, file.at / 1000);
  }
  return dir;
}

test("replays spooled events in the order they happened and empties the spool", async () => {
  const now = 1_800_000_000_000;
  const dir = await spoolWith([
    { name: "1800000000.20.claude.PostToolUse.json", body: '{"n":2}', at: now - 2_000 },
    { name: "1800000000.10.claude.PreToolUse.json", body: '{"n":1}', at: now - 3_000 },
    { name: "1800000000.30.claude.Stop.json", body: "not json", at: now - 1_000 },
    { name: "1800000000.40.claude.Stop.part", body: "{}", at: now - 500 },
    { name: "notes.txt", body: "x", at: now },
  ]);
  try {
    const seen: SpooledEvent[] = [];
    expect(await replayLifecycleSpool(dir, async event => { seen.push(event); }, now)).toEqual({ replayed: 3, dropped: 0 });
    expect(seen.map(event => [event.point, event.input, event.at])).toEqual([
      ["PreToolUse", { n: 1 }, now - 3_000],
      ["PostToolUse", { n: 2 }, now - 2_000],
      ["Stop", null, now - 1_000],
    ]);
    expect(seen[2]!.inputError).toBeDefined();
    // A file still being written, and files that are not events, are left alone.
    expect((await readdir(dir)).sort()).toEqual(["1800000000.40.claude.Stop.part", "notes.txt"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("drops spooled events past the age limit without dispatching them", async () => {
  const now = 1_800_000_000_000;
  const dir = await spoolWith([{ name: "1.1.claude.Stop.json", body: "{}", at: now - LIFECYCLE_SPOOL_MAX_AGE_MS - 1 }]);
  try {
    let dispatched = 0;
    expect(await replayLifecycleSpool(dir, async () => { dispatched++; }, now)).toEqual({ replayed: 0, dropped: 1 });
    expect(dispatched).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a missing spool replays nothing", async () => {
  expect(await replayLifecycleSpool(join(tmpdir(), "scout-spool-missing-" + crypto.randomUUID()), async () => {})).toEqual({ replayed: 0, dropped: 0 });
});

test("a replayed event keeps when it happened and is marked replayed", async () => {
  const resolved = resolveRawLifecycle("claude", "StopFailure", "node")!;
  expect(resolved.point).toBe("turnFailed");
  const session = "replay-" + crypto.randomUUID();
  await onLifecycle({ ...resolved, input: { session_id: session, error: "overloaded" }, nodeId: "node", replayedAt: 1_234 });
  expect(lifecycleTail().find(event => event.sessionId === session)).toMatchObject({ at: 1_234, replayed: true, point: "turnFailed", payload: { error: "overloaded" } });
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

test("hook metadata ignores missing and malformed headers", () => {
  expect(hookMetaFromHeaders({})).toBeUndefined();
  expect(hookMetaFromHeaders({ "x-openscout-pid": "12; rm", "x-openscout-hook": "-1", "x-openscout-agent": "  " })).toBeUndefined();
});

test("the real process lookup names this process", async () => {
  expect(await processStartedAt(process.pid)).toMatch(/\d{4}$/);
});
