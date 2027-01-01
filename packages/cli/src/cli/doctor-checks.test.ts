import { required } from "./errors.ts";
import { createScoutCommandContext } from "./context.ts";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_OPENSCOUT_MESH_RELAY_URL, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL } from "@openscout/protocol";
import { expect, test } from "bun:test";
import {
  assessDoctorChecks,
  collectDoctorCheck,
  doctorBunReport,
  doctorExitCode,
  doctorMeshBridgeCheck,
  doctorMeshIdentityCheck,
  doctorMeshVersionsCheck,
  doctorBrokerCheck,
  doctorNativeCheck,
  doctorSharedMcpCheck,
  doctorStoreCheck,
  doctorWorkerCommand,
  renderDoctorAssessment,
  renderDoctorCheck,
  runDoctorCheck,
} from "./doctor-checks.ts";
import { writeSharedMcpOptIn } from "@openscout/runtime/extensions";
import { inspectNodeIdentity, loadOrCreateNodeIdentity } from "@openscout/runtime/mesh";
import type { BrokerServiceStatus } from "@openscout/runtime/daemon";

const input = { cwd: process.cwd(), env: process.env };

test("transport failure is inconclusive, while a received unhealthy result is impaired", () => {
  const broker = (reachable: boolean, ok: boolean) => ({ health: { reachable, ok } }) as BrokerServiceStatus;
  expect(doctorBrokerCheck(broker(false, false)).state).toBe("inconclusive");
  expect(doctorBrokerCheck(broker(true, false)).state).toBe("impaired");
  expect(doctorBrokerCheck(broker(true, true)).state).toBe("working");
  expect(doctorBrokerCheck({ ...broker(true, false), health: { ...broker(true, false).health, state: "timed_out" } }).state).toBe("inconclusive");
});

test("a live broker whose journal writes fail is impaired", () => {
  const check = doctorBrokerCheck({ health: { reachable: true, ok: true, storage: { journal: {
    state: "failing", since: 1, lastFailedAt: 2, failures: 4, code: "ENOSPC", error: "ENOSPC: no space left on device, write",
  } } } } as BrokerServiceStatus);
  expect(check.state).toBe("impaired");
  expect(check.detail).toContain("journal writes are failing (ENOSPC)");
  expect(doctorBrokerCheck({ health: { reachable: true, ok: true, storage: { journal: { state: "ok" } } } } as BrokerServiceStatus).state).toBe("working");
});

test("one stalled subprocess does not prevent useful checks from finishing", async () => {
  const completed: string[] = [];
  const slow = runDoctorCheck("native", { ...input, timeoutMs: 150,
    command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
  }).then(result => { completed.push(result.name); return result; });
  const fast = runDoctorCheck("broker", { ...input, timeoutMs: 1_000,
    command: [process.execPath, "-e", 'console.log(JSON.stringify({ name: "broker", state: "working", detail: "Health responded OK." }))'],
  }).then(result => { completed.push(result.name); return result; });
  const [unknown, working] = await Promise.all([slow, fast]);
  expect(completed).toEqual(["broker", "native"]);
  expect(unknown.state).toBe("inconclusive");
  expect(unknown.detail).toContain("No result within");
  expect(working.state).toBe("working");
  const assessment = renderDoctorAssessment([working, unknown]);
  expect(assessment).toContain("1 working, 0 impaired, 1 inconclusive");
  expect(assessment).toContain("not a confirmed failure");
  expect(assessment).toContain("Next:");
});

test("bad output, failed launch and failed diagnostic are inconclusive", async () => {
  for (const command of [
    [process.execPath, "-e", 'console.log("not json")'],
    [process.execPath, "-e", "process.exit(1)"],
    ["/does-not-exist/scout"],
  ]) {
    expect((await runDoctorCheck("broker", { ...input, command })).state).toBe("inconclusive");
  }
});

test("source, bundled JS and compiled entry points relaunch correctly", () => {
  expect(doctorWorkerCommand("/bin/bun", "/repo/scout.ts")).toEqual(["/bin/bun", "/repo/scout.ts"]);
  expect(doctorWorkerCommand("/bin/bun", "/pkg/main.mjs")).toEqual(["/bin/bun", "/pkg/main.mjs"]);
  expect(doctorWorkerCommand("/bin/scout", "/$bunfs/root/scout.ts")).toEqual(["/bin/scout"]);
});

test("assessment stays bounded and selects the impaired check's next action", () => {
  const check = { name: "runtimes" as const, state: "impaired" as const, detail: "missing runtime", next: "scout doctor --detail" };
  expect(renderDoctorCheck(check)).toBe("FAIL runtimes: missing runtime\n  → scout doctor --detail");
  const okCheck = { name: "runtimes" as const, state: "working" as const, detail: "ready", next: "ignored" };
  expect(renderDoctorCheck(okCheck)).toBe("OK runtimes: ready");
  const text = renderDoctorAssessment([check]);
  expect(text).toContain("Assessment: impaired");
  expect(text).toContain("Next: scout doctor --detail");
  expect(text.split("\n").length).toBeLessThan(9);
  expect(assessDoctorChecks([okCheck])).toBe("ready");
  expect(assessDoctorChecks([check])).toBe("impaired");
  expect(assessDoctorChecks([{ state: "inconclusive" }])).toBe("inconclusive");
  expect(assessDoctorChecks([okCheck], false)).toBe("impaired");
  expect(doctorExitCode("ready")).toBe(0);
  expect(doctorExitCode("impaired")).toBe(1);
  expect(doctorExitCode("inconclusive")).toBe(2);
});

test("deadline reaps the diagnostic process instead of leaving it running", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "scout-deadline-test-"));
  try {
    const pidFile = join(directory, "pid");
    const result = await runDoctorCheck("native", { ...input, timeoutMs: 250,
      command: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
    });
    expect(result.state).toBe("inconclusive");
    const pid = Number(await readFile(pidFile, "utf8"));
    // SIGKILL was sent before settlement; allow the OS to deliver and reap it.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("native connected timeout remains inconclusive, while observed failure and stale code remain impaired", () => {
  const report = {
    available: true, error: null, warnings: ["Broker health probe timed out after connecting"],
    status: { reachable: true, healthOk: false, healthState: "timed_out", runtimeFreshness: { state: "current" } },
  } as unknown as Parameters<typeof doctorNativeCheck>[0];
  expect(doctorNativeCheck(report).state).toBe("inconclusive");
  expect(doctorNativeCheck({ ...report, status: { ...required(report.status, "report.status"), healthState: "degraded" } }).state).toBe("impaired");
  expect(doctorNativeCheck({ ...report, status: { ...required(report.status, "report.status"), runtimeFreshness: { ...required(report.status?.runtimeFreshness, "runtimeFreshness"), state: "stale" } } }).state).toBe("impaired");
});

test("bridge doctor names dir and the rejected pair together without resolving or printing credentials", () => {
  const support = mkdtempSync(join(tmpdir(), "doctor-bridge-"));
  const config = join(support, "mcp-bridge.json");
  try {
    expect(doctorMeshBridgeCheck(support, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).state).toBe("working");
    const original = JSON.stringify({ relayUrl: "https://issuer.example.test", dir: "/private/secret-directory",
      token: "DO-NOT-PRINT", tokenKeychainService: "NeverResolveThisService", tokenFile: "/private/secret-file" });
    writeFileSync(config, original);
    const result = doctorMeshBridgeCheck(support, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL);
    expect(result.state).toBe("impaired");
    expect(renderDoctorCheck(result)).toBe(
      `FAIL mesh-bridge: Stored bridge config: unsupported dir field; relay/rendezvous pair outside issuer audience (relay=https://issuer.example.test; rendezvous=${new URL(DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).origin}).\n`
      + "  → Remove unsupported dir from mcp-bridge.json; use the issuer origin or the default relay/rendezvous pair, then run scout mesh bridge connect.",
    );
    expect(JSON.stringify(result)).not.toContain("DO-NOT-PRINT");
    expect(JSON.stringify(result)).not.toContain("/private/");
    expect(JSON.stringify(result)).not.toContain("NeverResolveThisService");
    expect(readFileSync(config, "utf8")).toBe(original);
    // The amended default pair is valid; a legacy dir still blocks it.
    writeFileSync(config, JSON.stringify({ relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL, dir: "/legacy" }));
    expect(doctorMeshBridgeCheck(support, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).detail).toBe("Stored bridge config: unsupported dir field.");
    writeFileSync(config, JSON.stringify({ relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL }));
    expect(doctorMeshBridgeCheck(support, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).state).toBe("working");
    writeFileSync(config, "broken JSON");
    expect(doctorMeshBridgeCheck(support, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).state).toBe("impaired");
  } finally { rmSync(support, { recursive: true, force: true }); }
});

test("bridge doctor follows publisher env auth, anonymous mode and disable selection without secret resolution", async () => {
  const support = mkdtempSync(join(tmpdir(), "doctor-selection-"));
  const previous = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
  const configPath = join(support, "mcp-bridge.json");
  const original = JSON.stringify({ relayUrl: "https://issuer.example.test", token: "STORED-SECRET",
    tokenKeychainService: "NeverResolveThisService", tokenFile: join(support, "mcp-bridge.token") });
  // Exercise publisher selection independently of whether this host has the bridge extension.
  const inspect = (env: NodeJS.ProcessEnv) => collectDoctorCheck("mesh-bridge", createScoutCommandContext({
    cwd: support, env: { ...env, OPENSCOUT_BASE_MESH_BRIDGE_ENABLED: "0", OPENSCOUT_HOME: support },
  }));
  try {
    writeFileSync(configPath, original);
    for (const auth of [
      { OPENSCOUT_MESH_RENDEZVOUS_TOKEN: " ENV-TOKEN-SECRET " },
      { OPENSCOUT_MESH_RENDEZVOUS_SESSION: " ENV-SESSION-SECRET " },
      { OPENSCOUT_MESH_RENDEZVOUS_ALLOW_ANONYMOUS: "true" },
    ]) {
      const result = await inspect({ OPENSCOUT_MESH_RENDEZVOUS_URL: "http://other.example.test", ...auth });
      expect(result.state).toBe("working");
      expect(result.detail).toContain("host credential audience not checked");
      expect(result.detail).not.toContain("outside issuer audience");
      expect(JSON.stringify(result)).not.toMatch(/STORED-SECRET|ENV-TOKEN-SECRET|ENV-SESSION-SECRET|NeverResolveThisService/);
      expect(readFileSync(configPath, "utf8")).toBe(original);
    }
    for (const disabled of ["false", "FALSE", " false ", "0", " 0 "]) {
      const result = await inspect({ OPENSCOUT_MESH_RENDEZVOUS_URL: disabled, OPENSCOUT_MESH_RENDEZVOUS_TOKEN: "ENV-TOKEN-SECRET" });
      expect(result.state).toBe("working");
      expect(result.detail).toContain("Rendezvous publishing disabled.");
      expect(result.detail).not.toContain("invalid relay/rendezvous");
      expect(readFileSync(configPath, "utf8")).toBe(original);
    }
    // Off settings with no explicit URL also mean no publication; enabled settings select host auth.
    expect((await inspect({})).detail).toContain("Rendezvous publishing disabled.");
    writeFileSync(join(support, "settings.json"), JSON.stringify({ network: { openScoutNetwork: {
      discoveryEnabled: true, rendezvousUrl: DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL,
    } } }));
    expect((await inspect({})).detail).toContain("outside issuer audience");
    expect((await inspect({ OPENSCOUT_MESH_RENDEZVOUS_URL: DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL,
      OPENSCOUT_MESH_RENDEZVOUS_TOKEN: "  ", OPENSCOUT_MESH_RENDEZVOUS_SESSION: " " })).state).toBe("impaired");
    // An env token bypasses only the host audience, not the core bridge's existing launch validation.
    writeFileSync(configPath, JSON.stringify({ relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL, dir: "/legacy" }));
    const legacy = await inspect({ OPENSCOUT_MESH_RENDEZVOUS_URL: "https://other.example.test", OPENSCOUT_MESH_RENDEZVOUS_TOKEN: "ENV-TOKEN-SECRET" });
    expect(legacy.state).toBe("impaired");
    expect(legacy.detail).toContain("unsupported dir field");
    expect(legacy.detail).not.toContain("outside issuer audience");
    const paused = await inspect({ OPENSCOUT_MESH_RENDEZVOUS_URL: "0" });
    expect(paused.state).toBe("impaired");
    expect(paused.detail).toContain("Rendezvous publishing disabled.");
    expect(paused.detail).toContain("unsupported dir field");
    expect(paused.detail).not.toContain("invalid relay/rendezvous");
  } finally {
    if (previous === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY; else process.env.OPENSCOUT_SUPPORT_DIRECTORY = previous;
    rmSync(support, { recursive: true, force: true });
  }
});

test("doctor reports the executing Bun against the hard floor", () => {
  expect(doctorBunReport("1.5.0")).toEqual({ version: "1.5.0", minimum: "1.5.0", supported: true, upgrade: "bun upgrade" });
  expect(doctorBunReport("1.4.4").supported).toBe(false);
  expect(doctorBunReport("1.3.14").supported).toBe(false);
  expect(doctorBunReport("1.5.1").supported).toBe(true);
});

test("shared-mcp doctor distinguishes opt-in on disk from live listener and flags state-dir mismatch", async () => {
  const cliDir = mkdtempSync(join(tmpdir(), "doctor-shared-cli-"));
  const serviceDir = mkdtempSync(join(tmpdir(), "doctor-shared-svc-"));
  try {
    const off = await doctorSharedMcpCheck({
      resolution: {
        cliSupportDirectory: cliDir,
        serviceSupportDirectory: null,
        serviceSupportSource: null,
        effectiveSupportDirectory: cliDir,
        mismatch: false,
        explicitEnvOverride: false,
      },
    });
    expect(off.state).toBe("working");

    writeSharedMcpOptIn(cliDir, { port: 43115, profile: "default" }, 1);
    const dead = await doctorSharedMcpCheck({
      resolution: {
        cliSupportDirectory: cliDir,
        serviceSupportDirectory: null,
        serviceSupportSource: null,
        effectiveSupportDirectory: cliDir,
        mismatch: false,
        explicitEnvOverride: false,
      },
      probeServer: async () => ({ reachable: false, profile: null, status: null, error: "ECONNREFUSED" }),
    });
    expect(dead.state).toBe("impaired");
    expect(dead.detail).toContain("opt-in on disk");
    expect(dead.detail).toContain("ECONNREFUSED");

    const live = await doctorSharedMcpCheck({
      resolution: {
        cliSupportDirectory: cliDir,
        serviceSupportDirectory: null,
        serviceSupportSource: null,
        effectiveSupportDirectory: cliDir,
        mismatch: false,
        explicitEnvOverride: false,
      },
      probeServer: async () => ({ reachable: true, profile: "default", status: 200, error: null }),
    });
    expect(live.state).toBe("working");
    expect(live.detail).toContain("listening at");

    const split = await doctorSharedMcpCheck({
      resolution: {
        cliSupportDirectory: cliDir,
        serviceSupportDirectory: serviceDir,
        serviceSupportSource: "/tmp/app.openscout.plist",
        effectiveSupportDirectory: serviceDir,
        mismatch: true,
        explicitEnvOverride: false,
      },
      probeServer: async () => ({ reachable: false, profile: null, status: null, error: "ECONNREFUSED" }),
    });
    expect(split.state).toBe("impaired");
    expect(split.detail).toContain(cliDir);
    expect(split.detail).toContain(serviceDir);
    expect(split.detail).toContain("ECONNREFUSED");
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
    rmSync(serviceDir, { recursive: true, force: true });
  }
});

test("mesh-identity doctor calls out a new identity and a second key on the same host", () => {
  const home = mkdtempSync(join(tmpdir(), "scout-doctor-identity-"));
  try {
    const location = { env: { HOME: home, OPENSCOUT_INSTANCE: "prod" }, platform: "darwin" as const, home };
    expect(doctorMeshIdentityCheck(inspectNodeIdentity(location)).detail).toContain("No mesh identity yet");

    loadOrCreateNodeIdentity(undefined, location);
    const fresh = doctorMeshIdentityCheck(inspectNodeIdentity(location));
    expect(fresh.state).toBe("working");
    expect(fresh.detail).toContain("This host has a new mesh identity");
    expect(fresh.detail).toContain("peers must re-approve it");
    expect(doctorMeshIdentityCheck(inspectNodeIdentity(location), Date.now() + 30 * 24 * 60 * 60 * 1_000).detail)
      .toContain(join(home, ".openscout", "identity"));

    loadOrCreateNodeIdentity(join(home, "Library", "Application Support", "OpenScout"));
    const split = doctorMeshIdentityCheck(inspectNodeIdentity(location));
    expect(split.state).toBe("impaired");
    expect(split.detail).toContain("holds a different key");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("mesh-versions doctor names drifted machines without failing readiness", () => {
  const build = (version: string | null) => ({ version, buildSha: null });
  const machine = (host: string, drift?: "behind" | "ahead" | "match" | "unknown", version: string | null = null) => ({
    host, nodeId: host, nodeName: host, local: drift === undefined, build: build(version), ...(drift ? { drift } : {}),
    reach: "answering" as const, activity: { agents: 0, working: 0, liveSessions: 0, runningWork: 0 }, startWork: "",
  });
  const check = (...machines: ReturnType<typeof machine>[]) => doctorMeshVersionsCheck({ machines: [machine("here"), ...machines], localBuild: build("0.11.2"), howTo: "" });

  const drifted = check(machine("peer-a", "behind", "0.10.0"), machine("peer-b", "ahead", "0.12.0"), machine("peer-c", "match", "0.11.2"), machine("peer-d", "unknown"));
  expect(drifted.state).toBe("working");
  expect(drifted.detail).toBe("This runtime runs Scout 0.11.2. Drift: peer-a behind (0.10.0), peer-b ahead (0.12.0). "
    + "Run `scout update` here and on each machine that is behind. 1 matches. 1 unknown (no answer, or no build reported).");
  expect(check(machine("peer-c", "match", "0.11.2")).detail).toBe("This runtime runs Scout 0.11.2. 1 matches.");
  expect(check().detail).toContain("No other machines in the mesh.");
  expect(doctorMeshVersionsCheck(null, "ECONNREFUSED")).toMatchObject({ state: "inconclusive", next: "scout hosts" });
});

test("store doctor verifies CLI and service store directory alignment without mutating state", () => {
  const aligned = doctorStoreCheck({
    resolution: {
      cliSupportDirectory: "/Users/example/.openscout/state",
      serviceSupportDirectory: "/Users/example/.openscout/state",
      serviceSupportSource: "/Users/example/Library/LaunchAgents/app.openscout.plist",
      effectiveSupportDirectory: "/Users/example/.openscout/state",
      mismatch: false,
      explicitEnvOverride: false,
    },
  });
  expect(aligned.state).toBe("working");
  expect(aligned.detail).toContain("CLI and service use /Users/example/.openscout/state");

  const split = doctorStoreCheck({
    resolution: {
      cliSupportDirectory: "/Users/example/.openscout/state",
      serviceSupportDirectory: "/Users/example/Library/Application Support/OpenScout",
      serviceSupportSource: "/Users/example/Library/LaunchAgents/app.openscout.plist",
      effectiveSupportDirectory: "/Users/example/Library/Application Support/OpenScout",
      mismatch: true,
      explicitEnvOverride: false,
    },
  });
  expect(split.state).toBe("impaired");
  expect(split.detail).toContain("Store directory mismatch");
  expect(split.detail).toContain("/Users/example/.openscout/state");
  expect(split.detail).toContain("/Users/example/Library/Application Support/OpenScout");
  expect(split.next).toContain("OPENSCOUT_SUPPORT_DIRECTORY");
  expect(renderDoctorCheck(split)).toContain("→ Align OPENSCOUT_SUPPORT_DIRECTORY");

  const noService = doctorStoreCheck({
    resolution: {
      cliSupportDirectory: "/Users/example/.openscout/state",
      serviceSupportDirectory: null,
      serviceSupportSource: null,
      effectiveSupportDirectory: "/Users/example/.openscout/state",
      mismatch: false,
      explicitEnvOverride: false,
    },
  });
  expect(noService.state).toBe("working");
  expect(noService.detail).toContain("no service store definition found");
});


test("a cancelled check stops its process and settles at once", async () => {
  const stop = new AbortController();
  const started = Date.now();
  const pending = runDoctorCheck("broker", { cwd: process.cwd(), env: process.env, command: ["sleep", "30"], signal: stop.signal });
  setTimeout(() => stop.abort(), 50);
  const result = await pending;
  expect(result.state).toBe("inconclusive");
  expect(Date.now() - started).toBeLessThan(5_000);
});
