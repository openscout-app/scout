import { describe, expect, test } from "bun:test";
import { parseAgentThreading, readAgentThreadPin, resolveAgentThreading } from "./agent-threading.ts";

describe("agent threading", () => {
  test("parses known values and rejects others", () => {
    expect(parseAgentThreading(" Fork ")).toBe("fork");
    expect(parseAgentThreading("off")).toBe("off");
    expect(parseAgentThreading("swarm")).toBeUndefined();
    expect(parseAgentThreading(true)).toBeUndefined();
  });

  test("conversation wins over agent, agent over default", () => {
    const agent = { metadata: { threading: "fork" } };
    expect(resolveAgentThreading({ conversation: { metadata: { threading: "off" } }, agent }))
      .toEqual({ value: "off", source: "conversation" });
    expect(resolveAgentThreading({ conversation: { metadata: {} }, agent }))
      .toEqual({ value: "fork", source: "agent" });
    expect(resolveAgentThreading({})).toEqual({ value: "off", source: "default" });
  });

  test("an unreadable conversation value falls through to the agent", () => {
    expect(resolveAgentThreading({ conversation: { metadata: { threading: "sometimes" } }, agent: { metadata: { threading: "fork" } } }))
      .toEqual({ value: "fork", source: "agent" });
  });

  test("reads a complete thread pin and refuses a partial one", () => {
    const pin = { agentId: "a", parentSessionId: "s", harness: "claude" as const, forkKey: "chn-1", parentConversationId: "dm", openedAt: 5 };
    expect(readAgentThreadPin({ agentThread: pin })).toEqual(pin);
    expect(readAgentThreadPin({ agentThread: { ...pin, harness: "codex" } })).toBeUndefined();
    expect(readAgentThreadPin({ agentThread: { ...pin, forkKey: " " } })).toBeUndefined();
    expect(readAgentThreadPin(undefined)).toBeUndefined();
  });
});
