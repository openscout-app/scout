import { describe, expect, test } from "bun:test";
import { parseScoutArgv } from "../argv.ts";
import { createScoutCommandContext } from "../context.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { parseRouteCommand, runRouteCommand } from "./route.ts";

describe("route command", () => {
  test("registered, JSON global flag, no automatic broker maintenance", async () => {
    expect(findScoutCommandRegistration("where")?.name).toBe("where");
    expect(findScoutCommandRegistration("route")).toMatchObject({ canonicalName: "where", hidden: true, status: "deprecated" });
    expect(await loadScoutCommandHandler("where")).toBe(runRouteCommand);
    expect(await loadScoutCommandHandler("route")).toBe(runRouteCommand);
    const input = parseScoutArgv(["route", "render queue", "--machine=mini", "--kind", "project", "--json", "--explain"]);
    expect(input.outputMode).toBe("json");
    expect(parseRouteCommand(input.args)).toEqual({ command: "query", query: "render queue", options: { machine: "mini", kind: "project", explain: true } });
    expect(shouldEnsureBrokerUptodateForCommand("route", ["index"])).toBe(false);
  });
  test("strict parser and subcommand escape", () => {
    expect(parseRouteCommand(["--", "index"]).query).toBe("index");
    expect(parseRouteCommand(["index", "--full"]).options.full).toBe(true);
    expect(parseRouteCommand(["status"]).command).toBe("status");
    for (const args of [[], ["status", "--full"], ["index", "topic"], ["query", "--kind=work"], ["query", "--machine"], ["feedback", "topic"]]) {
      expect(() => parseRouteCommand(args)).toThrow();
    }
  });
  test("help never contacts broker", async () => {
    const output: string[] = [];
    await runRouteCommand(createScoutCommandContext({ stdout: (s) => output.push(s) }), ["--help"]);
    expect(output.join("\n")).toContain("does not dispatch");
    expect(output.join("\n")).toContain("index [--full]");
  });
  test("where queries always-on local session attribution even when knowledgeIndexEnabled is off", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { SessionAttributionStore } = await import("@openscout/runtime/attribution");
    const root = mkdtempSync(join(tmpdir(), "scout-where-live-attr-"));
    const prevSupport = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    const prevControl = process.env.OPENSCOUT_CONTROL_HOME;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
    process.env.OPENSCOUT_CONTROL_HOME = join(root, "control");
    try {
      const store = new SessionAttributionStore();
      try {
        store.upsert({
          sessionKey: "mini:codex:sess-astra-1",
          nodeId: "mini",
          harness: "codex",
          nativeSessionId: "sess-astra-1",
          parentSessionId: null,
          subagentId: null,
          agentNickname: null,
          model: "gpt-6.3-astra",
          title: "Adapt framework for HudsonKit",
          links: [],
          cwd: "/workspace/talkie-rune",
          repoName: "talkie-rune",
          branch: "experiment/rune",
          headCommit: "9dbb085",
          touchedRepos: ["talkie-rune", "scout-platform-rune-launch"],
          touchedPaths: [{ path: "apps/electron/build/desktop-runtime.ts", repo: "scout-platform-rune-launch", state: "modified", touches: 2, lastTouchedAt: Date.now() }],
          goal: "Compare Rune vs Electron startup",
          latestIntent: "Rune showed its window in 0.76s vs 2.22s for Electron.",
          milestones: [{ kind: "assistant", text: "Rune showed its window in 0.76s vs 2.22s for Electron.", at: Date.now() }],
          commands: [],
          blockers: [],
          activityState: "working",
          lastActivityAt: Date.now(),
          transcriptPath: "/tmp/t.jsonl",
          mtimeMs: Date.now(),
          sizeBytes: 120,
          lastByteOffset: 120,
          headTailTruncated: false,
          updatedAt: Date.now(),
        });
      } finally {
        store.close();
      }
      const output: string[] = [];
      await runRouteCommand(createScoutCommandContext({ stdout: (s) => output.push(s) }), ["rune", "vs", "electron", "astra"]);
      const rendered = output.join("\n");
      expect(rendered).toContain("resolved:");
      expect(rendered).toContain("sess-astra-1");
      expect(rendered).toContain("gpt-6.3-astra");
      expect(rendered).toContain("scout-platform-rune-launch");
    } finally {
      if (prevSupport === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = prevSupport;
      if (prevControl === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
      else process.env.OPENSCOUT_CONTROL_HOME = prevControl;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
