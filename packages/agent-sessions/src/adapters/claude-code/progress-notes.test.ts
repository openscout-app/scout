import { describe, expect, test } from "bun:test";
import { createHistorySessionSnapshot } from "../../history.ts";
import type { AgentSessionStreamEvent } from "../../protocol/primitives.ts";
import { createClaudeCodeEventNormalizer } from "./normalizer.ts";
import { isProgressNote, writesProgressNotes } from "./progress-notes.ts";

const NOTE = "Both checks pass, so I'm committing next.  \n";

describe("which models write their notes as thinking", () => {
  test.each([
    ["claude-opus-5-5", true],
    ["claude-opus-5-6", true],
    ["claude-opus-5-6[1m]", true],
    ["us.anthropic.claude-sonnet-5-6", true],
    ["claude-fable-5", true],
    ["claude-mythos-5-2", true],
    ["claude-opus-6", true],
    ["claude-opus-5", false],
    ["claude-opus-4-8", false],
    ["claude-opus-4-5-20251101", false],
    ["claude-opus-4-20250514", false],
    ["claude-haiku-5-5", false],
    ["opus", false],
    [undefined, false],
  ])("%s: %s", (model, expected) => {
    expect(writesProgressNotes(model)).toBe(expected);
  });

  test("a block with no words is never a note", () => {
    expect(isProgressNote("claude-opus-5-6", " \n")).toBe(false);
    expect(isProgressNote("claude-opus-5-6", undefined)).toBe(false);
  });
});

const assistant = (model: string, thinking: string) => ({
  type: "assistant",
  message: {
    id: "msg-1",
    role: "assistant",
    model,
    content: [
      { type: "thinking", thinking: "", signature: "x" },
      { type: "thinking", thinking, signature: "y" },
      { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status" } },
    ],
    stop_reason: "tool_use",
  },
});
const stream = (model: string) => [
  { type: "message_start", message: { id: "msg-1", model } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "Both checks " } },
  { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "pass." } },
  { type: "content_block_stop", index: 1 },
].map((event) => ({ type: "stream_event", event }));

/** [type, text] of every textual block, however it was read. */
function fromHistory(records: object[]): [string, string][] {
  const { snapshot } = createHistorySessionSnapshot({
    path: "/tmp/notes.jsonl",
    adapterType: "claude-code",
    baseTimestampMs: 0,
    content: [
      { type: "system", subtype: "init", session_id: "s", model: "opus" },
      { type: "user", message: { role: "user", content: "go" } },
      ...records,
    ].map((record) => JSON.stringify(record)).join("\n"),
  });
  return snapshot.turns.flatMap((turn) => turn.blocks).map(({ block }) => block)
    .flatMap((block) => (block.type === "text" || block.type === "reasoning" ? [[block.type, block.text] as [string, string]] : []));
}

function fromLive(records: object[]): [string, string][] {
  let id = 0;
  const normalizer = createClaudeCodeEventNormalizer(
    { sessionId: "s", now: () => new Date(0).toISOString(), nextId: (kind) => `${kind}-${++id}` },
    { model: "opus" },
  );
  const events: AgentSessionStreamEvent[] = [];
  normalizer.ingest({ source: "adapter_control", sequence: 0, event: "prompt_accepted", turnId: "turn-1" });
  for (const [sequence, payload] of records.entries()) {
    events.push(...normalizer.ingest({ source: "harness", sequence: sequence + 1, payload }));
  }
  const blocks = new Map<string, [string, string]>();
  const ended: string[] = [];
  for (const event of events) {
    if (event.event === "block:start" && (event.block.type === "text" || event.block.type === "reasoning")) blocks.set(event.block.id, [event.block.type, ""]);
    if (event.event === "block:delta") blocks.get(event.blockId)![1] += event.text;
    if (event.event === "block:end" && blocks.has(event.blockId)) ended.push(event.blockId);
  }
  expect(ended.toSorted()).toEqual([...blocks.keys()].toSorted());
  return [...blocks.values()];
}

describe("a note reads as a message, reasoning as reasoning", () => {
  test("from a transcript", () => {
    expect(fromHistory([assistant("claude-opus-5-6", NOTE)])).toEqual([["reasoning", ""], ["text", NOTE]]);
    expect(fromHistory([assistant("claude-opus-4-8", NOTE)])).toEqual([["reasoning", ""], ["reasoning", NOTE]]);
  });

  test("from a stream in history: the block opens as thinking and goes on as a note", () => {
    expect(fromHistory(stream("claude-opus-5-6"))).toEqual([["reasoning", ""], ["reasoning", ""], ["text", "Both checks pass."]]);
    expect(fromHistory(stream("claude-opus-4-8"))).toEqual([["reasoning", ""], ["reasoning", "Both checks pass."]]);
  });

  test("from a live stream, whose session only knows the alias", () => {
    expect(fromLive(stream("claude-opus-5-6"))).toEqual([["reasoning", ""], ["reasoning", ""], ["text", "Both checks pass."]]);
    expect(fromLive(stream("claude-opus-4-8"))).toEqual([["reasoning", ""], ["reasoning", "Both checks pass."]]);
  });
});

test("the rule is Claude Code's own: Pi on the same model keeps its thinking as reasoning", () => {
  const { snapshot } = createHistorySessionSnapshot({
    path: "/tmp/pi.jsonl",
    adapterType: "pi",
    baseTimestampMs: 0,
    content: [
      { type: "session", id: "pi-1", cwd: "/repo", timestamp: "2026-12-21T12:00:00.000Z" },
      { type: "message", id: "u", timestamp: "2026-12-21T12:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "go" }] } },
      { type: "message", id: "a", timestamp: "2026-12-21T12:00:02.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-6", content: [{ type: "thinking", thinking: NOTE }] } },
    ].map((record) => JSON.stringify(record)).join("\n"),
  });
  expect(snapshot.turns.flatMap((turn) => turn.blocks).map(({ block }) => block.type)).toEqual(["reasoning"]);
});
