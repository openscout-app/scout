import { describe, expect, test } from "bun:test";
import type { ScoutComputerClient } from "@openscout/runtime";
import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  resolveScoutComputerBundle,
  runComputerRestartCommand,
  runComputerStartCommand,
  stopScoutComputer,
  type ComputerStartDependencies,
  type ComputerStopDependencies,
} from "./computer-start.ts";
import { runComputerCommand } from "./computer.ts";

function makeContext(
  outputMode: "plain" | "json" = "plain",
  env: Record<string, string> = {},
): { context: ScoutCommandContext; lines: string[] } {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: "/",
    env,
    outputMode,
    stdout: (line) => { lines.push(line); },
    stderr: (line) => { lines.push(line); },
    isTty: false,
  });
  return { context, lines };
}

function makeDeps(overrides: Partial<ComputerStartDependencies> = {}): ComputerStartDependencies {
  let clock = 1_000;
  return {
    platform: "darwin",
    isDirectory: async () => false,
    isExecutable: async () => false,
    findBundlesByIdentifier: async () => [],
    launchBundle: async () => {},
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    ...overrides,
  };
}

describe("scout computer start", () => {
  test("help hook prints usage without touching the host", async () => {
    const { context, lines } = makeContext("plain");
    await runComputerCommand(context, ["start", "--help"], {} as ScoutComputerClient);
    expect(lines).toEqual(["Usage: scout computer start [--no-wait] [--timeout <seconds>] [--json]"]);
  });

  test("skips a half-built bundle with no executable and selects the next valid bundle", async () => {
    const broken = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app";
    const healthy = "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app";
    const resolved = await resolveScoutComputerBundle(
      {},
      makeDeps({
        isDirectory: async (p) => p === broken || p === healthy,
        isExecutable: async (p) => p === `${healthy}/Contents/MacOS/ScoutComputer`,
      }),
    );

    expect(resolved).toEqual({
      ok: true,
      bundlePath: healthy,
      executablePath: `${healthy}/Contents/MacOS/ScoutComputer`,
      skippedBroken: [broken],
    });
  });

  test("reports a clear error when only a broken bundle without an executable exists", async () => {
    const broken = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app";
    const resolved = await resolveScoutComputerBundle(
      {},
      makeDeps({
        isDirectory: async (p) => p === broken,
        isExecutable: async () => false,
      }),
    );

    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.skippedBroken).toEqual([broken]);
      expect(resolved.error).toContain("has no executable");
      expect(resolved.error).toContain("mid-rebuild");
    }
  });

  test("is idempotent when Scout Computer is already running and connected", async () => {
    const launched: string[] = [];
    const { context, lines } = makeContext("json");
    const client = {
      async status() {
        return {
          source: "scout-computer" as const,
          available: true,
          agentConnected: true,
          permissions: { accessibility: "granted" as const, screenRecording: "granted" as const },
        };
      },
    };

    await runComputerStartCommand(context, ["--json"], client, makeDeps({
      launchBundle: async (p) => { launched.push(p); },
    }));

    expect(launched).toEqual([]);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: true,
      started: false,
      alreadyRunning: true,
      agentConnected: true,
    });
  });

  test("launches the resolved bundle and waits until agentConnected becomes true", async () => {
    const bundle = "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app";
    const launched: string[] = [];
    let polls = 0;
    const client = {
      async status() {
        polls += 1;
        const connected = polls >= 3;
        return {
          source: "scout-computer" as const,
          available: connected,
          agentConnected: connected,
        };
      },
    };
    const { context, lines } = makeContext("json");

    await runComputerStartCommand(context, ["--json", "--timeout", "5"], client, makeDeps({
      isDirectory: async (p) => p === bundle,
      isExecutable: async (p) => p === `${bundle}/Contents/MacOS/ScoutComputer`,
      launchBundle: async (p) => { launched.push(p); },
    }));

    expect(launched).toEqual([bundle]);
    expect(polls).toBe(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: true,
      started: true,
      alreadyRunning: false,
      agentConnected: true,
      bundlePath: bundle,
    });
  });

  test("supports --no-wait and returns immediately after launch", async () => {
    const bundle = "/custom/ScoutComputer.app";
    const launched: string[] = [];
    let statusCalls = 0;
    const client = {
      async status() {
        statusCalls += 1;
        return { source: "scout-computer" as const, available: false, agentConnected: false };
      },
    };
    const { context, lines } = makeContext("plain", { SCOUT_COMPUTER_APP_PATH: bundle });

    await runComputerStartCommand(context, ["--no-wait"], client, makeDeps({
      isDirectory: async (p) => p === bundle,
      isExecutable: async (p) => p === `${bundle}/Contents/MacOS/ScoutComputer`,
      launchBundle: async (p) => { launched.push(p); },
    }));

    expect(launched).toEqual([bundle]);
    expect(statusCalls).toBe(1);
    expect(lines[0]).toContain("Launched Scout Computer");
  });

  test("reports timeout cleanly in plain and json modes", async () => {
    const bundle = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app";
    const offlineClient = {
      async status() {
        return { source: "scout-computer" as const, available: false, agentConnected: false };
      },
    };
    const deps = () => makeDeps({
      isDirectory: async (p) => p === bundle,
      isExecutable: async (p) => p === `${bundle}/Contents/MacOS/ScoutComputer`,
    });

    const jsonRun = makeContext("json");
    await runComputerStartCommand(jsonRun.context, ["--json", "--timeout", "1"], offlineClient, deps());
    expect(JSON.parse(jsonRun.lines[0]!)).toMatchObject({
      ok: false,
      started: true,
      agentConnected: false,
      bundlePath: bundle,
    });

    const plainRun = makeContext("plain");
    await expect(
      runComputerStartCommand(plainRun.context, ["--timeout", "1"], offlineClient, deps()),
    ).rejects.toThrow("did not connect within 1s");
  });

  test("fails cleanly on non-macOS hosts with direct browser guidance", async () => {
    const { context } = makeContext("plain");
    await expect(
      runComputerStartCommand(
        context,
        [],
        { async status() { return { source: "scout-computer", available: false, agentConnected: false }; } },
        makeDeps({ platform: "linux" }),
      ),
    ).rejects.toBeInstanceOf(ScoutCliError);
  });
});

describe("scout computer restart", () => {
  test("kickstarts a managed job and waits for matching connected build metadata", async () => {
    const { context, lines } = makeContext();
    const commands: string[][] = [];
    let polls = 0;
    await runComputerRestartCommand(context, [], {
      status: async () => ({ available: true, agentConnected: true,
        build: ++polls === 1 ? { pid: 7, version: "0.1.0" } : { pid: 8, version: "0.2.0" } }),
    }, {
      ...makeDeps(),
      launchctl: async args => {
        commands.push(args);
        return commands.length === 1 ? "pid = 7" : "pid = 8";
      },
    });
    expect(commands[1]).toEqual(["kickstart", "-k", `gui/${process.getuid!()}/app.openscout.scout.computer`]);
    expect(lines.join("")).toContain("pid 8, version 0.2.0");
  });

  test("stops the running process, escalating to SIGKILL past the grace period", async () => {
    let clock = 0;
    const signals: string[] = [];
    const stopped = await stopScoutComputer({
      listPids: async () => [42],
      signal: (pid, signal) => { signals.push(`${pid}:${signal}`); },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
    }, 1_000);
    expect(stopped).toEqual([42]);
    expect(signals).toEqual(["42:SIGTERM", "42:SIGKILL"]);
  });

  test("a lingering agent cannot suppress the restart after its launcher exits", async () => {
    const { context } = makeContext();
    let launcher = true;
    let oldReplies = 2;
    let starts = 0;
    const client = {
      status: async () => {
        const old = launcher || oldReplies-- > 0;
        return { available: old, agentConnected: old, build: old ? { pid: 81 } : undefined };
      },
    } as Pick<ScoutComputerClient, "status" | "start">;
    await runComputerRestartCommand(context, ["--no-wait"], client, {
      ...makeDeps({ isDirectory: async () => true, isExecutable: async () => true, launchBundle: async () => { starts++; } }),
      listPids: async () => launcher ? [80] : [],
      signal: () => { launcher = false; },
      launchctl: async () => { throw new Error("Could not find service"); },
    });
    expect(starts).toBe(1);
  });

  test.each([true, false])("a failed probe cannot hide the outgoing agent when alreadyRunning is %s", async alreadyRunning => {
    const { context, lines } = makeContext("json");
    let launcher = true;
    let reads = 0;
    let starts = 0;
    const client = {
      status: async (options?: { forceRefresh?: boolean }) => {
        if (starts > 1 && options?.forceRefresh) return { available: true, agentConnected: true, build: { pid: 82 } };
        const old = !options?.forceRefresh || launcher || ++reads === 2;
        return { available: old, agentConnected: old, build: old ? { pid: 81 } : undefined };
      },
      start: async () => {
        const reused = ++starts === 1 && alreadyRunning;
        return { ok: true, action: "start", at: 1, data: { alreadyRunning: reused, started: !reused } };
      },
    } as Pick<ScoutComputerClient, "status" | "start">;
    const { platform, now, sleep } = makeDeps();
    await runComputerRestartCommand(context, ["--timeout", "2", "--json"], client, {
      platform, now, sleep,
      listPids: async () => launcher ? [80] : [],
      signal: () => { launcher = false; },
      launchctl: async () => { throw new Error("Could not find service"); },
    });
    expect(starts).toBe(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: true, started: true, alreadyRunning: false });
  });

  test.each([false, true])("restart recovers without an initial agent reply (old agent present: %s)", async present => {
    const { context, lines } = makeContext("json");
    let launcher = true;
    let launched = false;
    let lingering = present;
    const client = {
      status: async () => {
        if (!launcher && lingering) {
          lingering = false;
          return { available: true, agentConnected: true, build: { pid: 81 } };
        }
        return { available: launched, agentConnected: launched, build: launched ? { pid: 82 } : undefined };
      },
    } as Pick<ScoutComputerClient, "status" | "start">;
    await runComputerRestartCommand(context, ["--timeout", "1"], client, {
      ...makeDeps({ isDirectory: async () => true, isExecutable: async () => true, launchBundle: async () => { launched = true; } }),
      listPids: async () => launcher ? [80] : [],
      listAgentPids: async () => present ? [81] : [],
      signal: () => { launcher = false; },
      launchctl: async () => { throw new Error("Could not find service"); },
    });
    expect(launched).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: true, started: true, agentConnected: true });
  });

  test("a stuck agent fails restart instead of reporting success", async () => {
    const { context } = makeContext();
    let launcher = true;
    await expect(runComputerRestartCommand(context, ["--timeout", "1"], {
      status: async () => ({ available: true, agentConnected: true, build: { pid: 81 } }),
    } as Pick<ScoutComputerClient, "status" | "start">, {
      ...makeDeps(),
      listPids: async () => launcher ? [80] : [],
      signal: () => { launcher = false; },
      launchctl: async () => { throw new Error("Could not find service"); },
    })).rejects.toThrow("verify a replacement");
  });

  test("starts Scout Computer again once the old process has exited", async () => {
    const { context, lines } = makeContext();
    let running = [7];
    const launched: string[] = [];
    const client = {
      status: async () => ({ available: false, agentConnected: false }),
      start: undefined,
    } as unknown as Pick<ScoutComputerClient, "status" | "start">;
    const bundle = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app";
    const stop: Partial<ComputerStopDependencies> = {
      listPids: async () => running,
      signal: (pid, signal) => { if (signal === "SIGTERM") running = running.filter((p) => p !== pid); },
    };
    await runComputerRestartCommand(context, ["--no-wait"], client, { ...stop, listAgentPids: async () => [], launchctl: async () => { throw new Error("Could not find service"); }, ...makeDeps({
      isDirectory: async (path) => path === bundle,
      isExecutable: async (path) => path.startsWith(bundle),
      launchBundle: async (path) => { launched.push(path); },
    }) });
    expect(lines[0]).toBe("Stopped Scout Computer (pid 7).");
    expect(launched).toEqual([bundle]);
  });
});
