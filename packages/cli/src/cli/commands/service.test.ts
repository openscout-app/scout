import { afterEach, describe, expect, test } from "bun:test";

import type { BrokerServiceStatus } from "@openscout/runtime/broker-process-manager";

import { createScoutCommandContext } from "../context.ts";
import { parseServiceArgs, renderServiceStatus, runServiceCommand, type ServiceDeps } from "./service.ts";

function status(overrides: Partial<BrokerServiceStatus> = {}): BrokerServiceStatus {
  return {
    instance: "prod",
    label: "app.openscout",
    mode: "prod",
    launchAgentPath: "/tmp/app.openscout.plist",
    bootoutCommand: "/bin/launchctl bootout gui/501/app.openscout",
    brokerUrl: "http://127.0.0.1:43110",
    brokerSocketPath: "/tmp/broker.sock",
    supportDirectory: "/tmp/support",
    runtimeDirectory: "/tmp/runtime",
    controlHome: "/tmp/control",
    stdoutLogPath: "/tmp/logs/broker.log",
    stderrLogPath: "/tmp/logs/broker.err.log",
    installed: true,
    loaded: true,
    pid: 4242,
    launchdState: "running",
    lastExitStatus: 0,
    usesLaunchAgent: true,
    reachable: true,
    health: { ok: true, reachable: true, checkedAt: 0, build: { version: "0.10.2" } as never },
    lastLogLine: null,
    ...overrides,
  } as BrokerServiceStatus;
}

function deps(result: BrokerServiceStatus, calls: string[] = []): ServiceDeps {
  const call = (name: string) => async () => { calls.push(name); return result; };
  return { status: call("status"), start: call("start"), stop: call("stop"), restart: call("restart") };
}

afterEach(() => {
  process.exitCode = 0;
});

describe("scout service", () => {
  test("reads status by default and the four actions", () => {
    expect(parseServiceArgs([])).toEqual({ action: "status" });
    expect(parseServiceArgs(["restart", "--json"])).toEqual({ action: "restart" });
    expect(parseServiceArgs(["--help"])).toEqual({ help: true });
    expect(() => parseServiceArgs(["reload"])).toThrow("unknown service command: reload");
    expect(() => parseServiceArgs(["restart", "now"])).toThrow("unexpected arguments for service restart: now");
  });

  test("a restart reports the new process and whether it runs the code on disk", () => {
    const text = renderServiceStatus(status({
      runtimeFreshness: { state: "current", detail: "matches" } as never,
    }), "restart");
    expect(text.split("\n")[0]).toBe("Restarted the Scout runtime (pid 4242, 0.10.2).");
    expect(text).toContain("service  app.openscout (instance prod)");
    expect(text).toContain("code     runs the code on disk");
  });

  test("status points at a restart when the runtime is older than its code", () => {
    const text = renderServiceStatus(status({
      runtimeFreshness: { state: "stale", detail: "built before the checkout's last commit" } as never,
    }), "status");
    expect(text).toContain("older than the code on disk: built before the checkout's last commit. Run `scout service restart`.");
  });

  test("an unhealthy runtime shows its last log line", () => {
    const text = renderServiceStatus(status({
      reachable: false,
      health: { ok: false, reachable: false, checkedAt: 0, error: "connection refused" },
      lastLogLine: "EADDRINUSE 43110",
    }), "restart");
    expect(text.split("\n")[0]).toBe("The Scout runtime is not healthy: connection refused.");
    expect(text).toContain("last log EADDRINUSE 43110");
  });

  test("restart calls the service once and fails the command when the runtime does not come back", async () => {
    const calls: string[] = [];
    const lines: string[] = [];
    const context = createScoutCommandContext({ env: {}, stdout: (line) => lines.push(line) });
    await runServiceCommand(context, ["restart"], deps(status(), calls));
    expect(calls).toEqual(["restart"]);
    expect(process.exitCode).toBe(0);
    expect(lines.join("\n")).toContain("Restarted the Scout runtime");

    await runServiceCommand(context, ["restart"], deps(status({ health: { ok: false, reachable: false, checkedAt: 0 } })));
    expect(process.exitCode).toBe(1);
  });

  test("stop succeeds only when no process is left", async () => {
    const context = createScoutCommandContext({ env: {}, stdout: () => {} });
    await runServiceCommand(context, ["stop"], deps(status({ pid: null, reachable: false })));
    expect(process.exitCode).toBe(0);
    await runServiceCommand(context, ["stop"], deps(status()));
    expect(process.exitCode).toBe(1);
  });
});
