import { describe, expect, test } from "bun:test";
import {
  extractAntigravityConversationIdFromMeta,
  resolveMcpReplyToSessionHarness,
  resolveMcpReplyToSessionId,
} from "./helpers.ts";

describe("Antigravity MCP _meta conversation id extraction", () => {
  test("extracts antigravity.google/conversation_id and falls back to root_conversation_id", () => {
    expect(
      extractAntigravityConversationIdFromMeta({
        "antigravity.google/conversation_id": "4037239e-e55f-40ee-9907-186ccc921940",
        "antigravity.google/root_conversation_id": "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("4037239e-e55f-40ee-9907-186ccc921940");

    expect(
      extractAntigravityConversationIdFromMeta({
        "antigravity.google/root_conversation_id": "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("11111111-1111-4111-8111-111111111111");

    expect(extractAntigravityConversationIdFromMeta({})).toBeUndefined();
  });

  test("resolves replyToSessionId and antigravity harness from MCP _meta when env has no session", () => {
    const meta = {
      "antigravity.google/conversation_id": "4037239e-e55f-40ee-9907-186ccc921940",
    };
    const sessionId = resolveMcpReplyToSessionId(undefined, {}, meta);
    expect(sessionId).toBe("4037239e-e55f-40ee-9907-186ccc921940");
    expect(resolveMcpReplyToSessionHarness(sessionId, {}, meta)).toBe("antigravity");
  });

  test("preserves explicit env session identity over MCP _meta", () => {
    const env = { CODEX_THREAD_ID: "codex-thread-99" };
    const meta = {
      "antigravity.google/conversation_id": "4037239e-e55f-40ee-9907-186ccc921940",
    };
    const sessionId = resolveMcpReplyToSessionId(undefined, env, meta);
    expect(sessionId).toBe("codex-thread-99");
    expect(resolveMcpReplyToSessionHarness(sessionId, env, meta)).toBe("codex");
  });

  test("does not claim antigravity harness when an unrelated explicit replyToSessionId is passed", () => {
    const meta = {
      "antigravity.google/conversation_id": "4037239e-e55f-40ee-9907-186ccc921940",
    };
    const sessionId = resolveMcpReplyToSessionId("custom-session-id", {}, meta);
    expect(sessionId).toBe("custom-session-id");
    expect(resolveMcpReplyToSessionHarness(sessionId, {}, meta)).toBeUndefined();
  });
});
