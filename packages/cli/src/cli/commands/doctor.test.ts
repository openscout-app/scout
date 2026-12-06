import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runDoctorFixture(mode: "ready" | "impaired" | "inconclusive", args: string[]) {
  const root = mkdtempSync(join(tmpdir(), `scout-doctor-exit-${mode}-`));
  roots.push(root);
  const script = join(root, "run.ts");
  const doctorModule = resolve(import.meta.dir, "./doctor.ts");
  const checksModule = resolve(import.meta.dir, "../doctor-checks.ts");
  const readinessModule = resolve(import.meta.dir, "../../lib/core/setup/readiness.ts");
  const contextModule = resolve(import.meta.dir, "../context.ts");
  const harnessesRuntime = Bun.resolveSync("@openscout/runtime/harnesses", import.meta.dir);
  const tuiModule = resolve(import.meta.dir, "./tui.ts");

  const brokerState = mode === "ready" ? "working" : mode;
  const checkState = mode === "ready" ? "working" : mode;

  writeFileSync(script, `
import { mock } from "bun:test";
import * as actualChecks from ${JSON.stringify(checksModule)};
mock.module(${JSON.stringify(checksModule)}, () => ({
  ...actualChecks,
  doctorBunReport: () => ({ version: "1.4.4", minimum: "1.4.4", supported: true, upgrade: "bun upgrade" }),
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
mock.module(${JSON.stringify(readinessModule)}, () => ({
  resolveScoutCoreReportTarget: () => ({ instance: "prod", brokerUrl: "http://127.0.0.1:43110" }),
  loadScoutCoreReport: async () => ({
    schema: "scout.core-report/v1",
    observedAt: 1,
    target: { instance: "prod", brokerUrl: "http://127.0.0.1:43110" },
    custody: "not_assessed",
    service: { state: ${JSON.stringify(brokerState)}, identity: "matched", checks: [], health: { target: { instance: "prod", brokerUrl: "http://127.0.0.1:43110" }, checkedAt: 1, state: "observed", payload: { ok: ${JSON.stringify(mode === "ready")} } } },
    optional: {},
    harnesses: [],
  }),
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
      if (mode !== "ready") {
        expect(result.stdout).toContain("  → Align OPENSCOUT_SUPPORT_DIRECTORY before restarting.");
      }
    });

    test(`--json mode exits ${expectedExit} when assessment is ${mode} and reports ok/assessment/store`, async () => {
      const result = await runDoctorFixture(mode, ["--json"]);
      expect(result.exitCode, result.stderr).toBe(expectedExit);
      const lines = result.stdout.trim().split("\n").filter(Boolean);
      const complete = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
      expect(complete.phase).toBe("complete");
      expect(complete.ok).toBe(mode === "ready");
      expect(complete.assessment).toBe(mode);
      expect((complete.store as { name: string; state: string }).name).toBe("store");
    });
  }
});
