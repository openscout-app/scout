import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DESIGN_SWEEP_WORK_LIFECYCLE,
  WORK_LIFECYCLE_SCHEMA,
  type WorkLifecycle,
} from "@openscout/protocol";

import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { parseWorkCommandArgs, runWorkCommand } from "./work.ts";

function captureContext(cwd: string, supportDir: string, outputMode: "plain" | "json" = "json") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context = createScoutCommandContext({
    cwd,
    outputMode,
    env: {
      ...process.env,
      OPENSCOUT_SUPPORT_DIRECTORY: supportDir,
      OPENSCOUT_CONTROL_HOME: join(supportDir, "control-plane"),
    },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });
  return { context, stdout, stderr };
}

describe("scout work lifecycle CLI", () => {
  test("parses list and put subcommands with flags", () => {
    expect(parseWorkCommandArgs(["--help"])).toBeNull();
    expect(parseWorkCommandArgs(["lifecycle", "list", "--local"])).toEqual({ action: "list", local: true });
    expect(parseWorkCommandArgs(["lifecycle", "put", "custom.json", "--dry-run", "--local"])).toEqual({
      action: "put",
      filePath: "custom.json",
      dryRun: true,
      local: true,
    });
    expect(() => parseWorkCommandArgs(["lifecycle", "put"])).toThrow(ScoutCliError);
    expect(() => parseWorkCommandArgs(["unknown"])).toThrow(ScoutCliError);
  });

  test("lists built-in presets, dry-runs shadow rules without writing, and installs versioned lifecycles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-work-cli-"));
    const supportDir = join(dir, "support");
    try {
      // 1. List built-ins locally.
      const listRun = captureContext(dir, supportDir, "json");
      await runWorkCommand(listRun.context, ["lifecycle", "list", "--local"]);
      const listed = JSON.parse(listRun.stdout.join("")) as {
        source: string;
        lifecycles: Array<{ lifecycle: { id: string; version: number }; builtIn: boolean; hash: string }>;
      };
      expect(listed.source).toBe("local");
      expect(listed.lifecycles.map((entry) => entry.lifecycle.id)).toEqual([
        "scout.default",
        "scout.design-sweep",
        "scout.dev-review",
      ]);

      // 2. Write a custom lifecycle with a shadow rule and dry-run it.
      const customV1: WorkLifecycle = {
        ...DESIGN_SWEEP_WORK_LIFECYCLE,
        id: "team.design-audit",
        name: "Team Design Audit",
        version: 1,
        stations: DESIGN_SWEEP_WORK_LIFECYCLE.stations.map((station) =>
          station.id === "review"
            ? {
              ...station,
              rules: [
                ...(station.rules ?? []),
                {
                  id: "shadow-note-check",
                  check: { kind: "has_note" },
                  effect: "hold",
                  message: "Shadow advisory for review note.",
                  shadow: true,
                },
              ],
            }
            : station,
        ),
      };
      const fileV1 = join(dir, "team-audit-v1.json");
      writeFileSync(fileV1, JSON.stringify(customV1, null, 2));

      const dryRun = captureContext(dir, supportDir, "json");
      await runWorkCommand(dryRun.context, ["lifecycle", "put", fileV1, "--dry-run", "--local"]);
      const dryPayload = JSON.parse(dryRun.stdout.join("")) as {
        dryRun: boolean;
        valid: boolean;
        shadowRules: number;
        hash: string;
      };
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.valid).toBe(true);
      expect(dryPayload.shadowRules).toBe(1);
      expect(dryPayload.hash).toMatch(/^[0-9a-f]{8,}$/);

      // Dry-run must not have saved the custom lifecycle.
      const listAfterDry = captureContext(dir, supportDir, "json");
      await runWorkCommand(listAfterDry.context, ["lifecycle", "list", "--local"]);
      const idsAfterDry = (JSON.parse(listAfterDry.stdout.join("")) as { lifecycles: Array<{ lifecycle: { id: string } }> })
        .lifecycles.map((entry) => entry.lifecycle.id);
      expect(idsAfterDry).not.toContain("team.design-audit");

      // 3. Save version 1 locally.
      const saveV1 = captureContext(dir, supportDir, "json");
      await runWorkCommand(saveV1.context, ["lifecycle", "put", fileV1, "--local"]);
      const savedV1 = JSON.parse(saveV1.stdout.join("")) as {
        source: string;
        shadowRules: number;
        lifecycle: { id: string; version: number };
      };
      expect(savedV1.source).toBe("local");
      expect(savedV1.shadowRules).toBe(1);
      expect(savedV1.lifecycle).toMatchObject({ id: "team.design-audit", version: 1 });

      // 4. Changing content without bumping version fails cleanly.
      const conflictingV1: WorkLifecycle = { ...customV1, name: "Changed Without Version Bump" };
      const conflictFile = join(dir, "team-audit-conflict.json");
      writeFileSync(conflictFile, JSON.stringify(conflictingV1, null, 2));
      const conflictRun = captureContext(dir, supportDir, "json");
      await expect(
        runWorkCommand(conflictRun.context, ["lifecycle", "put", conflictFile, "--local"]),
      ).rejects.toThrow(/save a higher version/);

      // 5. Bumping to version 2 succeeds.
      const customV2: WorkLifecycle = { ...conflictingV1, version: 2 };
      const fileV2 = join(dir, "team-audit-v2.json");
      writeFileSync(fileV2, JSON.stringify(customV2, null, 2));
      const saveV2 = captureContext(dir, supportDir, "json");
      await runWorkCommand(saveV2.context, ["lifecycle", "put", fileV2, "--local"]);
      const savedV2 = JSON.parse(saveV2.stdout.join("")) as { lifecycle: { id: string; version: number } };
      expect(savedV2.lifecycle).toMatchObject({ id: "team.design-audit", version: 2 });

      // 6. Invalid lifecycle (unbounded stepped cycle without maxRounds) is rejected before write.
      const invalidDoc: WorkLifecycle = {
        schema: WORK_LIFECYCLE_SCHEMA,
        id: "team.broken",
        name: "Broken",
        version: 1,
        stations: [
          {
            id: "authoring",
            name: "Authoring",
            state: "working",
            primary: true,
            steps: [{ id: "author", kind: "agent_turn" }],
          },
          { id: "review", name: "Review", state: "review", primary: true },
          { id: "done", name: "Done", state: "done", primary: true },
        ],
        transitions: [
          { from: "authoring", to: "review" },
          { from: "review", to: "authoring" },
          { from: "review", to: "done" },
        ],
      };
      const invalidFile = join(dir, "invalid.json");
      writeFileSync(invalidFile, JSON.stringify(invalidDoc, null, 2));
      const invalidRun = captureContext(dir, supportDir, "json");
      await expect(
        runWorkCommand(invalidRun.context, ["lifecycle", "put", invalidFile, "--local"]),
      ).rejects.toThrow(/maxRounds/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
