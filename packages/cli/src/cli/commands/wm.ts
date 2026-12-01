import {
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
  scout wm distribute [query] [--region <slot>] [--display <n>]
                                                      lay windows out side by side
  scout wm undo                                       put the last ones back

Slots: ${WINDOW_SLOTS.join(", ")}

A query is a window number, an app name or a bundle id. Titles are not read.
place takes the front window that matches. distribute takes every match, or
every window without a query, up to 16. Displays are numbered from 0, as list
prints them.

These ask the operator nothing. They raise and focus nothing, and leave out
protected apps and agents' own screens. Reading or driving an app still needs a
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
  let help = !args.length;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--help" || arg === "-h" || (arg === "help" && at === 0)) help = true;
    else if (arg === "--json") continue;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.split(/=(.*)/s) as [string, string | undefined];
      if (name !== "--display" && name !== "--region") throw new ScoutCliError(`unknown option for scout wm: ${name}`);
      const value = inline ?? args[(at += 1)];
      if (!value || value.startsWith("--")) throw new ScoutCliError(`${name} needs a value`);
      if (name === "--region") flags.region = slot(value, "--region");
      else if (/^\d{1,2}$/.test(value)) flags.display = Number(value);
      else throw new ScoutCliError("--display must be a number from scout wm list");
    } else words.push(arg);
  }
  if (help) { context.output.writeText(WM_HELP); return; }
  const [action, ...rest] = words;
  if (flags.region && action !== "distribute") throw new ScoutCliError("--region goes with scout wm distribute");
  if (flags.display !== undefined && !["place", "tile", "distribute"].includes(action ?? "")) throw new ScoutCliError("--display goes with place, tile or distribute");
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
      const last = rest.at(-1)?.toLowerCase();
      const named = rest.length > 1 && (WINDOW_SLOTS as readonly string[]).includes(last!);
      const query = (named ? rest.slice(0, -1) : rest).join(" ");
      if (!query) throw new ScoutCliError("scout wm place needs a window: scout wm place <query> [slot]");
      finish(await manager.place(query, named ? last as WindowSlot : "bottom-right", flags.display));
    } else if (action === "tile") {
      if (rest.length !== 1) throw new ScoutCliError("scout wm tile needs one slot");
      finish(await manager.place(undefined, slot(rest[0]!), flags.display));
    } else if (action === "distribute") {
      finish(await manager.distribute(rest.length ? rest.join(" ") : undefined, flags));
    } else if (action === "undo") {
      if (rest.length) throw new ScoutCliError("scout wm undo takes nothing after it");
      finish(await manager.undo());
    } else {
      throw new ScoutCliError(`unknown scout wm command: ${action} (try: list|search|map|place|tile|distribute|undo)`);
    }
  } catch (error) {
    if (error instanceof WindowManagerError) throw new ScoutCliError(`${error.message} (${error.code})`);
    throw error;
  }
}
