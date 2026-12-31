/**
 * The Computer card (`ui://scout/viewport.html`), shown by `scua_screenshot`,
 * `scua_layer_snapshot`, `scua_status`, `scua_drive_status` and
 * `scua_wm_windows`.
 *
 * It answers "what does the agent see": one capture with a caption, or one
 * status line, or the drive leases, or the windows. It has no actions: Scout
 * Computer is driven through its tools, and released with `scua_drive_release`.
 */
import { str } from "./ui-kit.ts";
import type { CallToolResult } from "./host-bridge.ts";
import { Card, ROW_CAP, empty, esc, header, more, plural, resultText, rows, skeleton, type Row } from "./card.ts";

type Lease = { leaseId?: string; agent?: string; task?: string; mode?: string; status?: string; targets?: string[] };
type View =
  | { kind: "capture"; src: string | null; caption: string; app: string | null }
  | { kind: "status"; available: boolean; line: string; detail: string | null }
  | { kind: "drive"; connected: boolean; leases: Lease[] }
  | { kind: "windows"; windows: Array<Record<string, unknown>> };

let view: View | null = null;
let failure: string | null = null;

const card = new Card("Computer", draw);

function fileName(path: string | null): string | null {
  return path ? path.split("/").pop() ?? path : null;
}

function hydrate(result: CallToolResult): void {
  const sc = (result.structuredContent ?? {}) as Record<string, unknown> & {
    status?: Record<string, unknown> & { permissions?: { missing?: string[] } };
    driveStatus?: { connected?: boolean; leases?: Lease[] }; preview?: Record<string, unknown>;
  };
  failure = null;
  if (sc.kind === "computer_status" || (sc.status && typeof sc.status.available === "boolean" && !sc.preview)) {
    const s = sc.status ?? {};
    const missing: string[] = s.permissions?.missing ?? [];
    view = {
      kind: "status",
      available: Boolean(s.available),
      line: s.available
        ? s.activeLeaseId ? `Driving · lease ${s.activeLeaseId}` : `Ready${s.driveState ? ` · ${s.driveState}` : ""}`
        : "Scout Computer isn't available.",
      detail: missing.length ? `Needs ${missing.join(" and ").replace(/_/gu, " ")} permission.` : str(s.reason) ?? str(s.startHint),
    };
  } else if (sc.kind === "drive_status" || sc.driveStatus) {
    const d = sc.driveStatus ?? {};
    view = { kind: "drive", connected: Boolean(d.connected), leases: Array.isArray(d.leases) ? d.leases : [] };
  } else if (sc.kind === "windows" || Array.isArray(sc.windows)) {
    view = { kind: "windows", windows: Array.isArray(sc.windows) ? sc.windows : [] };
  } else if (sc.kind === "screenshot" || sc.kind === "layer_snapshot" || sc.capturePath || sc.preview) {
    const preview = sc.preview ?? {};
    const src = typeof preview.dataUri === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/u.test(preview.dataUri) ? preview.dataUri : null;
    const dimensions = src && preview.downscaled && preview.sourceWidth && preview.sourceHeight
      ? `Preview of ${preview.sourceWidth} × ${preview.sourceHeight}`
      : null;
    const app = str(sc.bundleId) ?? (sc.pid ? `pid ${sc.pid}` : null);
    view = {
      kind: "capture",
      src,
      app,
      caption: [fileName(str(sc.capturePath)), dimensions, src ? null : preview.truncated ? "too large to show here" : "no preview"].filter(Boolean).join(" · "),
    };
  } else if (result.isError) {
    failure = resultText(result, 240) || "Scout Computer did not answer.";
  } else {
    failure = resultText(result, 240) || "Nothing to show.";
  }
  card.render();
}

function draw(): string {
  if (failure) return header("Computer") + empty("Scout Computer could not answer.", failure) + card.footer(null, []);
  if (!view) return header("Computer", null, "reading…") + skeleton(2);
  switch (view.kind) {
    case "capture":
      return header("Computer", view.app)
        + (view.src ? `<img class="c-shot" alt="${esc(`Capture${view.app ? ` of ${view.app}` : ""}`)}" src="${esc(view.src)}">` : "")
        + (view.caption ? `<div class="c-cap">${esc(view.caption)}</div>` : "")
        + card.footer(null, []);
    case "status":
      return header("Computer", "this machine")
        + `<div class="c-q">${esc(view.line)}</div>`
        + (view.detail ? `<div class="c-ctx">${esc(view.detail)}</div>` : "")
        + card.footer(null, []);
    case "drive": {
      const list = view.leases.slice(0, ROW_CAP).map((l): Row => ({
        tone: l.status === "active" ? "work" : "idle",
        title: str(l.task) ?? str(l.agent) ?? str(l.leaseId) ?? "Lease",
        meta: [str(l.agent), Array.isArray(l.targets) ? l.targets.join(", ") : null, str(l.mode), str(l.status)],
      }));
      return header("Computer", view.connected ? "drive leases" : "not connected")
        + (list.length ? rows(list) + (view.leases.length > ROW_CAP ? more(`+ ${view.leases.length - ROW_CAP} more`) : "") : empty("Nothing is driving this machine.", null))
        + card.footer(null, []);
    }
    case "windows": {
      const list = view.windows.slice(0, ROW_CAP).map((w): Row => ({
        tone: "idle",
        title: str(w.app) ?? str(w.bundleId) ?? "Window",
        meta: [str(w.title), w.display !== undefined ? `display ${w.display}` : null, w.windowId !== undefined ? `window ${w.windowId}` : null],
      }));
      return header("Computer", plural(view.windows.length, "window"))
        + (list.length ? rows(list) + (view.windows.length > ROW_CAP ? more(`+ ${view.windows.length - ROW_CAP} more`) : "") : empty("No windows.", null))
        + card.footer(null, []);
    }
  }
}

card.start({ result: hydrate });
