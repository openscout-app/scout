import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InvocationRequest } from "@openscout/protocol";

import { buildLocalAgentDirectInvocationPrompt } from "./local-agents.js";
import { deliveredTasks, humanTypedWords, readHumanTurns } from "./watch-turns.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ask = (extra: Partial<InvocationRequest> = {}): InvocationRequest => ({
  id: "inv-1", requesterId: "lead", requesterNodeId: "node", targetAgentId: "dev", action: "execute", task: "Tighten the row spacing",
  ensureAwake: true, stream: false, createdAt: 1, ...extra,
});

test("the prompt Scout builds for an ask is not a person's words", () => {
  const invocation = ask();
  const prompt = buildLocalAgentDirectInvocationPrompt("dev", invocation);
  expect(prompt).toContain("Tighten the row spacing");
  expect(humanTypedWords(prompt, deliveredTasks([invocation]))).toBeNull();
  // Also when the runtime has already let go of the ask.
  expect(humanTypedWords(prompt, deliveredTasks([]))).toBeNull();
});

test("an unmarked ask is matched by its text; the same words typed elsewhere in a sentence are kept", () => {
  const delivered = deliveredTasks([ask()]);
  expect(humanTypedWords("Tighten  the row\nspacing", delivered)).toBeNull();
  expect(humanTypedWords("Tighten the row spacing on phones too", delivered)).toBe("Tighten the row spacing on phones too");
});

test("reads only what was appended, once, from Claude and Codex transcripts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-watch-turns-"));
  dirs.push(dir);
  const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const lines = {
    claude: (text: string, second: number) => JSON.stringify({ type: "user", timestamp: at(second), sessionId: "session-abc", message: { role: "user", content: text } }),
    codex: (text: string, second: number) => JSON.stringify({ timestamp: at(second), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
  };
  for (const harness of ["claude", "codex"] as const) {
    const path = join(dir, `${harness}.jsonl`);
    writeFileSync(path, `${lines[harness]("Before the watcher", 1)}\n`);
    const read = (from: Parameters<typeof readHumanTurns>[0]["from"], since: number | null) =>
      readHumanTurns({ path, sessionId: "session-abc", harness, from, since, delivered: deliveredTasks([ask()]) });
    const baseline = await read(undefined, null);
    expect(baseline.turns).toEqual([]);

    // The last line is still being written, so it waits.
    const half = lines[harness]("Then ship it", 4);
    appendFileSync(path, `${lines[harness]("Tighten the row spacing", 2)}\n${lines[harness]("Show everything", 3)}\n${half.slice(0, 30)}`);
    const first = await read(baseline.position, 0);
    expect(first.turns.map((turn) => turn.text)).toEqual(["Show everything"]);
    appendFileSync(path, `${half.slice(30)}\n`);
    const second = await read(first.position, 0);
    expect(second.turns.map((turn) => turn.text)).toEqual(["Then ship it"]);
    expect((await read(second.position, 0)).turns).toEqual([]);
  }
});
