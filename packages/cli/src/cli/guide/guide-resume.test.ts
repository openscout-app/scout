import { required } from "../errors.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp, type AppOptions } from "tui";

import { isGuideQuestion, parseGuideFlags } from "../bare-scout.ts";
import { saveGuideChoice } from "./guide-agent.ts";
import { startGuideApp, type GuideAppHandle } from "./guide-app.ts";
import { GUIDE_COMMANDS, findGuideCommand, type GuideCommand } from "./guide-commands.ts";
import { describeGuideConversation, guideHistoryPath, readGuideConversation, saveGuideConversation } from "./guide-history.ts";
import { quickGuideCommands, quickLines } from "./guide-quick-commands.ts";

let home = "";
const before = process.env.OPENSCOUT_HOME;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "scout-guide-resume-"));
  process.env.OPENSCOUT_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.OPENSCOUT_HOME; else process.env.OPENSCOUT_HOME = before;
  rmSync(home, { recursive: true, force: true });
});

describe("scout <question>", () => {
  test("more than one word, or a question mark, is a question; one bare word stays a command", () => {
    expect(isGuideQuestion(["how", "do", "I", "start"])).toBe(true);
    expect(isGuideQuestion(["why is the runtime down"])).toBe(true);
    expect(isGuideQuestion(["help?"])).toBe(true);
    expect(isGuideQuestion(["stauts"])).toBe(false);
    expect(isGuideQuestion(["review", "--to", "hudson"])).toBe(false);
    expect(isGuideQuestion(["@hudson", "look at this"])).toBe(false);
  });

  test("flags come first, then the question; --continue takes no value", () => {
    expect(parseGuideFlags(["--model", "opus", "how", "do", "I", "pair?"])).toEqual({ model: "opus", question: "how do I pair?" });
    expect(parseGuideFlags(["-c"])).toEqual({ continue: true });
    expect(parseGuideFlags(["--continue", "--effort", "high", "--", "-p", "means what?"])).toEqual({ continue: true, effort: "high", question: "-p means what?" });
    expect(() => parseGuideFlags(["--model", "opus", "ask"])).toThrow("Commands come first");
  });
});

describe("the last conversation", () => {
  test("is saved under the OpenScout home and read back, newest twenty turns", () => {
    const turns = Array.from({ length: 25 }, (_, i) => ({ question: `q${i}`, answer: `a${i}` }));
    saveGuideConversation(turns, process.env, 1_000);
    expect(guideHistoryPath()).toBe(join(home, "guide", "last.json"));
    const saved = required(readGuideConversation(), "readGuideConversation");
    expect(saved.savedAt).toBe(1_000);
    expect(saved.turns.map(turn => turn.question)).toEqual(turns.slice(5).map(turn => turn.question));
  });

  test("none, or a broken file, reads as nothing to pick up", () => {
    expect(readGuideConversation()).toBeNull();
    saveGuideConversation([], process.env);
    expect(readGuideConversation()).toBeNull();
    saveGuideConversation([{ question: "q", answer: "a" }], process.env);
    writeFileSync(guideHistoryPath(), "{ not json");
    expect(readGuideConversation()).toBeNull();
  });

  test("says how much and how long ago", () => {
    const turns = [{ question: "q", answer: "a" }];
    expect(describeGuideConversation({ savedAt: 0, turns })).toBe("1 question");
    expect(describeGuideConversation({ savedAt: 0, turns: [...turns, ...turns] }, 0)).toBe("2 questions");
    expect(describeGuideConversation({ savedAt: 1, turns }, 1 + 2 * 3_600_000)).toBe("1 question from 2 hours ago");
    expect(describeGuideConversation({ savedAt: 1, turns }, 1 + 20_000)).toBe("1 question from just now");
  });
});

describe("your commands", () => {
  const io = (args = "") => ({ context: { cwd: "/tmp", env: {} } as never, runtime: "up" as const, args, last: null, deps: {}, print() {}, key: async () => "", read: async () => null });

  test("join under their own group; built-in names and bad entries are skipped", () => {
    const commands = quickGuideCommands({
      deploy: { run: "git push", summary: "push this branch" },
      st: "git status --short",
      search: "rg foo",
      "bad name": "true",
      empty: "  ",
    }, GUIDE_COMMANDS);
    expect(commands.map(c => [c.id, c.group, c.summary, c.cli])).toEqual([
      ["deploy", "yours", "push this branch", "git push"],
      ["st", "yours", "git status --short", "git status --short"],
    ]);
  });

  test("run in the folder with the words as arguments, without the model", async () => {
    const calls: unknown[] = [];
    const [command] = quickGuideCommands({ greet: "echo hi" }, [], async (run, args, options) => {
      calls.push([run, args, options.cwd]);
      return { code: 0, output: "hi there\n", timedOut: false };
    });
    let cli = required(command, "command").cli;
    const out = await required(command, "command").run({ ...io("there now"), setCli: value => { cli = value; } });
    expect(calls).toEqual([["echo hi", ["there", "now"], "/tmp"]]);
    expect(cli).toBe("echo hi there now");
    expect(out.map(row => row.map(([text]) => text).join(""))).toEqual(["hi there"]);
  });

  test("a real shell gets $@, and colour and failures read plainly", async () => {
    const [command] = quickGuideCommands({ hello: 'printf "\\033[31mred\\033[0m %s\\n" "$1"; exit 3' }, []);
    const out = await required(command, "command").run(io("world"));
    expect(out.map(row => row.map(([text]) => text).join(""))).toEqual(["red world", "Exited with 3."]);
    expect(quickLines({ code: 0, output: "", timedOut: false })[0][0][0]).toBe("Done, no output.");
    expect(required(quickLines({ code: null, output: "x", timedOut: true }).at(-1), "quickLines")[0][0]).toContain("Stopped after");
  });

  test("picking a model keeps them in user.json", () => {
    writeFileSync(join(home, "user.json"), JSON.stringify({ guide: { harness: "codex", effort: "high", commands: { st: "git status" } } }));
    saveGuideChoice({ harness: "claude", model: "sonnet" });
    const saved = JSON.parse(readFileSync(join(home, "user.json"), "utf8"));
    expect(saved.guide).toEqual({ commands: { st: "git status" }, harness: "claude", model: "sonnet" });
  });
});

describe("the full-screen guide opens on what it was given", () => {
  const commands: GuideCommand[] = [required(findGuideCommand("resume"), "findGuideCommand")];

  function guide(opening: Parameters<typeof startGuideApp>[0]["opening"], resume: (show: (turns: { question: string; answer: string }[]) => void) => string | null = () => null) {
    let app!: ReturnType<typeof createTestApp>;
    const asked: string[] = [];
    startGuideApp({
      version: "0.7.3",
      runtime: "up",
      commands,
      opening,
      makeIO: (_c, args, hooks) => ({ context: {} as never, runtime: "up", args, last: null, deps: {}, resume: () => resume(hooks.show), ...hooks }),
      onAnswer: () => {},
      ask: async question => { asked.push(question); return { text: `About ${question}`, meta: "claude · sonnet" }; },
      run: (options: AppOptions): GuideAppHandle => {
        app = createTestApp({ ...options, columns: 100, rows: 34 });
        return { redraw: () => app.frame.redraw(), stop: () => {} };
      },
    });
    const screen = async () => { await Bun.sleep(0); app.settle(); return app.screen().join("\n"); };
    return { get app() { return app; }, screen, asked };
  }

  test("earlier turns and the note, then the question asked", async () => {
    const g = guide({
      turns: [{ question: "what is a flight?", answer: "A flight is one ask." }],
      note: [[["Picked up 1 question.", "ash"]]],
      question: "and a receipt?",
    });
    const screen = await g.screen();
    expect(g.asked).toEqual(["and a receipt?"]);
    expect(screen).toContain("› what is a flight?");
    expect(screen).toContain("A flight is one ask.");
    expect(screen).toContain("earlier");
    expect(screen).toContain("Picked up 1 question.");
    expect(screen).toContain("About and a receipt?");
  });

  test("/resume shows the last conversation, or says there is none", async () => {
    let g = guide(undefined, show => { show([{ question: "how do I pair?", answer: "Run scout pair." }]); return "1 question from 2 hours ago"; });
    g.app.type("/resume");
    g.app.press("enter");
    let screen = await g.screen();
    expect(screen).toContain("› how do I pair?");
    expect(screen).toContain("Run scout pair.");
    expect(screen).toContain("Picked up 1 question from 2 hours ago");
    expect(screen).toContain("= scout --continue");

    g = guide(undefined);
    g.app.type("/resume");
    g.app.press("enter");
    screen = await g.screen();
    expect(screen).toContain("Nothing to pick up yet");
  });
});
