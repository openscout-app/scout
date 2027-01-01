import { describe, expect, test } from "bun:test";
import {
  buildHarnessNewSessionLink,
  buildHarnessOpenSessionUrl,
  extractCustomLinkScheme,
  harnessWakesIdle,
} from "./harness-links.js";

describe("harness-links", () => {
  test("builds per-session deep links for Codex and Claude and refuses unsafe schemes or IDs", () => {
    expect(buildHarnessOpenSessionUrl("codex", "01967f33-aaaa-7bbb-8ccc-1234567890ab")).toBe(
      "codex://threads/01967f33-aaaa-7bbb-8ccc-1234567890ab",
    );
    expect(buildHarnessOpenSessionUrl("claude-code", "sess_42")).toBe("claude://resume?session=sess_42");
    expect(buildHarnessOpenSessionUrl("antigravity", "conv-1")).toBeNull();
    expect(buildHarnessOpenSessionUrl("codex", "../etc/passwd")).toBeNull();
    expect(extractCustomLinkScheme("https://evil.example/x")).toBeNull();
    expect(extractCustomLinkScheme("javascript://x")).toBeNull();
    expect(extractCustomLinkScheme("codex://threads/1")).toBe("codex");
  });

  test("builds pre-filled new-session links with maxChars enforcement and slash-command prefix guard", () => {
    const claudeDesktop = buildHarnessNewSessionLink({
      harness: "claude",
      prompt: "/review check layout alignment",
    });
    expect(claudeDesktop.ok).toBe(true);
    if (claudeDesktop.ok) {
      expect(claudeDesktop.scheme).toBe("claude");
      expect(decodeURIComponent(claudeDesktop.url.split("?q=")[1]!)).toBe(
        "Scout · /review check layout alignment",
      );
    }

    const claudeTerminal = buildHarnessNewSessionLink({
      harness: "claude",
      linkId: "terminal",
      prompt: "x".repeat(5_001),
    });
    expect(claudeTerminal).toEqual({
      ok: false,
      code: "too_large",
      maxChars: 5_000,
    });

    const codexNew = buildHarnessNewSessionLink({
      harness: "codex",
      leadContext: "Scout Show · Hero redesign",
      prompt: "Tighten the header spacing.",
    });
    expect(codexNew.ok).toBe(true);
    if (codexNew.ok) {
      expect(codexNew.url).toStartWith("codex://new?prompt=");
      expect(decodeURIComponent(codexNew.url.split("?prompt=")[1]!)).toContain(
        "Scout Show · Hero redesign\n\nTighten the header spacing.",
      );
    }
  });

  test("reports honest wakesIdle capabilities across harnesses", () => {
    expect(harnessWakesIdle("codex").wakesIdle).toBe(true);
    expect(harnessWakesIdle("claude", { hasLiveChannel: false }).wakesIdle).toBe(false);
    expect(harnessWakesIdle("claude", { hasLiveChannel: true }).wakesIdle).toBe(true);
    expect(harnessWakesIdle("antigravity", { hasSidecarBridge: true }).wakesIdle).toBe(true);
    expect(harnessWakesIdle("antigravity", { hasSidecarBridge: false }).wakesIdle).toBe(false);
    expect(harnessWakesIdle("gemini").wakesIdle).toBe(false);
  });
});
