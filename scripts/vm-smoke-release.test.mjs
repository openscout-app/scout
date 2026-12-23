import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRemoteSmokeScript,
  DEFAULT_BUDGETS,
  evaluateBudgets,
  EXPECTED_MCP_APP_RESOURCES,
  extractRunnerResultFromOutput,
  formatSmokeReport,
  parseVmSmokeArgs,
  REQUIRED_MCP_TOOLS,
  runVmSmokeRelease,
} from "./vm-smoke-release.ts";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, "..");
const MIB = 1024 * 1024;

function sampleRunnerResult(overrides = {}) {
  const base = {
    schemaVersion: 1,
    runId: "test-run-01",
    workDir: "/tmp/scout-vm-smoke-test-run-01",
    platform: "linux",
    arch: "x64",
    bunVersion: "1.4.4",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:05.000Z",
    durationMs: 5000,
    stages: {
      footprint: {
        name: "footprint",
        status: "pass",
        durationMs: 800,
        details: {
          installMode: "tarball",
          installMethod: "bun-install",
          packageVersion: "0.10.1",
          tgzBytes: Math.round(4.5 * MIB),
          distBytes: Math.round(12.0 * MIB),
          totalInstalledBytes: Math.round(15.5 * MIB),
          installMs: 700,
          mcpAppGzCount: 8,
          snapshotJunkCount: 0,
        },
      },
      cli: {
        name: "cli",
        status: "pass",
        durationMs: 1100,
        details: {
          version: { command: "scout --version", runs: 5, samplesMs: [15, 16, 17, 18, 19], medianMs: 17, minMs: 15, maxMs: 19 },
          help: { command: "scout help", runs: 5, samplesMs: [30, 32, 34, 35, 36], medianMs: 34, minMs: 30, maxMs: 36 },
          whoami: { command: "scout whoami --json", runs: 5, samplesMs: [110, 115, 120, 125, 130], medianMs: 120, minMs: 110, maxMs: 130 },
          initOk: true,
          doctorOk: true,
          doctorAssessment: "inconclusive",
          doctorBunSupported: true,
          nodeFallback: { available: true, ok: true, version: "0.10.1", ms: 90, skipped: false },
        },
      },
      broker: {
        name: "broker",
        status: "pass",
        durationMs: 1400,
        details: {
          port1: 45101,
          port2: 45102,
          boot1Ms: 300,
          boot2Ms: 250,
          nodeId1: "vm-node-01",
          nodeId2: "vm-node-01",
          storeId1: "store-01",
          storeId2: "store-01",
          seq1: 3,
          seqAfterWrite: 4,
          seq2: 7,
          whoCount: 1,
          rss1Bytes: Math.round(112 * MIB),
          rss2Bytes: Math.round(116 * MIB),
          maxRssBytes: Math.round(116 * MIB),
        },
      },
      mcp: {
        name: "mcp",
        status: "pass",
        durationMs: 280,
        details: {
          serverName: "openscout",
          toolCount: 76,
          requiredToolsPresent: true,
          missingTools: [],
          whoamiOk: true,
          resourceCount: 8,
          uiResourceCount: 8,
          missingUiResources: [],
          radarBytes: 704727,
          radarSha256: "a".repeat(64),
          radarGzMatches: true,
          rssBytes: Math.round(120 * MIB),
          exitCode: 0,
        },
      },
      extensions: {
        name: "extensions",
        status: "skip",
        durationMs: 0,
        details: { results: [] },
      },
    },
    stagesPassed: true,
  };
  return {
    ...base,
    ...overrides,
    stages: {
      ...base.stages,
      ...(overrides.stages || {}),
    },
  };
}

async function canBindAndConnectLoopback() {
  return new Promise((resolveProbe) => {
    const server = createServer();
    server.once("error", () => resolveProbe(false));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => resolveProbe(false));
        return;
      }
      const socket = connect({ host: "127.0.0.1", port: addr.port });
      const done = (ok) => {
        socket.destroy();
        server.close(() => resolveProbe(ok));
      };
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
      socket.setTimeout(1000, () => done(false));
    });
  });
}

// ── 1. CLI Argument Parsing ────────────────────────────────────────────────

test("parseVmSmokeArgs parses remote --host with defaults and --json", () => {
  const opts = parseVmSmokeArgs(["--host", "ubuntu@smoke-vm.example", "--json"]);
  assert.equal(opts.help, false);
  assert.equal(opts.targetMode, "remote");
  assert.equal(opts.host, "ubuntu@smoke-vm.example");
  assert.equal(opts.sourceMode, "build");
  assert.equal(opts.forceBuild, false);
  assert.equal(opts.json, true);
  assert.equal(opts.coldRuns, 5);
  assert.deepEqual(opts.budgets, DEFAULT_BUDGETS);
  assert.deepEqual(opts.extensions, []);
});

test("parseVmSmokeArgs parses --local, --tarball, repeatable --extension, and budget overrides", () => {
  const opts = parseVmSmokeArgs([
    "--local",
    "--tarball=/tmp/scout.tgz",
    "--extension",
    "vercel-board=/tmp/vercel-board.tgz",
    "--extension=sample-ext=/tmp/sample-ext.tgz",
    "--max-tgz-mb",
    "7.25",
    "--max-dist-mb=18",
    "--max-broker-rss-mb",
    "220",
    "--max-mcp-rss-mb",
    "180",
    "--cold-runs",
    "3",
    "--offline",
    "--keep-tmp",
  ]);
  assert.equal(opts.targetMode, "local");
  assert.equal(opts.host, null);
  assert.equal(opts.sourceMode, "tarball");
  assert.equal(opts.tarballPath, "/tmp/scout.tgz");
  assert.deepEqual(opts.extensions, [
    { name: "vercel-board", sourcePath: "/tmp/vercel-board.tgz" },
    { name: "sample-ext", sourcePath: "/tmp/sample-ext.tgz" },
  ]);
  assert.deepEqual(opts.budgets, {
    maxTgzMb: 7.25,
    maxDistMb: 18,
    maxBrokerRssMb: 220,
    maxMcpRssMb: 180,
  });
  assert.equal(opts.coldRuns, 3);
  assert.equal(opts.offline, true);
  assert.equal(opts.keepTmp, true);
});

test("parseVmSmokeArgs parses --npm mode, budget disabling, and --ssh-opt", () => {
  const opts = parseVmSmokeArgs([
    "--host",
    "ci-runner",
    "--npm",
    "0.10.1",
    "--max-tgz-mb",
    "none",
    "--max-dist-mb",
    "off",
    "--ssh-opt",
    "-p",
    "--ssh-opt",
    "2222",
  ]);
  assert.equal(opts.sourceMode, "npm");
  assert.equal(opts.npmVersion, "0.10.1");
  assert.equal(opts.budgets.maxTgzMb, null);
  assert.equal(opts.budgets.maxDistMb, null);
  assert.equal(opts.budgets.maxBrokerRssMb, 200);
  assert.deepEqual(opts.sshOptions, ["-p", "2222"]);
});

test("parseVmSmokeArgs accepts --help without requiring a target", () => {
  assert.equal(parseVmSmokeArgs(["--help"]).help, true);
  assert.equal(parseVmSmokeArgs(["-h"]).help, true);
});

test("parseVmSmokeArgs rejects invalid, missing, and conflicting flags", () => {
  const invalidCases = [
    [[], /target is required/i],
    [["--host", "vm-a", "--local"], /not both/i],
    [["--local", "--build", "--tarball", "/tmp/a.tgz"], /at most one/i],
    [["--local", "--tarball", "/tmp/a.tgz", "--npm", "0.10.1"], /at most one/i],
    [["--local", "--build", "--npm", "0.10.1"], /at most one/i],
    [["--local", "--unknown-flag"], /Unknown option/i],
    [["--local", "extra-positional"], /Unexpected positional/i],
    [["--host"], /requires a value/i],
    [["--host", "bad;rm -rf /"], /Invalid --host/i],
    [["--host", "-oProxyCommand=bad"], /Invalid --host/i],
    [["--local", "--npm", "bad version!"], /Invalid --npm/i],
    [["--local", "--extension", "missing-equals"], /<name>=<path>/i],
    [["--local", "--extension", "Bad_Name=/tmp/a.tgz"], /Invalid extension name/i],
    [["--local", "--extension", "dup=/tmp/a.tgz", "--extension", "dup=/tmp/b.tgz"], /Duplicate --extension/i],
    [["--local", "--max-tgz-mb", "0"], /positive number/i],
    [["--local", "--max-dist-mb", "-4"], /positive number/i],
    [["--local", "--max-broker-rss-mb", "not-a-number"], /positive number/i],
    [["--local", "--cold-runs", "0"], /between 1 and 25/i],
    [["--local", "--cold-runs", "99"], /between 1 and 25/i],
  ];

  for (const [argv, pattern] of invalidCases) {
    assert.throws(() => parseVmSmokeArgs(argv), pattern, `Expected failure for ${JSON.stringify(argv)}`);
  }
});

// ── 2. Budget Evaluation ───────────────────────────────────────────────────

test("evaluateBudgets passes when all measured metrics are within limits", () => {
  const runner = sampleRunnerResult();
  const result = evaluateBudgets(runner, DEFAULT_BUDGETS);
  assert.equal(result.passed, true);
  assert.equal(result.checks.length, 3);
  assert.ok(result.checks.every((c) => c.passed && !c.skipped));
});

test("evaluateBudgets fails when tgz, dist, broker RSS, or optional MCP RSS exceeds threshold", () => {
  const tgzOver = evaluateBudgets(sampleRunnerResult(), { ...DEFAULT_BUDGETS, maxTgzMb: 4.0 });
  assert.equal(tgzOver.passed, false);
  assert.equal(tgzOver.checks.find((c) => c.metric === "tgz_size")?.passed, false);

  const distOver = evaluateBudgets(sampleRunnerResult(), { ...DEFAULT_BUDGETS, maxDistMb: 10.0 });
  assert.equal(distOver.passed, false);
  assert.equal(distOver.checks.find((c) => c.metric === "dist_size")?.passed, false);

  const brokerOver = evaluateBudgets(sampleRunnerResult(), { ...DEFAULT_BUDGETS, maxBrokerRssMb: 100 });
  assert.equal(brokerOver.passed, false);
  assert.equal(brokerOver.checks.find((c) => c.metric === "broker_rss")?.passed, false);

  const mcpOver = evaluateBudgets(sampleRunnerResult(), { ...DEFAULT_BUDGETS, maxMcpRssMb: 100 });
  assert.equal(mcpOver.passed, false);
  assert.equal(mcpOver.checks.find((c) => c.metric === "mcp_rss")?.passed, false);
});

test("evaluateBudgets skips tgz_size cleanly in --npm mode and skips disabled budgets", () => {
  const runner = sampleRunnerResult();
  runner.stages.footprint.details.installMode = "npm";
  runner.stages.footprint.details.tgzBytes = null;
  const result = evaluateBudgets(runner, {
    maxTgzMb: 6.5,
    maxDistMb: null,
    maxBrokerRssMb: 200,
    maxMcpRssMb: null,
  });
  assert.equal(result.passed, true);
  assert.equal(result.checks.find((c) => c.metric === "tgz_size")?.skipped, true);
  assert.equal(result.checks.find((c) => c.metric === "dist_size")?.skipped, true);
  assert.equal(result.checks.find((c) => c.metric === "broker_rss")?.passed, true);
});

// ── 3. Report Formatting & Remote Runner Script ────────────────────────────

test("formatSmokeReport renders pass/fail verdicts, stages, metrics, and budgets", () => {
  const runner = sampleRunnerResult();
  const budgets = evaluateBudgets(runner, DEFAULT_BUDGETS);
  const report = {
    schemaVersion: 1,
    ok: true,
    targetMode: "remote",
    target: "ci-linux-vm",
    sourceMode: "tarball",
    sourceRef: "/tmp/openscout-scout-0.10.1.tgz",
    runner,
    budgets,
    cleanedUp: true,
  };
  const formatted = formatSmokeReport(report);
  assert.match(formatted, /Budget Gate: PASS/);
  assert.match(formatted, /Target: ci-linux-vm \(remote\)/);
  assert.match(formatted, /\[PASS\] 1\. Footprint & Install/);
  assert.match(formatted, /\[PASS\] 2\. CLI Cold-Start & Init/);
  assert.match(formatted, /\[PASS\] 3\. Spine Broker & Restart/);
  assert.match(formatted, /\[PASS\] 4\. MCP Stdio & Apps/);
  assert.match(formatted, /\[SKIP\] 5\. Extensions Lifecycle/);
  assert.match(formatted, /\[PASS\] tgz_size/);
  assert.match(formatted, /\[PASS\] broker_rss/);
});

test("buildRemoteSmokeScript emits a self-contained runner covering all required MCP tools and UI apps", () => {
  const script = buildRemoteSmokeScript();
  assert.match(script, /^#!\/usr\/bin\/env bun/);
  assert.doesNotMatch(script, /from ["']\.\.?\//, "remote runner must have zero relative monorepo imports");
  assert.doesNotMatch(script, /@openscout\/runtime/, "remote runner must not import workspace packages");
  for (const tool of REQUIRED_MCP_TOOLS) {
    assert.ok(script.includes(JSON.stringify(tool)), `runner should assert MCP tool ${tool}`);
  }
  for (const uri of EXPECTED_MCP_APP_RESOURCES) {
    assert.ok(script.includes(JSON.stringify(uri)), `runner should assert MCP App resource ${uri}`);
  }
  assert.match(script, /VmRSS:/);
  assert.match(script, /ui:\/\/scout\/radar\.html/);
  assert.match(script, /extensions/);
});

test("extractRunnerResultFromOutput parses JSON wrapped in markers despite extra stdout", () => {
  const runner = sampleRunnerResult();
  const noisy = `some warning line\n__SCOUT_VM_SMOKE_JSON_BEGIN__\n${JSON.stringify(runner)}\n__SCOUT_VM_SMOKE_JSON_END__\ntrailing text\n`;
  const parsed = extractRunnerResultFromOutput(noisy);
  assert.equal(parsed.runId, runner.runId);
  assert.equal(parsed.stagesPassed, true);
});

// ── 4. Public Repository Hygiene ───────────────────────────────────────────

test("public hygiene: zero hardcoded personal hostnames, home paths, or private repo names", () => {
  const filesToCheck = [
    join(SCRIPTS_DIR, "vm-smoke-release.ts"),
    join(SCRIPTS_DIR, "vm-smoke-release.test.mjs"),
  ];
  const forbiddenPatterns = [
    new RegExp(["scout", "ax", "lab"].join("-"), "i"),
    new RegExp(["/", "Users", "/[a-z0-9_-]+"].join(""), "i"),
    new RegExp(["scout", "apps"].join("-"), "i"),
    new RegExp(["arts", "mini"].join("-"), "i"),
  ];
  for (const filePath of filesToCheck) {
    const content = readFileSync(filePath, "utf8");
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(content, pattern, `Forbidden personal/private string matched ${pattern} in ${filePath}`);
    }
  }
});

// ── 5. Fast --local Isolated E2E Smoke Check (with synthetic extension) ───

test("fast --local smoke check packs CLI, verifies isolated stages & extension lifecycle, and cleans up /tmp", { timeout: 60_000 }, async () => {
  const distMain = join(REPO_ROOT, "packages", "cli", "dist", "main.mjs");
  assert.ok(existsSync(distMain), "packages/cli/dist/main.mjs must exist (run bun run build first)");

  const fixtureRoot = mkdtempSync(join(tmpdir(), "scout-vm-smoke-ext-fixture-"));
  const extDir = join(fixtureRoot, "smoke-ext");
  const extBinDir = join(extDir, "bin");
  const extArchive = join(fixtureRoot, "smoke-ext.tgz");

  try {
    mkdirSync(extBinDir, { recursive: true });
    writeFileSync(
      join(extDir, "extension.json"),
      `${JSON.stringify({
        api: 1,
        version: "1.0.0",
        summary: "Synthetic VM smoke test extension",
        command: "bin/scout-smoke-ext",
      }, null, 2)}\n`,
      "utf8",
    );
    const extScript = join(extBinDir, "scout-smoke-ext");
    writeFileSync(
      extScript,
      "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo \"smoke-ext help ok\"; exit 0; fi\necho \"smoke-ext ok\"\n",
      "utf8",
    );
    chmodSync(extScript, 0o755);

    const tarBin = existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar";
    const tarRes = spawnSync(tarBin, ["-czf", extArchive, "-C", fixtureRoot, "smoke-ext"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      encoding: "utf8",
    });
    assert.equal(tarRes.status, 0, `failed to tar synthetic extension: ${tarRes.stderr}`);

    const loopbackAllowed = await canBindAndConnectLoopback();
    const options = parseVmSmokeArgs([
      "--local",
      "--offline",
      "--cold-runs",
      "1",
      "--extension",
      `smoke-ext=${extArchive}`,
    ]);
    const report = await runVmSmokeRelease(options, { repoRoot: REPO_ROOT });

    // Always cleaned up in finally
    assert.equal(report.cleanedUp, true);
    assert.equal(existsSync(report.runner.workDir), false, "isolated /tmp workDir must be cleaned up");

    // Stage 1: Footprint & Install
    assert.equal(report.runner.stages.footprint.status, "pass", report.runner.stages.footprint.error);
    assert.ok((report.runner.stages.footprint.details.tgzBytes ?? 0) > 0);
    assert.ok((report.runner.stages.footprint.details.distBytes ?? 0) > 0);
    assert.equal(report.runner.stages.footprint.details.mcpAppGzCount, EXPECTED_MCP_APP_RESOURCES.length);
    assert.equal(report.runner.stages.footprint.details.snapshotJunkCount, 0);

    // Stage 2: CLI Cold-Start & Onboarding
    assert.equal(report.runner.stages.cli.status, "pass", report.runner.stages.cli.error);
    assert.equal(report.runner.stages.cli.details.initOk, true);
    assert.equal(report.runner.stages.cli.details.doctorOk, true);
    assert.equal(report.runner.stages.cli.details.doctorBunSupported, true);

    // Stage 4: MCP Stdio & Gzipped MCP Apps
    assert.equal(report.runner.stages.mcp.status, "pass", report.runner.stages.mcp.error);
    assert.equal(report.runner.stages.mcp.details.requiredToolsPresent, true);
    assert.equal(report.runner.stages.mcp.details.whoamiOk, true);
    assert.equal(report.runner.stages.mcp.details.uiResourceCount, EXPECTED_MCP_APP_RESOURCES.length);
    assert.ok((report.runner.stages.mcp.details.radarBytes ?? 0) >= 10 * 1024);
    assert.equal(report.runner.stages.mcp.details.radarGzMatches, true);
    assert.equal(report.runner.stages.mcp.details.exitCode, 0);

    // Stage 5: Extension Lifecycle
    assert.equal(report.runner.stages.extensions.status, "pass", report.runner.stages.extensions.error);
    assert.equal(report.runner.stages.extensions.details.results.length, 1);
    const extResult = report.runner.stages.extensions.details.results[0];
    assert.equal(extResult.name, "smoke-ext");
    assert.equal(extResult.installed, true);
    assert.equal(extResult.listed, true);
    assert.equal(extResult.helpCheck.ran, true);
    assert.equal(extResult.helpCheck.ok, true);
    assert.equal(extResult.removed, true);
    assert.equal(extResult.verifiedRemoved, true);

    // Stage 3 & Overall Budget Gate (asserted strictly whenever loopback TCP is permitted)
    if (loopbackAllowed) {
      assert.equal(report.runner.stages.broker.status, "pass", report.runner.stages.broker.error);
      assert.ok(report.runner.stages.broker.details.nodeId1);
      assert.equal(report.runner.stages.broker.details.nodeId2, report.runner.stages.broker.details.nodeId1);
      assert.ok((report.runner.stages.broker.details.seqAfterWrite ?? 0) > (report.runner.stages.broker.details.seq1 ?? 0));
      assert.ok((report.runner.stages.broker.details.seq2 ?? 0) >= (report.runner.stages.broker.details.seqAfterWrite ?? 0));
      assert.equal(report.budgets.passed, true, formatSmokeReport(report));
      assert.equal(report.ok, true, formatSmokeReport(report));
    } else {
      // Even when an OS sandbox blocks loopback sockets, tgz & dist budgets must pass
      assert.equal(report.budgets.checks.find((c) => c.metric === "tgz_size")?.passed, true);
      assert.equal(report.budgets.checks.find((c) => c.metric === "dist_size")?.passed, true);
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
