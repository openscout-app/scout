import { expect, test } from "bun:test";
import { mobilePatchPaths, mobileTranscriptEvents, mobileTranscriptRefs } from "./session-transcript.ts";

test("wrapped patch paths survive compacting long tool input without treating code as a path", () => {
  const source = "store('sample', 'some code')\n".repeat(90);
  expect(mobilePatchPaths("exec", source)).toEqual([]);
  expect(mobilePatchPaths("exec", source + "await tools.apply_patch(\n*** Begin Patch\n*** Update File: src/A B.swift\n*** Add File: src/B.swift\n*** End Patch\n)"))
    .toEqual(["src/A B.swift", "src/B.swift"]);
});

test("mobile keeps a permission transcript scoped to the requested harness", () => {
  expect(mobileTranscriptRefs("shared", "antigravity")).toEqual(["session:antigravity:shared"]);
  expect(mobileTranscriptRefs("session:antigravity:shared")).toEqual(["session:antigravity:shared"]);
  expect(mobileTranscriptRefs("session:antigravity:shared", "codex")).toEqual([]);
  expect(mobileTranscriptRefs("session:claude:provider:id", "claude-code")).toEqual(["session:claude:provider:id"]);
  expect(mobileTranscriptRefs("legacy:abc")).toEqual(["legacy:abc", "abc"]);
});

test("mobile sends a bounded event window with absolute timestamps only", () => {
  const events = mobileTranscriptEvents([
    { id: "a", t: 0, kind: "ask", text: "Review" },
    { id: "b", t: 20, at: 1797091200123, kind: "tool", text: "File", arg: "src/test.ts", result: { data: "omitted" } },
    { id: "c", t: 21, kind: "message", text: "Checked." },
  ], 2);
  expect(events.map(e => e.id)).toEqual(["b", "c"]);
  expect(events[0]?.at).toBe(1797091200123);
  expect(events[0]).not.toHaveProperty("result");
  expect(events[1]?.at).toBeUndefined();
});
