import { required } from "../errors.ts";
import { createScoutCommandContext } from "../context.ts";
import { runFeedbackCommand, runReportCommand } from "../commands/report.ts";
import type { WorkStatus } from "../commands/status.ts";
import type { KnowledgeSearchHit } from "@openscout/runtime";
import { describe, expect, test } from "bun:test";
import { buildProviderUsageReport } from "../commands/providers.ts";
import { findGuideCommand, GUIDE_COMMANDS, type GuideIO } from "./guide-commands.ts";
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

const commandIO = (over: Partial<GuideIO> = {}): GuideIO => ({
  context: createScoutCommandContext({ cwd: "/work/project", env: {} }),
  runtime: "down", args: "", last: null, deps: {},
  print: () => {}, key: async () => { throw new Error("Unexpected confirmation"); },
  read: async () => null,
  ...over,
});

async function commandText(name: string, over: Partial<GuideIO> = {}) {
  const out = plain(await required(findGuideCommand(name), "findGuideCommand(name)").run(commandIO(over)));
  expect(out.split("\n").every(row => Bun.stringWidth(row) <= 78)).toBe(true);
  return out;
}

const unavailable = () => { throw new Error("unavailable"); };
const workRow: WorkStatus = {
  id: "work-1", kind: "work_item", state: "review", blocked: true,
  summary: "Read the change", reason: null, nextActor: null, agentId: null,
  updatedAt: null, conversationId: null, handles: [], nextAction: null,
};

describe("guide command answers", () => {
  test("/auth only claims the sign-ins it checked", async () => {
    const out = await commandText("auth", { deps: { auth: async () => [
      { harness: "claude", state: "signed-in", detail: "claude.ai · Max" },
      { harness: "codex", state: "signed-out", next: "codex login" },
    ] } });
    expect(out).toMatch(/claude\s+signed in · claude.ai · Max/);
    expect(out).toMatch(/codex\s+not signed in · codex login/);
    expect(out).toMatch(/opencode\s+sign-in not checked/);
    expect(await commandText("auth", { deps: { auth: unavailable } })).not.toContain("signed in");
  });

  test("/projects separates scratch from repos and distinguishes empty from unknown", async () => {
    const entry = {
      agentId: "a", definitionId: "a", displayName: "Project", projectName: "project",
      projectRoot: "/work/project", sourceRoot: "/work", relativePath: "project", source: "inferred",
      registrationKind: "discovered", projectConfigPath: null, defaultHarness: "codex", harnesses: [],
    } as const;
    const out = await commandText("projects", { deps: { projects: async () => ({
      projectInventory: [{ ...entry, harnesses: [] }, { ...entry, projectRoot: "/tmp/scratchpad", relativePath: "scratchpad", harnesses: [] }],
      projectErrors: [],
    }) } });
    expect(out).toContain("2 projects found");
    expect(out).toContain("1 looks like scratch");
    expect(await commandText("projects", { deps: { projects: async () => ({ projectInventory: [], projectErrors: [] }) } })).toContain("No projects discovered");
    expect(await commandText("projects", { deps: { projects: unavailable } })).toContain("unknown");
  });

  test("/hosts distinguishes an unreachable host from an unreadable project count", async () => {
    const out = await commandText("hosts", { deps: { hosts: async () => ({ howTo: "", machines: [
      { host: "local", nodeId: "local", nodeName: null, local: true, reach: "answering",
        activity: { agents: 1, working: 0, liveSessions: 1, runningWork: 0 }, startWork: "" },
      { host: "remote", nodeId: "remote", nodeName: null, local: false, reach: "no_answer", error: "no TLS certificate", next: "scout mesh doctor" },
    ] }) } });
    expect(out).toContain("projects unknown");
    expect(out).toContain("no TLS certificate");
    expect(out).toContain("1 of 2 hosts reachable");
    expect(await commandText("hosts", { deps: { hosts: async () => ({ machines: [], howTo: "" }) } })).toContain("unknown");
  });

  test("/now shows observed activity and identifies incomplete coverage", async () => {
    const base = { schema: "scout.session-radar/v1" as const, nodeId: "local", scannedAt: null, truncated: false };
    const out = await commandText("now", { deps: { radar: async () => ({ ...base,
      availability: "partial", totalMatched: 1,
      sessions: [{
        identity: { nodeId: "local", harness: "codex", nativeSessionId: "test" }, links: [],
        title: null, cwd: null, repoName: null, branch: null, headline: "Read the change",
        activity: { state: "working", lastActivityAt: null, ageSeconds: null, activeTool: null },
        changedFileCount: 0, hasBlocker: false,
      }],
    }) } });
    expect(out).toContain("Read the change");
    expect(out).toContain("age unknown");
    expect(out).toContain("Live state incomplete");
    expect(await commandText("now", { deps: { radar: async () => ({ ...base, availability: "not_scanned", totalMatched: 0, sessions: [] }) } })).toContain("unknown");
    const sourced = await commandText("now", { deps: { radar: async () => ({ ...base, availability: "partial", totalMatched: 0, sessions: [],
      sources: [{ harness: "claude", availability: "available", processes: "available" }, { harness: "codex", availability: "unknown", processes: "available" },
        { harness: "kimi", availability: "unavailable", processes: "available" }] }) } });
    expect(sourced).toContain("Nothing recent from codex.");
    expect(sourced).toContain("Could not read kimi");
    expect(sourced).not.toContain("Live state incomplete");
  });

  test("/waiting keeps decisions and reviews separate and preserves a partial read", async () => {
    const blocked = async () => [workRow];
    const out = await commandText("waiting", { deps: { blocked, decisions: async () => ({ decisions: [
      { id: "decision-1", createdAt: 1, state: "open", plain: { question: "Merge it?", options: ["yes", "no"] } },
    ] }) } });
    expect(out).toContain("Merge it?");
    expect(out).toContain("Review: Read the change");
    expect(await commandText("waiting", { deps: { decisions: async () => ({ decisions: [] }), blocked: async () => [] } })).toContain("No open decisions");
    const partial = await commandText("waiting", { deps: { decisions: unavailable, blocked } });
    expect(partial).toContain("Decisions could not be read");
    expect(partial).toContain("Review: Read the change");
  });

  test("/failed distinguishes observed failures, absent reasons, and unknown quarantine", async () => {
    const out = await commandText("failed", { deps: {
      failed: async () => [{ ...workRow, kind: "flight", state: "failed" }],
      quarantine: async () => ({ status: { openCount: 9, acknowledgedCount: 0, samples: [] }, records: [] }),
    } });
    expect(out).toContain("1 run failed");
    expect(out).toContain("no reason recorded");
    expect(out).toContain("9 open quarantine records");
    const partial = await commandText("failed", { deps: { failed: async () => [], quarantine: unavailable } });
    expect(partial).toContain("No failed runs");
    expect(partial).toContain("Quarantine could not be read");
  });

  test("/search reports retained hits, no matches, and coverage that prevented a query", async () => {
    const warmed = { kind: "warmed" as const, stale: false, spans: [], staleAfterMs: 1 };
    const hit: KnowledgeSearchHit = {
      title: "Pairing decisions", snippet: "Pairing bridge", facets: { harness: "codex" },
      id: "hit", collectionId: "collection", documentId: "document", chunkId: "chunk",
      score: 1, scoreSource: "fts", origin: "mechanical", ownership: "derived",
      freshness: "fresh", sourceRefs: [], drilldown: [],
    };
    const page = { q: "pairing", hitCount: 1, hits: [hit], coverage: warmed,
      status: { collections: 1, readyCollections: 1, chunks: 1 }, next: null };
    const out = await commandText("search", { args: "pairing", deps: { search: q => { expect(q).toBe("pairing"); return page; } } });
    expect(out).toContain("Pairing decisions");
    expect(out).toContain("retained history");
    expect(await commandText("search", { args: "pairing", deps: { search: () => ({ ...page, hitCount: 0, hits: [] }) } })).toContain("No matches");
    const cold = await commandText("search", { args: "pairing", deps: { search: () => ({ ...page, hitCount: 0, hits: [],
      coverage: { kind: "empty_index", suggestion: "scout search index --source sessions" },
    }) } });
    expect(cold).toContain("Search not run");
    expect(cold).not.toContain("No matches");
  });

  test("/skills shows saved procedures without implying an unavailable list is empty", async () => {
    expect(await commandText("skills", { deps: { skills: async () => ({ skills: [
      { name: "check-page", description: "Review a landing page", source: "personal", path: "/skills/check-page/SKILL.md", directory: "/skills/check-page" },
    ] }) } })).toContain("Review a landing page");
    expect(await commandText("skills", { deps: { skills: async () => ({ skills: [] }) } })).toContain("No Scout skills");
    expect(await commandText("skills", { deps: { skills: unavailable } })).toContain("unknown");
  });

  test("/ask previews the destination, edits the literal task, and sends only on enter", async () => {
    const previews: string[] = [];
    const keys = ["e", "enter"];
    const received: Array<{ message: string; project?: string }> = [];
    let cli = "";
    const out = await commandText("ask", {
      args: "Draft task", print: rows => previews.push(plain(rows)), key: async () => required(keys.shift(), "keys.shift()"),
      read: async () => "--literal task's text", setCli: value => { cli = value; },
      deps: { ask: async (ctx, options) => {
        received.push({ message: options.message, project: options.projectPath });
        ctx.output.writeText("Accepted. Follow: scout wait work-1");
      } },
    });
    expect(previews[0]).toContain("Draft task");
    expect(previews[0]).toContain("project · new session");
    expect(previews[1]).toContain("--literal task's text");
    expect(received).toEqual([{ message: "--literal task's text", project: "/work/project" }]);
    expect(cli).toBe("scout ask --project . --session new -- '--literal task'\\''s text'");
    expect(out).toContain("scout wait work-1");
    expect(await commandText("ask", { args: "Don't send", key: async () => "escape", deps: { ask: unavailable } })).toBe("Cancelled. No ask sent.");
    expect(await commandText("ask")).toContain("/ask <task>");
  });

  test("note-only feedback rejects rich flags before reading files or collecting a report", async () => {
    const context = createScoutCommandContext({ cwd: "/work/project", env: {} });
    const flags = ["--note-only", "--local-only", "--file", "missing-fixture"];
    for (const extra of [["--diagnostics"], ["--image", "private.png"]]) {
      await expect(runFeedbackCommand(context, [...flags, ...extra])).rejects.toThrow("--note-only feedback cannot include");
    }
    await expect(runReportCommand(context, flags)).rejects.toThrow("--note-only feedback cannot include");
  });

  test("/feedback previews just the note and last answer, toggles diagnostics, and cancels safely", async () => {
    const previews: string[] = [];
    const inputs: unknown[] = [];
    const keys = ["d", "enter"];
    const last = { input: "/hosts", text: "No answer" };
    const deps: GuideIO["deps"] = { feedback: async (_context, input) => {
      inputs.push(input);
      return { status: "saved", id: "test", localPath: "/local/report" };
    } };
    const out = await commandText("f", { args: "Mesh failed", last, deps,
      print: rows => previews.push(plain(rows)), key: async () => required(keys.shift(), "keys.shift()"),
    });
    expect(previews[0]).toContain("No diagnostics or sender details");
    expect(previews[1]).toContain("Also includes Scout diagnostic data");
    expect(out).toContain("not sent");
    const message = "Mesh failed\n\nGuide answer:\n/hosts\nNo answer";
    expect(inputs).toEqual([{ message, diagnostics: true, noteOnly: true }]);
    await commandText("feedback", { args: "Mesh failed", last, deps, key: async () => "enter" });
    expect(inputs[1]).toEqual({ message, diagnostics: false, noteOnly: true });
    expect(await commandText("f", { args: "Don't send", key: async () => "escape", deps: { feedback: unavailable } })).toBe("Cancelled. No feedback sent.");
    expect(await commandText("feedback")).toContain("/feedback <note>");
  });
});
