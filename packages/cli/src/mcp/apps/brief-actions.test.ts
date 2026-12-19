import { describe, expect, test } from "bun:test";
import { briefActionRows } from "./brief-actions.ts";

describe("Peek activity", () => {
  test("compacts repeated tool-only events without swallowing status transitions or distinct targets", () => {
    const command = { kind: "command", tool: "Bash", status: "ok" };
    const rows = briefActionRows([
      ...Array(6).fill(command), { ...command, status: "failed" },
      { ...command, target: "bun test" }, { ...command, target: "bun run check", summary: "Bash" }, command,
    ]);
    expect(rows.map(({ text, count, status }) => [text, count, status])).toEqual([
      ["Bash", 6, "ok"], ["Bash", 1, "failed"], ["bun test", 1, "ok"], ["bun run check", 1, "ok"], ["Bash", 1, "ok"],
    ]);
    expect(rows.map(row => row.detailed)).toEqual([false, false, true, true, false]);
  });

  test("keeps operations by different tools on the same file separate", () => {
    const action = { kind: "tool_call", target: "schema.ts", status: "completed" };
    const rows = briefActionRows([{ ...action, tool: "Read" }, { ...action, tool: "Write" }]);
    expect(rows.map(row => row.tool)).toEqual(["Read", "Write"]);
  });

  test("keeps the latest timestamp and separates equal summaries for distinct targets", () => {
    const action = { tool: "Read", summary: "Checked file", target: "a.ts" };
    const rows = briefActionRows([{ ...action, at: 1 }, { ...action, at: 2 }, { ...action, target: "b.ts", at: 3 }]);
    expect(rows.map(row => [row.count, row.at])).toEqual([[2, 2], [1, 3]]);
  });

  test("retains human summaries and legacy strings, skipping empty entries", () => {
    expect(briefActionRows([null, {}, " ", "Updated schema", { tool: "Bash", target: "bun test", summary: "Checked eviction" }])
      .map(row => row.text)).toEqual(["Updated schema", "Checked eviction"]);
  });
});
