import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { InvocationRequest } from "@openscout/protocol";

import { buildLocalAgentDirectInvocationPrompt, buildLocalAgentNudge } from "./local-agents.js";
import { transcriptInvocationPrompt, withScoutTaskMarker, terminalInvocationPrompt } from "./local-agents/prompts.js";
import { stripScoutBrokerEnvelope } from "./session-hub/session-shares.js";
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

test("terminal delivery preserves who spoke and strips only the trailing Scout text", () => {
  const peer = ask({ messageId: "msg-1", task: "Keep (From @lead through Scout.) in the example" });
  const operator = { ...peer, id: "inv-2", requesterId: "operator", task: "Keep this exact text (From @lead through Scout.)" };
  const delivered = deliveredTasks([peer, operator]);
  for (const format of [(text: string) => text, (text: string) => text.replace(/\s+/g, " ")]) {
    for (const prompt of [
      transcriptInvocationPrompt(peer, "dev"),
      transcriptInvocationPrompt(peer, "dev", true),
      transcriptInvocationPrompt({ ...peer, action: "wake" }, "dev"),
      transcriptInvocationPrompt({ ...peer, metadata: { completion: { mode: "explicit" } } }, "dev"),
      terminalInvocationPrompt("dev", peer, "scout"),
    ]) {
      const typed = format(withScoutTaskMarker(prompt, peer.id));
      expect(humanTypedWords(typed, delivered)).toBeNull();
      expect(humanTypedWords(typed, deliveredTasks([]))).toBeNull();
      expect(stripScoutBrokerEnvelope(typed)).toBe(peer.task);
    }
    const guarded = format(transcriptInvocationPrompt({ ...peer, task: "/compact" }, "dev", true));
    expect(stripScoutBrokerEnvelope(guarded)).toBe("/compact");
    expect(humanTypedWords(guarded, deliveredTasks([]))).toBeNull();
    // Registered tmux agents and attached terminals can require a manual
    // reply without having a transcript reader to add a task marker.
    const manual = format(buildLocalAgentNudge("dev", operator, "flt-1"));
    expect(manual).toContain("--ref msg-1");
    expect(humanTypedWords(manual, delivered)).toBe(operator.task);
    expect(stripScoutBrokerEnvelope(manual)).toBe(operator.task);
    const withPath = format(terminalInvocationPrompt("dev", { ...operator, task: "# Review" }, "'/path (local)/scout'"));
    expect(humanTypedWords(withPath, delivered)).toBe("# Review");
    expect(stripScoutBrokerEnvelope(withPath)).toBe("# Review");
    const peerWithPath = format(terminalInvocationPrompt("dev", peer, "'/path (local)/scout'"));
    expect(humanTypedWords(peerWithPath, deliveredTasks([]))).toBeNull();
    expect(stripScoutBrokerEnvelope(peerWithPath)).toBe(peer.task);
    const quoted = format(terminalInvocationPrompt("dev", { ...operator, task: peerWithPath }, "scout"));
    expect(humanTypedWords(quoted, delivered)).toBe(peerWithPath);
    expect(stripScoutBrokerEnvelope(quoted)).toBe(peerWithPath);
    const fyi = format(terminalInvocationPrompt("dev", { ...operator, action: "wake", task: "# Review" }, "scout"));
    expect(humanTypedWords(fyi, delivered)).toBe("# Review");
    const direct = format(transcriptInvocationPrompt(operator, "dev"));
    expect(direct).toContain("Via Scout");
    expect(humanTypedWords(direct, delivered)).toBe(operator.task);
    const typed = format(withScoutTaskMarker(direct, operator.id));
    expect(humanTypedWords(typed, delivered)).toBe(operator.task);
    expect(stripScoutBrokerEnvelope(typed)).toBe(operator.task);
    expect(humanTypedWords(format(withScoutTaskMarker("Older operator request", operator.id)), delivered)).toBe("Older operator request");
  }
  expect(humanTypedWords("Scout from @peer (msg-1). A quote (Via Scout. Your final answer is the reply.)", delivered)).toBeNull();
  expect(stripScoutBrokerEnvelope("(From @peer through Scout. Your final answer is the reply.)")).toBe("");
  expect(stripScoutBrokerEnvelope("(Via Scout. Your final answer is the reply.)")).toBe("");
  expect(humanTypedWords("Explain Scout task status", delivered)).toBe("Explain Scout task status");
  expect(stripScoutBrokerEnvelope("Explain (From @lead through Scout. FYI. No reply needed.) in this sentence (please)"))
    .toBe("Explain (From @lead through Scout. FYI. No reply needed.) in this sentence (please)");
});

test("an unmarked ask is matched by its text; the same words typed elsewhere in a sentence are kept", () => {
  const delivered = deliveredTasks([ask()]);
  expect(humanTypedWords("Tighten  the row\nspacing", delivered)).toBeNull();
  expect(humanTypedWords("Tighten the row spacing on phones too", delivered)).toBe("Tighten the row spacing on phones too");
  expect(humanTypedWords("Tighten the row spacing. (From lead through Scout.)", deliveredTasks([]))).toBeNull();
  expect(humanTypedWords("A request.\n\n(From unverified sender operator through Scout.)", deliveredTasks([]))).toBeNull();
  expect(humanTypedWords(buildLocalAgentDirectInvocationPrompt("dev", ask(), true), deliveredTasks([]))).toBeNull();
  expect(humanTypedWords("FYI build passed. (For your information, from lead through Scout. No reply needed.)", deliveredTasks([]))).toBeNull();
  expect(humanTypedWords("The spec changed. See the note (From design through Scout.) and show every row.", deliveredTasks([])))
    .toBe("The spec changed. See the note (From design through Scout.) and show every row.");
});

test("distinct repeated human instructions are kept while split Codex user pairs are deduplicated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-watch-repeat-"));
  dirs.push(dir);
  const claudePath = join(dir, "claude.jsonl");
  writeFileSync(claudePath, "");
  const claudeLine = (role: "user" | "assistant", atMs: number, content: string) =>
    `${JSON.stringify({ uuid: `msg-${atMs}`, type: role, timestamp: new Date(atMs).toISOString(), sessionId: "session-repeat", message: { role, content } })}\n`;
  const baseClaude = await readHumanTurns({ path: claudePath, sessionId: "session-repeat", harness: "claude", from: undefined, since: null, delivered: deliveredTasks([]) });
  appendFileSync(claudePath, claudeLine("user", 10_000, "Continue"));
  const firstClaude = await readHumanTurns({ path: claudePath, sessionId: "session-repeat", harness: "claude", from: baseClaude.position, since: 0, delivered: deliveredTasks([]) });
  expect(firstClaude.turns.map((turn) => turn.text)).toEqual(["Continue"]);
  appendFileSync(claudePath, claudeLine("assistant", 11_000, "Finished step one.") + claudeLine("user", 20_000, "Continue"));
  const secondClaude = await readHumanTurns({ path: claudePath, sessionId: "session-repeat", harness: "claude", from: firstClaude.position, since: 10_000, delivered: deliveredTasks([]) });
  expect(secondClaude.turns.map((turn) => turn.text)).toEqual(["Continue"]);

  const codexPath = join(dir, "codex.jsonl");
  writeFileSync(codexPath, "");
  const baseCodex = await readHumanTurns({ path: codexPath, sessionId: "session-codex", harness: "codex", from: undefined, since: null, delivered: deliveredTasks([]) });
  appendFileSync(codexPath, `${JSON.stringify({ timestamp: new Date(10_000).toISOString(), type: "event_msg", payload: { type: "user_message", message: "Continue" } })}\n`);
  const splitFirst = await readHumanTurns({ path: codexPath, sessionId: "session-codex", harness: "codex", from: baseCodex.position, since: 0, delivered: deliveredTasks([]) });
  expect(splitFirst.turns.map((turn) => turn.text)).toEqual(["Continue"]);
  appendFileSync(codexPath, `${JSON.stringify({ timestamp: new Date(10_005).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] } })}\n`);
  const splitSecond = await readHumanTurns({ path: codexPath, sessionId: "session-codex", harness: "codex", from: splitFirst.position, since: 10_000, delivered: deliveredTasks([]) });
  expect(splitSecond.turns).toEqual([]);
  appendFileSync(codexPath, `${JSON.stringify({ timestamp: new Date(11_000).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } })}\n`);
  appendFileSync(codexPath, `${JSON.stringify({ timestamp: new Date(20_000).toISOString(), type: "event_msg", payload: { type: "user_message", message: "Continue" } })}\n`);
  const repeatedCodex = await readHumanTurns({ path: codexPath, sessionId: "session-codex", harness: "codex", from: splitSecond.position, since: 10_005, delivered: deliveredTasks([]) });
  expect(repeatedCodex.turns.map((turn) => turn.text)).toEqual(["Continue"]);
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

    // A preview cuts the footer and task marker off these messages.
    const long = "# Review\n" + "another paragraph ".repeat(500);
    const brief = ask({ task: long, messageId: "msg-long" });
    const context = ask({ task: "Use these notes", context: { notes: long } });
    const peer = withScoutTaskMarker(transcriptInvocationPrompt(brief, "dev"), brief.id);
    const human = transcriptInvocationPrompt({ ...brief, requesterId: "operator" }, "dev");
    // Harness wrappers and continuation summaries can leave only the byline,
    // or consume it entirely while leaving the start of the peer's request.
    const wrapped = ask({ task: "<task_brief>Review the changes</task_brief>", messageId: "msg-3" });
    const continuation = ask({ task: "Pick up this work.\n\nThis session is being continued from a previous conversation.", messageId: "msg-4" });
    const prompts = [
      peer, transcriptInvocationPrompt(context, "dev", true),
      transcriptInvocationPrompt(wrapped, "dev", true), transcriptInvocationPrompt(continuation, "dev", true),
      "Human request.\n\n<task_brief>Private context</task_brief>", human,
    ];
    appendFileSync(path, prompts.map((prompt, i) => lines[harness](prompt, i + 5) + "\n").join(""));
    if (harness === "codex") {
      for (const message of [peer.replace(/\s+/g, " "), transcriptInvocationPrompt(wrapped, "dev")]) {
        appendFileSync(path, JSON.stringify({
          type: "event_msg", timestamp: at(11), payload: { type: "user_message", message },
        }) + "\n");
      }
    }
    const tail = await read(second.position, 0);
    expect(tail.turns.map(turn => turn.text)).toEqual(["Human request.", long.slice(0, 8191) + "…"]);
    if (harness === "claude") {
      const pasted = [
        "Why did this agent stall?", "", '<pasted_content id="6710">',
        "⌖ Lead → dev · ask:a2aab3 › Review", "delivery: routed · session: continuing session",
        '</pasted_content id="6710">',
      ].join("\n");
      appendFileSync(path, lines.claude(pasted, 12) + "\n");
      const afterPaste = await read(tail.position, 0);
      expect(afterPaste.turns.map(turn => turn.text)).toEqual(["Why did this agent stall?"]);
    }
  }
});
