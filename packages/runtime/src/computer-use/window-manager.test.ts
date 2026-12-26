import { describe, expect, test } from "bun:test";
import { createScoutWindowManager, drawDesktop, matchWindows, WindowManagerError, type ManagedWindow } from "./window-manager.js";

const win = (windowId: number, app: string, bundleId: string, x = 0): ManagedWindow =>
  ({ windowId, pid: windowId, app, bundleId, display: 0, bounds: { x, y: 0, width: 400, height: 300 } });
const windows = [win(7, "Safari", "com.apple.Safari"), win(8, "Notes", "com.apple.Notes", 400), win(9, "Safari", "com.apple.Safari", 100)];
const displays = [{ display: 0, bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: { x: 0, y: 25, width: 800, height: 575 } }];

function harness(list: ManagedWindow[] = windows, arrange: { status: number; body: unknown } = { status: 200, body: { status: "arranged", moved: "1", windows: [] } }) {
  const sent: unknown[] = [];
  const manager = createScoutWindowManager(async (method, path, body) => {
    sent.push(body === undefined ? `${method} ${path}` : [path, body]);
    return path === "/wm/windows" ? { status: 200, body: { status: "windows", windows: list, displays } } : arrange;
  });
  return { manager, sent };
}

describe("window manager", () => {
  test("a window is named by number, app or bundle id, whole before part", () => {
    expect(matchWindows(windows, "8").map((w) => w.windowId)).toEqual([8]);
    expect(matchWindows(windows, "SAFARI").map((w) => w.windowId)).toEqual([7, 9]);
    expect(matchWindows(windows, "apple.no").map((w) => w.windowId)).toEqual([8]);
    expect(matchWindows([...windows, win(10, "Notes Pro", "x.notes")], "notes").map((w) => w.windowId)).toEqual([8]);
    expect(matchWindows(windows, "  ")).toEqual([]);
  });

  test("place takes the front match, and the front window of all without a query", async () => {
    const h = harness();
    await h.manager.place("notes", "left", 0);
    await h.manager.place(undefined, "maximize");
    expect(h.sent.filter(Array.isArray)).toEqual([
      ["/wm/arrange", { windowIds: [8], region: "left", display: 0 }],
      ["/wm/arrange", { windowIds: [7], region: "maximize" }],
    ]);
    const none = harness();
    await expect(none.manager.place("ghost", "left")).rejects.toMatchObject({ code: "target_not_found" });
    expect(none.sent.filter(Array.isArray)).toEqual([]);
  });

  test("distribute takes 16 and says how many it left", async () => {
    const h = harness(Array.from({ length: 18 }, (_, at) => win(at + 1, "Safari", "com.apple.Safari")));
    expect((await h.manager.distribute("safari", { region: "right" })).leftOut).toBe(2);
    expect((h.sent[1] as [string, { windowIds: number[] }])[1].windowIds).toHaveLength(16);
  });

  test("an answer that is not a success is an error with its code", async () => {
    const protectedApp = harness(windows, { status: 404, body: { error: "target_not_found", detail: "Window 8 is not one that can be arranged." } });
    await expect(protectedApp.manager.arrange([8])).rejects.toMatchObject({ code: "target_not_found", message: "Window 8 is not one that can be arranged." });
    const old = harness(windows, { status: 503, body: { error: "host_agent_unsupported", detail: "x" } });
    await expect(old.manager.undo()).rejects.toThrow("does not arrange windows yet");
    const oldRuntime = harness(windows, { status: 404, body: { error: "not_found" } });
    await expect(oldRuntime.manager.undo()).rejects.toBeInstanceOf(WindowManagerError);
    await expect(createScoutWindowManager(async () => null).desktop()).rejects.toMatchObject({ code: "runtime_unavailable" });
  });

  test("the map draws each window inside its display", () => {
    const drawn = drawDesktop({ windows, displays }, 40).split("\n");
    expect(drawn[0]).toBe("display 0  800x600 at 0,0");
    const canvas = drawn.slice(2, 2 + 15);
    expect(canvas.every((row) => row.length === 42)).toBe(true);
    expect(canvas[0]!.startsWith("|+1-")).toBe(true);
    expect(drawn.slice(-3).map((row) => row.trim().split("  ")[1])).toEqual(["Safari", "Notes", "Safari"]);
    // A window partly off the display stays inside the drawing.
    expect(drawDesktop({ windows: [win(1, "A", "a", 700)], displays }, 40).split("\n").slice(1, -1).every((row) => row.length === 42)).toBe(true);
  });
});
