/**
 * The guide's frame: how a slash command's output looks, and the terminal
 * plumbing every command shares.
 *
 * A command returns lines of toned segments. The frame colours them, indents
 * them two spaces, and ends each answer with the plain CLI line it stands
 * for (`= scout radar --active`), so the guide always teaches the command
 * underneath. The footer stays pinned to the last row while the guide is
 * open: feedback is one command away from anywhere.
 */

import { createInterface, emitKeypressEvents, type Completer } from "node:readline";

/** The palette, shared with the Studio study of the guide. */
export type Tone = "bone" | "ash" | "smoke" | "ember" | "fault" | "signal" | "ok";
export type Seg = [text: string, tone?: Tone];
export type Line = Seg[];

const RGB: Record<Tone, [number, number, number]> = {
  bone: [240, 230, 216],
  ash: [138, 125, 111],
  smoke: [196, 182, 166],
  ember: [255, 133, 51],
  fault: [232, 96, 80],
  signal: [232, 185, 92],
  ok: [138, 196, 128],
};

/** A segment. `t("ready", "ok")`. */
export const t = (text: string, tone: Tone = "bone"): Seg => [text, tone];

/** One line from plain text, in one tone. */
export const line = (text: string, tone: Tone = "bone"): Line => (text ? [[text, tone]] : []);

/** Plain text lines, each in one tone. Blank strings stay blank lines. */
export const lines = (text: string, tone: Tone = "bone"): Line[] => text.split("\n").map(row => line(row, tone));

export function paint(text: string, tone: Tone, color: boolean): string {
  if (!color || !text) return text;
  // Bone is the terminal's own foreground: it stays readable on light themes.
  if (tone === "bone") return text;
  const [r, g, b] = RGB[tone];
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

export function plain(out: Line[]): string {
  return out.map(row => row.map(([text]) => text).join("")).join("\n");
}

/** A command's answer: two-space indent, a blank line either side, the CLI line last. */
export function renderAnswer(out: Line[], cli: string | undefined, color: boolean): string {
  const body = out.map(row => (row.length ? `  ${row.map(([text, tone]) => paint(text, tone ?? "bone", color)).join("")}` : ""));
  if (cli) body.push("", `  ${paint("= ", "ash", color)}${paint(cli, "ash", color)}`);
  return `\n${body.join("\n")}\n\n`;
}

/* ---------- the command list ---------- */

export type GuideGroup = "sees" | "now" | "does" | "yours";

export const GUIDE_GROUPS: { id: GuideGroup; label: string }[] = [
  { id: "sees", label: "Does Scout see my world?" },
  { id: "now", label: "What's going on?" },
  { id: "does", label: "What can it do for me?" },
  { id: "yours", label: "Your commands" },
];

export type GuideCommandSummary = { id: string; aliases?: string[]; group: GuideGroup; summary: string; usage?: string };

/** What `/` prints: the commands under the three questions they answer. */
export function renderCommandList(commands: GuideCommandSummary[]): Line[] {
  const width = Math.max(...commands.map(c => (c.usage ?? `/${c.id}`).length)) + 3;
  const out: Line[] = [];
  for (const group of GUIDE_GROUPS) {
    const members = commands.filter(c => c.group === group.id);
    if (!members.length) continue;
    if (out.length) out.push([]);
    out.push(line(group.label, "ash"));
    for (const c of members) out.push([t("  "), t((c.usage ?? `/${c.id}`).padEnd(width), "ember"), t(c.summary, "smoke")]);
  }
  out.push([], [t("Anything else is a question. ", "ash"), t("Tab", "smoke"), t(" completes a command.", "ash")]);
  return out;
}

/* ---------- the footer, pinned to the last row ---------- */

export const FOOTER: Line = [t("/feedback", "smoke"), t(" anytime  ·  ", "ash"), t("/", "smoke"), t(" commands  ·  ", "ash"), t("ctrl-c", "smoke"), t(" quit", "ash")];

/**
 * Reserve the last row with a scroll region and draw the footer there. The
 * guide scrolls above it. Returns a release that gives the row back; it runs
 * on exit too, so a crash never leaves the terminal short a row.
 */
export type PinnedFooter = { release(): void; redraw(): void };

export function pinFooter(footer: Line, output: NodeJS.WriteStream = process.stdout): PinnedFooter {
  if (!output.isTTY || (output.rows ?? 0) < 12) return { release() {}, redraw() {} };
  const draw = () => {
    const rows = output.rows ?? 24;
    const text = `  ${footer.map(([s, tone]) => paint(s, tone ?? "bone", true)).join("")}`;
    // Save cursor, set the region above the footer, draw the footer, restore.
    output.write(`\x1b7\x1b[1;${rows - 1}r\x1b[${rows};1H\x1b[2K${text}\x1b8`);
  };
  // Make room first so the region never cuts into what is on screen.
  output.write("\n\x1b[1A");
  draw();
  output.on("resize", draw);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    output.off("resize", draw);
    const rows = output.rows ?? 24;
    output.write(`\x1b7\x1b[r\x1b[${rows};1H\x1b[2K\x1b8`);
  };
  process.once("exit", release);
  return { release, redraw: () => { if (!released) draw(); } };
}

/**
 * Readline clears everything below the cursor when it redraws the prompt,
 * and a scroll region does not protect the footer from that. Hand readline
 * this stream instead: it passes everything through and draws the footer
 * again after each clear.
 */
export function footerSafe(output: NodeJS.WriteStream, redraw: () => void): NodeJS.WriteStream {
  return new Proxy(output, {
    get(target, prop) {
      if (prop === "write") {
        return (chunk: unknown, ...rest: unknown[]) => {
          const done = (target.write as (...a: unknown[]) => boolean)(chunk, ...rest);
          if (typeof chunk === "string" && /\x1b\[0?J/.test(chunk)) redraw();
          return done;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/* ---------- reading input ---------- */

/** The prompt's history lives here, across the short-lived readline interfaces. */
export type LineReader = { read(prompt: string): Promise<string | null>; history: string[] };

/**
 * Read one line. Each read gets a fresh interface, so a command can take the
 * raw keyboard in between (see `readKey`) without readline echoing into it.
 * Returns null on Ctrl-C or Ctrl-D.
 */
export function lineReader(completer?: Completer, output: NodeJS.WriteStream = process.stdout): LineReader {
  const history: string[] = [];
  return {
    history,
    read(prompt: string) {
      return new Promise(resolve => {
        const rl = createInterface({
          input: process.stdin,
          output,
          terminal: Boolean(process.stdin.isTTY),
          history: [...history],
          historySize: 200,
          removeHistoryDuplicates: true,
          completer,
        } as Parameters<typeof createInterface>[0]);
        let answered = false;
        rl.on("SIGINT", () => rl.close());
        rl.on("close", () => { if (!answered) resolve(null); });
        rl.question(prompt, answer => {
          answered = true;
          if (answer.trim() && history[0] !== answer) history.unshift(answer);
          rl.close();
          resolve(answer);
        });
      });
    },
  };
}

/**
 * Wait for one key, without echo: "enter", "escape", "ctrl-c", or the
 * character typed. For confirm steps like "⏎ send · e edit · esc cancel".
 */
export function readKey(): Promise<string> {
  const input = process.stdin;
  emitKeypressEvents(input);
  const raw = Boolean(input.isTTY);
  if (raw) input.setRawMode(true);
  input.resume();
  return new Promise(resolve => {
    input.once("keypress", (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
      if (raw) input.setRawMode(false);
      input.pause();
      if (key.ctrl && key.name === "c") return resolve("ctrl-c");
      if (key.name === "return" || key.name === "enter") return resolve("enter");
      if (key.name === "escape") return resolve("escape");
      resolve(text ?? key.name ?? "");
    });
  });
}

/** Tab completion for slash commands. Plain questions complete to nothing. */
export function slashCompleter(names: string[]): Completer {
  return (text: string) => {
    if (!text.startsWith("/") || text.includes(" ")) return [[], text];
    const hits = names.map(n => `/${n}`).filter(n => n.startsWith(text));
    return [hits.length === 1 ? [`${hits[0]} `] : hits, text];
  };
}

/* ---------- the spinner ---------- */

export function spinner(label: string, output: NodeJS.WriteStream = process.stdout): () => void {
  if (!output.isTTY) return () => {};
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let index = 0;
  const tick = () => output.write(`\r  ${paint(frames[index++ % frames.length]!, "ember", true)} ${paint(label, "ash", true)}`);
  tick();
  const timer = setInterval(tick, 90);
  return () => {
    clearInterval(timer);
    output.write("\r\x1b[2K");
  };
}
