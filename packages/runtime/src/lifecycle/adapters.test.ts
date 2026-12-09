import { describe, expect, test } from "bun:test";
import { claudeAdapter } from "./adapters/claude.js";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { scoutAdapter } from "./adapters/scout.js";

describe("lifecycle adapters", () => {
  test("maps Claude points and bounds payloads", () => {
    const adapter = claudeAdapter("node");
    expect(Object.keys(adapter.points)).toHaveLength(12);
    expect(adapter.toEvent("promptSubmit", { session_id: "s", prompt: "x".repeat(2_100) })?.payload.text).toHaveLength(2_000);
    expect(adapter.toEvent("turnEnd", { session_id: "s", last_assistant_message: "x".repeat(20_001) })?.payload).toMatchObject({ truncated: true });
    expect(adapter.toEvent("turnEnd", {})).toBeNull();
  });
  test("maps the Claude failure, subagent start, and after-compact points", () => {
    const adapter = claudeAdapter("node");
    expect(adapter.points).toMatchObject({ toolFailed: "PostToolUseFailure", turnFailed: "StopFailure", subagentStart: "SubagentStart", compactAfter: "PostCompact" });
    expect(adapter.toEvent("turnFailed", { session_id: "s", error: "rate_limit" })?.payload).toEqual({ error: "rate_limit" });
    expect(adapter.toEvent("turnFailed", { session_id: "s", error: { type: "overloaded" } })?.payload.error).toBe('{"type":"overloaded"}');
    expect(adapter.toEvent("toolFailed", { session_id: "s", tool_name: "Bash", error: "x".repeat(2_100) })?.payload).toMatchObject({ tool: "Bash" });
    expect(adapter.toEvent("toolFailed", { session_id: "s", tool_name: "Bash", error: "x".repeat(2_100) })?.payload.error).toHaveLength(2_000);
    expect(adapter.toEvent("subagentStart", { session_id: "s", agent_id: "a1", agent_type: "Explore" })?.payload).toEqual({ agentId: "a1", agentType: "Explore" });
    expect(adapter.toEvent("compactAfter", { session_id: "s", trigger: "auto" })?.payload).toEqual({ trigger: "auto" });
  });
  test("Antigravity filters tool events and Scout includes task identity", () => {
    const adapter = antigravityAdapter("node");
    expect(adapter.toEvent("toolBefore", { conversationId: "s", toolCall: { name: "other" } })).toBeNull();
    expect(adapter.toEvent("toolBefore", { conversationId: "s", toolCall: { name: "read_file", args: { path: "a" } } })?.harness).toBe("antigravity");
    expect(adapter.toEvent("turnEnd", { conversationId: "s", lastAssistantMessage: "done" })).toMatchObject({ sessionId: "s", payload: { reply: "done" } });
    expect(scoutAdapter("node").toEvent("turnEnd", { session_id: "s", task_id: "t", flight_id: "f" })).toMatchObject({ taskId: "t", flightId: "f" });
  });
});
