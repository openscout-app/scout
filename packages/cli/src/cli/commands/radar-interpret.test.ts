import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OBSERVED_SESSION_FLEET_RADAR_SCHEMA, type ObservedSessionFleetRadar } from "@openscout/protocol";
import {
  radarInterpretAskArgs,
  radarInterpretPrompt,
  renderRadarInterpretation,
  resolveRadarInterpretTarget,
  type RadarInterpretation,
} from "../../lib/core/mesh/radar-interpret.ts";
import { shouldExitAfterCommand } from "../completed-command-exit.ts";
import { createScoutCommandContext } from "../context.ts";
import { parseRadarCommandOptions } from "../options.ts";
import { runRadarCommand } from "./radar.ts";

const fleet = {
  schema: OBSERVED_SESSION_FLEET_RADAR_SCHEMA, scannedAt: 1, perMachineLimit: 8, machines: [],
  waitingOnOperator: [], workingNow: [], recentlyFinished: [], cantSee: [],
} as ObservedSessionFleetRadar;
const answer: RadarInterpretation = { target: "lead", taskId: "inv-1", state: "answered", text: "All quiet.", error: null };

async function run(args: string[], interpretation: RadarInterpretation = answer) {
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

describe("radar --interpret", () => {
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
    expect(JSON.parse(text)).toEqual({ radar: fleet, interpretation: answer });
  });

  test("a failed interpretation leaves the status and fails the command", async () => {
    const { text } = await run(["--all-hosts", "--interpret", "lead"], { ...answer, state: "failed", text: null, error: "not routable" });
    expect(text).toContain("Waiting on the operator");
    expect(text).toContain("failed: not routable");
    expect(process.exitCode).toBe(1);
  });

  test("an unanswered interpretation names the task to wait on", () => {
    expect(renderRadarInterpretation({ ...answer, state: "pending", text: null })).toContain("scout wait inv-1");
  });

  test("a role folder is asked in place; any other name is a recipient", () => {
    const home = mkdtempSync(join(tmpdir(), "radar-role-"));
    temp.push(home);
    mkdirSync(join(home, ".agents", "lead"), { recursive: true });
    mkdirSync(join(home, ".agents", "empty"));
    writeFileSync(join(home, ".agents", "lead", "instructions.md"), "x");
    writeFileSync(join(home, "instructions.md"), "x");
    const role = resolveRadarInterpretTarget("lead", home);
    expect(radarInterpretAskArgs(role, "claude")).toEqual(["--project", join(home, ".agents", "lead"), "--runtime", "claude"]);
    for (const name of ["empty", "reviewer", "..", "../lead"]) {
      expect(radarInterpretAskArgs(resolveRadarInterpretTarget(name, home))).toEqual(["--to", name]);
    }
    expect(radarInterpretPrompt(role, fleet)).toContain("instructions.md");
    expect(radarInterpretPrompt({ kind: "agent", name: "x" }, fleet)).not.toContain("instructions.md");
  });

  test("flags are checked", () => {
    expect(() => parseRadarCommandOptions(["--interpret"], "/")).toThrow();
    expect(() => parseRadarCommandOptions(["--interpret", "--json"], "/")).toThrow();
    expect(() => parseRadarCommandOptions(["--runtime", "claude"], "/")).toThrow("--runtime needs --interpret");
  });

  test("radar exits once it has answered", () => {
    expect(shouldExitAfterCommand("radar", [])).toBe(true);
  });
});
