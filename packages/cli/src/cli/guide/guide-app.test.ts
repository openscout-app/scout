import { required } from "../errors.ts";
import { describe, expect, test } from "bun:test";
import { createTestApp, type AppOptions } from "tui";

import { buildMark, crestAt, startGuideApp, type GuideAppHandle, type GuideAppOptions } from "./guide-app.ts";
import type { GuideCommand } from "./guide-commands.ts";
import { t } from "./guide-frame.ts";

const picked: Array<number | null> = [];
const commands: GuideCommand[] = [
  {
    id: "model", group: "sees", summary: "pick the model that answers here", cli: "scout --model <name>",
    run: async io => {
      const index = await required(io.choose, "io.choose")("Model", [
        { label: "claude-opus-5-5", group: "claude" },
        { label: "sonnet", group: "claude", current: true },
        { label: "gpt-6-luna", group: "codex" },
      ], 1);
      picked.push(index);
      return [[t(index === null ? "Kept." : `Picked ${index}.`)]];
    },
  },
  { id: "models", group: "sees", summary: "what Scout can run", cli: "scout runtimes", run: async () => [[t("claude  ready", "ok")]] },
  { id: "now", group: "now", summary: "what's running", cli: "scout radar --active", run: async () => [[t("3 active sessions")]] },
  { id: "waiting", group: "now", summary: "what's waiting on you", cli: "scout decision list", run: async () => [[t("nothing waiting")]] },
  {
    id: "feedback", aliases: ["f"], group: "does", summary: "tell us what broke", usage: "/feedback <note>", cli: "scout feedback",
    run: async io => {
      io.print([[t(`note: ${io.args}`)], [t("enter send · esc cancel", "ash")]]);
      return (await io.key()) === "enter" ? [[t("Sent.", "ok")]] : [[t("Cancelled.", "ash")]];
    },
  },
];

function guide(over: Partial<GuideAppOptions> = {}) {
  let test!: ReturnType<typeof createTestApp>;
  const asked: string[] = [];
  startGuideApp({
    version: "0.7.3",
    runtime: "up",
    commands,
    makeIO: (_c, args, hooks) => ({ context: {} as never, runtime: "up", args, last: null, deps: {}, ...hooks }),
    onAnswer: () => {},
    ask: async question => { asked.push(question); return { text: "Run this:\n\n```\nscout ask --to hudson \"hi\"\n```", meta: "claude · sonnet" }; },
    run: (options: AppOptions): GuideAppHandle => {
      test = createTestApp({ ...options, columns: 100, rows: 34 });
      return { redraw: () => test.frame.redraw(), stop: () => {} };
    },
    ...over,
  });
  const screen = async () => { await Bun.sleep(0); test.settle(); return test.screen().join("\n"); };
  return { get app() { return test; }, screen, asked };
}

describe("full-screen guide", () => {
  test("opens on the mark, the version, the runtime light and the footer", async () => {
    const g = guide();
    const screen = await g.screen();
    expect(screen).toContain("scout 0.7.3");
    expect(screen).toContain("● runtime answering");
    expect(screen).toMatch(/[⠀-⣿]{4}/);
    expect(screen).toContain("/feedback anytime");
  });

  test("a slash opens the command menu, which filters as you type", async () => {
    const g = guide();
    g.app.type("/");
    let screen = await g.screen();
    expect(screen).toContain("/models");
    expect(screen).toContain("/waiting");
    g.app.type("w");
    screen = await g.screen();
    expect(screen).toContain("what's waiting on you");
    expect(screen).not.toContain("what Scout can run");
  });

  test("enter runs the highlighted command and ends with its CLI line", async () => {
    const g = guide();
    g.app.type("/n");
    g.app.press("enter");
    const screen = await g.screen();
    expect(screen).toContain("› /now");
    expect(screen).toContain("3 active sessions");
    expect(screen).toContain("= scout radar --active");
    expect(screen).not.toMatch(/⢸⣿/); // The landing folds away after the first answer.
  });

  test("a mistyped command points at the nearest one", async () => {
    const g = guide();
    g.app.type("/wait ");
    g.app.press("enter");
    expect(await g.screen()).toContain("Did you mean /waiting?");
  });

  test("a confirm step waits for one key and nothing else", async () => {
    const g = guide();
    g.app.type("/f mesh doctor didn't help");
    g.app.press("enter");
    let screen = await g.screen();
    expect(screen).toContain("note: mesh doctor didn't help");
    expect(screen).toContain("press a key");
    g.app.press("escape");
    screen = await g.screen();
    expect(screen).toContain("Cancelled.");
    expect(screen).not.toContain("Sent.");
  });

  test("a question goes to the harness and its markdown answer lands in the log", async () => {
    const g = guide();
    g.app.type("how do I hand off work?");
    g.app.press("enter");
    const screen = await g.screen();
    expect(g.asked).toEqual(["how do I hand off work?"]);
    expect(screen).toContain('scout ask --to hudson "hi"');
    expect(screen).toContain("claude · sonnet");
  });

  test("the mark is a hexagon of braille with a core, and the crest rests between sweeps", () => {
    const mark = buildMark();
    expect(mark).toHaveLength(9);
    expect(mark.flat().some(cell => cell?.core)).toBe(true);
    expect(crestAt(0)).toBeNull();
    expect(crestAt(500 + 650)).toBeCloseTo(0.5, 1);
    expect(crestAt(500 + 2000)).toBeNull();
  });

  test("a picker opens in the menu's place, moves with the arrows, and Esc keeps what you have", async () => {
    picked.length = 0;
    const g = guide({ agentLabel: () => "claude · sonnet" });
    g.app.type("/model");
    g.app.press("enter");
    let screen = await g.screen();
    expect(screen).toContain("Model");
    expect(screen).toContain("sonnet ●");
    expect(screen).toContain("codex");
    expect(screen).toContain("enter picks");
    expect(screen).toMatch(/› sonnet/);
    g.app.press("down");
    screen = await g.screen();
    expect(screen).toMatch(/› gpt-6-luna/);
    g.app.type("x"); // Typing does nothing while a picker is open.
    g.app.press("enter");
    screen = await g.screen();
    expect(picked).toEqual([2]);
    expect(screen).toContain("Picked 2.");
    expect(screen).not.toContain("enter picks");
    expect(screen).toContain("claude · sonnet");
    g.app.type("/model");
    g.app.press("enter");
    await g.screen();
    g.app.press("escape");
    screen = await g.screen();
    expect(picked).toEqual([2, null]);
    expect(screen).toContain("Kept.");
  });
});
