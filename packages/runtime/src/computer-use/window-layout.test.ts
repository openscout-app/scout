import { describe, expect, test } from "bun:test";
import { Area, fillParts, isSlot, parseSlot } from "./window-layout.js";
import { createScoutWindowManager, type ManagedWindow } from "./window-manager.js";

const near = (part: { x: number; y: number; w: number; h: number }) => [part.x, part.y, part.w, part.h].map((value) => Number(value.toFixed(3)));
const grid = { columns: 3, rows: 2 };

describe("window layout", () => {
  test("a 3x2 grid has cells 1 to 6, by number, by row and slot, and spans", () => {
    expect(near(parseSlot("1", grid))).toEqual([0, 0, 0.333, 0.5]);
    expect(near(parseSlot("6", grid))).toEqual([0.667, 0.5, 0.333, 0.5]);
    expect(near(parseSlot("r1c3", grid))).toEqual(near(parseSlot("3x2:3")));
    expect(near(parseSlot("r2s1", grid))).toEqual(near(parseSlot("4", grid)));
    expect(near(parseSlot("1-5", grid))).toEqual([0, 0, 0.667, 1]);
    expect(near(parseSlot("5-1", grid))).toEqual([0, 0, 0.667, 1]);
    expect(near(parseSlot("r1c2-r2c3", grid))).toEqual([0.333, 0, 0.667, 1]);
    expect(near(parseSlot("Top-Left"))).toEqual([0, 0, 0.5, 0.5]);
    for (const bad of ["7", "0", "r3c1", "r1c4", "1-2-3", "x", "", "toString", "3x2:", "0x2:1", "13x1:1"]) expect(() => parseSlot(bad, grid)).toThrow();
    expect(isSlot("3")).toBe(false);
    expect(isSlot("3x2:3")).toBe(true);
  });

  test("areas cut into parts", () => {
    const screen = new Area();
    expect(screen.right(0.4).rows(2).map(near)).toEqual([[0.6, 0, 0.4, 0.5], [0.6, 0.5, 0.4, 0.5]]);
    expect(near(screen.grid(3, 2).row(1).slot(3))).toEqual([0.667, 0, 0.333, 0.5]);
    expect(near(screen.grid(3, 2).column(1).all)).toEqual([0, 0, 0.333, 1]);
    expect(near(screen.grid(3, 2).row(2).all)).toEqual([0, 0.5, 1, 0.5]);
    expect(near(screen.left().grid(1, 2).cell(2))).toEqual([0, 0.5, 0.5, 0.5]);
  });

  test("windows with no slot fill the free cells, or share the display", () => {
    expect(fillParts([parseSlot("1-5", grid), undefined, undefined], grid).map(near)).toEqual([[0, 0, 0.667, 1], [0.667, 0, 0.333, 0.5], [0.667, 0.5, 0.333, 0.5]]);
    expect(() => fillParts([parseSlot("1-6", grid), undefined], grid)).toThrow("0 free cells");
    expect(fillParts([undefined, undefined, undefined]).map(near)).toEqual([[0, 0, 0.5, 1], [0.5, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]]);
    expect(fillParts([undefined, undefined], undefined, true).map(near)).toEqual([[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]]);
    expect(() => fillParts([parseSlot("left"), undefined])).toThrow("name a grid");
  });

  test("a stage names its windows, and an app named twice gives its next one", async () => {
    const win = (windowId: number, app: string): ManagedWindow => ({ windowId, pid: 1, app, bundleId: `x.${app}`, display: 0, bounds: { x: 0, y: 0, width: 1, height: 1 } });
    const sent: unknown[] = [];
    const wm = createScoutWindowManager(async (_method, path, body) => {
      if (path === "/wm/windows") return { status: 200, body: { windows: [win(1, "Chrome"), win(2, "Claude"), win(3, "Chrome")], displays: [] } };
      sent.push([path, body]);
      return { status: 200, body: { status: "staged", moved: "1", windows: [], covering: [{ windowId: 9, app: "Notes" }] } };
    });
    const result = await wm.stage([["claude", "left"], { window: "chrome", at: "r1c2" }, "chrome"], { grid: "2x2" });
    expect(result.covering).toEqual([{ windowId: 9, app: "Notes" }]);
    expect(sent[0]).toEqual(["/wm/stage", { placements: [
      { windowId: 2, x: 0, y: 0, w: 0.5, h: 1 }, { windowId: 1, x: 0.5, y: 0, w: 0.5, h: 0.5 }, { windowId: 3, x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    ] }]);
    await wm.place("claude", "3x2:1-5");
    expect(sent[1]).toMatchObject(["/wm/stage", { raise: false, placements: [{ windowId: 2 }] }]);
    await wm.place("claude", wm.screen.right(0.25));
    expect(sent[2]).toMatchObject(["/wm/stage", { placements: [{ windowId: 2, x: 0.75, w: 0.25 }] }]);
    const bad: Array<() => Promise<unknown>> = [
      () => wm.stage([]), () => wm.stage(["ghost"]), () => wm.stage(["chrome", "chrome", "chrome"]),
      () => wm.stage([["claude", "9"]], { grid: "2x2" }), () => wm.stage(["claude"], { grid: "x" }),
    ];
    for (const run of bad) expect(await run().then(() => "moved", (error: Error) => error.constructor.name)).toBe("WindowManagerError");
    expect(sent).toHaveLength(3);
  });
});
