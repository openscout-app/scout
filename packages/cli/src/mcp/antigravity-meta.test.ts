import { describe, expect, test } from "bun:test";
import {
  extractAntigravityConversationIdFromMeta,
  extractAntigravityRootConversationIdFromMeta,
  resolveMcpReplyToRootSessionId,
  resolveMcpReplyToSessionHarness,
  resolveMcpReplyToSessionId,
} from "./helpers.ts";

const CHILD_UUID = "4037239e-e55f-40ee-9907-186ccc921940";
const ROOT_UUID = "11111111-1111-4111-8111-111111111111";

describe("Antigravity MCP _meta conversation id extraction", () => {
  test("extracts valid UUID conversation_id and preserves root_conversation_id separately", () => {
    const meta = {
      "antigravity.google/conversation_id": CHILD_UUID,
      "antigravity.google/root_conversation_id": ROOT_UUID,
    };
    expect(extractAntigravityConversationIdFromMeta(meta)).toBe(CHILD_UUID);
    expect(extractAntigravityRootConversationIdFromMeta(meta)).toBe(ROOT_UUID);

    expect(
      extractAntigravityConversationIdFromMeta({
        "antigravity.google/root_conversation_id": ROOT_UUID,
      }),
    ).toBe(ROOT_UUID);

    expect(extractAntigravityConversationIdFromMeta({})).toBeUndefined();
  });

  test("rejects non-UUID strings from MCP _meta", () => {
    expect(
      extractAntigravityConversationIdFromMeta({
        "antigravity.google/conversation_id": "not-a-uuid; rm -rf /",
      }),
    ).toBeUndefined();
    expect(
      extractAntigravityRootConversationIdFromMeta({
        "antigravity.google/root_conversation_id": "arbitrary-id",
      }),
    ).toBeUndefined();
  });

  test("resolves replyToSessionId and antigravity harness from MCP _meta for local callers", () => {
    const meta = { "antigravity.google/conversation_id": CHILD_UUID };
    const sessionId = resolveMcpReplyToSessionId(undefined, {}, meta, { allowMeta: true });
    expect(sessionId).toBe(CHILD_UUID);
    expect(resolveMcpReplyToSessionHarness(sessionId, {}, meta, { allowMeta: true })).toBe("antigravity");
  });

  test("blocks MCP _meta capture when allowMeta is false (remote mesh principals)", () => {
    const meta = { "antigravity.google/conversation_id": CHILD_UUID };
    expect(resolveMcpReplyToSessionId(undefined, {}, meta, { allowMeta: false })).toBeUndefined();
    expect(resolveMcpReplyToSessionHarness(CHILD_UUID, {}, meta, { allowMeta: false })).toBeUndefined();
  });

  test("preserves explicit env session identity over MCP _meta", () => {
    const env = { CODEX_THREAD_ID: "codex-thread-99" };
    const meta = { "antigravity.google/conversation_id": CHILD_UUID };
    const sessionId = resolveMcpReplyToSessionId(undefined, env, meta, { allowMeta: true });
    expect(sessionId).toBe("codex-thread-99");
    expect(resolveMcpReplyToSessionHarness(sessionId, env, meta, { allowMeta: true })).toBe("codex");
  });

  test("does not claim antigravity harness when an unrelated explicit replyToSessionId is passed", () => {
    const meta = { "antigravity.google/conversation_id": CHILD_UUID };
    const sessionId = resolveMcpReplyToSessionId("custom-session-id", {}, meta, { allowMeta: true });
    expect(sessionId).toBe("custom-session-id");
    expect(resolveMcpReplyToSessionHarness(sessionId, {}, meta, { allowMeta: true })).toBeUndefined();
  });

  test("resolves distinct root conversation id for local antigravity callers only", () => {
    const meta = {
      "antigravity.google/conversation_id": CHILD_UUID,
      "antigravity.google/root_conversation_id": ROOT_UUID,
    };
    expect(resolveMcpReplyToRootSessionId(CHILD_UUID, "antigravity", {}, meta, { allowMeta: true })).toBe(ROOT_UUID);
    expect(resolveMcpReplyToRootSessionId(ROOT_UUID, "antigravity", {}, meta, { allowMeta: true })).toBeUndefined();
    expect(resolveMcpReplyToRootSessionId(CHILD_UUID, "codex", {}, meta, { allowMeta: true })).toBeUndefined();
    expect(resolveMcpReplyToRootSessionId(CHILD_UUID, "antigravity", {}, meta, { allowMeta: false })).toBeUndefined();
    expect(
      resolveMcpReplyToRootSessionId(
        CHILD_UUID,
        "antigravity",
        { ANTIGRAVITY_CONVERSATION_ID: CHILD_UUID, ANTIGRAVITY_ROOT_CONVERSATION_ID: ROOT_UUID },
        undefined,
        { allowMeta: false },
      ),
    ).toBe(ROOT_UUID);
    // Env-selected child A must NEVER inherit metadata root from child B
    expect(
      resolveMcpReplyToRootSessionId(
        CHILD_UUID,
        "antigravity",
        { ANTIGRAVITY_CONVERSATION_ID: CHILD_UUID },
        {
          "antigravity.google/conversation_id": "22222222-2222-4222-8222-222222222222",
          "antigravity.google/root_conversation_id": ROOT_UUID,
        },
        { allowMeta: true },
      ),
    ).toBeUndefined();
  });
});
