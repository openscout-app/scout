import { describe, expect, test } from "bun:test";
import { classifyHarnessPrompt, projectHarnessPromptText } from "@openscout/agent-sessions/prompt-classifiers";
import { classifyClaudeCodePrompt } from "@openscout/agent-sessions/adapters/claude-code/prompt-markup";
import { classifyCodexPrompt } from "@openscout/agent-sessions/adapters/codex/prompt-markup";
import { classifiedPrompt, compactClassifiedPrompt, promptHeadline, type ClassifiedPrompt } from "@openscout/agent-sessions";
import { promptHeadline as clientHeadline } from "@openscout/agent-sessions/client";

describe("public prompt contract", () => {
  test("all three classifier subpaths resolve and agree on operator words", () => {
    const input = "<system-reminder>context</system-reminder>\nFix the sidebar sort";
    const classified: ClassifiedPrompt = classifyClaudeCodePrompt(input);
    expect(classifyHarnessPrompt(" Claude-Code ", input)).toEqual(classified);
    expect(classifyHarnessPrompt("codex", "Fix the sidebar sort")).toEqual(classifyCodexPrompt("Fix the sidebar sort"));
    expect(promptHeadline(classified)).toBe("Fix the sidebar sort");
    expect(projectHarnessPromptText("claude", input)).toBe("Fix the sidebar sort");
    expect(projectHarnessPromptText("claude", input, { meta: true })).toBe("");
    expect(projectHarnessPromptText("unknown", input)).toBe(input);
    expect(clientHeadline(classified)).toBe("Fix the sidebar sort");
  });

  test("explicit voice envelopes keep every spoken user line, including a final untimed one", () => {
    const text = [
      "<voice_instructions>Use <talker_agent_context> below.</voice_instructions>",
      "<talker_agent_context>",
      '[2026-12-18T10:11:12-04:00] user: "Check the logs."',
      '[2026-12-18T10:11:13-04:00] talker: "Looking."',
      'user: "Only today."',
      "</talker_agent_context>",
    ].join("\n");
    const voice = classifyHarnessPrompt("antigravity", text);
    expect(voice?.words).toBe("Check the logs.\n\nOnly today.");
    expect(JSON.stringify(voice)).not.toContain("Looking.");
    expect(classifyHarnessPrompt("pi", text)).toBeNull();
    expect(classifyHarnessPrompt("antigravity", "Explain " + text)).toBeNull();
    expect(classifyHarnessPrompt("antigravity", text.slice(0, -1))).toBeNull();
    expect(classifyHarnessPrompt("opencode", "<system-reminder>Example</system-reminder>")).toBeNull();
  });

  test("unknown harnesses cannot dispatch inherited object properties", () => {
    for (const harness of [null, undefined, "", "unknown", "constructor", "__proto__"]) {
      expect(classifyHarnessPrompt(harness, "words")).toBeNull();
    }
  });

  test("folding and compaction keep operator words and clip only payloads", () => {
    const original = classifiedPrompt([{ kind: "context", name: "skill", label: "Skill", text: "a".repeat(20) }, { kind: "words", text: "Keep every operator word" }]);
    const compact = compactClassifiedPrompt(original, 8);
    expect(compact.words).toBe(original.words);
    expect(compact.harnessOnly).toBe(false);
    expect(compact.parts[0]).toMatchObject({ text: "aaaaaaa…" });
    expect(original.parts[0]).toMatchObject({ text: "a".repeat(20) });
  });

  test("headlines describe harness-only turns without inventing operator words", () => {
    const prompt = classifiedPrompt([{ kind: "notice", source: "task", summary: "Background build completed" }]);
    expect(prompt.harnessOnly).toBe(true);
    expect(prompt.words).toBe("");
    expect(promptHeadline(prompt)).toBe("Background build completed");
  });
});
