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
    expect(h.run(...args)).rejects.toThrow();
  }
  expect(h.sent).toEqual([]);
  expect(harness("0").run("tile", "left")).rejects.toThrow("No window moved");
});
