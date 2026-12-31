import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isSlot, parseGrid, LayoutError,
  createScoutWindowManager, drawDesktop, matchWindows, sizeText, WINDOW_SLOTS, WindowManagerError,
  type ScoutWindowManager, type WindowArrangement, type WindowSlot,
} from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const WM_HELP = `scout wm — arrange the windows on this host

Usage:
  scout wm list [--json]                              windows, front to back
  scout wm search <query> [--json]                    the windows that match
  scout wm map [--json]                               draw each display
  scout wm place <query> [slot] [--display <n>]       move one window (slot: bottom-right)
  scout wm tile <slot> [--display <n>]                move the front window
  scout wm stage [grid] <window[=slot]>... [--display <n>] [--no-raise]
                                                      set several windows and bring them forward
  scout wm distribute [query] [--region <slot>] [--display <n>]
                                                      lay windows out side by side
  scout wm undo                                       put the last ones back

  scout wm run <file.js> | - | --eval <code>          code mode: see below

Slots: ${WINDOW_SLOTS.join(", ")}
Grids: a grid is columns x rows, and its cells count from 1, left to right and
then down. 3x2:3 is cell 3, 3x2:1-5 is the block from cell 1 to cell 5, and
3x2:r1c3 is row 1, slot 3. In a stage that names a grid, write 3, 1-5 or r1c3.

  scout wm stage 3x2 claude=1-5 scout=r1c3 notes=6
  scout wm stage claude=left scout=top-right chrome=bottom-right
  scout wm stage claude scout chrome                  first half left, rest stacked right
  scout wm stage 3x2 chrome chrome notes              next free cells, two Chrome windows

Windows given the same slot share it. A stage raises its windows, the first on
top; the active app keeps the keyboard, so a window of its own can stay in the
way. One undo puts the whole stage back where it was.

Code mode runs JavaScript with wm in scope. What it returns is printed as JSON.

  const g = wm.grid(3, 2);
  await wm.stage([
    ["claude", g.span(1, 5)],
    ["scout", g.row(1).slot(3)],
    ["notes", g.cell(6)],
  ]);

  wm.windows(query?)  wm.desktop()  wm.stage(entries, { grid, display, raise })
  wm.place(query, slot)  wm.distribute(query?, { region, display })  wm.undo()
  wm.screen.left(0.6)  .right()  .top()  .bottom()  .columns(n)  .rows(n)  .part(x, y, w, h)
  wm.grid(columns, rows).cell(n)  .at(row, slot)  .row(n).slot(n)  .column(n).all  .span(a, b)

It runs as this command, with your shell's access. It is not a sandbox.

A query is a window number, an app name or a bundle id. Titles are not read.
place takes the front window that matches. distribute takes every match, or
every window without a query, up to 16. Displays are numbered from 0, as list
prints them.

These ask the operator nothing. They focus nothing, only a stage raises, and
they leave out protected apps and agents' own screens. Reading or driving an app still needs a
lease: see scout computer.`;

function slot(raw: string, what = "slot"): WindowSlot {
  const value = raw.toLowerCase();
  if (!(WINDOW_SLOTS as readonly string[]).includes(value)) throw new ScoutCliError(`${what} must be one of: ${WINDOW_SLOTS.join(", ")}`);
  return value as WindowSlot;
}

const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

function moved(result: WindowArrangement): string {
  if (result.status === "nothing-to-undo") return "Nothing to undo.";
  const words: Record<string, string> = {
    limited: "the app kept another size or place", refused: "the app would not move it",
    gone: "it closed", "moved-since": "it was moved since, so it was left alone",
  };
  const lines = result.windows.map((window) => {
    const where = window.now ?? window.to;
    return `${plain(window.app)}  #${window.windowId}  ${where ? sizeText(where) : ""}${words[window.status] ? ` (${words[window.status]})` : ""}`.trim();
  });
  for (const window of result.windows) if (window.raised === false) lines.push(`${plain(window.app)} would not come forward.`);
  if (result.covering?.length) lines.push(`In the way: ${[...new Set(result.covering.map((each) => plain(each.app)))].join(", ")}.`);
  if (result.leftOut) lines.push(`${result.leftOut} more left where they were.`);
  return lines.join("\n") || "No window moved.";
}

export async function runWmCommand(
  context: ScoutCommandContext,
  args: string[],
  manager: ScoutWindowManager = createScoutWindowManager(),
): Promise<void> {
  const words: string[] = [];
  const flags: { display?: number; region?: WindowSlot } = {};
  let raise: boolean | undefined;
  let code: string | undefined;
  let help = !args.length;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--help" || arg === "-h" || (arg === "help" && at === 0)) help = true;
    else if (arg === "--json") continue;
    else if (arg === "--no-raise") raise = false;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.split(/=(.*)/s) as [string, string | undefined];
      if (name !== "--display" && name !== "--region" && name !== "--eval") throw new ScoutCliError(`unknown option for scout wm: ${name}`);
      const value = inline ?? args[(at += 1)];
      if (!value || (value.startsWith("--") && name !== "--eval")) throw new ScoutCliError(`${name} needs a value`);
      if (name === "--eval") code = value;
      else if (name === "--region") flags.region = slot(value, "--region");
      else if (/^\d{1,2}$/.test(value)) flags.display = Number(value);
      else throw new ScoutCliError("--display must be a number from scout wm list");
    } else words.push(arg);
  }
  if (help) { context.output.writeText(WM_HELP); return; }
  const [action, ...rest] = words;
  if (flags.region && action !== "distribute") throw new ScoutCliError("--region goes with scout wm distribute");
  if (flags.display !== undefined && !["place", "tile", "stage", "distribute"].includes(action ?? "")) throw new ScoutCliError("--display goes with place, tile, stage or distribute");
  if (raise === false && action !== "stage") throw new ScoutCliError("--no-raise goes with scout wm stage");
  if (code !== undefined && action !== "run") throw new ScoutCliError("--eval goes with scout wm run");
  const finish = (result: WindowArrangement) => {
    context.output.writeValue(result, moved);
    if (!result.moved && result.windows.length) throw new ScoutCliError("No window moved.");
  };
  try {
    if (action === "list" || action === "search") {
      const query = rest.join(" ");
      if (action === "search" && !query) throw new ScoutCliError("scout wm search needs a query");
      if (action === "list" && rest.length) throw new ScoutCliError("scout wm list takes no query: use scout wm search");
      const desktop = await manager.desktop();
      const windows = action === "list" ? desktop.windows : matchWindows(desktop.windows, query);
      context.output.writeValue({ ...desktop, windows }, () => windows
        .map((window) => `#${window.windowId}  ${plain(window.app)}  ${window.bundleId}  display ${window.display}  ${sizeText(window.bounds)}`)
        .join("\n") || "No windows.");
    } else if (action === "map") {
      const desktop = await manager.desktop();
      context.output.writeValue(desktop, (value) => drawDesktop(value));
    } else if (action === "place") {
      // The last word is the slot when it is one: an app's name may be several words.
      const last = rest.at(-1)?.toLowerCase() ?? "";
      const named = rest.length > 1 && isSlot(last);
      const query = (named ? rest.slice(0, -1) : rest).join(" ");
      if (!query) throw new ScoutCliError("scout wm place needs a window: scout wm place <query> [slot]");
      finish(await manager.place(query, named ? last : "bottom-right", flags.display));
    } else if (action === "tile") {
      if (rest.length !== 1) throw new ScoutCliError("scout wm tile needs one slot");
      finish(await manager.place(undefined, rest[0].toLowerCase(), flags.display));
    } else if (action === "stage") {
      const grid = rest[0] && parseGrid(rest[0]) ? rest.shift() : undefined;
      if (!rest.length) throw new ScoutCliError("scout wm stage needs windows: scout wm stage [grid] <window[=slot]>...");
      const entries = rest.map((word) => {
        const at = word.lastIndexOf("=");
        const entry = at < 0 ? { window: word } : { window: word.slice(0, at), at: word.slice(at + 1) };
        if (!entry.window || entry.at === "") throw new ScoutCliError(`"${word}" is not a window and a slot: write claude=left`);
        return entry;
      });
      finish(await manager.stage(entries, {
        ...(grid ? { grid } : {}), ...(flags.display === undefined ? {} : { display: flags.display }), ...(raise === undefined ? {} : { raise }),
      }));
    } else if (action === "run") {
      if ((code === undefined) === (rest.length !== 1)) throw new ScoutCliError("scout wm run needs a file, - for standard input, or --eval <code>");
      const source = code ?? readFileSync(rest[0] === "-" ? 0 : resolve(context.cwd, rest[0]), "utf8");
      // The caller's own code, in the caller's own process.
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (wm: ScoutWindowManager) => Promise<unknown>;
      const value = await new AsyncFunction("wm", source)(manager);
      if (value !== undefined) context.output.writeText(JSON.stringify(value, null, 2));
    } else if (action === "distribute") {
      finish(await manager.distribute(rest.length ? rest.join(" ") : undefined, flags));
    } else if (action === "undo") {
      if (rest.length) throw new ScoutCliError("scout wm undo takes nothing after it");
      finish(await manager.undo());
    } else {
      throw new ScoutCliError(`unknown scout wm command: ${action} (try: list|search|map|place|tile|stage|distribute|run|undo)`);
    }
  } catch (error) {
    if (error instanceof LayoutError) throw new ScoutCliError(error.message);
    if (error instanceof WindowManagerError) throw new ScoutCliError(`${error.message} (${error.code})`);
    throw error;
  }
}
