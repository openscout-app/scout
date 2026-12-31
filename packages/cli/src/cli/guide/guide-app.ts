import { required } from "../errors.ts";
/**
 * The guide, full screen, on tui (github.com/vercel-labs/tui).
 *
 * The screen, top to bottom: the landing (the shimmer mark, the name, the
 * runtime light) that folds to a two-line header after the first answer; the
 * log, newest at the bottom; the command menu, which opens over the input as
 * soon as a line starts with `/` and filters as you type; the input; the
 * footer.
 *
 * Commands are the same registry the plain frame runs (`guide-commands.ts`):
 * they return toned lines and never know which frame draws them. Answers to
 * questions are markdown, laid out to the width of the screen.
 */

import {
  createMarkdown,
  drawLines,
  type Frame,
  Input,
  runApp,
  split,
  text,
  type AppOptions,
  type Theme,
  type Key,
  type Line as TuiLine,
} from "tui";

import type { GuideChoice, GuideCommand, GuideIO } from "./guide-commands.ts";
import { findGuideCommand, suggestGuideCommand } from "./guide-commands.ts";
import { GUIDE_GROUPS, plain, type Line, type Tone } from "./guide-frame.ts";
import type { GuideTurn } from "./guide-history.ts";

/* ---------- colour ---------- */

type Hex = `#${string}`;
const HEX: Record<Tone, Hex> = {
  bone: "#f0e6d8", ash: "#8a7d6f", smoke: "#c4b6a6", ember: "#ff8533", fault: "#e86050", signal: "#e8b95c", ok: "#8ac480",
};
const PICKED: Hex = "#2a211a";

/** tui's theme in Scout's palette: menus, markdown headings, code and links. */
const THEME: Theme = {
  primary: { fg: HEX.ember },
  success: { fg: HEX.ok },
  destructive: { fg: HEX.fault },
  muted: { fg: HEX.ash },
  highlight: { fg: HEX.bone, bg: PICKED },
  selected: { fg: HEX.ember, bold: true },
  code: { fg: HEX.smoke },
  link: { fg: HEX.ember, underline: true },
  heading: { fg: HEX.bone, bold: true },
  border: { fg: HEX.ash, dim: true },
  match: { fg: HEX.ember, bold: true },
};

/* ---------- the shimmer mark, in braille ---------- */

type Rgb = readonly [number, number, number];
const RGB = { ash: [138, 125, 111], bone: [240, 230, 216], ember: [255, 133, 51], hot: [255, 214, 168], fault: [232, 96, 80] } satisfies Record<string, Rgb>;
const mix = (a: Rgb, b: Rgb, t: number): Hex =>
  `#${[0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * t).toString(16).padStart(2, "0")).join("")}`;

type MarkCell = { ch: string; core: boolean } | null;

/** The shimmer mark's hexagon: every braille dot sampled, 2x4 a cell, so the edges hold. */
export function buildMark(cells = 20, lines = 9): MarkCell[][] {
  const corners = Array.from({ length: 6 }, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI) / 3;
    return [0.76 * Math.cos(a), 0.76 * Math.sin(a)] as const;
  });
  const toSegment = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
    const dx = bx - ax, dy = by - ay;
    const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };
  const outline = (x: number, y: number) => Math.min(...corners.map((v, i) => toSegment(x, y, ...v, ...corners[(i + 1) % 6])));
  const inside = (x: number, y: number, r: number) => Math.abs(x) <= r * 0.8660254 && Math.abs(y) <= r - Math.abs(x) / 1.7320508;
  const BITS = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
  return Array.from({ length: lines }, (_, cy) => Array.from({ length: cells }, (_, cx) => {
    let v = 0, core = 0, ring = 0;
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 2; dx++) {
      const x = ((cx * 2 + dx + 0.5) / (cells * 2)) * 2 - 1, y = ((cy * 4 + dy + 0.5) / (lines * 4)) * 2 - 1;
      const ringness = Math.exp(-((outline(x, y) / 0.06) ** 2));
      const inCore = inside(x, y, 0.34);
      if (ringness * 0.92 + (inCore ? 0.34 : 0) < 0.2) continue;
      v |= BITS[dy][dx];
      if (inCore && ringness < 0.3) core++; else ring++;
    }
    return v ? { ch: String.fromCodePoint(0x2800 + v), core: core > ring } : null;
  }));
}

const MARK = buildMark();
const SWEEP_MS = 1300, PERIOD_MS = 4200, FIRST_SWEEP_MS = 500;

/** Where the light crest sits across the mark, 0..1, or null between sweeps. */
export function crestAt(ms: number): number | null {
  const u = ms - FIRST_SWEEP_MS;
  if (u < 0) return null;
  const p = u % PERIOD_MS;
  return p < SWEEP_MS ? -0.25 + 1.5 * (p / SWEEP_MS) : null;
}

/* ---------- the guide's state ---------- */

type Entry = { kind: "lines"; lines: Line[] } | { kind: "markdown"; text: string; meta: string };

export type GuideAppOptions = {
  version: string;
  runtime: "up" | "down";
  commands: GuideCommand[];
  /** Runs one command with the frame's keyboard and output; `show` replays earlier turns as answers. */
  makeIO: (command: GuideCommand, args: string, hooks: GuideAppHooks) => GuideIO;
  /** Answers one question; the signal aborts it on Ctrl-C. */
  ask: (question: string, signal: AbortSignal) => Promise<{ text: string; meta: string }>;
  /** What /feedback says it is about. */
  onAnswer: (input: string, text: string) => void;
  /** Who answers, shown at the right of the footer: "claude · claude-sonnet-5-5 · high". */
  agentLabel?: () => string;
  /** What the guide opens on: `scout --continue`'s earlier turns, a note, and `scout "…"`'s question. */
  opening?: { turns?: GuideTurn[]; note?: Line[]; question?: string };
  /** For tests: runs the app without a terminal (tui's `createTestApp`). */
  run?: (options: AppOptions) => GuideAppHandle;
};

export type GuideAppHooks = Pick<GuideIO, "print" | "key" | "read" | "setCli" | "choose"> & { show(turns: GuideTurn[]): void };

export type GuideAppHandle = { redraw(): void; stop(): void; done?: () => Promise<number> };

export function startGuideApp(options: GuideAppOptions) {
  const { commands } = options;
  const log: Entry[] = [];
  const history: string[] = [];
  const started = Date.now();
  let draft = "";
  let pick = 0;
  let scroll = 0;
  let recall = -1;
  let busy: { label: string; abort?: AbortController } | null = null;
  let waitingKey: ((key: string) => void) | null = null;
  let reading: { label: string; resolve: (value: string | null) => void } | null = null;
  let choosing: { title: string; rows: GuideChoice[]; at: number; resolve: (index: number | null) => void } | null = null;
  const endChoice = (index: number | null) => {
    const { resolve } = required(choosing, "choosing");
    choosing = null;
    app.redraw();
    resolve(index);
  };
  let markdown: ReturnType<typeof createMarkdown> | null = null;

  const menu = () => {
    if (reading || waitingKey || choosing || !draft.startsWith("/") || /\s/.test(draft)) return [];
    const q = draft.slice(1).toLowerCase();
    return commands.filter(c => c.id.startsWith(q) || c.aliases?.some(a => a.startsWith(q)));
  };
  const push = (entry: Entry) => { log.push(entry); scroll = 0; app.redraw(); };
  const say = (lines: Line[]) => push({ kind: "lines", lines });
  const echo = (input: string) => say([[["› ", "ember"], [input, "bone"]]]);
  /** Earlier turns, as they looked when they were answered. */
  const show = (turns: GuideTurn[]) => {
    for (const turn of turns) {
      log.push({ kind: "lines", lines: [[["› ", "ember"], [turn.question, "bone"]]] }, { kind: "markdown", text: turn.answer, meta: "earlier" });
    }
    scroll = 0;
    app.redraw();
  };

  async function runCommand(command: GuideCommand, args: string, raw: string) {
    let cli = command.cli;
    busy = { label: command.reading ?? "working…" };
    app.redraw();
    const quiet = () => { busy = null; };
    const io = options.makeIO(command, args, {
      setCli: value => { cli = value; },
      print: out => { quiet(); say(out); },
      show: turns => { quiet(); show(turns); },
      key: () => { quiet(); app.redraw(); return new Promise(resolve => { waitingKey = resolve; }); },
      read: label => {
        quiet();
        draft = "";
        app.redraw();
        return new Promise(resolve => { reading = { label, resolve }; });
      },
      choose: (title, rows, initial = 0) => {
        quiet();
        if (!rows.length) return Promise.resolve(null);
        return new Promise(resolve => {
          choosing = { title, rows, at: Math.max(0, Math.min(initial, rows.length - 1)), resolve };
          app.redraw();
        });
      },
    });
    let out: Line[];
    try {
      out = await command.run(io);
    } catch (error) {
      out = [[[`Couldn't read that: ${error instanceof Error ? error.message : String(error)}`, "fault"]]];
    }
    quiet();
    say([...out, [], [["= ", "ash"], [cli, "ash"]]]);
    if (command.id !== "feedback") options.onAnswer(raw, plain(out));
  }

  async function runQuestion(question: string) {
    const abort = new AbortController();
    busy = { label: "thinking…", abort };
    app.redraw();
    try {
      const answer = await options.ask(question, abort.signal);
      busy = null;
      push({ kind: "markdown", text: answer.text.trim(), meta: answer.meta });
      options.onAnswer(question, answer.text.trim());
    } catch (error) {
      busy = null;
      say([[[abort.signal.aborted ? "Stopped." : error instanceof Error ? error.message : String(error), abort.signal.aborted ? "ash" : "fault"]]]);
    }
  }

  function submit(value: string) {
    if (reading) {
      const { resolve } = reading;
      reading = null;
      draft = "";
      resolve(value);
      return;
    }
    if (busy) return;
    const open = menu();
    const typed = value.trim();
    const raw = open.length && !findGuideCommand(typed.slice(1), commands) ? `/${open[Math.min(pick, open.length - 1)].id}` : typed;
    draft = "";
    pick = 0;
    recall = -1;
    if (!raw) return app.redraw();
    if (history[0] !== raw) history.unshift(raw);
    if (["exit", "quit", "/exit", "/quit", "q"].includes(raw)) return app.stop();
    echo(raw);
    if (raw === "/" || raw === "/help" || raw === "?") {
      say(commands.length ? listLines(commands) : []);
      return;
    }
    const slash = raw.match(/^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i);
    if (slash) {
      const command = findGuideCommand(slash[1], commands);
      if (!command) {
        const near = suggestGuideCommand(slash[1], commands);
        say([[[`No /${slash[1]} here. `, "ash"], ...(near ? [["Did you mean ", "ash"], [`/${near.id}`, "ember"], ["? ", "ash"]] as Line : []), ["/", "smoke"], [" lists them all.", "ash"]]]);
        return;
      }
      void runCommand(command, (slash[2] ?? "").trim(), raw);
      return;
    }
    void runQuestion(raw);
  }

  /* ---------- drawing ---------- */

  const style = (frame: Frame, tone: Tone, extra: Record<string, unknown> = {}) => frame.styles.style({ fg: HEX[tone], ...extra });

  function toTui(frame: Frame, columns: number): TuiLine[] {
    markdown ??= createMarkdown(frame.styles, THEME);
    const out: TuiLine[] = [];
    for (const entry of log) {
      if (entry.kind === "lines") {
        for (const row of entry.lines) out.push([{ text: "  ", style: 0 }, ...row.map(([t, tone]) => ({ text: t, style: style(frame, tone ?? "bone") }))]);
      } else {
        out.push([]);
        for (const row of markdown.lines(entry.text, Math.max(20, Math.min(columns - 4, 88)))) out.push([{ text: "  ", style: 0 }, ...row]);
        out.push([], [{ text: "  ", style: 0 }, { text: entry.meta, style: style(frame, "ash") }]);
      }
      out.push([]);
    }
    return out;
  }

  function drawMark(frame: Frame, x0: number, y0: number) {
    const crest = crestAt(Date.now() - started);
    const width = MARK[0].length;
    const up = options.runtime === "up";
    MARK.forEach((row, y) => row.forEach((cell, x) => {
      if (!cell) return;
      const lift = crest === null ? 0 : Math.exp(-((((x + 0.5) / width - crest) / 0.14) ** 2));
      const fg = cell.core ? (up ? mix(RGB.ember, RGB.hot, lift * 0.85) : mix(RGB.fault, RGB.hot, lift * 0.4)) : mix(RGB.ash, RGB.bone, 0.35 + 0.65 * lift);
      text(frame, x0 + x, y0 + y, cell.ch, frame.styles.style({ fg }));
    }));
    frame.animate();
  }

  function drawStatus(frame: Frame, x: number, y: number) {
    x = text(frame, x, y, "scout", style(frame, "bone", { bold: true })) + 1;
    x = text(frame, x, y, options.version, style(frame, "ash")) + 2;
    x = text(frame, x, y, "●", style(frame, options.runtime === "up" ? "ember" : "fault")) + 1;
    text(frame, x, y, options.runtime === "up" ? "runtime answering" : "runtime not answering", style(frame, "ash"));
  }

  const INTRO = "Ask what Scout does, how to start, or what's broken. Answers use your own Claude or Codex.";

  function view(frame: Frame) {
    const open = menu();
    const shown = open.slice(0, 12);
    const landing = log.length === 0 && !busy;
    const roomForMark = frame.rect.rows >= 24 && frame.rect.columns >= 60;
    const headRows = landing && roomForMark ? MARK.length + 3 : 3;
    const picker = choosing ? Math.min(choosing.rows.length, Math.max(3, frame.rect.rows - 12), 14) : 0;
    const menuRows = choosing ? picker + 1 : shown.length ? shown.length + 1 : 0;
    const [head, body, menuRect, entry, foot] = split(frame.rect, "rows", [headRows, -1, menuRows, 1, 1]);

    if (landing && roomForMark) {
      drawMark(frame, 2, head.y + 1);
      const x = 2 + MARK[0].length + 4, mid = head.y + 1 + Math.floor(MARK.length / 2);
      drawStatus(frame, x, mid - 1);
      text(frame, x, mid + 1, "/ for commands, or just ask.", style(frame, "ash"));
      text(frame, 2, head.y + MARK.length + 2, INTRO, style(frame, "ash"), head);
    } else {
      drawStatus(frame, 2, head.y + 1);
      text(frame, 2, head.y + 2, INTRO, style(frame, "ash"), head);
    }

    // The log, newest at the bottom.
    const lines = toTui(frame, frame.rect.columns);
    const offset = Math.max(0, lines.length - body.rows - scroll);
    drawLines(frame, body, lines, offset);
    if (busy) {
      const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor((Date.now() - started) / 90) % 10];
      const y = body.y + body.rows - 1;
      text(frame, 2, y, `${spin} `, style(frame, "ember"));
      text(frame, 4, y, busy.label, style(frame, "ash"));
      frame.animate();
    }

    // A picker (/model, /effort): a window of rows around the highlighted one.
    if (choosing) {
      let y = menuRect.y;
      const rule = Math.max(0, frame.rect.columns - 4);
      const title = ` ${choosing.title} `;
      text(frame, 2, y, "─".repeat(rule), style(frame, "ash", { dim: true }));
      text(frame, 4, y++, title, style(frame, "smoke"));
      const top = Math.max(0, Math.min(choosing.at - Math.floor(picker / 2), choosing.rows.length - picker));
      const width = Math.max(...choosing.rows.map(r => r.label.length)) + 4;
      for (let i = top; i < top + picker; i++) {
        const row = choosing.rows[i];
        const on = i === choosing.at;
        const bg = on ? { bg: PICKED } : {};
        if (on) text(frame, 2, y, " ".repeat(rule), frame.styles.style({ bg: PICKED }));
        text(frame, 2, y, on ? "›" : " ", style(frame, "ember", bg));
        const after = text(frame, 4, y, row.label, style(frame, row.current ? "ember" : on ? "bone" : "smoke", { ...bg, bold: on }));
        if (row.current) text(frame, after + 1, y, "●", style(frame, "ember", bg));
        if (row.hint) text(frame, 4 + width, y, row.hint, style(frame, "ash", bg));
        const group = row.group && (i === top || choosing.rows[i - 1].group !== row.group) ? row.group : "";
        if (group && frame.rect.columns >= 60) text(frame, frame.rect.columns - group.length - 3, y, group, style(frame, "ash", bg));
        y++;
      }
    }

    // The command menu.
    if (shown.length && !choosing) {
      let y = menuRect.y;
      text(frame, 2, y++, "─".repeat(Math.max(0, frame.rect.columns - 4)), style(frame, "ash", { dim: true }));
      pick = Math.min(pick, shown.length - 1);
      let group = "";
      for (const [i, c] of shown.entries()) {
        const on = i === pick;
        const bg = on ? { bg: PICKED } : {};
        if (on) text(frame, 2, y, " ".repeat(Math.max(0, frame.rect.columns - 4)), frame.styles.style({ bg: PICKED }));
        text(frame, 2, y, on ? "›" : " ", style(frame, "ember", bg));
        text(frame, 4, y, c.usage ?? `/${c.id}`, style(frame, "ember", { ...bg, bold: on }));
        text(frame, 22, y, c.summary, style(frame, on ? "bone" : "smoke", bg));
        const label = required(GUIDE_GROUPS.find(g => g.id === c.group), "result").label;
        if (label !== group && frame.rect.columns >= 80) text(frame, frame.rect.columns - label.length - 3, y, label, style(frame, "ash", bg));
        group = label;
        y++;
      }
    }

    // The input, or the keys a confirm step or a picker takes.
    if (choosing) {
      text(frame, 2, entry.y, "›", style(frame, "ember"));
      text(frame, 4, entry.y, "↑↓ move  ·  enter picks  ·  esc keeps what you have", style(frame, "ash"));
    } else if (waitingKey) {
      text(frame, 2, entry.y, "›", style(frame, "ember"));
      text(frame, 4, entry.y, "press a key", style(frame, "ash"));
    } else {
      const label = reading ? `${reading.label} ` : "› ";
      const x = text(frame, 2, entry.y, label, style(frame, reading ? "ash" : "ember"));
      Input.Root(frame, {
        id: "guide-input",
        label: "Ask Scout",
        value: draft,
        placeholder: reading ? "" : "Ask anything, or / for commands",
        onValueChange: value => { draft = value; pick = 0; },
        onSubmit: value => submit(value),
      }, root => Input.Field(root, { ...entry, x, columns: Math.max(10, entry.columns - x - 2) }));
    }

    // The footer.
    let x = 2;
    const footer: [string, Tone][] = busy?.abort
      ? [["ctrl-c", "smoke"], [" stops the answer", "ash"]]
      : [["/feedback", "smoke"], [" anytime  ·  ", "ash"], ["/", "smoke"], [" commands  ·  ", "ash"], ["pgup", "smoke"], [" history  ·  ", "ash"], ["ctrl-c", "smoke"], [" quit", "ash"]];
    for (const [t, tone] of footer) x = text(frame, x, foot.y, t, style(frame, tone));
    const label = options.agentLabel?.();
    if (label && x + label.length + 4 <= foot.columns) text(frame, foot.columns - label.length - 2, foot.y, label, style(frame, "ash"));
  }

  function keys(key: Key): boolean {
    if (choosing) {
      const n = choosing.rows.length;
      if (key.name === "down") { choosing.at = (choosing.at + 1) % n; app.redraw(); }
      else if (key.name === "up") { choosing.at = (choosing.at - 1 + n) % n; app.redraw(); }
      else if (key.name === "pagedown") { choosing.at = Math.min(n - 1, choosing.at + 10); app.redraw(); }
      else if (key.name === "pageup") { choosing.at = Math.max(0, choosing.at - 10); app.redraw(); }
      else if (key.name === "enter") endChoice(choosing.at);
      else if (key.name === "escape" || (key.ctrl && key.base === "c")) endChoice(null);
      return true; // A picker takes every key while it is open.
    }
    if (waitingKey) {
      const resolve = waitingKey;
      waitingKey = null;
      resolve(key.ctrl && key.base === "c" ? "ctrl-c" : key.name === "enter" ? "enter" : key.name === "escape" ? "escape" : key.text || key.name);
      app.redraw();
      return true;
    }
    if (key.ctrl && key.base === "c") {
      if (busy?.abort) { busy.abort.abort(); return true; }
      if (reading) { const { resolve } = reading; reading = null; resolve(null); app.redraw(); return true; }
      return false; // Quit.
    }
    if (key.name === "escape" && reading) { const { resolve } = reading; reading = null; draft = ""; resolve(null); app.redraw(); return true; }
    const open = menu();
    if (open.length) {
      const n = Math.min(open.length, 12);
      if (key.name === "down") { pick = (pick + 1) % n; app.redraw(); return true; }
      if (key.name === "up") { pick = (pick - 1 + n) % n; app.redraw(); return true; }
      if (key.name === "tab") { draft = `/${open[pick].id} `; app.redraw(); return true; }
      if (key.name === "escape") { draft = ""; app.redraw(); return true; }
    } else if (!reading && (key.name === "up" || key.name === "down") && history.length) {
      recall = key.name === "up" ? Math.min(recall + 1, history.length - 1) : Math.max(recall - 1, -1);
      draft = recall < 0 ? "" : history[recall];
      app.redraw();
      return true;
    }
    if (key.name === "pageup") { scroll += 10; app.redraw(); return true; }
    if (key.name === "pagedown") { scroll = Math.max(0, scroll - 10); app.redraw(); return true; }
    return false;
  }

  const app: GuideAppHandle = (options.run ?? runApp)({ view, keys: key => keys(key), theme: THEME });
  const { turns, note, question } = options.opening ?? {};
  if (turns?.length) show(turns);
  if (note?.length) say(note);
  if (question) submit(question);
  return app;
}

/** What `/` prints in the log: the commands under the three questions. */
function listLines(commands: GuideCommand[]): Line[] {
  const out: Line[] = [];
  for (const group of GUIDE_GROUPS) {
    const members = commands.filter(c => c.group === group.id);
    if (!members.length) continue;
    if (out.length) out.push([]);
    out.push([[group.label, "ash"]]);
    for (const c of members) out.push([["  ", "bone"], [(c.usage ?? `/${c.id}`).padEnd(19), "ember"], [c.summary, "smoke"]]);
  }
  return out;
}
