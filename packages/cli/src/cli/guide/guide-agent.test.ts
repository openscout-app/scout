import { required } from "../errors.ts";
import { describe, expect, test } from "bun:test";

import { parseGuideFlags, isGuideFlag } from "../bare-scout.ts";
import { createScoutCommandContext } from "../context.ts";
import { initialGuideChoice, resolveGuideModel, type GuideAgent, type GuideAgentChoice, type GuideCatalog } from "./guide-agent.ts";
import { findGuideCommand, type GuideHarness, type GuideIO } from "./guide-commands.ts";
import { plain } from "./guide-frame.ts";

const harnesses: GuideHarness[] = [
  { id: "claude", state: "ready", models: ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "codex", state: "ready", models: ["gpt-6.2-sol", "gpt-6-luna"], efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "pi", state: "missing", models: [], efforts: [] },
];
const catalog: GuideCatalog = {
  claude: { models: harnesses[0].models, efforts: harnesses[0].efforts },
  codex: { models: harnesses[1].models, efforts: harnesses[1].efforts },
};

function stubAgent(choice: GuideAgentChoice): GuideAgent & { picks: GuideAgentChoice[] } {
  const picks: GuideAgentChoice[] = [];
  return {
    picks,
    get: () => choice,
    set: next => { choice = next; picks.push(next); },
    fresh: () => false,
    answer: async () => ({ text: "", harness: choice.harness, model: choice.model }),
    close: async () => {},
  };
}

async function run(name: string, args: string, agent: GuideAgent, saved: GuideAgentChoice[] = [], choose?: GuideIO["choose"]) {
  let cli = "";
  const io: GuideIO = {
    context: createScoutCommandContext({ cwd: "/work/project", env: {} }),
    runtime: "up", args, last: null, agent,
    deps: { harnesses: async () => harnesses, saveChoice: choice => { saved.push(choice); } },
    print: () => {}, key: async () => "escape", read: async () => null,
    setCli: value => { cli = value; },
    ...(choose ? { choose } : {}),
  };
  const out = plain(await required(findGuideCommand(name), "findGuideCommand").run(io));
  expect(out.split("\n").every(row => Bun.stringWidth(row) <= 78)).toBe(true);
  return { out, cli };
}

describe("guide model names", () => {
  test("an exact id wins, then the newest id containing the name, current harness first", () => {
    expect(resolveGuideModel("claude-opus-5", "claude", catalog)).toEqual({ harness: "claude", model: "claude-opus-5" });
    expect(resolveGuideModel("opus", "claude", catalog)).toEqual({ harness: "claude", model: "claude-opus-5-5" });
    expect(resolveGuideModel("Sol", "claude", catalog)).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
    expect(resolveGuideModel("gemini", "claude", catalog)).toBeNull();
    expect(resolveGuideModel("  ", "claude", catalog)).toBeNull();
  });

  test("the starting pick is flags, then the saved pick, then quota order", () => {
    expect(initialGuideChoice({}, undefined, [])).toEqual({ harness: "claude", model: "sonnet" });
    expect(initialGuideChoice({}, undefined, ["codex", "claude"])).toEqual({ harness: "codex", model: "gpt-6-luna" });
    const saved = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
    expect(initialGuideChoice({}, saved, ["codex"])).toEqual({ harness: "claude", model: "claude-opus-5-5", effort: "high" });
    expect(initialGuideChoice({ effort: "low" }, saved, [])).toEqual({ harness: "claude", model: "claude-opus-5-5", effort: "low" });
    // A saved model and effort belong to their harness; another harness starts from its defaults.
    expect(initialGuideChoice({ harness: "codex" }, saved, [])).toEqual({ harness: "codex", model: "gpt-6-luna" });
    expect(initialGuideChoice({}, { harness: "gemini" }, [])).toEqual({ harness: "claude", model: "sonnet" });
  });
});

describe("guide flags", () => {
  test("a bare scout takes --model, -m, --effort and --harness, as scout -p does", () => {
    expect(["--model", "-m", "--effort=high", "--harness"].every(isGuideFlag)).toBe(true);
    expect(["ask", "-p", "--json", undefined].some(isGuideFlag)).toBe(false);
    expect(parseGuideFlags(["--model", "opus", "--effort=HIGH"])).toEqual({ model: "opus", effort: "high" });
    expect(parseGuideFlags(["-m", "sol", "--harness", "codex"])).toEqual({ model: "sol", harness: "codex" });
    expect(() => parseGuideFlags(["--harness", "pi"])).toThrow("claude or codex");
    expect(() => parseGuideFlags(["--model"])).toThrow("needs a value");
    expect(() => parseGuideFlags(["--model", "opus", "ask"])).toThrow("Commands come first");
  });
});

describe("/model and /effort", () => {
  test("/model lists what Scout can run and who answers now", async () => {
    const { out } = await run("model", "", stubAgent({ harness: "claude", model: "sonnet" }));
    expect(out).toContain("claude-opus-5-5");
    expect(out).toContain("The guide answers with claude · sonnet.");
    expect(out).toContain("/model <name>");
  });

  test("/model opus switches, keeps a valid effort, saves the pick and names the flag", async () => {
    const agent = stubAgent({ harness: "claude", model: "sonnet", effort: "high" });
    const saved: GuideAgentChoice[] = [];
    const { out, cli } = await run("model", "opus", agent, saved);
    expect(agent.picks).toEqual([{ harness: "claude", model: "claude-opus-5-5", effort: "high" }]);
    expect(saved).toEqual(agent.picks);
    expect(out).toContain("Next answers come from claude · claude-opus-5-5 · high.");
    expect(out).not.toContain("new session");
    expect(cli).toBe("scout --model claude-opus-5-5 --effort high");
  });

  test("/model across harnesses starts a new session and drops an effort the other harness lacks", async () => {
    const agent = stubAgent({ harness: "codex", model: "gpt-6-luna", effort: "ultra" });
    const { out } = await run("model", "claude", agent);
    expect(agent.picks).toEqual([{ harness: "claude", model: "sonnet" }]);
    expect(out).toContain("Effort ultra isn't a claude level");
    expect(out).toContain("A new session starts; your recent questions go with it.");
    expect((await run("model", "codex sol", agent)).out).toContain("codex · gpt-6.2-sol");
  });

  test("/model with an unknown name changes nothing", async () => {
    const agent = stubAgent({ harness: "claude", model: "sonnet" });
    expect((await run("model", "gemini", agent)).out).toContain('No Claude or Codex model Scout knows matches "gemini"');
    expect((await run("model", "codex opus", agent)).out).toContain('No codex model Scout knows matches "opus"');
    expect(agent.picks).toEqual([]);
  });

  test("/effort lists, sets, refuses unknown levels and goes back to default", async () => {
    const agent = stubAgent({ harness: "claude", model: "sonnet" });
    const listed = (await run("effort", "", agent)).out;
    expect(listed).toContain("Effort is claude's default.");
    expect(listed).toContain("low · medium · high · xhigh · max");
    expect((await run("effort", "ultra", agent)).out).toContain("claude doesn't take effort ultra");
    expect(agent.picks).toEqual([]);
    const set = await run("effort", "High", agent);
    expect(agent.picks.at(-1)).toEqual({ harness: "claude", model: "sonnet", effort: "high" });
    expect(set.cli).toBe("scout --model sonnet --effort high");
    await run("effort", "default", agent);
    expect(agent.picks.at(-1)).toEqual({ harness: "claude", model: "sonnet" });
  });

  test("/model with no name picks a model, then its effort, in the full-screen guide", async () => {
    const agent = stubAgent({ harness: "claude", model: "sonnet", effort: "high" });
    const asked: Array<{ title: string; labels: string[]; current: string[]; initial?: number }> = [];
    const answers = [3, 2];
    const choose: GuideIO["choose"] = async (title, rows, initial) => {
      asked.push({ title, labels: rows.map(r => r.label), current: rows.filter(r => r.current).map(r => r.label), initial });
      return required(answers.shift(), "answers.shift");
    };
    const { out } = await run("model", "", agent, [], choose);
    // The alias in use stays visible and marked; only ready Claude and Codex models are offered.
    expect(asked[0]).toEqual({
      title: "Model",
      labels: ["sonnet", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "gpt-6.2-sol", "gpt-6-luna"],
      current: ["sonnet"], initial: 0,
    });
    expect(asked[1]).toEqual({
      title: "Effort for claude-sonnet-5-5",
      labels: ["default", "low", "medium", "high", "xhigh", "max"],
      current: ["high"], initial: 3,
    });
    expect(agent.picks).toEqual([{ harness: "claude", model: "claude-sonnet-5-5", effort: "medium" }]);
    expect(out).toContain("Next answers come from claude · claude-sonnet-5-5 · medium.");
  });

  test("Esc at either picker step changes nothing", async () => {
    const agent = stubAgent({ harness: "claude", model: "sonnet" });
    expect((await run("model", "", agent, [], async () => null)).out).toBe("Still answering with claude · sonnet.");
    const answers: Array<number | null> = [4, null];
    expect((await run("model", "", agent, [], async () => required(answers.shift(), "answers.shift"))).out).toBe("Still answering with claude · sonnet.");
    expect(agent.picks).toEqual([]);
  });

  test("/effort with no level opens the picker; default clears it", async () => {
    const agent = stubAgent({ harness: "codex", model: "gpt-6-luna", effort: "low" });
    let rows: string[] = [];
    await run("effort", "", agent, [], async (_title, offered, initial) => { rows = offered.map(r => r.label); expect(initial).toBe(1); return 6; });
    expect(rows).toEqual(["default", "low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(agent.picks.at(-1)).toEqual({ harness: "codex", model: "gpt-6-luna", effort: "ultra" });
    await run("effort", "", agent, [], async () => 0);
    expect(agent.picks.at(-1)).toEqual({ harness: "codex", model: "gpt-6-luna" });
    expect((await run("effort", "", agent, [], async () => null)).out).toBe("Effort stays default.");
  });
});
