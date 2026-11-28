import { expect, test } from "bun:test";
import { parse } from "jsonc-parser";
import { applyLifecycleSettings, removeLifecycleSettings } from "./settings.js";

const wrapper = "/tmp/example/openscout-lifecycle.sh";
for (const harness of ["claude", "antigravity"] as const) {
  test(harness + " settings retain comments and bytes, are idempotent, and preserve later edits", () => {
    const original = harness === "claude" ? '{\n // keep this comment\n "hooks" : { "Stop" : [ {"hooks":[{"type":"command","command":"other"}]} ] },\n "odd" :  1\n}\n' : '{\n // attention entry\n "openscout" : {"Stop":[{"command":"permission"}]},\n "other" : { }\n}\n';
    const applied = applyLifecycleSettings(original, harness, wrapper);
    expect(parse(applied)).toBeTruthy();
    expect(applyLifecycleSettings(applied, harness, wrapper)).toBe(applied);
    expect(removeLifecycleSettings(applied, harness)).toBe(original);
    const later = applied.replace('"odd" :  1', '"odd" :  2').replace('"other" : { }', '"other" : { "changed": true }');
    expect(removeLifecycleSettings(later, harness)).toBe(original.replace('"odd" :  1', '"odd" :  2').replace('"other" : { }', '"other" : { "changed": true }'));
  });
}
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
test("Antigravity removal retains a new handler in the lifecycle entry", () => {
  const original = '{"openscout":{"Stop":[]}}';
  const changed = '{"openscout":{"Stop":[]},"openscout-lifecycle":{"Stop":[{"type":"command","command":"/tmp/openscout-lifecycle.sh antigravity Stop"},{"type":"command","command":"operator"}]}}';
  const remaining = parse(removeLifecycleSettings(changed, "antigravity"));
  expect(remaining["openscout-lifecycle"].Stop).toEqual([{ type: "command", command: "operator" }]);
  expect(remaining.openscout).toEqual({ Stop: [] });
});
test("an existing Antigravity lifecycle entry and its empty points survive roundtrip", () => {
  for (const original of ['{"openscout-lifecycle":{}}', '{"openscout-lifecycle":{"Stop":[]}}', '{"openscout-lifecycle":{"Stop":[{"command":"other"}]}}']) {
    const applied = applyLifecycleSettings(original, "antigravity", wrapper);
    expect(applyLifecycleSettings(applied, "antigravity", wrapper)).toBe(applied);
    expect(removeLifecycleSettings(applied, "antigravity")).toBe(original);
  }
});
test("Antigravity PreToolUse refuses a silent hook and is not installed", async () => {
  const { antigravityAdapter } = await import("./adapters/antigravity.js");
  const { assertSilentHookSafe } = await import("./settings.js");
  expect(() => assertSilentHookSafe(antigravityAdapter("node"), "toolBefore")).toThrow("not safe");
  expect(applyLifecycleSettings("{}", "antigravity", wrapper)).toBe("{}");
  expect(() => assertSilentHookSafe(antigravityAdapter("node"), "toolAfter")).toThrow("not safe");
  expect(() => assertSilentHookSafe(antigravityAdapter("node"), "turnEnd")).toThrow("not safe");
});
