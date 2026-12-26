import { expect, test } from "bun:test";
import { createScoutWindowManager } from "@openscout/runtime";
import { createScoutCommandContext } from "../context.ts";
import { runWmCommand } from "./wm.ts";

function harness(moved = "1") {
  const lines: string[] = [];
  const sent: unknown[] = [];
  const context = createScoutCommandContext({
    cwd: process.cwd(), env: {}, outputMode: "plain", stdout: (line) => { lines.push(line); }, stderr: () => {}, isTty: false,
  });
  const window = (windowId: number, app: string, bundleId: string) =>
    ({ windowId, pid: 1, app, bundleId, display: 0, bounds: { x: 0, y: 0, width: 10, height: 10 } });
  const manager = createScoutWindowManager(async (_method, path, body) => {
    if (path === "/wm/windows") return { status: 200, body: { windows: [window(1, "Terminal", "com.apple.Terminal"), window(2, "Google Chrome", "com.google.Chrome")],
      displays: [{ display: 0, bounds: { x: 0, y: 0, width: 100, height: 60 }, visible: { x: 0, y: 5, width: 100, height: 55 } }] } };
    sent.push([path, body]);
    return { status: 200, body: { status: "arranged", moved, windows: [{ windowId: 2, bundleId: "b", app: "Google Chrome", status: moved === "0" ? "refused" : "moved" }] } };
  });
  return { lines, sent, run: (...args: string[]) => runWmCommand(context, args, manager) };
}

test("scout wm places, tiles, distributes and undoes", async () => {
  const h = harness();
  await h.run("place", "google", "chrome", "top-left");
  await h.run("place", "chrome");
  await h.run("place", "Chrome", "Left", "--display", "0");
  await h.run("tile", "right");
  await h.run("distribute", "--region=left");
  await h.run("undo");
  expect(h.sent).toEqual([
    ["/wm/arrange", { windowIds: [2], region: "top-left" }],
    ["/wm/arrange", { windowIds: [2], region: "bottom-right" }],
    ["/wm/arrange", { windowIds: [2], region: "left", display: 0 }],
    ["/wm/arrange", { windowIds: [1], region: "right" }],
    ["/wm/arrange", { windowIds: [1, 2], region: "left" }],
    ["/wm/undo", {}],
  ]);
});

test("scout wm stage takes slots, grid cells and bare windows, and place takes a grid cell", async () => {
  const h = harness();
  await h.run("stage", "3x2", "google chrome=1-5", "terminal");
  await h.run("stage", "chrome=left", "terminal=top-right", "--no-raise", "--display", "0");
  await h.run("place", "chrome", "3x2:r1c3");
  await h.run("tile", "2x2:4");
  const part = (windowId: number, x: number, y: number, w: number, h: number) => ({ windowId, x: expect.closeTo(x), y: expect.closeTo(y), w: expect.closeTo(w), h: expect.closeTo(h) });
  expect(h.sent).toEqual([
    ["/wm/stage", { placements: [part(2, 0, 0, 2 / 3, 1), part(1, 2 / 3, 0, 1 / 3, 0.5)] }],
    ["/wm/stage", { placements: [part(2, 0, 0, 0.5, 1), part(1, 0.5, 0, 0.5, 0.5)], display: 0, raise: false }],
    ["/wm/stage", { placements: [part(2, 2 / 3, 0, 1 / 3, 0.5)], raise: false }],
    ["/wm/stage", { placements: [part(1, 0.5, 0.5, 0.5, 0.5)], raise: false }],
  ]);
  for (const args of [["stage"], ["stage", "3x2"], ["stage", "chrome="], ["stage", "=left"], ["stage", "chrome=7"], ["stage", "3x2", "chrome=7"], ["stage", "chrome=left", "terminal"]]) {
    await expect(h.run(...args)).rejects.toThrow();
  }
  expect(h.sent).toHaveLength(4);
});

test("code mode runs against the same commands and prints what it returns", async () => {
  const h = harness();
  await h.run("run", "--eval", `const g = wm.grid(3, 2);
    await wm.stage([["chrome", g.row(1).slot(3)], ["terminal", wm.screen.left(0.5)]]);
    return (await wm.windows("chrome")).map((each) => each.windowId);`);
  expect(h.sent).toEqual([["/wm/stage", { placements: [
    { windowId: 2, x: expect.closeTo(2 / 3), y: 0, w: expect.closeTo(1 / 3), h: 0.5 }, { windowId: 1, x: 0, y: 0, w: 0.5, h: 1 },
  ] }]]);
  expect(JSON.parse(h.lines[0]!)).toEqual([2]);
  await expect(h.run("run", "--eval", "wm.grid(3, 2).cell(9)")).rejects.toThrow("cells 1 to 6");
  for (const args of [["run"], ["run", "a.js", "b.js"], ["run", "a.js", "--eval", "1"], ["list", "--eval", "1"]]) await expect(h.run(...args)).rejects.toThrow();
});

test("scout wm reads without moving, and refuses what it does not take", async () => {
  const h = harness();
  await h.run("list");
  await h.run("search", "chrome");
  await h.run("map");
  await h.run();
  expect(h.lines[0]).toContain("#1  Terminal  com.apple.Terminal  display 0  10x10 at 0,0");
  expect(h.lines[1]).toStartWith("#2");
  expect(h.lines[2]).toContain("display 0  100x60 at 0,0");
  expect(h.lines[3]).toContain("scout wm place");
  for (const args of [["place"], ["place", "ghost"], ["tile"], ["tile", "middle"], ["tile", "left", "--region", "left"], ["list", "--display", "0"],
    ["list", "x"], ["search"], ["undo", "x"], ["place", "chrome", "--title", "x"], ["tile", "left", "--display", "one"], ["raise", "chrome"]]) {
    await expect(h.run(...args)).rejects.toThrow();
  }
  expect(h.sent).toEqual([]);
  await expect(harness("0").run("tile", "left")).rejects.toThrow("No window moved");
});
