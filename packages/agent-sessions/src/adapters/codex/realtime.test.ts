import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistorySessionSnapshot } from "../../history.js";
import { applySessionStreamEvent, type SessionState } from "../../state.js";
import { readTaskTail } from "../../task-tail.js";
import { codexEventInventoryAdapter } from "./event-inventory.js";
import { createCodexEventNormalizer } from "./normalizer.js";

const markdown = "::codex-realtime-inline{}\n**Plan**";
const code = "~~~text\n[STATUS] example\n::codex-realtime-inline{}\n~~~\n> [COMPLETE] quoted";
const handoff = "<realtime_delegation><input>Plan it</input><transcript_delta>context</transcript_delta></realtime_delegation>";
const voice = (type: string, fields = {}) => ({ type: "realtime_item", payload: { type, id: type, realtime_session_id: "v", ...fields } });
const event = (type: string, fields = {}) => ({ type: "event_msg", payload: { type, ...fields } });
const message = (role: string, text: string, id: string) => ({
  type: "response_item", payload: { type: "message", id, role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});
const user = voice("transcript_segment", { id: "u", role: "user", text: "Plan it" });
const answer = voice("frame", { id: "a", channels: { voice_transcript: { role: "assistant", text: "Sure" } } });
const promotion = voice("bem_item_promoted", { turn_id: "t", item_id: "m", presentation: { type: "inline_markdown" } });
const jsonl = (records: object[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";
const history = (content: string) => createHistorySessionSnapshot({ path: "rollout.jsonl", adapterType: "codex", content });
const blocks = (state: SessionState) => state.turns.flatMap(turn => turn.blocks.map(({ block }) =>
  block.type === "text" || block.type === "reasoning" ? [block.type, block.text] : [block.type]));

test("mixed rollout and task tail interleave speech, promoted Markdown and ordinary messages", () => {
  const content = jsonl([
    { type: "session_meta", payload: { id: "fixture" } },
    message("assistant", "[STATUS] typed", "before"),
    voice("realtime_session_started"), user, user,
    event("task_started", { turn_id: "t" }),
    voice("turn_input_accepted", { input_item_id: "i", source_event_ids: ["u"], turn_id: "t", input: handoff }),
    message("user", handoff, "i"), event("user_message", { message: handoff }),
    message("assistant", "[STATUS] checking", "s"),
    { type: "response_item", payload: { type: "function_call", call_id: "cmd", name: "shell", arguments: "{}" } },
    answer, answer, promotion,
    event("agent_message", { message: "[COMPLETE]\n" + markdown }),
    message("assistant", "[COMPLETE]\n" + markdown, "m"),
    message("assistant", "[COMPLETE] saved", "c"),
    message("assistant", code, "example"),
    message("user", "Plan it", "typed"), message("assistant", "[COMPLETE] typed", "after"),
    event("task_complete"), voice("realtime_session_closed", { outcome: "ended" }),
  ]);
  const { snapshot, skippedLineCount } = history(content);
  expect(skippedLineCount).toBe(0);
  expect(snapshot.messages?.map(m => [m.id, m.text])).toEqual([["u", "Plan it"], ["typed", "Plan it"]]);
  expect(blocks(snapshot)).toEqual([
    ["text", "[STATUS] typed"], ["reasoning", "checking"], ["action"], ["text", "Sure"],
    ["text", "**Plan**"], ["reasoning", "saved"], ["text", code], ["text", "[COMPLETE] typed"],
  ]);
  const dir = mkdtempSync(join(tmpdir(), "voice-tail-"));
  try {
    const path = join(dir, "rollout.jsonl");
    writeFileSync(path, content);
    expect(readTaskTail({ path, adapterType: "codex" }).messages.map(m => m.text)).toEqual([
      "[STATUS] typed", "Plan it", "Sure", "**Plan**", code, "Plan it", "[COMPLETE] typed",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing boundaries and unsupported speech or promotions retain recoverable messages", () => {
  const unknown = voice("new_kind");
  const unsupported = voice("bem_item_promoted", { item_id: "m", turn_id: "t", presentation: { type: "future" } });
  const invalid = voice("frame", { channels: { voice_transcript: { role: "other", text: "unattributed" } } });
  const semantic = (row: object) => codexEventInventoryAdapter.extract(row as Record<string, unknown>, { filePath: "", lineNumber: 1 })[0]?.semanticType;
  expect([user, answer, promotion, unknown, unsupported, invalid].map(semantic))
    .toEqual(["prompt", "agent_response", "artifact", "unknown", "unknown", "unknown"]);
  const { snapshot, skippedLineCount } = history(jsonl([
    unknown, invalid, unsupported, voice("session_input_saved", { source_event_ids: ["missing"], input_item_id: "i" }),
    message("user", handoff, "i"), message("assistant", markdown, "m"),
    answer, voice("frame", { ...answer.payload, id: "again" }),
    message("user", "typed", "typed"), message("assistant", "[STATUS] a literal", "a2"),
  ]));
  expect(skippedLineCount).toBe(3);
  expect(snapshot.messages?.map(m => m.text)).toEqual(["Plan it", "typed"]);
  expect(blocks(snapshot)).toEqual([["text", markdown], ["text", "Sure"], ["text", "Sure"], ["text", "[STATUS] a literal"]]);
});

test("live canonical and mirrored deltas seal once, preserve work and hide split control prefixes", () => {
  let sequence = 0;
  const normalizer = createCodexEventNormalizer({
    sessionId: "test", now: () => "2026-01-01T00:00:00Z", nextId: () => String(sequence),
  });
  const state: SessionState = { session: normalizer.getSession(), turns: [] };
  const send = (method: string, params: object) => {
    const events = normalizer.ingest({ source: "harness", sequence: sequence++, payload: { method, params } });
    for (const event of events) applySessionStreamEvent(state, event);
    return events;
  };
  const complete = (item: object) => send("thread/realtime/item/completed", { item });
  const segment = { type: "transcriptSegment", realtimeSessionId: "v", role: "user", id: "u", text: "" };
  send("thread/realtime/item/started", { item: segment });
  send("thread/realtime/item/transcript/delta", { itemId: "u", delta: "Plan" });
  send("thread/realtime/transcript/done", { role: "user", text: "Plan it" });
  complete({ ...segment, text: "Plan it" });
  send("turn/started", { turn: { id: "t" } });
  complete({ type: "turnInputAccepted", turnId: "t", inputItemId: "i", sourceEventIds: ["u"] });
  send("item/completed", { turnId: "t", item: { type: "userMessage", id: "i", content: [{ text: handoff }] } });
  const frame = { type: "frame", id: "a", realtimeSessionId: "v", channels: { voice_transcript: { role: "assistant", text: "" } } };
  send("thread/realtime/item/started", { item: frame });
  send("thread/realtime/item/transcript/delta", { itemId: "a", delta: "Sir" });
  const final = { ...frame, channels: { voice_transcript: { role: "assistant", text: "Sure" } } };
  complete(final);
  complete(final);
  const agent = (id: string, text: string) => ({ turnId: "t", item: { type: "agentMessage", id, text } });
  send("item/started", agent("m", ""));
  for (const delta of ["[CO", "MPLETE] ::codex-real", "time-inline{}\n**Plan**"]) {
    expect(send("item/agentMessage/delta", { turnId: "t", itemId: "m", delta })).toEqual([]);
  }
  complete({ type: "bemItemPromoted", itemId: "m", turnId: "t", presentation: { type: "inlineMarkdown" } });
  send("item/completed", agent("m", "[COMPLETE] " + markdown));
  send("item/completed", agent("s", "[STATUS] checking"));
  send("item/completed", agent("code", code));
  send("turn/completed", { turn: { id: "t", status: "completed" } });
  send("thread/realtime/closed", {});
  send("thread/realtime/transcript/delta", { role: "assistant", delta: "Go" });
  send("thread/realtime/transcript/done", { role: "assistant", text: "Good" });
  send("item/completed", { ...agent("typed", "[COMPLETE] typed"), turnId: "typed" });
  send("item/completed", { turnId: "typed", item: { id: "key", type: "userMessage", content: [{ type: "text", text: "Plan it" }] } });
  expect(state.messages?.map(m => [m.id, m.text])).toEqual([["u", "Plan it"], ["key", "Plan it"]]);
  expect(blocks(state)).toEqual([
    ["text", "Sure"], ["text", "**Plan**"], ["reasoning", "checking"], ["text", code],
    ["text", "Good"], ["text", "[COMPLETE] typed"],
  ]);
  expect(state.turns.find(t => t.id === "t")?.status).toBe("completed");
});
