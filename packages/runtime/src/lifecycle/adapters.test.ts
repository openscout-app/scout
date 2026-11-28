import { describe, expect, test } from "bun:test";
import { claudeAdapter } from "./adapters/claude.js";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { scoutAdapter } from "./adapters/scout.js";

describe("lifecycle adapters", () => {
  test("maps Claude points and bounds payloads", () => {
    const adapter = claudeAdapter("node");
    expect(Object.keys(adapter.points)).toHaveLength(8);
    expect(adapter.toEvent("promptSubmit", { session_id: "s", prompt: "x".repeat(2_100) })?.payload.text).toHaveLength(2_000);
    expect(adapter.toEvent("turnEnd", { session_id: "s", last_assistant_message: "x".repeat(20_001) })?.payload).toMatchObject({ truncated: true });
    expect(adapter.toEvent("turnEnd", {})).toBeNull();
  });
  test("Antigravity filters tool events and Scout includes task identity", () => {
    const adapter = antigravityAdapter("node");
    expect(adapter.toEvent("toolBefore", { conversationId: "s", toolCall: { name: "other" } })).toBeNull();
    expect(adapter.toEvent("toolBefore", { conversationId: "s", toolCall: { name: "read_file", args: { path: "a" } } })?.harness).toBe("antigravity");
    expect(adapter.toEvent("turnEnd", { conversationId: "s", lastAssistantMessage: "done" })).toMatchObject({ sessionId: "s", payload: { reply: "done" } });
    expect(scoutAdapter("node").toEvent("turnEnd", { session_id: "s", task_id: "t", flight_id: "f" })).toMatchObject({ taskId: "t", flightId: "f" });
  });
});
