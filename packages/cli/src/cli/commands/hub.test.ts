import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createScoutCommandContext } from "../context.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { ingestRawHookPayload, parseHookCommandOptions } from "./hook.ts";
import { parseHubCommandOptions, runHubCommand } from "./hub.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function captureContext(options: { cwd: string; env: Record<string, string | undefined>; json?: boolean }) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context = createScoutCommandContext({
    cwd: options.cwd,
    env: options.env,
    outputMode: options.json ? "json" : "plain",
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });
  return { context, stdout, stderr };
}

describe("scout hub & hook CLI commands", () => {
  test("parses session hub join, status, leave, and hooks install options", () => {
    expect(parseHubCommandOptions(["join", "https://hub.example.test", "--space", "team-1", "--label", "dev-box", "--shadow-refs", "--accept"])).toMatchObject({
      command: "join",
      url: "https://hub.example.test",
      space: "team-1",
      label: "dev-box",
      shadowRefs: true,
      accept: true,
    });
    expect(parseHubCommandOptions(["leave"])).toMatchObject({ command: "leave" });
    expect(parseHubCommandOptions(["hooks", "install", "--harness", "codex", "--project", ".", "--dry-run"])).toMatchObject({
      command: "hooks",
      subcommand: "install",
      harness: "codex",
      project: ".",
      dryRun: true,
    });
    expect(parseHookCommandOptions(["ingest", "--session", "s_1", "--harness", "claude"])).toMatchObject({
      subcommand: "ingest",
      sessionId: "s_1",
      harness: "claude",
      help: false,
    });
  });

  test("join requires --accept, persists hub.json with --accept without printing token, status reports it, leave removes it", async () => {
    const stateDir = makeTempDir("scout-cli-hub-");
    const env = {
      ...process.env,
      OPENSCOUT_SUPPORT_DIRECTORY: stateDir,
      OPENSCOUT_HUB_TOKEN: "osbr_super_secret_do_not_print",
    };

    // Without --accept: must not write hub.json.
    const c1 = captureContext({ cwd: stateDir, env });
    await runHubCommand(c1.context, ["join", "https://hub.example.test", "--space", "sp_1"]);
    expect(c1.stdout.join("\n")).toContain("Re-run with --accept");
    expect(existsSync(join(stateDir, "hub.json"))).toBe(false);

    // With --accept: writes hub.json and never prints the token.
    const c2 = captureContext({ cwd: stateDir, env });
    await runHubCommand(c2.context, [
      "join",
      "https://hub.example.test/",
      "--space",
      "sp_1",
      "--label",
      "workstation",
      "--shadow-refs",
      "--accept",
    ]);
    const joinOut = c2.stdout.join("\n");
    expect(joinOut).toContain("Joined Session Hub at https://hub.example.test");
    expect(joinOut).toContain("ready (env)");
    expect(joinOut).not.toContain("osbr_super_secret_do_not_print");
    expect(existsSync(join(stateDir, "hub.json"))).toBe(true);

    // Status --json reports sessionHub enrollment and readiness.
    const c3 = captureContext({ cwd: stateDir, env, json: true });
    await runHubCommand(c3.context, ["status", "--json"]);
    const statusJson = JSON.parse(c3.stdout.join("")) as {
      sessionHub: {
        enrolled: boolean;
        hubUrl: string;
        spaceId: string;
        hostLabel: string;
        shadowRefs: boolean;
        credentialAvailable: boolean;
        socketReady: boolean;
      };
    };
    expect(statusJson.sessionHub.enrolled).toBe(true);
    expect(statusJson.sessionHub.hubUrl).toBe("https://hub.example.test");
    expect(statusJson.sessionHub.spaceId).toBe("sp_1");
    expect(statusJson.sessionHub.hostLabel).toBe("workstation");
    expect(statusJson.sessionHub.shadowRefs).toBe(true);
    expect(statusJson.sessionHub.credentialAvailable).toBe(true);
    expect(statusJson.sessionHub.socketReady).toBe(false);

    // Leave removes hub.json cleanly.
    const c4 = captureContext({ cwd: stateDir, env });
    await runHubCommand(c4.context, ["leave"]);
    expect(c4.stdout.join("\n")).toContain("Left Session Hub");
    expect(existsSync(join(stateDir, "hub.json"))).toBe(false);
  });

  test("hub hooks install supports --dry-run and merges non-destructively & idempotently", async () => {
    const projectDir = makeTempDir("scout-cli-hooks-");
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    const existingClaude = {
      model: "claude-sonnet-4",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo user-hook" }] }],
      },
    };
    writeFileSync(join(projectDir, ".claude", "settings.json"), JSON.stringify(existingClaude, null, 2));

    const env = { ...process.env, OPENSCOUT_SUPPORT_DIRECTORY: projectDir };

    // Dry-run does not modify files.
    const dry = captureContext({ cwd: projectDir, env });
    await runHubCommand(dry.context, ["hooks", "install", "--harness", "all", "--project", projectDir, "--dry-run"]);
    expect(dry.stdout.join("\n")).toContain("dry-run; nothing written");
    expect(existsSync(join(projectDir, ".codex", "hooks.json"))).toBe(false);
    expect(readFileSync(join(projectDir, ".claude", "settings.json"), "utf8")).not.toContain("hook ingest");

    // Real install preserves user hook and installs both Claude and Codex snippets.
    const apply = captureContext({ cwd: projectDir, env });
    await runHubCommand(apply.context, ["hooks", "install", "--harness", "all", "--project", projectDir]);
    const claudeSaved = JSON.parse(readFileSync(join(projectDir, ".claude", "settings.json"), "utf8")) as {
      model: string;
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(claudeSaved.model).toBe("claude-sonnet-4");
    expect(claudeSaved.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe("echo user-hook");
    expect(claudeSaved.hooks.PreToolUse?.[1]?.hooks[0]?.command).toBe("scout hook ingest --harness claude");
    expect(claudeSaved.hooks.PermissionRequest?.[0]?.hooks[0]?.command).toBe("scout hook ingest --harness claude");
    expect(existsSync(join(projectDir, ".codex", "hooks.json"))).toBe(true);

    // Second install is completely idempotent (unchanged).
    const repeat = captureContext({ cwd: projectDir, env, json: true });
    await runHubCommand(repeat.context, ["hooks", "install", "--harness", "all", "--project", projectDir, "--json"]);
    const repeatJson = JSON.parse(repeat.stdout.join("")) as {
      results: Array<{ harness: string; action: string; changed: boolean }>;
    };
    expect(repeatJson.results.every((r) => r.action === "unchanged" && r.changed === false)).toBe(true);
  });

  test("hook ingest spools valid payloads fast and ignores malformed JSON without throwing", async () => {
    const stateDir = makeTempDir("scout-cli-ingest-");

    const okResult = await ingestRawHookPayload(
      JSON.stringify({ hook_event_name: "Stop", session_id: "sess_fast_1" }),
      { supportDirectory: stateDir, harness: "claude" },
    );
    expect(okResult).toEqual({ ok: true, delivered: "spool" });

    const badResult = await ingestRawHookPayload("{not valid json", { supportDirectory: stateDir });
    expect(badResult).toEqual({ ok: false });
  });

  test("registers hub and hook grammar cleanly and skips broker maintenance on local hub/hook verbs", () => {
    const hub = findScoutCommandRegistration("hub");
    const hook = findScoutCommandRegistration("hook");
    expect(hub?.grammar?.subcommands?.join).toBeDefined();
    expect(hub?.grammar?.subcommands?.leave).toBeDefined();
    expect(hub?.grammar?.subcommands?.hooks?.subcommands?.install).toBeDefined();
    expect(hook?.grammar?.subcommands?.ingest).toBeDefined();

    expect(shouldEnsureBrokerUptodateForCommand("hook", ["ingest"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["join", "https://hub.example.test"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["status"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["leave"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["hooks", "install"])).toBe(false);
  });
});
