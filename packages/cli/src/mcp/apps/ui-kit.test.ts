import { describe, expect, test } from "bun:test";
import { esc, harnessKey, harnessName } from "./ui-kit";

describe("ui-kit", () => {
  test("folds harness aliases to one key and names it", () => {
    expect(harnessKey("claude-code")).toBe("claude");
    expect(harnessKey("xAI")).toBe("grok");
    expect(harnessKey("grok-acp")).toBe("grok");
    expect(harnessKey("grok_acp")).toBe("grok");
    expect(harnessKey("grok-acp/grok-4.7")).toBe("grok");
    expect(harnessKey("kimi-code")).toBe("kimi");
    expect(harnessKey("opencode-acp")).toBe("opencode");
    expect(harnessKey("cursor-acp")).toBe("cursor");
    expect(harnessKey("openai")).toBe("codex");
    expect(harnessKey("unknown-harness")).toBeNull();
    expect(harnessKey("flue")).toBeNull();
    expect(harnessName("claude")).toBe("Claude Code");
    expect(harnessName("mystery")).toBe("mystery");
  });

  test("escapes markup", () => {
    expect(esc('<a href="x">&</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    expect(esc(null)).toBe("");
  });
});
