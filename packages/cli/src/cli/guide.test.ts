import { describe, expect, test } from "bun:test";
import { buildGuidePrompt, GUIDE_SYSTEM, indent, noHarnessHint, renderGuideHeader, resolveGuideInput, type GuideContext } from "./guide.ts";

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

  test("the header is two short lines with the runtime's state", () => {
    const header = renderGuideHeader("0.7.2", "down").trim().split("\n");
    expect(header).toHaveLength(2);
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
});
