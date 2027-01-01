import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateLifecycleHook } from "./scout-lifecycle.mjs";

describe("scout-lifecycle multi-dialect hook", () => {
  test("injects newly-settled flight receipts once on Antigravity PreInvocation and Cursor postToolUse", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "scout-hook-seen-"));
    try {
      const fetchFlights = async () => ({
        flights: [
          {
            id: "flt-done-1",
            state: "completed",
            targetAgentId: "reviewer",
            summary: "LGTM with 1 note",
            metadata: { replyToSessionId: "conv-1" },
          },
        ],
      });

      const first = await evaluateLifecycleHook(
        { hookEventName: "PreInvocation", conversationId: "conv-1" },
        { explicitHarness: "antigravity", fetchFlights, seenCacheDir: cacheDir },
      );
      expect((first as any).injectSteps?.[0]?.systemMessage?.systemMessage).toContain("flt-done-1");

      // Second PreInvocation in the same conversation does not re-inject the same settled flight.
      const second = await evaluateLifecycleHook(
        { hookEventName: "PreInvocation", conversationId: "conv-1" },
        { explicitHarness: "antigravity", fetchFlights, seenCacheDir: cacheDir },
      );
      expect(second).toEqual({});

      // Cursor dialect: postToolUse emits additional_context & stop emits followup_message; beforeSubmitPrompt is skipped.
      const cursorSkipped = await evaluateLifecycleHook(
        { hook_event_name: "beforeSubmitPrompt", session_id: "cur-1" },
        { explicitHarness: "cursor", fetchFlights, seenCacheDir: cacheDir },
      );
      expect(cursorSkipped).toEqual({});

      const cursorStop = await evaluateLifecycleHook(
        { hook_event_name: "stop", session_id: "cur-1" },
        {
          explicitHarness: "cursor",
          seenCacheDir: cacheDir,
          fetchFlights: async () => ({
            flights: [{ id: "flt-cur-live", state: "running", metadata: { cursorSessionId: "cur-1" } }],
          }),
        },
      );
      expect(cursorStop).toEqual({
        followup_message: expect.stringContaining("flt-cur-live"),
      });
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test("handles Copilot initialPrompt skip, userPromptTransformed, Grok shutdown skip, and Kimi single-Stop guard", async () => {
    const activeFetch = async () => ({
      flights: [{ id: "flt-active", state: "running", metadata: { requesterSessionId: "s-1" } }],
    });

    // Copilot skips sessionStart when initialPrompt is present so context isn't lost on resume.
    expect(
      await evaluateLifecycleHook(
        { hookEventName: "sessionStart", sessionId: "s-1", initialPrompt: "fix bug" },
        { explicitHarness: "copilot", fetchFlights: activeFetch },
      ),
    ).toEqual({});

    // Grok ignores Stop when reason !== "end_turn" (e.g. channel_closed).
    expect(
      await evaluateLifecycleHook(
        { hook_event_name: "Stop", session_id: "s-1", reason: "channel_closed" },
        { explicitHarness: "grok", fetchFlights: activeFetch },
      ),
    ).toEqual({});

    // Kimi answers Stop with permissionDecision: "deny", and skips when stop_hook_active is true.
    const kimiStop = await evaluateLifecycleHook(
      { hook_event_name: "Stop", session_id: "s-1", stop_hook_active: false },
      { explicitHarness: "kimi", fetchFlights: activeFetch },
    );
    expect(kimiStop).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "Stop",
        permissionDecision: "deny",
      },
    });
    expect(
      await evaluateLifecycleHook(
        { hook_event_name: "Stop", session_id: "s-1", stop_hook_active: true },
        { explicitHarness: "kimi", fetchFlights: activeFetch },
      ),
    ).toEqual({});
  });
});
