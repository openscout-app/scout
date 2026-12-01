import { ARRANGE_WINDOWS_MAX, WINDOW_SLOTS } from "../broker-host-agent-computer.js";
import { Area, AreaGrid, fillParts, LayoutError, parseGrid, parseSlot, type Grid, type Part } from "./window-layout.js";
import { requestComputerRuntime, type ComputerRuntimeRequest } from "./runtime-route.js";

// `scout wm` and the scout_wm_* tools. Windows are known by their number, app
// name and bundle id: titles are something an app shows, and reading them
// takes a lease.

export { WINDOW_SLOTS };
export type WindowSlot = (typeof WINDOW_SLOTS)[number];
export type WindowBounds = { x: number; y: number; width: number; height: number };
export type ManagedWindow = { windowId: number; pid: number; bundleId: string; app: string; display: number; bounds: WindowBounds };
export type ManagedDisplay = { display: number; bounds: WindowBounds; visible: WindowBounds };
export type Desktop = { windows: ManagedWindow[]; displays: ManagedDisplay[] };
export type WindowMove = {
  windowId: number; bundleId: string; app: string;
  /** moved, limited (the app kept another size or place), refused, gone or moved-since */
  status: string;
  from?: WindowBounds; to?: WindowBounds; now?: WindowBounds;
  /** stage only: false when the window would not come forward */
  raised?: boolean;
};
export type WindowArrangement = { status: string; moved: number; windows: WindowMove[]; leftOut?: number; covering?: Array<{ windowId: number; app: string }> };
export type ArrangeOptions = { region?: WindowSlot; display?: number };

/**
 * One window of a stage: a query, a window number or a window, and where it
 * goes: a slot (`left`, `3`, `1-5`, `r1c3`, `3x2:6`) or a part of the display.
 */
export type StageEntry = { window: string | number | ManagedWindow; at?: string | Part };
export type StageOptions = { grid?: string | Grid; display?: number; raise?: boolean };

export class WindowManagerError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

export interface ScoutWindowManager {
  /** Ordinary windows on the operator's displays, front to back. */
  desktop(): Promise<Desktop>;
  /** The named windows share the region (the whole display when left out), each on its own display unless one is named. */
  arrange(windowIds: number[], options?: ArrangeOptions): Promise<WindowArrangement>;
  /** The whole display, to cut into parts: `screen.left(0.6).rows(2)`, `grid(3, 2).row(1).slot(3)`. */
  readonly screen: Area;
  grid(columns: number, rows: number): AreaGrid;
  windows(query?: string): Promise<ManagedWindow[]>;
  /** Several windows, each in its own part, brought forward together. One undo takes them all back. */
  stage(entries: ReadonlyArray<StageEntry | string | readonly [StageEntry["window"], StageEntry["at"]?]>, options?: StageOptions): Promise<WindowArrangement>;
  /** One window into a slot: the front one that matches, or the front window of all without a query. Nothing is raised. */
  place(query: string | undefined, slot: string | Part, display?: number): Promise<WindowArrangement>;
  /** Every window that matches, or every window, in a grid. At most 16; `leftOut` counts the rest. */
  distribute(query?: string, options?: ArrangeOptions): Promise<WindowArrangement>;
  undo(): Promise<WindowArrangement>;
}

/** Windows a person or agent named: a window number, else an app name or bundle id, whole before part. Front to back. */
export function matchWindows(windows: readonly ManagedWindow[], query: string): ManagedWindow[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return [];
  if (/^\d+$/.test(wanted)) {
    const byNumber = windows.filter((window) => window.windowId === Number(wanted));
    if (byNumber.length) return byNumber;
  }
  const whole = windows.filter((window) => window.app.toLowerCase() === wanted || window.bundleId.toLowerCase() === wanted);
  return whole.length ? whole : windows.filter((window) => window.app.toLowerCase().includes(wanted) || window.bundleId.toLowerCase().includes(wanted));
}

export function createScoutWindowManager(request: ComputerRuntimeRequest = requestComputerRuntime): ScoutWindowManager {
  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    const answer = await request(method, path, body).catch(() => null);
    if (!answer) {
      throw new WindowManagerError(method === "GET"
        ? "The Scout runtime did not answer."
        : "The Scout runtime did not answer. Whether windows moved is unknown; check before retrying.", "runtime_unavailable");
    }
    const fields = answer.body && typeof answer.body === "object" && !Array.isArray(answer.body) ? answer.body as Record<string, unknown> : {};
    if (answer.status === 200) return fields;
    const code = typeof fields.error === "string" ? fields.error : `http_${answer.status}`;
    if (code === "host_agent_unsupported" || answer.status === 404 && code !== "target_not_found") {
      throw new WindowManagerError("This host's Scout runtime or Scout Computer does not arrange windows yet. Update both.", code);
    }
    throw new WindowManagerError(typeof fields.detail === "string" && fields.detail ? fields.detail : "The host refused the call.", code);
  }

  const arrangement = (fields: Record<string, unknown>): WindowArrangement => ({
    status: String(fields.status ?? ""),
    moved: Number(fields.moved ?? 0),
    windows: Array.isArray(fields.windows) ? fields.windows as WindowMove[] : [],
    ...(Array.isArray(fields.covering) ? { covering: fields.covering as Array<{ windowId: number; app: string }> } : {}),
  });

  async function desktop(): Promise<Desktop> {
    const fields = await call("GET", "/wm/windows");
    return {
      windows: Array.isArray(fields.windows) ? fields.windows as ManagedWindow[] : [],
      displays: Array.isArray(fields.displays) ? fields.displays as ManagedDisplay[] : [],
    };
  }

  async function found(query: string | undefined): Promise<ManagedWindow[]> {
    const { windows } = await desktop();
    const matches = query === undefined ? windows : matchWindows(windows, query);
    if (!matches.length) {
      throw new WindowManagerError(query === undefined ? "There is no window to arrange." : `No window matches "${query}". Windows are matched by number, app name or bundle id.`, "target_not_found");
    }
    return matches;
  }

  async function arrange(windowIds: number[], options: ArrangeOptions = {}): Promise<WindowArrangement> {
    return arrangement(await call("POST", "/wm/arrange", { windowIds, ...options }));
  }

  function layout<T>(run: () => T): T {
    try { return run(); } catch (error) {
      throw error instanceof LayoutError ? new WindowManagerError(error.message, "invalid_params") : error;
    }
  }

  const stage: ScoutWindowManager["stage"] = async (entries, options = {}) => {
    if (!entries.length || entries.length > ARRANGE_WINDOWS_MAX) throw new WindowManagerError(`A stage has 1 to ${ARRANGE_WINDOWS_MAX} windows.`, "invalid_params");
    const asked = entries.map((entry): StageEntry =>
      typeof entry === "string" ? { window: entry } : Array.isArray(entry) ? { window: entry[0], at: entry[1] } : entry as StageEntry);
    const grid = typeof options.grid === "string" ? parseGrid(options.grid) : options.grid;
    if (options.grid !== undefined && !grid) throw new WindowManagerError("A grid is columns by rows, such as 3x2.", "invalid_params");
    const given = asked.map(({ at }) => at === undefined ? undefined : typeof at === "string" ? layout(() => parseSlot(at, grid)) : at);
    const { windows, displays } = await desktop();
    const used = new Set<number>();
    // Named twice, an app gives its next window: chrome=left chrome=right.
    const chosen = asked.map(({ window }) => {
      const matches = typeof window === "object" ? windows.filter((each) => each.windowId === window.windowId) : matchWindows(windows, String(window));
      const match = matches.find((each) => !used.has(each.windowId));
      if (!match) {
        const name = typeof window === "object" ? `#${window.windowId}` : `"${window}"`;
        throw new WindowManagerError(`${matches.length ? "There is no other window that matches" : "No window matches"} ${name}. Windows are matched by number, app name or bundle id.`, "target_not_found");
      }
      used.add(match.windowId);
      return match;
    });
    const visible = displays.find((each) => each.display === (options.display ?? chosen[0]!.display))?.visible;
    const parts = layout(() => fillParts(given, grid, !!visible && visible.height > visible.width));
    return arrangement(await call("POST", "/wm/stage", {
      placements: chosen.map(({ windowId }, at) => ({ windowId, x: parts[at]!.x, y: parts[at]!.y, w: parts[at]!.w, h: parts[at]!.h })),
      ...(options.display === undefined ? {} : { display: options.display }),
      ...(options.raise === undefined ? {} : { raise: options.raise }),
    }));
  };

  return {
    screen: new Area(),
    grid: (columns, rows) => layout(() => new Area().grid(columns, rows)),
    desktop,
    async windows(query) {
      const { windows } = await desktop();
      return query === undefined ? windows : matchWindows(windows, query);
    },
    arrange,
    stage,
    async place(query, slot, display) {
      const part = typeof slot === "string" ? layout(() => parseSlot(slot)) : slot;
      const [front] = await found(query);
      const where = display === undefined ? {} : { display };
      return typeof slot === "string" && (WINDOW_SLOTS as readonly string[]).includes(slot)
        ? arrange([front!.windowId], { region: slot as WindowSlot, ...where })
        : stage([{ window: front!, at: part }], { raise: false, ...where });
    },
    async distribute(query, options = {}) {
      const matches = await found(query);
      const result = await arrange(matches.slice(0, ARRANGE_WINDOWS_MAX).map((window) => window.windowId), options);
      return matches.length > ARRANGE_WINDOWS_MAX ? { ...result, leftOut: matches.length - ARRANGE_WINDOWS_MAX } : result;
    },
    async undo() {
      return arrangement(await call("POST", "/wm/undo", {}));
    },
  };
}

/** One plain-text drawing of each display: every window's outline, its number at its corner, front windows on top. */
export function drawDesktop(desktop: Desktop, columns = 72): string {
  const line = (window: ManagedWindow, at: number) =>
    `${String(at + 1).padStart(3)}  ${window.app.replace(/[\p{Cc}\p{Cf}]/gu, " ")}  #${window.windowId}  ${sizeText(window.bounds)}`;
  return desktop.displays.map((display) => {
    const windows = desktop.windows.filter((window) => window.display === display.display);
    const { x, y, width, height } = display.bounds;
    // A terminal cell is about twice as tall as it is wide.
    const rows = Math.max(6, Math.min(48, Math.round((columns * height) / width / 2)));
    const grid = Array.from({ length: rows }, () => Array<string>(columns).fill(" "));
    const box = (bounds: WindowBounds, label: string) => {
      const clamp = (value: number, max: number) => Math.max(0, Math.min(max - 1, value));
      const x0 = clamp(Math.round(((bounds.x - x) / width) * columns), columns);
      const x1 = clamp(Math.round(((bounds.x + bounds.width - x) / width) * columns) - 1, columns);
      const y0 = clamp(Math.round(((bounds.y - y) / height) * rows), rows);
      const y1 = clamp(Math.round(((bounds.y + bounds.height - y) / height) * rows) - 1, rows);
      for (let row = y0; row <= y1; row += 1) {
        for (let column = x0; column <= x1; column += 1) {
          const side = column === x0 || column === x1;
          const edge = row === y0 || row === y1;
          grid[row]![column] = side && edge ? "+" : edge ? "-" : side ? "|" : " ";
        }
      }
      [...label].forEach((char, at) => { if (x0 + 1 + at < x1) grid[y0]![x0 + 1 + at] = char; });
    };
    // Back to front, so a front window covers what is behind it.
    [...windows].reverse().forEach((window, at) => box(window.bounds, String(windows.length - at)));
    const border = "=".repeat(columns + 2);
    return [
      `display ${display.display}  ${sizeText(display.bounds)}`,
      border,
      ...grid.map((row) => `|${row.join("")}|`),
      border,
      ...windows.map(line),
    ].join("\n");
  }).join("\n\n");
}

export function sizeText(bounds: WindowBounds): string {
  return `${Math.round(bounds.width)}x${Math.round(bounds.height)} at ${Math.round(bounds.x)},${Math.round(bounds.y)}`;
}
