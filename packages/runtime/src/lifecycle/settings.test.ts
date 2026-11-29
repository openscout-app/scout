import { expect, test } from "bun:test";
import { parse } from "jsonc-parser";
import { applyLifecycleSettings, removeLifecycleSettings } from "./settings.js";

const wrapper = "/tmp/example/openscout-lifecycle.sh";
test("Claude settings retain comments and bytes, are idempotent, and preserve later edits", () => {
  const original = '{\n // keep this comment\n "hooks" : { "Stop" : [ {"hooks":[{"type":"command","command":"other"}]} ] },\n "odd" :  1\n}\n';
  const applied = applyLifecycleSettings(original, "claude", wrapper);
  expect(parse(applied)).toBeTruthy();
  expect(applyLifecycleSettings(applied, "claude", wrapper)).toBe(applied);
  expect(removeLifecycleSettings(applied, "claude")).toBe(original);
  const later = applied.replace('"odd" :  1', '"odd" :  2');
  expect(removeLifecycleSettings(later, "claude")).toBe(original.replace('"odd" :  1', '"odd" :  2'));
});
test("created Claude hooks containers are removed without changing an empty original", () => {
  for (const original of ["{}", '{ "hooks": { } }', '{ "hooks": { "Stop": [] } }']) {
    expect(removeLifecycleSettings(applyLifecycleSettings(original, "claude", wrapper), "claude")).toBe(original);
  }
});
test("removal keeps another handler added to a lifecycle group", () => {
  const applied = applyLifecycleSettings('{"hooks":{"Stop":[]}}', "claude", wrapper);
  const changed = applied.replace('claude Stop"}', 'claude Stop"},{"type":"command","command":"operator"}');
  const removed = parse(removeLifecycleSettings(changed, "claude"));
  expect(removed.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "operator" }] }]);
});
test("settings with trailing commas stay valid and restore exactly", () => {
  const original = '{\n "hooks": {"Stop": [ {"hooks":[]}, ], },\n}';
  const applied = applyLifecycleSettings(original, "claude", wrapper);
  expect(parse(applied)).toBeTruthy();
  expect(removeLifecycleSettings(applied, "claude")).toBe(original);
});
test("every Claude point gets one entry, and other tools' hooks stay first", () => {
  const applied = parse(applyLifecycleSettings('{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"guard"}]}]}}', "claude", wrapper));
  for (const point of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStop", "PreCompact", "SessionEnd"]) {
    const ours = applied.hooks[point].filter((group: { hooks: Array<{ command: string }> }) => group.hooks.some(hook => hook.command.includes("openscout-lifecycle.sh")));
    expect(ours).toHaveLength(1);
  }
  expect(applied.hooks.PreToolUse[0].hooks[0].command).toBe("guard");
});
test("lifecycleSettingsCommands finds only Scout's lifecycle entries", async () => {
  const { lifecycleSettingsCommands } = await import("./settings.js");
  const commands = lifecycleSettingsCommands(applyLifecycleSettings('{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"other"}]}]}}', "claude", wrapper));
  expect(commands.Stop).toHaveLength(1);
  expect(commands.Stop![0]).toContain("openscout-lifecycle.sh");
});
test("Antigravity refuses a silent hook on every point", async () => {
  const { antigravityAdapter } = await import("./adapters/antigravity.js");
  const { assertSilentHookSafe } = await import("./settings.js");
  for (const point of ["toolBefore", "toolAfter", "turnEnd"] as const) {
    expect(() => assertSilentHookSafe(antigravityAdapter("node"), point)).toThrow("not safe");
  }
});
