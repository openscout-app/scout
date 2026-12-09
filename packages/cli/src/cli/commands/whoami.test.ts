import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setCrewRole, type CrewReachabilityChecker } from "@openscout/runtime/crew";

import { createScoutCommandContext } from "../context.ts";
import { renderWhoAmICommandHelp, runWhoAmICommand } from "./whoami.ts";

describe("whoami command help", () => {
  test("documents sender and broker context", () => {
    const help = renderWhoAmICommandHelp();

    expect(help).toContain("Show the current Scout sender and broker context.");
    expect(help).toContain("default sender id");
    expect(help).toContain("OPENSCOUT_AGENT");
    expect(help).toContain("broker URL");
  });

  test("prints help before setup or broker access", async () => {
    const lines: string[] = [];
    const context = createScoutCommandContext({
      cwd: "/tmp/openscout-test",
      env: {},
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      isTty: false,
    });

    await runWhoAmICommand(context, ["-h"]);

    expect(lines.join("\n")).toContain("Usage: scout whoami");
  });
});

describe("whoami report", () => {
  test("includes the Herdr managed agent name when present", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "openscout-whoami-"));
    try {
      const lines: string[] = [];
      const context = createScoutCommandContext({
        cwd,
        env: {
          HERDR_ENV: "1",
          HERDR_PANE_ID: "w1:p2",
          HERDR_AGENT: "pi",
          HERDR_AGENT_NAME: "worker",
        },
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        isTty: false,
      });

      await runWhoAmICommand(context, []);

      const output = lines.join("\n");
      expect(output).toContain("Herdr Agent: worker");
      expect(output).toContain("Host Harness: pi (HERDR_AGENT_NAME)");
      expect(output).toContain("Default Sender: worker.");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("surfaces only available crew roles and active seat posture", async () => {
    const root = mkdtempSync(join(tmpdir(), "openscout-whoami-crew-"));
    try {
      const home = join(root, "openscout-home");
      const cwd = join(root, "repo");
      mkdirSync(cwd, { recursive: true });
      setCrewRole("lane", { runtime: "antigravity/gemini-fixture" }, { env: { OPENSCOUT_HOME: home } });
      setCrewRole("worker", { runtime: "codex", pool: 4 }, { env: { OPENSCOUT_HOME: home } });
      setCrewRole("stylist", { runtime: "kimi" }, { env: { OPENSCOUT_HOME: home } });

      const checker: CrewReachabilityChecker = {
        checkHarness: (harness) => ["antigravity", "codex"].includes(harness)
          ? { harness, available: true, state: "ready", detail: `${harness} ready` }
          : { harness, available: false, state: "missing", detail: `${harness} missing` },
      };

      const lines: string[] = [];
      const context = createScoutCommandContext({
        cwd,
        env: { OPENSCOUT_HOME: home, OPENSCOUT_CREW_ROLE: "lane" },
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        isTty: false,
      });

      await runWhoAmICommand(context, [], { crewChecker: checker });
      const output = lines.join("\n");
      expect(output).toContain("Active Seat: lane (antigravity/gemini-fixture)");
      expect(output).toContain("Seat Posture:");
      expect(output).toContain("Crew Roles: lane=antigravity/gemini-fixture · worker=codex x4");
      expect(output).not.toContain("stylist");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls back to Rex block harness detection and surfaces harness hints when undetected", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "openscout-whoami-rex-"));
    try {
      const rexLines: string[] = [];
      await runWhoAmICommand(
        createScoutCommandContext({
          cwd,
          env: { REX_BLOCK: "block:61d4a135-ee83-46b0-b598-9ec8ee75c913" },
          stdout: (line) => rexLines.push(line),
          stderr: () => undefined,
          isTty: false,
        }),
        [],
        {
          detectRexHarness: async () => ({ harness: "grok", signal: "REX_OSC7501_APP" }),
        },
      );
      expect(rexLines.join("\n")).toContain("Host Harness: grok (REX_OSC7501_APP)");
      expect(rexLines.join("\n")).not.toContain("Harness Hint:");

      const plainLines: string[] = [];
      await runWhoAmICommand(
        createScoutCommandContext({
          cwd,
          env: {},
          stdout: (line) => plainLines.push(line),
          stderr: () => undefined,
          isTty: false,
        }),
        [],
      );
      expect(plainLines.join("\n")).toContain("Harness Hint:");

      const jsonLines: string[] = [];
      await runWhoAmICommand(
        createScoutCommandContext({
          cwd,
          env: {},
          outputMode: "json",
          stdout: (line) => jsonLines.push(line),
          stderr: () => undefined,
          isTty: false,
        }),
        [],
      );
      const parsed = JSON.parse(jsonLines.join("\n")) as { harnessHints?: Array<{ standard: string }> };
      expect(parsed.harnessHints?.map((h) => h.standard)).toEqual(["env", "osc7501", "osc7577", "scout"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
