import { describe, expect, test } from "bun:test";
import type { HostMachineWork } from "@openscout/protocol";
import { HostMachineReader, hostProjectRoots, hostToolName, parseMemoryWatch, readHostMachineWork } from "./host-machine-state.js";
import type { RawProcess } from "./tail/discover.js";

const NOW = 1_800_000_000_000;

function row(pid: number, ppid: number, command: string, cpuPct = 0, rssKb = 1_000, etime = "04:03"): RawProcess {
  return { pid, ppid, etime, cpuPct, rssKb, command };
}

describe("heavy agent work", () => {
  test("adds up each command an agent started and names the tool inside its shells", async () => {
    const work = await readHostMachineWork({
      projectRoots: ["/code", "/code/web-app"],
      cwd: async (pid) => pid === 100 ? "/code/web-app/packages" : "/elsewhere",
      processes: async () => [
        row(1, 0, "/sbin/launchd"),
        row(100, 1, "claude --append-system-prompt secret prompt text"),
        row(110, 100, "/bin/zsh -c source snapshot && build.sh"),
        row(111, 110, "/bin/bash /tmp/build.sh sim"),
        row(112, 111, "/usr/bin/xcodebuild -project /Users/someone/App.xcodeproj", 5),
        row(113, 112, "/Xcode/SWBBuildService", 20),
        row(114, 113, "/Xcode/swift-frontend -c a.swift", 240),
        row(115, 113, "/Xcode/swift-frontend -c b.swift", 260),
        row(120, 100, "node /opt/mcp/server.js", 1),
        // A nested agent owns what it starts.
        row(130, 100, "codex exec review"),
        row(131, 130, "node /code/node_modules/.bin/vite build", 3, 4 * 1024 ** 2),
        // Busy, but no agent started it.
        row(200, 1, "/System/siriactionsd", 114),
      ],
    });
    expect(work).toEqual([
      { tool: "xcodebuild", harness: "claude", projectRoot: "/code/web-app", cores: 5.3, memoryBytes: 6_000 * 1024, runningForMs: 243_000 },
      { tool: "vite", harness: "codex", projectRoot: null, cores: 0, memoryBytes: 4 * 1024 ** 3, runningForMs: 243_000 },
    ]);
  });

  test("names the busy end of a pipeline, and skips a command that only just started", async () => {
    const work = await readHostMachineWork({
      projectRoots: [], cwd: async () => null,
      processes: async () => [
        row(100, 1, "claude"),
        row(110, 100, "/bin/zsh -c check | head"),
        row(111, 110, "head -20"),
        row(112, 110, "/bin/zsh -c check | head"),
        row(113, 112, "bun test ./src", 180),
        row(120, 100, "/bin/zsh -c scout hosts", 90, 1_000, "00:01"),
      ],
    });
    expect(work.map((item) => item.tool)).toEqual(["bun test"]);
  });

  test("a tool name never carries arguments or paths", () => {
    expect(hostToolName("node /private/tmp/x/node_modules/.bin/vite build --config a.ts")).toBe("vite");
    expect(hostToolName("/usr/local/bin/bun test ./src/a.test.ts")).toBe("bun test");
    expect(hostToolName("bun run web:check --token abc")).toBe("bun run web:check");
    expect(hostToolName("node /opt/tool/dist/cli.js serve")).toBe("node");
    expect(hostToolName("bun -e import {secret} from './x'")).toBe("bun");
    expect(hostToolName("python3 -c 'print(1)'")).toBe("python3");
    expect(hostToolName("swift /Users/someone/run.swift")).toBe("swift");
    expect(hostToolName("API_KEY=abc ./deploy")).toBe("command");
  });

  test("an empty process list is a failed read, not a quiet host", async () => {
    await expect(readHostMachineWork({ projectRoots: [], processes: async () => [] })).rejects.toThrow("unavailable");
  });

  test("reports this node's repos, and never the home folder or a parent of it", () => {
    const endpoints = Object.fromEntries([
      ["local", "/Users/someone/code/app"], ["local", "/Users/someone"], ["local", "/Users"], ["other", "/peer/repo"],
    ].map(([nodeId, projectRoot], index) => [String(index), { nodeId, projectRoot }]));
    expect(hostProjectRoots({ endpoints } as never, "local", "/Users/someone")).toEqual(["/Users/someone/code/app"]);
  });
});

describe("scoutd memory reading", () => {
  const watch = (host: object, recent: object[] = [], atMs = NOW - 5_000) => JSON.stringify({ atMs, host, recent });

  test("keeps the worst recent pressure with the last time it was seen", () => {
    expect(parseMemoryWatch(watch({ pressure: "normal", availablePercent: 63, swapUsedMb: 2 }, [
      { atMs: NOW - 45 * 60_000, reason: "pressure-critical" },
      { atMs: NOW - 4 * 60_000, reason: "pressure-critical" },
      { atMs: NOW - 3 * 60_000, reason: "pressure-critical" },
      { atMs: NOW - 60_000, reason: "pressure-warn" },
      { atMs: NOW, reason: "tripwire" },
    ]), NOW)).toEqual({
      pressure: "normal", availablePercent: 63, swapUsedBytes: 2 * 1024 ** 2, recent: { pressure: "critical", lastAt: NOW - 3 * 60_000 },
    });
  });

  test("refuses a reading from a stopped scoutd, and a damaged file", () => {
    expect(parseMemoryWatch(watch({ pressure: "normal" }, [], NOW - 120_000), NOW)).toBeNull();
    expect(parseMemoryWatch("{", NOW)).toBeNull();
    expect(parseMemoryWatch("null", NOW)).toBeNull();
  });
});

describe("HostMachineReader", () => {
  const item: HostMachineWork = { tool: "vite", harness: "claude", projectRoot: null, cores: 1, memoryBytes: 1, runningForMs: 1 };
  const reader = (scanWork: () => Promise<HostMachineWork[]>, clock = { now: NOW }) => new HostMachineReader({
    runtimeDirectory: "/unused", projectRoots: () => [], now: () => clock.now, load: () => [28, 20, 14],
    memory: async () => ({ pressure: "normal", availablePercent: 60, swapUsedBytes: 0, recent: null }),
    disk: async () => { throw new Error("no such folder"); }, scanWork, workWaitMs: 10,
  });

  test("shares one scan between readers and reuses it until it is stale", async () => {
    const clock = { now: NOW };
    let scans = 0;
    const host = reader(async () => { scans += 1; return [item]; }, clock);
    const [first, second] = await Promise.all([host.read(), host.read()]);
    expect([first.work, second.work, scans]).toEqual([[item], [item], 1]);
    expect(first).toMatchObject({ cpu: { load: [28, 20, 14] }, memory: { pressure: "normal" }, disk: null });
    clock.now += 11_000;
    await host.read();
    expect(scans).toBe(2);
  });

  test("a slow or failed scan leaves work unknown and does not hold the answer", async () => {
    expect(await reader(() => new Promise(() => {})).read()).not.toHaveProperty("work");
    expect(await reader(async () => { throw new Error("ps failed"); }).read()).not.toHaveProperty("work");
    let finish = (_items: HostMachineWork[]) => {};
    const host = reader(() => new Promise((resolve) => { finish = resolve; }));
    expect(await host.read({ waitForWork: false })).not.toHaveProperty("work");
    finish([item]);
    await Bun.sleep(0);
    expect((await host.read({ waitForWork: false })).work).toEqual([item]);
  });
});
