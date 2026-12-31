import { required } from "../errors.ts";
import { describe, expect, test } from "bun:test";
import type { ScoutComputerClient, ScoutComputerOptions } from "@openscout/runtime";
import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import { runComputerCommand } from "./computer.ts";

function makeContext(outputMode: "plain" | "json" = "plain"): { context: ScoutCommandContext; lines: string[] } {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: process.cwd(),
    env: {},
    outputMode,
    stdout: (line) => { lines.push(line); },
    stderr: (line) => { lines.push(line); },
    isTty: false,
  });
  return { context, lines };
}

function stubClient(): { client: ScoutComputerClient; calls: Array<{ method: string; args: unknown }> } {
  const calls: Array<{ method: string; args: unknown }> = [];
  const client: ScoutComputerClient = {
    async status() {
      calls.push({ method: "status", args: undefined });
      return {
        source: "scout-computer",
        available: true,
        agentConnected: true,
        driveState: "idle",
        activeLeaseId: null,
        permissions: { accessibility: "granted", screenRecording: "granted" },
      };
    },
    async driveStatus() {
      calls.push({ method: "driveStatus", args: undefined });
      return { connected: true, state: "idle", leases: [] };
    },
    async driveBegin(args) {
      calls.push({ method: "driveBegin", args });
      return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-1", data: args, at: 1000 };
    },
    async driveRelease(args) {
      calls.push({ method: "driveRelease", args });
      return { source: "scout-computer", ok: true, action: "drive_release", leaseId: args.leaseId, at: 1000 };
    },
    async driveNote(args) {
      calls.push({ method: "driveNote", args });
      return { source: "scout-computer", ok: true, action: "drive_note", leaseId: args.leaseId, data: args, at: 1000 };
    },
    async layerStatus(args) {
      calls.push({ method: "layerStatus", args });
      return { active: false, owner: "detached" };
    },
    async layerOpen(args) {
      calls.push({ method: "layerOpen", args });
      return { source: "scout-computer", ok: true, action: "layer_open", data: { active: true }, at: 1000 };
    },
    async layerClose(args) {
      calls.push({ method: "layerClose", args });
      return { source: "scout-computer", ok: true, action: "layer_close", data: { active: false }, at: 1000 };
    },
    async layerSnapshot(args) {
      calls.push({ method: "layerSnapshot", args });
      return { source: "scout-computer", ok: true, action: "layer_snapshot", outputPath: args?.out ?? "/tmp/layer.png", at: 1000 };
    },
    async layerPlace(args) {
      calls.push({ method: "layerPlace", args });
      return { source: "scout-computer", ok: true, action: "layer_place", data: { count: 1 }, at: 1000 };
    },
    async layerShare(args) {
      calls.push({ method: "layerShare", args });
      return { source: "scout-computer", ok: true, action: "layer_share", data: { status: "shared", sharing: args.sharing }, at: 1000 };
    },
    async layerRecord(args) {
      calls.push({ method: "layerRecord", args });
      return { source: "scout-computer", ok: true, action: `layer_record_${args.action}`, at: 1000 };
    },
    async layerPip(args) {
      calls.push({ method: "layerPip", args });
      return { source: "scout-computer", ok: true, action: "layer_pip", data: { active: true }, at: 1000 };
    },
    async listWindows(args) {
      calls.push({ method: "listWindows", args });
      return { source: "scout-computer", ok: true, action: "windows", data: { windows: [] }, at: 1000 };
    },
    async screenshot(args) {
      calls.push({ method: "screenshot", args });
      return { source: "scout-computer", ok: true, action: "screenshot", outputPath: args?.outputPath ?? "/tmp/out.png", at: 1000 };
    },
    async focus(args) {
      calls.push({ method: "focus", args });
      return { source: "scout-computer", ok: true, action: "focus", at: 1000 };
    },
    async inspect(args) {
      calls.push({ method: "inspect", args });
      return { source: "scout-computer", ok: true, action: "inspect", data: {}, at: 1000 };
    },
    async act(args) {
      calls.push({ method: "act", args });
      return { source: "scout-computer", ok: true, action: args.kind, data: args, at: 1000 };
    },
  };
  return { client, calls };
}

describe("scout computer CLI", () => {
  test("prints status in plain and json modes", async () => {
    const { client } = stubClient();
    const jsonRun = makeContext("json");
    await runComputerCommand(jsonRun.context, ["status", "--json"], client);
    expect(JSON.parse(jsonRun.lines[0]).agentConnected).toBe(true);

    const plainRun = makeContext("plain");
    await runComputerCommand(plainRun.context, ["status"], client);
    expect(plainRun.lines[0]).toContain("available: yes");
    expect(plainRun.lines[0]).toContain("agent: connected");
    expect(plainRun.lines[0]).not.toContain("scout computer start");

    const offlineClient: ScoutComputerClient = {
      ...client,
      async status() {
        return { source: "scout-computer", available: false, agentConnected: false, reason: "offline" };
      },
    };
    const offlineJson = makeContext("json");
    await runComputerCommand(offlineJson.context, ["status", "--json"], offlineClient);
    expect(JSON.parse(offlineJson.lines[0]).startHint).toContain("scout computer start");
    const offlinePlain = makeContext("plain");
    await runComputerCommand(offlinePlain.context, ["status"], offlineClient);
    expect(offlinePlain.lines[0]).toContain("next: Run `scout computer start`");
  });

  test("click accepts explicit and shorthand options and refuses ambiguous clicks before dispatch", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const click = (...flags: string[]) => runComputerCommand(run.context, ["click", "--x", "1", "--y", "2", "--lease-id", "lease-1", ...flags], client);
    await click("--double", "--right");
    expect(calls.at(-1)?.args).toMatchObject({ clickCount: 2, button: "right" });
    await click("--count", "3", "--button", "center");
    expect(calls.at(-1)?.args).toMatchObject({ clickCount: 3, button: "center" });
    for (const flags of [["--count", "4"], ["--button", "middle"], ["--double", "--count", "1"], ["--right", "--button", "left"], ["--right=false"]]) {
      await expect(click(...flags)).rejects.toThrow();
    }
    expect(calls).toHaveLength(2);
  });

  test("dispatches drive, layer, windows, screenshot, focus, click, key, and ocr subcommands", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const lease = ["--lease-id", "lease-1"];

    await runComputerCommand(run.context, ["drive", "begin", "--task", "Check site", "--targets", "com.google.Chrome"], client);
    expect(calls.at(-1)?.method).toBe("driveBegin");
    expect(run.lines.at(-1)).toContain("lease-1");

    await runComputerCommand(run.context, ["drive", "note", "Checking robots.txt", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "driveNote", args: { line: "Checking robots.txt", leaseId: "lease-1" } });

    await runComputerCommand(run.context, ["drive", "release", ...lease, "--outcome", "done"], client);
    expect(calls.at(-1)?.method).toBe("driveRelease");

    await runComputerCommand(run.context, ["layer", "open", "--bundle-id", "com.google.Chrome", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "layerOpen", args: { bundleId: "com.google.Chrome", width: undefined, height: undefined, pip: undefined, leaseId: "lease-1" } });

    await runComputerCommand(run.context, ["layer", "snapshot", "--output", "/tmp/layer.png", ...lease], client);
    expect(run.lines.at(-1)).toContain("/tmp/layer.png");

    await runComputerCommand(run.context, ["layer", "close", ...lease], client);
    expect(calls.at(-1)?.method).toBe("layerClose");

    await runComputerCommand(run.context, ["windows"], client);
    expect(calls.at(-1)).toEqual({ method: "listWindows", args: { bundleId: undefined, pid: undefined } });
    await runComputerCommand(run.context, ["windows", "--bundle-id", "com.google.Chrome", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "listWindows", args: { bundleId: "com.google.Chrome", pid: undefined, leaseId: "lease-1" } });

    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.google.Chrome", "--output", "/tmp/c.png", ...lease], client);
    expect(run.lines.at(-1)).toContain("/tmp/c.png");

    await runComputerCommand(run.context, ["focus", "--bundle-id", "com.google.Chrome", "--launch", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "focus", args: { bundleId: "com.google.Chrome", pid: undefined, leaseId: "lease-1", launch: true } });

    await runComputerCommand(run.context, ["click", "--x", "100", "--y", "200", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "act", args: { kind: "click", leaseId: "lease-1", x: 100, y: 200 } });

    await runComputerCommand(run.context, ["key", "l", "--modifiers", "cmd,shift", "--bundle-id", "com.google.Chrome", ...lease], client);
    expect(calls.at(-1)).toEqual({
      method: "act",
      args: {
        kind: "key",
        leaseId: "lease-1",
        key: "l",
        modifiers: ["cmd", "shift"],
        target: { bundleId: "com.google.Chrome", pid: undefined },
      },
    });

    await runComputerCommand(run.context, ["ocr", "--bundle-id", "com.google.Chrome", ...lease], client);
    expect(calls.at(-1)).toEqual({ method: "act", args: { kind: "ocr", leaseId: "lease-1", target: { bundleId: "com.google.Chrome", pid: undefined } } });
  });

  test("a flag that was removed is refused by name, and the client is not called", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const lease = ["--lease-id", "lease-1"];
    const removed: Array<[string[], string]> = [
      [["windows", "--bundle-id", "com.google.Chrome", "--raise", ...lease], "--raise is not taken"],
      [["focus", "--bundle-id", "com.google.Chrome", "--title", "Scout", ...lease], "--title is not taken"],
      [["focus", "--bundle-id", "com.google.Chrome", "--title=Scout", ...lease], "--title is not taken"],
      [["drive", "begin", "--task", "t", "--targets", "com.apple.mail", "--pointer-control"], "--pointer-control is not taken"],
      [["layer", "open", "--bundle-id", "com.google.Chrome", "--window-title", "Cloudflare", ...lease], "--window-title is not taken"],
      [["layer", "open", "--pid", "42", ...lease], "--pid is not taken by layer open"],
      [["layer", "open", "--window-id", "7", ...lease], "--window-id is not taken by layer open"],
      [["ocr", "/tmp/c.png", ...lease], "not an image file"],
      [["ocr", "--input", "/tmp/c.png", ...lease], "--input is not taken"],
    ];
    for (const [args, said] of removed) await expect(runComputerCommand(run.context, args, client), args.join(" ")).rejects.toThrow(said);
    expect(calls).toEqual([]);
    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    for (const gone of ["--raise", "--title", "--pointer-control", "--window-title", "imagePath", "--app ", "--app <"]) expect(help.lines[0], gone).not.toContain(gone);
    expect(help.lines[0]).not.toMatch(/older|blink|another way|fall back/i);
    for (const phrase of ["scoped_lease_required", "host_agent_unsupported"]) expect(help.lines[0]).toContain(phrase);
  });

  test("an app named by display name is refused by name on every command that takes a target", async () => {
    const { client, calls } = stubClient();
    const said = "--app is not taken: an app is named by its bundle id, not its display name. Pass --bundle-id; scout computer windows with no target lists the bundle ids.";
    const lease = ["--lease-id", "lease-1"];
    for (const args of [
      ["windows", "--app", "Safari", ...lease], ["windows", "--app=Safari"], ["screenshot", "--app", "Safari", ...lease], ["focus", "--app", "Safari", ...lease],
      ["inspect", "--app", "Safari", ...lease], ["inspect", "--bundle-id", "com.apple.Safari", "--app", "Safari", ...lease], ["click", "--x", "1", "--y", "2", "--app", "Safari", ...lease],
      ["type", "hello", "--app", "Safari", ...lease], ["key", "return", "--app", "Safari", ...lease], ["scroll", "--x", "1", "--y", "2", "--app", "Safari", ...lease],
      ["drag", "--from-x", "1", "--from-y", "2", "--to-x", "3", "--to-y", "4", "--app", "Safari", ...lease], ["ocr", "--app", "Safari", ...lease],
    ]) {
      let error: unknown;
      await runComputerCommand(makeContext("plain").context, args, client).catch((caught) => { error = caught; });
      expect((error as Error | undefined)?.message, args.join(" ")).toBe(said);
    }
    expect(calls).toEqual([]);
    // --apps, the bundle ids for an agent screen, is another flag and still taken.
    await runComputerCommand(makeContext("plain").context, ["layer", "place", "--apps", "com.apple.Safari", ...lease], client);
    expect(calls.at(-1)?.method).toBe("layerPlace");
  });

  test("a call the client refuses for want of a lease fails the command with the client's sentence", async () => {
    const { client } = stubClient();
    const refusal = "Scout Computer reads and acts on an app only under a scoped lease. Nothing was run. (scoped_lease_required)";
    const refusing: ScoutComputerClient = {
      ...client,
      async driveBegin() { return { source: "scout-computer", ok: false, action: "drive_begin", error: refusal, at: 1 }; },
      async inspect() { return { source: "scout-computer", ok: false, action: "inspect", error: refusal, at: 1 }; },
      async layerStatus() { return { active: false, handoff: { via: "runtime", error: refusal, code: "scoped_lease_required" } }; },
    };
    await expect(runComputerCommand(makeContext("plain").context, ["drive", "begin", "--task", "Check site"], refusing)).rejects.toThrow("scoped_lease_required");
    await expect(runComputerCommand(makeContext("plain").context, ["inspect", "--bundle-id", "com.apple.mail"], refusing)).rejects.toThrow("scoped_lease_required");
    // layer status is a reading, not a receipt: it says why there is nothing to read.
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["layer", "status"], refusing);
    expect(run.lines.at(-1)).toBe(`active: no\n${refusal}`);
  });

  test("drive note reports a trimmed line and fails on a failed receipt", async () => {
    const { client } = stubClient();
    const trimmedClient: ScoutComputerClient = {
      ...client,
      async driveNote(args) {
        return { source: "scout-computer", ok: true, action: "drive_note", leaseId: args.leaseId, data: { line: "x".repeat(200), truncated: true }, at: 1000 };
      },
    };
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "note", "x".repeat(260), "--lease-id", "lease-1"], trimmedClient);
    expect(run.lines.at(-1)).toBe("drive_note: ok · lease-1 · trimmed to 200 characters");

    const failingClient: ScoutComputerClient = {
      ...client,
      async driveNote() {
        return { source: "scout-computer", ok: false, action: "drive_note", error: "Scout Computer did not store the note: the lease is not active.", at: 1000 };
      },
    };
    await expect(runComputerCommand(makeContext("plain").context, ["drive", "note", "Checking", "--lease-id", "lease-1"], failingClient)).rejects.toThrow(
      "the lease is not active",
    );
  });

  test("drive begin passes targets, tiers and screen, and prints consent with the next step", async () => {
    const { client, calls } = stubClient();
    const pending: ScoutComputerClient = {
      ...client,
      async driveBegin(args) {
        calls.push({ method: "driveBegin", args });
        return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-2", at: 1000,
          data: { consent: "pending", next: "The operator has been asked at the host. Retry the act; it answers pending until they decide." } };
      },
    };
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Read mail", "--targets", "com.apple.mail, agent-screen", "--tiers", "read,act", "--screen", "live"], pending);
    expect(calls.at(-1)).toEqual({ method: "driveBegin", args: {
      targets: ["com.apple.mail", "agent-screen"], revealDriveToken: true, tiers: ["read", "act"], screen: "live", task: "Read mail", agent: undefined, mode: "background",
    } });
    expect(run.lines.at(-1)).toBe("drive_begin: ok · lease-2 · consent: pending\nThe operator has been asked at the host. Retry the act; it answers pending until they decide.");

    // Without --targets nothing about scope is passed: the client refuses such a begin.
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Check site", "--tiers", "act"], client);
    expect(calls.at(-1)?.args).toEqual({ tiers: ["act"], task: "Check site", agent: undefined, mode: "background" });

    await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail", "--tiers", "admin"], client)).rejects.toThrow("--tiers must be read, act, or read,act");
    await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail", "--screen", "both"], client)).rejects.toThrow("--screen must be agent or live");

    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--targets <id,id,...>");
    expect(help.lines[0]).toContain("agent-screen");
    expect(help.lines[0]).not.toMatch(/broker/i);
  });

  test("wait and begin --wait poll the selected lease and retain the issued token", async () => {
    const { client, calls } = stubClient();
    client.driveBegin = async () => ({ source: "scout-computer", ok: true, action: "drive_begin", leaseId: "l", at: 1, data: { consent: "pending", driveToken: "example" } });
    client.driveWait = async args => {
      calls.push({ method: "driveWait", args });
      return { source: "scout-computer", ok: true, action: "drive_wait", leaseId: "l", at: 2, data: { consent: "active" } };
    };
    const json = makeContext("json");
    for (const args of [["begin", "--task", "t", "--targets", "app", "--wait"], ["wait", "--lease-id", "l", "--drive-token", "example"]]) {
      await runComputerCommand(json.context, ["drive", ...args, "--timeout", "2"], client);
      expect(calls.pop()?.args).toEqual({ leaseId: "l", driveToken: "example", timeoutMs: 2000 });
    }
    expect(JSON.parse(json.lines[0]).data).toMatchObject({ consent: "active", driveToken: "example" });
  });

  test("drive begin prints the drive token once, and later commands pass it from --drive-token or SCOUT_DRIVE_TOKEN", async () => {
    const { client, calls } = stubClient();
    const token = "tok-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const issuing: ScoutComputerClient = {
      ...client,
      async driveBegin(args) {
        calls.push({ method: "driveBegin", args });
        return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-3", at: 1000, data: { consent: "active", driveToken: token } };
      },
    };
    const plain = makeContext("plain");
    await runComputerCommand(plain.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail"], issuing);
    expect(plain.lines.at(-1)).toBe(
      `drive_begin: ok · lease-3 · consent: active\ndrive token: ${token}\nShown once. Later commands need: --lease-id lease-3 --drive-token <token> (or SCOUT_DRIVE_TOKEN=<token>).`,
    );
    const json = makeContext("json");
    await runComputerCommand(json.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail"], issuing);
    expect(JSON.parse(required(json.lines.at(-1), "json.lines.at(-1)"))).toMatchObject({ leaseId: "lease-3", data: { driveToken: token } });

    // The flag wins over the environment; neither is sent without --lease-id.
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["click", "--x", "1", "--y", "2", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ kind: "click", leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["drive", "release", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["drive", "note", "reading", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    run.context.env.SCOUT_DRIVE_TOKEN = "tok-from-env";
    await runComputerCommand(run.context, ["inspect", "--bundle-id", "com.apple.mail", "--lease-id", "lease-3"], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: "tok-from-env" });
    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.apple.mail", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["click", "--x", "1", "--y", "2"], client);
    expect(JSON.stringify(calls.at(-1)?.args)).not.toContain("driveToken");

    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--lease-id <id> --drive-token <token>");
    expect(help.lines[0]).toContain("SCOUT_DRIVE_TOKEN=<token>");
  });

  test("layer commands pass --lease-id, the drive token and --screen-id through", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const ref = { leaseId: "lease-3", driveToken: "tok", screenId: "screen-1" };
    const flags = ["--lease-id", "lease-3", "--drive-token", "tok", "--screen-id", "screen-1"];
    await runComputerCommand(run.context, ["layer", "open", "--width", "1440", "--height", "900", "--lease-id", "lease-3", "--drive-token", "tok"], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { width: 1440, height: 900, leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "status", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerStatus", args: ref });
    await runComputerCommand(run.context, ["layer", "snapshot", "--full", ...flags], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerSnapshot", args: { full: true, ...ref } });
    await runComputerCommand(run.context, ["layer", "pip", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerPip", args: ref });
    await runComputerCommand(run.context, ["layer", "close", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerClose", args: ref });
    await runComputerCommand(run.context, ["layer", "open", "--apps", "com.apple.mail, com.apple.Safari", "--lease-id", "lease-3", "--drive-token", "tok"], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { apps: ["com.apple.mail", "com.apple.Safari"], leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "place", "--apps", "com.apple.mail", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerPlace", args: { apps: ["com.apple.mail"], ...ref } });
    await expect(runComputerCommand(run.context, ["layer", "place", "--lease-id", "lease-3"], client)).rejects.toThrow("--apps");
    // Without --lease-id nothing about a lease is passed: the client refuses such a call.
    await runComputerCommand(run.context, ["layer", "close", "--screen-id", "screen-1"], client);
    expect(calls.at(-1)).toEqual({ method: "layerClose", args: {} });
    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--screen-id <id>");
    expect(help.lines[0]).toContain("go back when the run ends");
  });

  test("drive begin passes --join-screen and --join-role together", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Watch", "--targets", "agent-screen", "--tiers", "read", "--join-screen", "screen-9", "--join-role", "watch"], client);
    expect(calls.at(-1)).toMatchObject({ method: "driveBegin", args: { task: "Watch", targets: ["agent-screen"], tiers: ["read"], joinScreen: "screen-9", joinRole: "watch", revealDriveToken: true } });
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Help", "--targets", "agent-screen,com.apple.Safari", "--tiers", "read,act", "--join-screen=screen-9", "--join-role=act"], client);
    expect(calls.at(-1)).toMatchObject({ method: "driveBegin", args: { joinScreen: "screen-9", joinRole: "act" } });
    // A begin with no join passes neither field.
    await runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "agent-screen"], client);
    expect(Object.keys((required(calls.at(-1), "calls.at(-1)").args as object))).not.toContain("joinScreen");
    expect(Object.keys((required(calls.at(-1), "calls.at(-1)").args as object))).not.toContain("joinRole");
    const before = calls.length;
    const refused: Array<[string[], string]> = [
      [["--targets", "agent-screen", "--join-screen", "screen-9"], "go together"],
      [["--targets", "agent-screen", "--join-role", "watch"], "go together"],
      [["--targets", "agent-screen", "--join-screen", "screen-9", "--join-role", "opener"], "watch or act"],
      [["--targets", "agent-screen", "--join-screen", "screen-9", "--join-role", "private"], "watch or act"],
    ];
    for (const [flags, said] of refused) {
      await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", ...flags], client), flags.join(" ")).rejects.toThrow(said);
    }
    expect(calls).toHaveLength(before);
  });

  test("layer open takes --sharing and layer share changes it", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const lease = ["--lease-id", "lease-3", "--drive-token", "tok"];
    await runComputerCommand(run.context, ["layer", "open", "--sharing", "watch", ...lease], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { sharing: "watch", leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "open", ...lease], client);
    expect(Object.keys((required(calls.at(-1), "calls.at(-1)").args as object))).not.toContain("sharing");
    for (const sharing of ["private", "watch", "act"]) {
      await runComputerCommand(run.context, ["layer", "share", "--sharing", sharing, ...lease, "--screen-id", "screen-1"], client);
      expect(calls.at(-1)).toEqual({ method: "layerShare", args: { sharing, leaseId: "lease-3", driveToken: "tok", screenId: "screen-1" } });
    }
    expect(run.lines.at(-1)).toContain("layer_share: ok");
    const before = calls.length;
    const refused: Array<[string[], string]> = [
      [["layer", "share", ...lease], "--sharing private|watch|act"],
      [["layer", "share", "--sharing", "everyone", ...lease], "private, watch or act"],
      [["layer", "open", "--sharing", "public", ...lease], "private, watch or act"],
      [["layer", "close", "--sharing", "watch", ...lease], "layer open or layer share"],
    ];
    for (const [args, said] of refused) await expect(runComputerCommand(run.context, args, client), args.join(" ")).rejects.toThrow(said);
    expect(calls).toHaveLength(before);
    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    for (const phrase of ["--join-screen <id> --join-role watch|act", "layer share --sharing private|watch|act", "A watcher sees everything on the screen", "Joining gives no app", "A join cannot have any-app", "see what an acting joiner puts there, in its snapshots and recordings"]) {
      expect(help.lines[0], phrase).toContain(phrase);
    }
    expect(help.lines[0]).not.toMatch(/broker|\bMac\b|pilot|coming soon/i);
  });

  test("read commands pass --lease-id through", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["inspect", "--bundle-id", "com.apple.mail", "--lease-id", "lease-2"], client);
    expect(calls.at(-1)).toEqual({ method: "inspect", args: { bundleId: "com.apple.mail", pid: undefined, leaseId: "lease-2" } });
    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.apple.mail", "--lease-id", "lease-2"], client);
    expect(calls.at(-1)?.args).toMatchObject({ bundleId: "com.apple.mail", leaseId: "lease-2" });
  });

  // One process per command: a client the command made is closed when it ends.
  function closing(): { made: () => ScoutComputerClient; closes: () => number } {
    let closes = 0;
    return { made: () => ({ ...stubClient().client, close() { closes += 1; } }), closes: () => closes };
  }

  test("a command that made its own client closes it when it ends, and when it fails", async () => {
    const ok = closing();
    const run = makeContext("json");
    await runComputerCommand(run.context, ["drive", "status", "--json"], undefined, ok.made);
    expect(JSON.parse(run.lines.join("\n"))).toMatchObject({ connected: true, state: "idle" });
    expect(ok.closes()).toBe(1);

    // A begin ends like any other command: no lease is held by this process.
    const begin = closing();
    await runComputerCommand(makeContext("json").context, ["drive", "begin", "--task", "Read mail", "--targets", "com.apple.mail", "--json"], undefined, begin.made);
    expect(begin.closes()).toBe(1);

    const failed = closing();
    const failing = () => ({ ...failed.made(), async driveNote() { return { source: "scout-computer" as const, ok: false, action: "drive_note", error: "no lease", at: 1 }; } });
    await expect(runComputerCommand(makeContext("plain").context, ["drive", "note", "Checking"], undefined, failing)).rejects.toThrow("no lease");
    expect(failed.closes()).toBe(1);

    const thrown = closing();
    await expect(runComputerCommand(makeContext("plain").context, ["drive", "begin"], undefined, thrown.made)).rejects.toThrow("--task");
    expect(thrown.closes()).toBe(1);
  });

  test("a client the caller passed in is left open", async () => {
    const mine = closing();
    const client = mine.made();
    await runComputerCommand(makeContext("json").context, ["drive", "status", "--json"], client);
    await runComputerCommand(makeContext("json").context, ["drive", "status", "--json"], client);
    expect(mine.closes()).toBe(0);
  });

  test("--on <host> forwards host option to createClient across subcommands and rejects local-only subcommands", async () => {
    const seenOptions: Array<ScoutComputerOptions | undefined> = [];
    const seenCalls: Array<{ method: string; args: unknown }> = [];
    const makeClient = (options?: ScoutComputerOptions): ScoutComputerClient => {
      seenOptions.push(options);
      const stub = stubClient();
      return {
        ...stub.client,
        async status() {
          seenCalls.push({ method: "status", args: undefined });
          return stub.client.status();
        },
        async listWindows(args) {
          seenCalls.push({ method: "listWindows", args });
          return stub.client.listWindows(args);
        },
        async act(args) {
          seenCalls.push({ method: "act", args });
          return stub.client.act(args);
        },
        async start(args) {
          seenCalls.push({ method: "start", args });
          return { source: "scout-computer", ok: true, action: "start", data: { started: true, reachable: true, state: "ready" }, at: 1000 };
        },
      };
    };

    await runComputerCommand(makeContext("json").context, ["status", "--on", "remote-mac", "--json"], undefined, makeClient);
    expect(seenOptions.at(-1)).toEqual({ host: "remote-mac" });
    expect(seenCalls.at(-1)).toEqual({ method: "status", args: undefined });

    await runComputerCommand(makeContext("plain").context, ["--on=peer-host", "windows"], undefined, makeClient);
    expect(seenOptions.at(-1)).toEqual({ host: "peer-host" });
    expect(seenCalls.at(-1)).toEqual({ method: "listWindows", args: { bundleId: undefined, pid: undefined } });

    await runComputerCommand(
      makeContext("plain").context,
      ["click", "--x", "12", "--y", "34", "--lease-id", "lease-9", "--drive-token", "tok", "--on", "remote-mac"],
      undefined,
      makeClient,
    );
    expect(seenOptions.at(-1)).toEqual({ host: "remote-mac" });
    expect(seenCalls.at(-1)).toEqual({ method: "act", args: { kind: "click", leaseId: "lease-9", driveToken: "tok", x: 12, y: 34 } });

    // `start --on <host>` uses client.start() and does not fall through to local app launching on failure.
    const offlineRemoteFactory = (options?: ScoutComputerOptions): ScoutComputerClient => ({
      ...makeClient(options),
      async status() {
        return { source: "scout-computer", available: false, agentConnected: false, reason: "offline" };
      },
    });
    const startRun = makeContext("json");
    await runComputerCommand(startRun.context, ["start", "--on", "remote-mac", "--json"], undefined, offlineRemoteFactory);
    expect(JSON.parse(startRun.lines[0])).toMatchObject({ ok: true, started: true, agentConnected: true });

    const failingRemoteFactory = (options?: ScoutComputerOptions): ScoutComputerClient => ({
      ...offlineRemoteFactory(options),
      async start() {
        return { source: "scout-computer", ok: false, action: "start", error: "Host unreachable (host_unreachable)", data: { code: "host_unreachable" }, at: 1000 };
      },
    });
    await expect(
      runComputerCommand(makeContext("plain").context, ["start", "--on", "remote-mac"], undefined, failingRemoteFactory),
    ).rejects.toThrow("host_unreachable");

    // Local-only subcommands reject --on clearly.
    for (const localOnly of ["restart", "policy", "doctor"]) {
      await expect(
        runComputerCommand(makeContext("plain").context, [localOnly, "--on", "remote-mac"], undefined, makeClient),
        localOnly,
      ).rejects.toThrow(`--on is not supported for ${localOnly}`);
    }

    // Missing --on value fails clearly.
    await expect(runComputerCommand(makeContext("plain").context, ["status", "--on"], undefined, makeClient)).rejects.toThrow("--on needs a mesh host");
    await expect(runComputerCommand(makeContext("plain").context, ["status", "--on="], undefined, makeClient)).rejects.toThrow("--on needs a mesh host");
  });
});
