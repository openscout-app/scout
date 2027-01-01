import { required } from "../errors.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ScoutCommandContext } from "../context.ts";
import {
  parseProvidersCommandOptions,
  renderProvidersCommandHelp,
  runProvidersCommand,
} from "./providers.ts";

const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);
const tempDirs: string[] = [];

function makeWatchStore(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-cli-providers-"));
  tempDirs.push(dir);
  return join(dir, "watches.json");
}

function makeAppBody(claudeUsed: number, codexUsed: number) {
  return {
    generatedAt: NOW,
    gauges: [
      {
        id: "claude",
        kind: "quota",
        plan: "Max",
        windows: [{
          label: "5h",
          fill: claudeUsed / 100,
          resetAt: NOW + 3 * 3600_000,
          windowMs: 5 * 3600_000,
          capturedAt: NOW - 20_000,
          source: "Scout app",
        }],
      },
      {
        id: "codex",
        kind: "quota",
        plan: "Pro",
        windows: [{
          label: "5h",
          fill: codexUsed / 100,
          resetAt: NOW + 4 * 3600_000,
          windowMs: 5 * 3600_000,
          capturedAt: NOW - 15_000,
          source: "Scout app",
        }],
      },
    ],
  };
}

function makeContext() {
  const values: unknown[] = [];
  const texts: string[] = [];
  const context: ScoutCommandContext = {
    cwd: process.cwd(),
    env: {
      OPENSCOUT_SESSION_ID: "cli-sess-1",
      OPENSCOUT_HARNESS: "claude",
      OPENSCOUT_PROVIDER: "claude",
    },
    outputMode: "text",
    output: {
      writeText: (text: string) => { texts.push(text); },
      writeValue: <T>(value: T, format: (v: T) => string) => {
        values.push(value);
        texts.push(format(value));
      },
      writeError: () => {},
    },
  } as unknown as ScoutCommandContext;
  return { context, values, texts };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(required(tempDirs.pop(), "tempDirs.pop()"), { recursive: true, force: true });
  }
});

describe("scout providers advise and watch CLI", () => {
  test("parses advise and watch options and documents them in help", () => {
    const help = renderProvidersCommandHelp();
    expect(help).toContain("scout providers advise");
    expect(help).toContain("scout providers watch");

    expect(parseProvidersCommandOptions(["advise", "--role", "code_review", "--bias", "quota"])).toEqual({
      command: "advise",
      forceRefresh: false,
      role: "code_review",
      bias: "quota",
    });
    expect(parseProvidersCommandOptions(["watch", "--below", "20", "--note", "Wrap up", "--ttl-minutes", "120"])).toEqual({
      command: "watch",
      forceRefresh: false,
      mode: "register",
      remainingBelow: 20,
      note: "Wrap up",
      ttlMinutes: 120,
    });
    expect(parseProvidersCommandOptions(["watch", "--list"])).toEqual({
      command: "watch",
      forceRefresh: false,
      mode: "list",
    });
    expect(parseProvidersCommandOptions(["watch", "--cancel", "qw_123"])).toEqual({
      command: "watch",
      forceRefresh: false,
      mode: "cancel",
      cancelId: "qw_123",
    });
    expect(() => parseProvidersCommandOptions(["watch", "--below", "0", "--note", "bad"])).toThrow("between 1 and 100");
    expect(() => parseProvidersCommandOptions(["watch", "--list", "--cancel", "qw_1"])).toThrow("cannot be combined");
  });

  test("runs advise and watch register/list/cancel end-to-end", async () => {
    const watchStorePath = makeWatchStore();
    const deps = {
      now: NOW,
      watchStorePath,
      readApp: async () => makeAppBody(86, 12),
      executionIdentity: { sessionId: "cli-sess-1", harness: "claude", providerId: "claude" },
    };

    const adviseRun = makeContext();
    await runProvidersCommand(adviseRun.context, ["advise", "--role", "code_review"], deps);
    expect(adviseRun.texts[0]).toContain("posture: conserve");
    expect(adviseRun.texts[0]).toContain("Advice (code_review · balanced bias): delegate");

    // Register active watch below 5%.
    const registerRun = makeContext();
    await runProvidersCommand(registerRun.context, ["watch", "--below", "5", "--note", "Switch to final summary"], deps);
    const regValue = registerRun.values[0] as { watch: { registered: boolean; watch: { id: string; status: string } } };
    expect(regValue.watch.registered).toBe(true);
    expect(regValue.watch.watch.status).toBe("active");

    const recover = makeContext();
    await runProvidersCommand(recover.context, ["watch", "--recover-at", "40", "--note", "Resume review"], deps);
    expect(recover.texts[0]).toContain(">= 40%");
    expect(() => parseProvidersCommandOptions(["watch", "--below", "10", "--recover-at", "40", "--note", "x"])).toThrow("one quota threshold");

    // List watches.
    const listRun = makeContext();
    await runProvidersCommand(listRun.context, ["watch", "--list"], deps);
    expect(listRun.texts[0]).toContain(regValue.watch.watch.id);
    expect(listRun.texts[0]).toContain("Switch to final summary");

    const { executeProvidersAction } = await import("../../lib/core/providers/providers-service.ts");
    const { readProviderUsage } = await import("./providers.ts");
    const observation = {
      env: {}, now: NOW, watchStorePath, identity: deps.executionIdentity,
      readUsage: () => readProviderUsage(recover.context, { ...deps, readApp: async () => makeAppBody(10, 10) }),
    };
    const remote = await executeProvidersAction({}, { ...observation, remoteObservation: true });
    expect(remote.triggeredWatches).toBeUndefined();
    expect(remote.status.watches).toEqual([]);
    const local = await executeProvidersAction({}, observation);
    expect(local.triggeredWatches).toMatchObject([{ thresholdRemainingAtLeast: 40 }]);

    // Cancel watch.
    const cancelRun = makeContext();
    await runProvidersCommand(cancelRun.context, ["watch", "--cancel", regValue.watch.watch.id], deps);
    expect(cancelRun.texts[0]).toContain("cancelled");
  });
});
