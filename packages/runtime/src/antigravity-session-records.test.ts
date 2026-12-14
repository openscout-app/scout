import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ANTIGRAVITY_WAITING_TTL_MS,
  readAntigravitySessionRecords,
  readAntigravitySessionWaitingState,
  removeAntigravitySessionRecord,
  writeAntigravitySessionRecord,
} from "./antigravity-session-records.js";

const dirs = new Set<string>();
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.clear();
});

describe("antigravity session records", () => {
  test("writes, reads, expires, and removes waiting records cleanly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "scout-agy-records-"));
    dirs.add(directory);
    const sessionId = "3a102f26-6237-46c4-ae20-6152148eecaa";
    const now = 1_800_000_000_000;

    await writeAntigravitySessionRecord({
      sessionId,
      cwd: "/tmp/project",
      transcriptPath: `/tmp/brain/${sessionId}/.system_generated/logs/transcript.jsonl`,
      status: "waiting",
      waitingFor: "Unsandboxed command: gh pr create",
      statusUpdatedAt: now,
      toolCall: { id: "toolu_1", name: "run_command", args: { CommandLine: "gh pr create", BypassSandbox: true } },
    }, { directory });

    const active = await readAntigravitySessionRecords({ directory, now: now + 5_000 });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      sessionId,
      status: "waiting",
      waitingFor: "Unsandboxed command: gh pr create",
      toolCall: { id: "toolu_1", name: "run_command" },
    });

    const expired = await readAntigravitySessionRecords({ directory, now: now + ANTIGRAVITY_WAITING_TTL_MS + 1 });
    expect(expired).toEqual([]);

    await removeAntigravitySessionRecord(sessionId, { directory });
    expect(await readAntigravitySessionRecords({ directory, now })).toEqual([]);
  });

  test("bounds oversized waiting records on write and classifies unreadable/oversized/expired markers cleanly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "scout-agy-waiting-state-"));
    dirs.add(directory);
    const sessionId = "4b203f37-7348-57d5-bf31-7263259ffdbb";
    const now = 1_800_000_000_000;

    expect(await readAntigravitySessionWaitingState(sessionId, { directory, now })).toEqual({ state: "absent" });

    // Oversized tool arguments written by the production writer stay bounded and readable as waiting.
    await writeAntigravitySessionRecord({
      sessionId,
      cwd: "/tmp/project",
      transcriptPath: null,
      status: "waiting",
      waitingFor: "Waiting on ask_question",
      statusUpdatedAt: now,
      toolCall: { id: "toolu_big", name: "ask_question", args: { prompt: "x".repeat(70_000) } },
    }, { directory });
    const bounded = await readAntigravitySessionWaitingState(sessionId, { directory, now: now + 1_000 });
    expect(bounded.state).toBe("waiting");

    // Expired marker is distinguished from active waiting and unreadable records.
    const expired = await readAntigravitySessionWaitingState(sessionId, { directory, now: now + ANTIGRAVITY_WAITING_TTL_MS + 1 });
    expect(expired).toEqual({ state: "expired" });

    // Oversized raw file on disk fails closed as unreadable.
    writeFileSync(join(directory, `${sessionId}.json`), JSON.stringify({ sessionId, status: "waiting", statusUpdatedAt: now, blob: "z".repeat(70_000) }));
    expect(await readAntigravitySessionWaitingState(sessionId, { directory, now })).toEqual({ state: "unreadable" });

    // Malformed JSON on disk fails closed as unreadable.
    writeFileSync(join(directory, `${sessionId}.json`), "{not-json");
    expect(await readAntigravitySessionWaitingState(sessionId, { directory, now })).toEqual({ state: "unreadable" });

    // Missing, invalid, or nonpositive statusUpdatedAt on a waiting marker fails closed as unreadable (never expired).
    for (const malformed of [
      { sessionId, status: "waiting", toolCall: { name: "ask_question" } },
      { sessionId, status: "waiting", statusUpdatedAt: 0 },
      { sessionId, status: "waiting", statusUpdatedAt: -100 },
      { sessionId, status: "waiting", statusUpdatedAt: "not-a-timestamp" },
    ]) {
      writeFileSync(join(directory, `${sessionId}.json`), JSON.stringify(malformed));
      expect(await readAntigravitySessionWaitingState(sessionId, { directory, now })).toEqual({ state: "unreadable" });
    }
  });
});
