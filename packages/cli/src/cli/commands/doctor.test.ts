import { required } from "../errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type HostFixture = "ok" | "retired-present" | "drift";

async function runDoctorFixture(mode: "ready" | "impaired" | "inconclusive", args: string[], host: HostFixture = "ok") {
  const root = mkdtempSync(join(tmpdir(), `scout-doctor-exit-${mode}-`));
  roots.push(root);
  const script = join(root, "run.ts");
  const doctorModule = resolve(import.meta.dir, "./doctor.ts");
  const checksModule = resolve(import.meta.dir, "../doctor-checks.ts");
  const readinessModule = resolve(import.meta.dir, "../../lib/core/setup/readiness.ts");
  const contextModule = resolve(import.meta.dir, "../context.ts");
  const harnessesRuntime = Bun.resolveSync("@openscout/runtime/harnesses", import.meta.dir);
  const tuiModule = resolve(import.meta.dir, "./tui.ts");
  const inventoryModule = resolve(import.meta.dir, "../../lib/host/inventory.ts");

  const brokerState = mode === "ready" ? "working" : mode;
  const checkState = mode === "ready" ? "working" : mode;

  writeFileSync(script, `
import { mock } from "bun:test";
import * as actualChecks from ${JSON.stringify(checksModule)};
mock.module(${JSON.stringify(checksModule)}, () => ({
  ...actualChecks,
  doctorBunReport: () => ({ version: "1.5.0", minimum: "1.5.0", supported: true, upgrade: "bun upgrade" }),
  runDoctorCheck: async (name) => ({
    name,
    state: name === "store" ? ${JSON.stringify(checkState)} : "working",
    detail: name === "store" && ${JSON.stringify(mode)} === "impaired"
      ? "Store directory mismatch: CLI uses /a, but service uses /b."
      : "Checked.",
    ...(name === "store" && ${JSON.stringify(mode)} !== "ready"
      ? { next: "Align OPENSCOUT_SUPPORT_DIRECTORY before restarting." }
      : {}),
  }),
  collectDoctorCheck: async (name) => ({
    name,
    state: name === "store" ? ${JSON.stringify(checkState)} : "working",
    detail: "Checked.",
    ...(name === "store" && ${JSON.stringify(mode)} !== "ready"
      ? { next: "Align OPENSCOUT_SUPPORT_DIRECTORY before restarting." }
      : {}),
  }),
}));
import * as actualInventory from ${JSON.stringify(inventoryModule)};
const hostVerdict = ${JSON.stringify(host)};
mock.module(${JSON.stringify(inventoryModule)}, () => ({
  ...actualInventory,
  loadHostInventory: async () => {
    const facet = (id) => ({ id, title: id, install: "installed", run: "running", verdict: "ok", source: null, version: "1.0.0",
      build: null, path: null, bundles: [], processes: [], service: null, ownership: [], findings: [], summary: id + " ok", details: {} });
    const facets = Object.fromEntries(actualInventory.HOST_FACET_IDS.map((id) => [id, facet(id)]));
    const findings = hostVerdict === "ok" ? [] : [{
      code: hostVerdict === "drift" ? "desktop.duplicate-bundle" : "retired.process-running",
      facet: hostVerdict === "drift" ? "desktop" : "retired", verdict: hostVerdict, message: "Fixture finding.",
      actions: [{ kind: hostVerdict === "drift" ? "remove-bundle" : "quit-process", facet: hostVerdict === "drift" ? "desktop" : "retired", target: "pid:7", pid: 7 }],
    }];
    for (const finding of findings) { facets[finding.facet].findings.push(finding); facets[finding.facet].verdict = finding.verdict; }
    return { schema: actualInventory.HOST_INVENTORY_SCHEMA, observedAt: 1, platform: "darwin", arch: "arm64",
      verdict: hostVerdict, complete: true, unknown: [],
      manifest: { cliVersion: "0.10.1", coreToolCatalogDigest: "0123456789abcdef", source: "live" },
      nextAction: findings.length ? { code: findings[0].code, facet: findings[0].facet, verdict: findings[0].verdict, summary: findings[0].message, command: "scout doctor --fix", requiresOperator: false } : null,
      facets, findings, actions: findings.flatMap((finding) => finding.actions),
      ledger: { path: "/support/managed-installs.json", readable: true, rows: [] } };
  },
}));
mock.module(${JSON.stringify(readinessModule)}, () => ({
  resolveScoutCoreReportTarget: () => ({ instance: "prod", brokerUrl: "http://127.0.0.1:43110" }),
  loadScoutCoreReport: async () => {
    if (${JSON.stringify(args.includes("--host"))}) throw new Error("--host must not load the core report");
    return {
    schema: "scout.core-report/v1",
    observedAt: 1,
    target: { instance: "prod", brokerUrl: "http://127.0.0.1:43110" },
    custody: "not_assessed",
    service: { state: ${JSON.stringify(brokerState)}, identity: "matched", checks: [], health: { target: { instance: "prod", brokerUrl: "http://127.0.0.1:43110" }, checkedAt: 1, state: "observed", payload: { ok: ${JSON.stringify(mode === "ready")} } } },
    optional: {},
    harnesses: [],
  };
  },
}));
const harnesses = await import(${JSON.stringify(harnessesRuntime)});
mock.module(${JSON.stringify(harnessesRuntime)}, () => ({
  ...harnesses,
  loadHarnessCatalogSnapshot: async () => ({ generatedAt: 1, entries: [] }),
}));
mock.module(${JSON.stringify(tuiModule)}, () => ({
  scoutTuiNeedsDownload: () => false,
  SCOUT_TUI_INSTALL_OFFER: "",
}));
if (${JSON.stringify(args.includes("--fix"))}) {
  mock.module(${JSON.stringify(resolve(import.meta.dir, "../scoutd.ts"))}, () => ({
    loadNativeScoutdDoctorReport: async ({ yes }) => ({ yes, fix: { entries: [] } }),
    renderNativeScoutdDoctorSection: () => "",
  }));
}
const { runDoctorCommand } = await import(${JSON.stringify(doctorModule)});
const { createScoutCommandContext } = await import(${JSON.stringify(contextModule)});
const args = ${JSON.stringify(args)};
const context = createScoutCommandContext({
  cwd: ${JSON.stringify(root)},
  env: { ...process.env, HOME: ${JSON.stringify(root)} },
  outputMode: args.includes("--json") ? "json" : "plain",
  stdout: (line) => process.stdout.write(line.endsWith("\\n") ? line : line + "\\n"),
});
await runDoctorCommand(context, args);
`);

  const child = Bun.spawn([process.execPath, script], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: root },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("scout doctor exit codes and output contract", () => {
  for (const [mode, expectedExit] of [["ready", 0], ["impaired", 1], ["inconclusive", 2]] as const) {
    test(`default text mode exits ${expectedExit} when assessment is ${mode}`, async () => {
      const result = await runDoctorFixture(mode, []);
      expect(result.exitCode, result.stderr).toBe(expectedExit);
      expect(result.stdout).toContain(`Assessment: ${mode}`);
      for (const name of ["runtimes", "native", "mesh-identity", "mesh-versions", "probes", "post-quantum", "wired"]) {
        expect(result.stdout).toContain(`${name}: Checked.`);
      }
      if (mode !== "ready") {
        expect(result.stdout).toContain("  → Align OPENSCOUT_SUPPORT_DIRECTORY before restarting.");
      }
    });

    test(`--json mode exits ${expectedExit} when assessment is ${mode} and reports ok/assessment/store`, async () => {
      const result = await runDoctorFixture(mode, ["--json"]);
      expect(result.exitCode, result.stderr).toBe(expectedExit);
      const lines = result.stdout.trim().split("\n").filter(Boolean);
      const complete = JSON.parse(required(lines.at(-1), "lines.at(-1)")) as Record<string, unknown>;
      expect(complete.phase).toBe("complete");
      for (const [key, name] of Object.entries({ runtimes: "runtimes", native: "native", identity: "mesh-identity", meshVersions: "mesh-versions",
        probes: "probes", pq: "post-quantum", wired: "wired" })) {
        expect(complete[key]).toMatchObject({ name, detail: "Checked." });
      }
      expect(complete.ok).toBe(mode === "ready");
      expect(complete.assessment).toBe(mode);
      expect((complete.store as { name: string; state: string }).name).toBe("store");
    });
  }
});

describe("scout doctor --host", () => {
  test("--host --json prints one scout.host.inventory/v2 object without loading the core report", async () => {
    const result = await runDoctorFixture("ready", ["--host", "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    const inventory = JSON.parse(lines[0]) as { schema: string; verdict: string; facets: Record<string, unknown> };
    expect(inventory.schema).toBe("scout.host.inventory/v2");
    expect(inventory.verdict).toBe("ok");
    expect(Object.keys(inventory.facets)).toEqual(["cli", "runtime", "identity", "account", "mesh", "shared-mcp", "config", "desktop", "desk", "computer", "web", "pairing", "browser-companion", "retired"]);
  });

  test("--host exits 1 on retired remnants and prints findings with action hints", async () => {
    const result = await runDoctorFixture("ready", ["--host"], "retired-present");
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stdout).toContain("Host: retired-present");
    expect(result.stdout).toContain("FAIL retired: retired ok");
    expect(result.stdout).toContain("retired-present: Fixture finding.");
    expect(result.stdout).toContain("→ quit-process pid:7");
    expect(result.stdout).toContain("Read-only: nothing was changed.");
  });

  test("drift is reported but exits 0", async () => {
    const result = await runDoctorFixture("ready", ["--host"], "drift");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("~ desktop:");
  });

  test("--host refuses --fix", async () => {
    const result = await runDoctorFixture("ready", ["--host", "--fix"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("--host is a read-only inventory");
  });

  test("scout doctor --json carries the host check", async () => {
    const result = await runDoctorFixture("ready", ["--json"]);
    const complete = JSON.parse(required(result.stdout.trim().split("\n").filter(Boolean).at(-1), "result")) as Record<string, unknown>;
    expect((complete.host as { name: string }).name).toBe("host");
  });
});

test("doctor --fix previews without native cleanup and refuses an unidentified PID on apply", async () => {
  for (const dryRun of [true, false]) {
    const result = await runDoctorFixture("ready", ["--fix", "--yes", "--json", ...(dryRun ? ["--dry-run"] : [])], "retired-present");
    expect(result.exitCode, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.dryRun).toBe(dryRun);
    expect(report.holds[0].target).toBe("pid:7");
    expect(report.outcomes).toEqual([]);
    expect(report.native).toEqual(dryRun ? null : { yes: true, fix: { entries: [] } });
  }
});

describe("scout doctor --capabilities", () => {
  test.skipIf(!Bun.which("codex"))("verifies resolved roles without starting an inherited server or disclosing config", async () => {
    const home = mkdtempSync(join(tmpdir(), "doctor-codex-"));
    roots.push(home);
    const marker = join(home, "started");
    writeFileSync(join(home, "config.toml"), `
[features]
multi_agent_v2 = true
hooks = true
[mcp_servers.extra]
command = "touch"
args = [${JSON.stringify(marker)}]
required = true
[mcp_servers.extra.env]
SENSITIVE = "never-copy-this-value"
`);
    const { codexCapabilityReport, renderCodexCapabilityReport } = await import("../codex-capability-report.ts");
    const result = await codexCapabilityReport(home, {
      ...process.env, CODEX_HOME: home, OPENSCOUT_CLI_BIN: process.execPath, OPENSCOUT_CODEX_BIN: required(Bun.which("codex"), "Bun.which(\"codex\")"),
    });
    expect(JSON.stringify(result)).not.toContain("never-copy-this-value");
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(result.checks.map(row => row.observed?.servers)).toEqual([["scout_role"], [], []]);
    expect(result.exitCode).toBe(0);
    expect(result.checks[0]?.observed?.allowedTools).toContain("ask");
    expect(result.checks.every(check => check.observed?.hooks === false)).toBe(true);
    expect(result.evidence.runtimeVerified).toBe(false);
    const summary = renderCodexCapabilityReport(result);
    expect(summary).toContain("No live thread");
    expect(summary).toContain("hooks off");
    expect(summary).toContain("Declared with MCP off");
    expect(summary).not.toContain("never-copy-this-value");
    expect(result.checks.flatMap(row => row.observed?.tools ?? []).join(" ")).not.toContain("spawn_agent");
  }, 30_000);
});
