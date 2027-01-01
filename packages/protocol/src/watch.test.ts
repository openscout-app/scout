import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import { SCOUT_SLOT_WRITE, scoutRoleDefinition } from "./assigned-roles.js";
import { parseWatchAnswer, parseWatchAttachment, parseWatchEvery, parseWatchSetup, resolveWatchSetup } from "./watch.js";

describe("watcher setups", () => {
  test("reads a full setup, and takes role and read as other names for seat and anchors", () => {
    expect(parseWatchSetup({
      role: "Stylist", every: "4H", session: "warm", executionMode: "workload", paths: ["./src/ui/", "docs"],
      read: ["STORY.md", "studio://takes/3"], instructions: { skill: "design-review" }, note: " Weekly ",
    })).toEqual({
      ok: true,
      setup: {
        seat: "stylist", every: "4h", session: "warm", executionMode: "workload", paths: ["src/ui", "docs"],
        anchors: ["STORY.md", "studio://takes/3"], instructions: { skill: "design-review" }, note: "Weekly",
      },
    });
  });

  test.each([
    [{ path: ["src"] }, "unknown field"],
    [{ paths: ["../other"] }, "inside the project"],
    [{ paths: ["/etc"] }, "relative to the project"],
    [{ paths: [":(top)src"] }, "must not start with"],
    [{ anchors: ["--output=x"] }, "must not start with"],
    [{ instructions: { file: "/etc/passwd" } }, "relative to the project"],
    [{ session: "hot" }, "fresh or warm"],
    [{ every: "10s" }, "interval"],
    [{ seat: "a", role: "b" }, "not both"],
  ])("refuses %j", (raw, message) => {
    const parsed = parseWatchSetup(raw);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.errors.join("; ")).toContain(message);
  });

  test("an interval is between five minutes and thirty days", () => {
    expect(parseWatchEvery("90m")).toEqual({ ok: true, every: "90m", everyMs: 5_400_000 });
    expect(parseWatchEvery("4m").ok).toBe(false);
    expect(parseWatchEvery("31d").ok).toBe(false);
  });

  test("the watcher setup is built in, any other must be defined, and an attachment replaces its fields", () => {
    const resolve = (raw: unknown, setups = {}) => {
      const parsed = parseWatchAttachment(raw);
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      return resolveWatchSetup(parsed.attachment, setups);
    };
    expect(resolve({})).toEqual({
      ok: true, watch: { setup: "watcher", seat: "watcher", every: "1h", everyMs: 3_600_000, session: "fresh", paths: [], anchors: [] },
    });
    expect(resolve("design")).toMatchObject({ ok: false, error: expect.stringContaining("Known setups: watcher") });
    expect(resolve({ setup: "design", anchors: ["B.md"] }, { design: { seat: "stylist", anchors: ["A.md"], every: "1d" } }))
      .toMatchObject({ ok: true, watch: { seat: "stylist", every: "1d", anchors: ["B.md"] } });
    expect(parseWatchAttachment("constructor").ok).toBe(false);
  });

  test("the role may write its slot and nothing else", () => {
    expect(scoutRoleDefinition("watcher")).toMatchObject({ actions: [SCOUT_SLOT_WRITE], singleHolder: ["mission", "project"], pass: { trigger: "cadence" } });
  });
});

describe("watcher answer", () => {
  const point = { key: "Row Spacing!", kind: "bend", text: "Rows drift from the story.", cites: ["file:a.ts", "file:a.ts"], workId: "work-1" };

  test("takes the last outcome block, bounds it, and drops points without a cite", () => {
    const output = `Draft: {"outcome": "quiet"}\n\`\`\`json\n${JSON.stringify({
      outcome: "finding", points: [point, { ...point, key: "b", cites: [] }, { ...point, key: "d", kind: "order" }], resolved: ["Old Point"], clues: ["c1", 4],
    })}\n\`\`\``;
    expect(parseWatchAnswer(output)).toEqual({
      outcome: "finding",
      points: [
        { key: "row-spacing", kind: "bend", text: "Rows drift from the story.", cites: ["file:a.ts"], workId: "work-1" },
        { key: "d", kind: "note", text: "Rows drift from the story.", cites: ["file:a.ts"], workId: "work-1" },
      ],
      resolved: ["old-point"], clues: ["c1"],
    });
    expect(required(parseWatchAnswer(JSON.stringify({ outcome: "finding", points: Array.from({ length: 9 }, (_, i) => ({ ...point, key: `k${i}` })) }))).points).toHaveLength(3);
  });

  test("a long point is cut, not lost", () => {
    const text = required(parseWatchAnswer(JSON.stringify({ outcome: "finding", points: [{ ...point, text: "drift ".repeat(60) }] }))).points[0].text;
    expect(text.length).toBeLessThanOrEqual(280);
    expect(text).toEndWith("drift…");
  });

  test("quiet carries no points, and talk without a block is no answer", () => {
    expect(required(parseWatchAnswer(JSON.stringify({ outcome: "quiet", points: [point] }))).points).toEqual([]);
    expect(parseWatchAnswer("All good.")).toBeNull();
    expect(parseWatchAnswer("```json\n{\"outcome\": \"fine\"}\n```")).toBeNull();
    expect(parseWatchAnswer(undefined)).toBeNull();
  });
});
