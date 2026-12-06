import { describe, expect, test } from "bun:test";
import { buildProviderUsageReport } from "./commands/providers.ts";
import { findGuideCommand, GUIDE_COMMANDS } from "./guide-commands.ts";
import { plain, renderAnswer, renderCommandList, slashCompleter, t } from "./guide-frame.ts";
import { unknownCommandLines, buildGuidePrompt, GUIDE_SYSTEM, indent, renderGuideModels, renderGuideQuota, noHarnessHint, renderGuideHeader, resolveGuideInput, type GuideContext } from "./guide.ts";

const context = (over: Partial<GuideContext> = {}): GuideContext => ({
  version: "0.7.2",
  runtime: "up",
  checks: [
    { name: "broker", state: "working", detail: "Runtime answers on 43110." },
    { name: "mesh-bridge", state: "impaired", detail: "Bridge not listening.", next: "scout doctor --detail" },
  ],
  help: "Usage: scout [--json] <command>\n  ask  Send a task to an agent",
  cwd: "/work/project",
  platform: "darwin arm64",
  ...over,
});

describe("scout guide", () => {
  test("a blank line waits, exit leaves, anything else is the question", () => {
    expect(resolveGuideInput("   ")).toEqual({ kind: "empty" });
    expect(resolveGuideInput("exit")).toEqual({ kind: "quit" });
    expect(resolveGuideInput(" why won't my phone pair? ")).toEqual({ kind: "ask", question: "why won't my phone pair?" });
  });

  test("each question carries the host's live state and the command list", () => {
    const prompt = buildGuidePrompt("Is my setup working?", context(), []);
    expect(prompt).toContain("scout version: 0.7.2");
    expect(prompt).toContain("runtime: answering");
    expect(prompt).toContain("FAIL mesh-bridge: Bridge not listening.");
    expect(prompt).toContain("ask  Send a task to an agent");
    expect(prompt.trim().endsWith("Is my setup working?")).toBe(true);
  });

  test("says when the checks never finished instead of leaving them out", () => {
    expect(buildGuidePrompt("hi", context({ checks: null, runtime: "down" }), [])).toContain("Doctor checks did not finish");
    expect(buildGuidePrompt("hi", context({ runtime: "down" }), [])).toContain("runtime: not answering");
  });

  test("keeps only the last three turns for follow-ups", () => {
    const history = ["a", "b", "c", "d"].map(q => ({ question: `q-${q}`, answer: `a-${q}` }));
    const prompt = buildGuidePrompt("and then?", context(), history);
    expect(prompt).not.toContain("q-a");
    expect(prompt).toContain("Q: q-d\nA: a-d");
  });

  test("tells the model it cannot run anything and must not invent commands", () => {
    expect(GUIDE_SYSTEM).toContain("You cannot run anything");
    expect(GUIDE_SYSTEM).toContain("Only name commands and flags that appear in the command list");
  });

  test("the header is three short lines with the runtime's state", () => {
    const header = renderGuideHeader("0.7.2", "down").trim().split("\n");
    expect(header).toHaveLength(3);
    expect(header[2]).toContain("/feedback");
    expect(header[0]).toContain("runtime not answering");
  });

  test("points at the quickstart when no harness is installed", () => {
    expect(noHarnessHint("claude: not found")).toContain("openscout.app/docs/quickstart");
    expect(noHarnessHint("timed out")).toBe("Couldn't get an answer: timed out");
  });

  test("wraps prose at a readable width and leaves commands whole", () => {
    const text = `${"word ".repeat(40)}\n- ${"item ".repeat(30)}\n  scout doctor --detail --with-a-very-long-flag-name-that-should-not-wrap ${"x".repeat(60)}`;
    const lines = indent(text, 80).split("\n");
    expect(lines.every(line => line.length <= 80 || line.includes("scout doctor"))).toBe(true);
    expect(lines.some(line => line.startsWith("    item"))).toBe(true);
    expect(lines.filter(line => line.includes("scout doctor"))).toHaveLength(1);
  });

  test("a slash starts a command with its words; a bare slash lists them", () => {
    expect(resolveGuideInput("/models")).toEqual({ kind: "command", name: "models", args: "" });
    expect(resolveGuideInput(" /Search  pairing bridge ")).toEqual({ kind: "command", name: "search", args: "pairing bridge" });
    expect(resolveGuideInput("/")).toEqual({ kind: "list" });
    expect(resolveGuideInput("/help")).toEqual({ kind: "list" });
    expect(resolveGuideInput("/usr/bin is missing?")).toEqual({ kind: "ask", question: "/usr/bin is missing?" });
  });

  test("every command has a unique name, a group, and the CLI it stands for", () => {
    const names = GUIDE_COMMANDS.flatMap(c => [c.id, ...(c.aliases ?? [])]);
    expect(new Set(names).size).toBe(names.length);
    for (const c of GUIDE_COMMANDS) {
      expect(c.cli).toMatch(/^(scout|claude) /);
      expect(c.summary).toMatch(/^[a-z].*[^.]$/);
    }
    expect(findGuideCommand("f")?.id).toBe("feedback");
  });

  test("the command list groups commands under the question they answer", () => {
    const text = plain(renderCommandList(GUIDE_COMMANDS));
    expect(text.indexOf("Does Scout see my world?")).toBeLessThan(text.indexOf("/models"));
    expect(text.indexOf("What's going on?")).toBeLessThan(text.indexOf("/now"));
    expect(text).toContain("/search <words>");
    expect(text.split("\n").every(row => row.length <= 78)).toBe(true);
  });

  test("a mistyped command points at the nearest one", () => {
    expect(plain(unknownCommandLines("mod"))).toContain("Did you mean /models?");
    expect(plain(unknownCommandLines("zzz"))).toBe("No /zzz here. / lists them all.");
  });

  test("an answer ends with the plain CLI line, and is uncoloured off a terminal", () => {
    const text = renderAnswer([[t("ready", "ok")]], "scout runtimes", false);
    expect(text).toBe("\n  ready\n\n  = scout runtimes\n\n");
    expect(renderAnswer([[t("ready", "ok")]], undefined, true)).toContain("\x1b[38;2;138;196;128mready");
  });

  test("tab completes a slash command and leaves questions alone", () => {
    const complete = slashCompleter(["models", "most", "quota"]);
    expect(complete("/q")).toEqual([["/quota "], "/q"]);
    expect(complete("/mo")).toEqual([["/models", "/most"], "/mo"]);
    expect(complete("why")).toEqual([[], "why"]);
  });

  test("/models lists each harness, its state and models, and what the guide answers with", () => {
    const text = renderGuideModels([
      { id: "claude", state: "ready", models: ["opus", "sonnet", "haiku", "fable", "opus-4"], efforts: ["low"] },
      { id: "devin", state: "missing", models: [], efforts: [] },
    ], ["codex", "claude"]);
    expect(text).toContain("claude  ready       opus · sonnet · haiku · fable · opus-4");
    expect(text).toMatch(/devin\s+missing/);
    expect(text).toContain("The guide answers with codex · gpt-6-luna, then claude · sonnet.");
  });

  test("/quota says unknown when the runtime has no readings, never zero", () => {
    const text = renderGuideQuota(buildProviderUsageReport({ schema: "scout.provider-quotas/v1", availability: "unknown", refresh: "not_requested", windows: [], generatedAt: Date.now(), coverage: { truncated: false, endpointsScanned: 0 } } as never));
    expect(text).toContain("no quota readings yet");
    expect(text).toContain("Unknown is not zero");
    expect(text).not.toMatch(/0%/);
  });
});
