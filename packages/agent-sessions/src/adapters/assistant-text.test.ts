import { expect, test } from "bun:test";
import { projectHarnessAssistantText as read } from "@openscout/agent-sessions/assistant-text";

test("reader selection follows the harness, including aliases and unknown sources", () => {
  const directive = "Done.\n::git-stage{}";
  expect(read("codex-cloud", directive).text).toBe("Done.");
  for (const source of ["opencode", "claude", null, "constructor"]) {
    expect(read(source, directive)).toEqual({ text: directive, hostMetadata: [] });
  }
});

test("OpenCode greeting prefixes stay out of streams while literal examples survive", () => {
  const marker = "<greeting-message />";
  const prefix = "\n\n" + marker + "\r\n\r\n";
  for (let i = 0; i <= prefix.length; i++) {
    expect(read("opencode", prefix.slice(0, i), { streaming: true }).text).toBe("");
  }
  const body = "### Welcome\n\n```xml\n" + marker + "\n```";
  expect(read("opencode", prefix + body)).toEqual({ text: body, hostMetadata: [{ kind: "greeting", raw: marker }] });
  for (const text of [body, marker + " is a tag", "    " + marker, "Quote:\n" + marker, "<greeting", "<other />"]) {
    expect(read("opencode", text).text).toBe(text);
  }
  expect(read("opencode", marker + " in prose", { streaming: true }).text).toBe(marker + " in prose");
  expect(read("pi", prefix + body).text).toBe(prefix + body);
});
