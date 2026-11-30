import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OBSERVED_SESSION_BRIEF_SCHEMA, OBSERVED_SESSION_FLEET_RADAR_SCHEMA, type ObservedSessionBrief, type ObservedSessionFleetRadar } from "@openscout/protocol";
import {
  interpretAskArgs,
  interpretPrompt,
  renderInterpretation,
  resolveInterpretTarget,
  type Interpretation,
  type InterpretRequest,
} from "./interpret.ts";
import { shouldExitAfterCommand } from "./completed-command-exit.ts";
import { createScoutCommandContext } from "./context.ts";
import { parsePeekCommandOptions, parseRadarCommandOptions } from "./options.ts";
import { runPeekCommand } from "./commands/peek.ts";
import { runRadarCommand } from "./commands/radar.ts";

const fleet = {
  schema: OBSERVED_SESSION_FLEET_RADAR_SCHEMA, scannedAt: 1, perMachineLimit: 8, machines: [],
  waitingOnOperator: [], workingNow: [], recentlyFinished: [], cantSee: [],
} as ObservedSessionFleetRadar;
const answer: Interpretation = { target: "lead", question: "q", taskId: "inv-1", state: "answered", text: "All quiet.", error: null };

async function run(args: string[], interpretation: Interpretation = answer) {
  const out: string[] = [];
  let asked = 0;
  await runRadarCommand(
    createScoutCommandContext({ stdout: (text) => { out.push(text); }, stderr: () => {} }),
    args,
    { readFleetRadar: async () => fleet, interpret: async () => { asked += 1; return interpretation; } },
  );
  return { text: out.join("\n"), asked };
}

const temp: string[] = [];
afterEach(() => {
  process.exitCode = 0;
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("--interpret", () => {
  test("status alone never asks anyone", async () => {
    for (const args of [["--all-hosts"], ["--all-hosts", "--json"]]) expect((await run(args)).asked).toBe(0);
    expect(JSON.parse((await run(["--all-hosts", "--json"])).text)).toEqual(fleet);
  });

  test("text prints the status, then the interpretation", async () => {
    const { text, asked } = await run(["--all-hosts", "--interpret", "lead"]);
    expect(asked).toBe(1);
    expect(text.indexOf("Waiting on the operator")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("All quiet.")).toBeGreaterThan(text.indexOf("Can't see"));
  });

  test("json keeps the status whole beside the interpretation", async () => {
    const { text } = await run(["--all-hosts", "--json", "--interpret=lead"]);
    expect(JSON.parse(text)).toEqual({ facts: fleet, interpretation: answer });
  });

  test("a failed interpretation leaves the status and fails the command", async () => {
    const { text } = await run(["--all-hosts", "--interpret", "lead"], { ...answer, state: "failed", text: null, error: "not routable" });
    expect(text).toContain("Waiting on the operator");
    expect(text).toContain("failed: not routable");
    expect(process.exitCode).toBe(1);
  });

  test("an unanswered interpretation names the task to wait on", () => {
    expect(renderInterpretation({ ...answer, state: "pending", text: null })).toContain("scout wait inv-1");
  });

  test("a role folder is asked in place; any other name is a recipient", () => {
    const home = mkdtempSync(join(tmpdir(), "radar-role-"));
    temp.push(home);
    mkdirSync(join(home, ".agents", "lead"), { recursive: true });
    mkdirSync(join(home, ".agents", "empty"));
    writeFileSync(join(home, ".agents", "lead", "instructions.md"), "x");
    writeFileSync(join(home, "instructions.md"), "x");
    const role = resolveInterpretTarget("lead", home);
    expect(interpretAskArgs(role, "claude")).toEqual(["--project", join(home, ".agents", "lead"), "--runtime", "claude"]);
    for (const name of ["empty", "reviewer", "..", "../lead"]) {
      expect(interpretAskArgs(resolveInterpretTarget(name, home))).toEqual(["--to", name]);
    }
    const ask = { question: "why?", subject: "Scout radar status", facts: fleet };
    expect(interpretPrompt({ ...ask, target: role })).toContain("instructions.md");
    const prompt = interpretPrompt({ ...ask, target: { kind: "agent", name: "x" } });
    expect(prompt).not.toContain("instructions.md");
    expect(prompt).toContain("Interpret this Scout radar status: why?");
    expect(prompt).toContain(JSON.stringify(fleet));
  });

  test("flags are checked", () => {
    expect(() => parseRadarCommandOptions(["--interpret"], "/")).toThrow();
    expect(() => parseRadarCommandOptions(["--interpret", "--json"], "/")).toThrow();
    expect(() => parseRadarCommandOptions(["--runtime", "claude"], "/")).toThrow("--runtime needs --interpret");
  });

  test("radar and peek exit once they have answered", () => {
    for (const command of ["radar", "peek"]) expect(shouldExitAfterCommand(command, [])).toBe(true);
  });
});

describe("peek --interpret", () => {
  const brief = {
    schema: OBSERVED_SESSION_BRIEF_SCHEMA,
    identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-alpha" },
    links: [{ kind: "agent", id: "builder.main.h" }],
    title: null, cwd: "/w", goal: "Ship it", latestIntent: null, recentActions: [], touchedFiles: [], blockers: [],
    activity: { state: "idle", lastActivityAt: 1, ageSeconds: 1, activeTool: null },
    workspace: { available: false, dirtyFiles: [], changedCount: 0 },
    coverage: { headTailTruncated: false },
  } as unknown as ObservedSessionBrief;

  async function peek(args: string[], frames: ObservedSessionBrief[] = [brief]) {
    const out: string[] = [];
    const requests: InterpretRequest[] = [];
    let reads = 0;
    await runPeekCommand(
      createScoutCommandContext({ env: { HOME: "/nonexistent" }, stdout: (text) => { out.push(text); }, stderr: () => {} }),
      args,
      {
        readBrief: async () => frames[Math.min(reads++, frames.length - 1)]!,
        sleep: async () => {},
        interpret: async (_context, request) => { requests.push(request); return { ...answer, question: request.question }; },
      },
    );
    return { text: out.join("\n"), requests };
  }

  test("the brief alone asks no one", async () => {
    expect((await peek(["sess-alpha"])).requests).toEqual([]);
    expect(JSON.parse((await peek(["sess-alpha", "--json"])).text)).toEqual(brief);
  });

  test("the role gets the brief, with the default or the given question", async () => {
    const plain = await peek(["sess-alpha", "--interpret", "lead"]);
    expect(plain.requests[0]!.facts).toEqual(brief);
    expect(plain.requests[0]!.question).toContain("on track");
    expect(plain.text.indexOf("Ship it")).toBeLessThan(plain.text.indexOf("All quiet."));
    const asked = await peek(["sess-alpha", "--interpret", "lead", "--question", "ready to merge?", "--runtime", "claude"]);
    expect(asked.requests[0]).toMatchObject({ question: "ready to merge?", runtime: "claude" });
  });

  test("watch interprets once, at the frame that met the condition", async () => {
    const working = { ...brief, activity: { ...brief.activity, state: "working" } } as ObservedSessionBrief;
    const { requests } = await peek(["sess-alpha", "--watch", "--interpret", "lead"], [working, working, brief]);
    expect(requests.map((request) => request.facts)).toEqual([brief]);
  });

  test("the peeked session is never asked about itself", async () => {
    for (const name of ["sess-alpha", "@builder", "builder", "id:builder.main.h", "agent:builder.main.h", "ref:sess-alpha", "session:sess-alpha",
      "session:codex:sess-alpha", "sid:sess-alpha", "s:sess-alpha", "session:@sess-alpha", "session:sess-alpha,", "node-1/codex/sess-alpha"]) {
      const { text, requests } = await peek(["sess-alpha", "--interpret", name]);
      expect(requests).toEqual([]);
      expect(text).toContain("Ship it");
      expect(text).toContain("Nothing was sent.");
      expect(process.exitCode).toBe(1);
    }
  });

  test("another session or agent is still asked", async () => {
    for (const name of ["session:codex:sess-beta", "sid:sess-alpha-2", "@builders"]) expect((await peek(["sess-alpha", "--interpret", name])).requests).toHaveLength(1);
  });

  test("flags are checked", () => {
    expect(() => parsePeekCommandOptions(["s", "--question", "why?"], "/")).toThrow("--question needs --interpret");
    expect(() => parsePeekCommandOptions(["s", "--interpret", "a", "--interpret", "b"], "/")).toThrow("only once");
  });
});
