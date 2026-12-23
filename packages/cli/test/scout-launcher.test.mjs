import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createCliFixture, isolatedEnvironment, temporaryDirectory } from "./helpers/cli-fixture.mjs";

const repoRoot = createCliFixture();
const scoutBin = resolve(repoRoot, "bin/scout.mjs");
const scoutLauncher = resolve(repoRoot, "bin/scout");
const nodeEntrypoint = resolve(repoRoot, "dist/node/main.mjs");
const packageJson = JSON.parse(execFileSync(process.execPath, [
  "-e",
  "process.stdout.write(JSON.stringify(require('./package.json')))",
], { cwd: repoRoot, encoding: "utf8" }));

function bunlessEnv(extra = {}) {
  return isolatedEnvironment({
    ...extra,
    PATH: "/usr/bin:/bin",
  });
}

function launcherEnv() {
  const env = bunlessEnv();
  env.PATH = `${dirname(process.execPath)}:${env.PATH}`;
  return env;
}

function makeTwoHopLauncher(mode) {
  const root = temporaryDirectory("openscout-launcher-chain-");
  const packageBin = join(root, "package", "bin");
  const bunBin = join(root, "bun", "bin");
  const localBin = join(root, "local", "bin");
  mkdirSync(packageBin, { recursive: true });
  mkdirSync(bunBin, { recursive: true });
  mkdirSync(localBin, { recursive: true });

  const realScout = join(packageBin, "scout");
  const realMjs = join(packageBin, "scout.mjs");
  copyFileSync(scoutLauncher, realScout);
  chmodSync(realScout, 0o755);
  writeFileSync(realMjs, "console.log(`SCOUT_LAUNCHER ${process.argv[1]}`);\n");

  const bunScout = join(bunBin, "scout");
  const localScout = join(localBin, "scout");
  if (mode === "relative") {
    symlinkSync(relative(bunBin, realScout), bunScout);
    symlinkSync(relative(localBin, bunScout), localScout);
  } else {
    symlinkSync(realScout, bunScout);
    symlinkSync(bunScout, localScout);
  }

  return { localScout, bunScout, realMjs };
}

test("prints package version without requiring Bun", () => {
  const output = execFileSync(process.execPath, [scoutBin, "--version"], {
    cwd: repoRoot,
    env: bunlessEnv(),
    encoding: "utf8",
  });

  assert.equal(output.trim(), packageJson.version);
});

test("prints fallback help without requiring Bun", () => {
  const output = execFileSync(process.execPath, [scoutBin, "--help"], {
    cwd: repoRoot,
    env: bunlessEnv({ OPENSCOUT_RUNTIME_HOST: "node" }),
    encoding: "utf8",
  });

  assert.match(output, /Scout/);
  assert.match(output, /scout (setup|statusline claude)/);
  assert.match(output, /Quick links:/);
  assert.match(output, /https:\/\/openscout\.app\/docs\/quickstart/);
  assert.match(output, /Troubleshooting: scout doctor/);
});

test("reports unsupported Node commands instead of failing in the shebang", () => {
  const result = spawnSync(process.execPath, [scoutBin, "whoami"], {
    cwd: repoRoot,
    env: bunlessEnv({ OPENSCOUT_RUNTIME_HOST: "node" }),
    encoding: "utf8",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node headless entrypoint is not packaged yet|Unsupported in the Node headless CLI/);
  assert.doesNotMatch(result.stderr, /env: bun: No such file or directory/);
});

test("runs bundled headless service status directly on Node when packaged", () => {
  assert.ok(existsSync(nodeEntrypoint), "headless entry must be built for this test");
  const result = spawnSync(process.execPath, [scoutBin, "service", "status", "--json"], {
    cwd: repoRoot,
    env: bunlessEnv({
      OPENSCOUT_RUNTIME_HOST: "node",
      OPENSCOUT_SERVICE_ADAPTER: "headless-foreground",
    }),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.serviceAdapter, "headless-foreground");
  assert.equal(status.usesLaunchAgent, false);
});

test("Node --json config set name persists clean operator name and returns JSON", () => {
  assert.ok(existsSync(nodeEntrypoint), "headless entry must be built for this test");
  const env = bunlessEnv({ OPENSCOUT_RUNTIME_HOST: "node" });
  const setResult = spawnSync(process.execPath, [scoutBin, "--json", "config", "set", "name", "Ada"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
  assert.equal(setResult.status, 0, setResult.stderr);
  assert.deepEqual(JSON.parse(setResult.stdout), { ok: true, id: "name", value: "Ada" });

  const getResult = spawnSync(process.execPath, [scoutBin, "--json", "config", "get", "name"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
  });
  assert.equal(getResult.status, 0, getResult.stderr);
  assert.deepEqual(JSON.parse(getResult.stdout), { ok: true, id: "name", value: "Ada" });
});

test("prints a direct next step after headless setup", { timeout: 15_000 }, () => {
  assert.ok(existsSync(nodeEntrypoint), "headless entry must be built for this test");
  const work = temporaryDirectory("openscout-launcher-work-");
  const result = spawnSync(process.execPath, [scoutBin, "setup", "--source-root", work], {
    cwd: work,
    env: bunlessEnv({
      OPENSCOUT_RUNTIME_HOST: "node",
      OPENSCOUT_SERVICE_ADAPTER: "headless-foreground",
      OPENSCOUT_SKIP_USER_PROJECT_HINTS: "1",
    }),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /^Scout is set up\. Start the broker to finish\./);
  assert.match(result.stdout, /Next step: run `openscout-runtime broker`/);
  assert.match(result.stdout, /Next: openscout-runtime broker/);
  // An expected handoff, not an error: no failure headline or error lines.
  assert.doesNotMatch(result.stdout, /setup failed|^Error:|Health error/m);
  assert.doesNotMatch(result.stdout, /cannot start a background service/);
  assert.doesNotMatch(result.stdout, /service adapter cannot/);
});

test("exits 0 silently for hook ingest on Node when Bun is unavailable", () => {
  assert.ok(existsSync(nodeEntrypoint), "headless entry must be built for this test");
  const result = spawnSync(process.execPath, [scoutBin, "hook", "ingest", "--harness", "claude"], {
    cwd: repoRoot,
    env: bunlessEnv({ OPENSCOUT_RUNTIME_HOST: "node" }),
    input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "node-hook-1" }),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
  assert.equal(result.stderr.trim(), "");
});

test("runs bundled statusline directly on Node when Bun is unavailable", () => {
  const result = spawnSync(process.execPath, [scoutBin, "statusline", "claude"], {
    cwd: repoRoot,
    env: bunlessEnv({ OPENSCOUT_RUNTIME_HOST: "node" }),
    input: "",
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "Scout | Claude status");
  assert.equal(result.stderr.trim(), "");
});

test("resolves a two-hop absolute launcher chain to the package scout.mjs", () => {
  const { localScout, bunScout, realMjs } = makeTwoHopLauncher("absolute");
  const result = spawnSync(localScout, ["--version"], {
    env: launcherEnv(),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `SCOUT_LAUNCHER ${realMjs}`);
  assert.doesNotMatch(result.stderr, /Cannot find module|MODULE_NOT_FOUND/);
  assert.notEqual(result.stdout.trim(), `SCOUT_LAUNCHER ${bunScout}.mjs`);
});

test("resolves a two-hop relative launcher chain to the package scout.mjs", () => {
  const { localScout, bunScout, realMjs } = makeTwoHopLauncher("relative");
  const result = spawnSync(localScout, ["--version"], {
    env: launcherEnv(),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `SCOUT_LAUNCHER ${realMjs}`);
  assert.doesNotMatch(result.stderr, /Cannot find module|MODULE_NOT_FOUND/);
  assert.notEqual(result.stdout.trim(), `SCOUT_LAUNCHER ${bunScout}.mjs`);
});

test("bounded symlink walks do not loop forever", () => {
  const root = temporaryDirectory("openscout-launcher-loop-");
  const first = join(root, "scout-a");
  const second = join(root, "scout-b");
  symlinkSync(second, first);
  symlinkSync(first, second);

  // Source the real launcher while setting $0 to the cyclic chain. Executing
  // the symlink directly would let the kernel return ELOOP before the launcher's
  // own bounded readlink walk runs.
  const result = spawnSync("/bin/sh", ["-c", '. "$1"', first, scoutLauncher], {
    env: launcherEnv(),
    encoding: "utf8",
    timeout: 3000,
  });

  assert.notEqual(result.error?.code, "ETIMEDOUT");
  assert.notEqual(result.status, 0);
});
