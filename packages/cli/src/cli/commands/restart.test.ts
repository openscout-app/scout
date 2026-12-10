import { expect, test } from "bun:test";

import { runRestartCommand } from "./restart.ts";
import { renderScoutRestartPlan } from "../../lib/ui/terminal/agents.ts";

test("restart --help prints help and relaunches nothing", async () => {
  for (const flag of ["--help", "-h"]) {
    const written: string[] = [];
    const context = {
      output: {
        writeText: (text: string) => written.push(text),
        writeValue: () => { throw new Error("restart ran"); },
      },
    } as unknown as Parameters<typeof runRestartCommand>[0];
    await runRestartCommand(context, [flag]);
    expect(written[0]).toContain("Usage: scout restart");
    expect(written[0]).toContain("--dry-run");
    expect(written[0]).toContain("scout app restart");
  }
});

test("the dry-run plan names each agent that would be relaunched", () => {
  const plan = renderScoutRestartPlan([
    { agentId: "shaper", harness: "claude", projectRoot: "/work/shaper" },
    { agentId: "lattice", harness: "codex", projectRoot: "/work/lattice" },
  ] as unknown as Parameters<typeof renderScoutRestartPlan>[0]);
  expect(plan).toBe([
    "scout restart would relaunch 2 agents:",
    "  shaper (claude, /work/shaper)",
    "  lattice (codex, /work/lattice)",
  ].join("\n"));
  expect(renderScoutRestartPlan([])).toBe("No local agents to restart.");
});
