import { hasPendingPairingRequest } from "./pairing-obligations.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";

import {
  claimScoutPairingSupervision,
  ensurePairingRunning, hasPairingLease, pairingExecution, pairingPolicy, publishPairingExecution, setPairingPolicy,
  isScoutPairingFileFromPreviousBoot,
  readScoutPairingProcessPid,
  readScoutPairingSupervisorIntent,
  releaseScoutPairingSupervision,
  resolveScoutPairingSupervisorPaths,
  updateScoutPairingSupervisorIntent,
} from "./pairing-supervisor.ts";

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function createPaths() {
  const root = mkdtempSync(join(tmpdir(), "openscout-pairing-supervisor-"));
  tempRoots.add(root);
  return resolveScoutPairingSupervisorPaths({ OPENSCOUT_PAIRING_HOME: root });
}

describe("pairing supervisor intent", () => {
  test("persists start, stop, and monotonic restart requests", () => {
    const paths = createPaths();

    expect(readScoutPairingSupervisorIntent(paths.intentPath)).toEqual({
      desiredState: null,
      restartGeneration: 0,
    });
    expect(updateScoutPairingSupervisorIntent("start", paths.intentPath)).toEqual({
      desiredState: "running",
      restartGeneration: 0,
    });

    const firstRestart = updateScoutPairingSupervisorIntent("restart", paths.intentPath);
    const secondRestart = updateScoutPairingSupervisorIntent("restart", paths.intentPath);
    expect(firstRestart.desiredState).toBe("running");
    expect(secondRestart.restartGeneration).toBeGreaterThan(firstRestart.restartGeneration);

    const stopped = updateScoutPairingSupervisorIntent("stop", paths.intentPath);
    expect(stopped).toEqual({
      desiredState: "stopped",
      restartGeneration: secondRestart.restartGeneration,
    });
  });

  test("fails closed on malformed intent and repairs it on an explicit request", () => {
    const paths = createPaths();
    writeFileSync(paths.intentPath, "not-json\n");
    expect(readScoutPairingSupervisorIntent(paths.intentPath)).toEqual({
      desiredState: "stopped",
      restartGeneration: 0,
    });


    expect(updateScoutPairingSupervisorIntent("stop", paths.intentPath)).toEqual({
      desiredState: "stopped",
      restartGeneration: 0,
    });
    expect(JSON.parse(readFileSync(paths.intentPath, "utf8"))).toEqual({
      desiredState: "stopped",
    });
  });
});

describe("pairing supervision ownership", () => {
  test("replaces a stale claim and rejects a second live owner", () => {
    const paths = createPaths();
    writeFileSync(paths.supervisorPidPath, "999999999\n");

    claimScoutPairingSupervision(process.pid, paths.supervisorPidPath);
    expect(readScoutPairingProcessPid(paths.supervisorPidPath)).toBe(process.pid);
    expect(() => claimScoutPairingSupervision(process.pid + 1, paths.supervisorPidPath)).toThrow(
      `Scout pairing is already supervised by pid ${process.pid}.`,
    );

    releaseScoutPairingSupervision(process.pid + 1, paths.supervisorPidPath);
    expect(existsSync(paths.supervisorPidPath)).toBe(true);
    releaseScoutPairingSupervision(process.pid, paths.supervisorPidPath);
    expect(existsSync(paths.supervisorPidPath)).toBe(false);
  });

  test("ignores a pid file from before this boot, even when that pid is alive now", () => {
    const paths = createPaths();
    writeFileSync(paths.supervisorPidPath, `${process.pid}\n`);
    const beforeBootSeconds = (Date.now() - uptime() * 1000 - 120_000) / 1000;
    utimesSync(paths.supervisorPidPath, beforeBootSeconds, beforeBootSeconds);

    expect(readScoutPairingProcessPid(paths.supervisorPidPath)).toBeNull();
    claimScoutPairingSupervision(process.pid + 1, paths.supervisorPidPath);
    expect(readScoutPairingProcessPid(paths.supervisorPidPath)).toBe(process.pid + 1);
  });

  test("dates a file against the boot time, with slack for clock steps", () => {
    const paths = createPaths();
    writeFileSync(paths.supervisorPidPath, `${process.pid}\n`);
    const bootTimeMs = 1_800_000_000_000;
    const setWrittenAt = (ms: number) => utimesSync(paths.supervisorPidPath, ms / 1000, ms / 1000);

    setWrittenAt(bootTimeMs - 31_000);
    expect(isScoutPairingFileFromPreviousBoot(paths.supervisorPidPath, bootTimeMs)).toBe(true);
    setWrittenAt(bootTimeMs - 29_000);
    expect(isScoutPairingFileFromPreviousBoot(paths.supervisorPidPath, bootTimeMs)).toBe(false);
    setWrittenAt(bootTimeMs + 5_000);
    expect(isScoutPairingFileFromPreviousBoot(paths.supervisorPidPath, bootTimeMs)).toBe(false);
  });

  test("counts a file as current when the boot time is unknown or the file is missing", () => {
    const paths = createPaths();
    writeFileSync(paths.supervisorPidPath, `${process.pid}\n`);
    utimesSync(paths.supervisorPidPath, 0, 0);

    expect(isScoutPairingFileFromPreviousBoot(paths.supervisorPidPath, null)).toBe(false);
    expect(isScoutPairingFileFromPreviousBoot(join(paths.supervisorPidPath, "missing"), 1_800_000_000_000)).toBe(false);
  });
});

describe("automatic pairing", () => {
  test("legacy intent is policy, not evidence of a live listener", async () => {
    const paths = createPaths();
    expect(pairingPolicy(paths)).toBe("automatic");
    updateScoutPairingSupervisorIntent("start", paths.intentPath);
    expect(pairingPolicy(paths)).toBe("always-on");
    expect(pairingExecution(paths)).toBe("stopped");
    updateScoutPairingSupervisorIntent("stop", paths.intentPath);
    claimScoutPairingSupervision(process.pid, paths.supervisorPidPath);
    expect(pairingPolicy(paths)).toBe("disabled");
    await expect(ensurePairingRunning(paths)).rejects.toThrow("Enable pairing");
    setPairingPolicy("automatic", paths);
    expect(pairingPolicy(paths)).toBe("automatic");
    expect(hasPairingLease(paths.rootDir)).toBe(false);
  });

  test("a shared lease directory cannot authorize a wake", async () => {
    const paths = createPaths();
    claimScoutPairingSupervision(process.pid, paths.supervisorPidPath);
    const dir = join(paths.rootDir, "wake-leases");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    await expect(ensurePairingRunning(paths)).rejects.toThrow("private");
  });

  test("concurrent openers share readiness but release or expire independently", async () => {
    const paths = createPaths();
    claimScoutPairingSupervision(process.pid, paths.supervisorPidPath);
    for (let i = 0; i < 10; i++) expect(pairingExecution(paths)).toBe("stopped");
    expect(hasPairingLease(paths.rootDir)).toBe(false);
    const opening = Promise.all([ensurePairingRunning(paths), ensurePairingRunning(paths)]);
    expect(hasPairingLease(paths.rootDir)).toBe(true);
    writeFileSync(paths.runtimePidPath, String(process.pid));
    expect(pairingExecution(paths)).toBe("starting");
    publishPairingExecution("listening", paths);
    const [first, second] = await opening;
    first.release();
    expect(hasPairingLease(paths.rootDir)).toBe(true);
    expect(hasPairingLease(paths.rootDir, second.expiresAt)).toBe(false);
    second.release();
    publishPairingExecution("draining", paths);
    expect(pairingExecution(paths)).toBe("draining");
    rmSync(paths.runtimePidPath);
    expect(pairingExecution(paths)).toBe("stopped");
    expect(pairingPolicy(paths)).toBe("automatic");
  });

  test("only live admissions in the latest published generation require a listener", () => {
    const {rootDir} = createPaths();
    function publish(generation: number, status: string) {
      writeFileSync(join(rootDir, `pair-requests.${generation}.json`),
        JSON.stringify({requests: [{status, expiresAt: 20}]}));
    }
    publish(9, "pending");
    expect(hasPendingPairingRequest(rootDir, 10)).toBe(true);
    publish(10, "denied");
    expect(hasPendingPairingRequest(rootDir, 10)).toBe(false);
    publish(11, "approved");
    expect(hasPendingPairingRequest(rootDir, 19)).toBe(true);
    expect(hasPendingPairingRequest(rootDir, 20)).toBe(false);
  });
});
