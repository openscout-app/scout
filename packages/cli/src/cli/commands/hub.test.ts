import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HubEventInput, HubRunnerOutboundFrame } from "@openscout/protocol";
import { loadOrCreateNodeIdentity, nodeKeyId } from "@openscout/runtime/mesh";
import { resolveSessionHubSpoolDir, saveSessionHubConfig } from "@openscout/runtime/session-hub";

import { createScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { ingestRawHookPayload, parseHookCommandOptions } from "./hook.ts";
import { parseHubCommandOptions, resolveHubHookScoutCommand, runHubCommand } from "./hub.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(required(tempDirs.pop(), "tempDirs.pop()"), { recursive: true, force: true });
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
  test("mailbox requires an explicit credential and event ID, with no ambient login", async () => {
    const { context } = captureContext({ cwd: ".", env: {} });
    await expect(runHubCommand(context, ["mailbox", "pending"])).rejects.toThrow("OPENSCOUT_HUB_SUBSCRIPTION");
    await expect(runHubCommand(context, ["mailbox", "ack"])).rejects.toThrow("event-id");
  });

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

  test("parses runner flags and limits --once to runner", () => {
    expect(parseHubCommandOptions(["runner"])).toMatchObject({ command: "runner", once: false, json: false });
    expect(parseHubCommandOptions(["runner", "--once", "--json"])).toMatchObject({ command: "runner", once: true, json: true });
    expect(() => parseHubCommandOptions(["status", "--once"])).toThrow(ScoutCliError);
  });

  test("runner requires enabled enrollment and a credential", async () => {
    const cwd = makeTempDir("shr-");
    const env = { OPENSCOUT_SUPPORT_DIRECTORY: cwd };
    const { context } = captureContext({ cwd, env });
    const config = {
      hubUrl: "https://hub.example.test", hostId: "host_1", hostLabel: "test-host", spaceId: "test-space",
      shadowRefs: false, consentAcceptedAt: new Date().toISOString(), acceptedItems: [],
    };
    const run = () => runHubCommand(context, ["runner", "--once"]);
    await expect(run()).rejects.toThrow("scout hub join <url> --accept");
    saveSessionHubConfig({ ...config, enabled: false }, { env });
    await expect(run()).rejects.toThrow("scout hub join <url> --accept");
    saveSessionHubConfig({ ...config, enabled: true }, { env });
    await expect(run()).rejects.toThrow("Set OPENSCOUT_HUB_TOKEN or run `scout mesh bridge connect`");
  });

  test("runner --once delivers spooled hooks and removes its socket before returning", async () => {
    const cwd = makeTempDir("shr-");
    const socketPath = join(cwd, "ingest.sock");
    const token = "test-token-not-for-output";
    const env = {
      OPENSCOUT_SUPPORT_DIRECTORY: cwd,
      OPENSCOUT_SESSION_HUB_SOCKET: socketPath,
      OPENSCOUT_HUB_TOKEN: token,
    };
    const spoolDir = resolveSessionHubSpoolDir({ env });
    let spoolRetainedUntilAck = false;
    const events: HubEventInput[] = [];
    const hellos: HubRunnerOutboundFrame[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, server) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
        const { pathname } = new URL(req.url);
        if (pathname === "/v1/hub/runner/sess_once" && server.upgrade(req)) return;
        if (pathname === "/v1/hub/sessions/sess_once/events" && req.method === "POST") {
          events.push(...((await req.json()) as { events: HubEventInput[] }).events);
          spoolRetainedUntilAck = readdirSync(spoolDir).length === 1;
          return Response.json({ lastSeq: events.length });
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const frame = JSON.parse(message.toString()) as HubRunnerOutboundFrame;
          if (frame.type === "runner.hello") {
            hellos.push(frame);
            ws.send(JSON.stringify({ type: "hub.hello", lastSeq: 0, pendingCommands: [] }));
          } else if (frame.type === "events.push") {
            events.push(...frame.events);
            spoolRetainedUntilAck = readdirSync(spoolDir).length === 1;
            ws.send(JSON.stringify({ type: "events.ack", lastSeq: events.length }));
          }
        },
      },
    });
    try {
      const hubUrl = server.url.origin;
      const hostLabel = "test-host";
      const spaceId = "test-space";
      saveSessionHubConfig({
        hubUrl, hostId: "host_1", hostLabel, spaceId, ownerId: "owner_1", enabled: true,
        shadowRefs: false, consentAcceptedAt: new Date().toISOString(), acceptedItems: [],
      }, { env });
      const spoolFile = join(spoolDir, "sess_once.ndjson");
      const hook = await ingestRawHookPayload(
        JSON.stringify({ hook_event_name: "Stop", session_id: "sess_once" }),
        { supportDirectory: cwd, harness: "claude" },
      );
      expect(hook).toEqual({ ok: true, delivered: "spool" });
      expect(existsSync(spoolFile)).toBe(true);

      const { context, stdout, stderr } = captureContext({ cwd, env });
      await runHubCommand(context, ["runner", "--once", "--json"]);
      expect(JSON.parse(stdout.join(""))).toEqual({ hubUrl, spaceId, hostLabel, socketPath, once: true, commands: [] });
      expect(hellos).toContainEqual(expect.objectContaining({ hostId: "host_1", ownerId: "owner_1", hostLabel, spaceId, commands: [] }));
      expect(events.map((event) => event.kind)).toEqual(["turn.done", "session.status"]);
      expect(existsSync(socketPath)).toBe(false);
      expect(spoolRetainedUntilAck).toBe(true);
      expect(readdirSync(spoolDir)).toEqual([]);
      expect([...stdout, ...stderr].join("\n")).not.toContain(token);
    } finally {
      await server.stop(true);
    }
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
    // The first accepted join creates this instance's node identity in its own store.
    expect(existsSync(join(stateDir, "node-identity.json"))).toBe(false);
    await runHubCommand(c1.context, ["join", "https://hub.example.test", "--accept"]);
    expect(existsSync(join(stateDir, "node-identity.json"))).toBe(true);
    const identity = loadOrCreateNodeIdentity(stateDir, { env });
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
    expect(JSON.parse(readFileSync(join(stateDir, "hub.json"), "utf8")).hostId).toBe(nodeKeyId(identity.publicKey));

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

    const env = { ...process.env, OPENSCOUT_SUPPORT_DIRECTORY: projectDir, SCOUT_CLI_BIN: undefined };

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
    expect(hub?.grammar?.subcommands?.runner).toBeDefined();
    expect(hub?.grammar?.subcommands?.hooks?.subcommands?.install).toBeDefined();
    expect(hook?.grammar?.subcommands?.ingest).toBeDefined();

    expect(shouldEnsureBrokerUptodateForCommand("hook", ["ingest"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["join", "https://hub.example.test"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["status"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["leave"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["runner", "--once"])).toBe(false);
    expect(shouldEnsureBrokerUptodateForCommand("hub", ["hooks", "install"])).toBe(false);
  });

  test("hub hooks install pins SCOUT_CLI_BIN, quotes paths with spaces, and upgrades bare hook entries", async () => {
    const projectDir = makeTempDir("scout-cli-hooks-pin-");
    const binDir = join(projectDir, "bin dir");
    mkdirSync(binDir, { recursive: true });
    const fakeScoutBin = join(binDir, "scout");
    writeFileSync(fakeScoutBin, "#!/bin/sh\nexit 0\n");

    expect(resolveHubHookScoutCommand({ SCOUT_CLI_BIN: fakeScoutBin }, undefined)).toBe(fakeScoutBin);

    // Seed an older bare `scout hook ingest` command so install upgrades it in place.
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    writeFileSync(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "scout hook ingest --harness claude", timeout: 5 }] }],
        },
      }, null, 2),
    );

    const env = { ...process.env, OPENSCOUT_SUPPORT_DIRECTORY: projectDir, SCOUT_CLI_BIN: fakeScoutBin };
    const apply = captureContext({ cwd: projectDir, env });
    await runHubCommand(apply.context, ["hooks", "install", "--harness", "claude", "--project", projectDir]);

    const saved = JSON.parse(readFileSync(join(projectDir, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const expectedCommand = `'${fakeScoutBin}' hook ingest --harness claude`;
    expect(saved.hooks.SessionStart).toHaveLength(1);
    expect(saved.hooks.SessionStart?.[0]?.hooks).toHaveLength(1);
    expect(saved.hooks.SessionStart?.[0]?.hooks[0]?.command).toBe(expectedCommand);
    expect(saved.hooks.Stop?.[0]?.hooks[0]?.command).toBe(expectedCommand);
  });
});
