// Experimental, same-Bun-revision programs. Never replace the published JS
// entries: dynamic imports and paths outside bunfs still need qualification.
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { enforceBunVersion } from "../packages/cli/bin/bun-preflight.mjs";

enforceBunVersion();
const root = resolve(import.meta.dir, "..");
const out = join(root, "node_modules/.cache/scout-aot");
const sandbox = "packages/runtime/src/task-callback-sandbox-worker-entry.ts";
const mobile = "packages/pairing/src/db/mobile-read-worker-entry.ts";
const shared = [
  "packages/runtime/package.json", "packages/runtime/bin/openscout-runtime.mjs",
  ".agents/skills/scout/SKILL.md",
];
const targets = [
  {
    name: "broker-daemon", entry: "packages/runtime/src/broker-daemon.ts",
    workers: [sandbox, "packages/runtime/src/broker-health-responder-worker-entry.ts",
      "packages/runtime/src/opencode-reader-worker-entry.ts",
      "packages/runtime/src/sqlite-wal-checkpointer-worker-entry.ts"],
    assets: [...shared, "packages/runtime/drizzle", "package.json"],
  },
  {
    name: "pairing-runtime-controller", entry: "packages/pairing/src/pairing-runtime-controller.ts",
    workers: [mobile, sandbox], assets: shared,
  },
  {
    name: "scout-mesh", entry: "packages/mesh-extension/src/main.ts",
    workers: [], assets: [], probe: "--help", expected: /scout mesh/,
  },
  {
    name: "scout", entry: "packages/cli/src/main.ts", workers: [mobile, sandbox],
    assets: [...shared, "packages/cli/package.json", "packages/runtime/drizzle", "packages/runtime/src/extension-channel-native.c",
      "packages/cli/src/mcp/apps/html", ".agents/skills/scout-computer/SKILL.md",
      "docs/skills/scout-computer/SKILL.md", "packages/cli/skills/scout-skills/SKILL.md"],
    probe: "--version", expected: /^\d+\.\d+\.\d+/,
  },
];

mkdirSync(out, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "scout-aot-"));
try {
  for (const { name, entry, workers, assets, probe, expected } of targets) {
    const file = join(out, name + ".aot");
    // Worker URLs are computed at runtime. Include their modules explicitly.
    const build = Bun.spawn([
      process.execPath, "build", "--compile", "--aot", "--no-compile-runtime",
      entry, ...workers, ...assets.map(path => "--asset=" + path), "--outfile", file,
    ], { cwd: root, stdout: "inherit", stderr: "inherit" });
    if (await build.exited !== 0) throw new Error("Failed to compile " + name);

    // For daemons require a known isolation refusal before binding any port.
    const smoke = Bun.spawn([
      process.execPath, "--aot-program-file", file, ...(probe ? [probe] : []),
    ], {
      cwd: home, timeout: 10000, stdout: "pipe", stderr: "pipe",
      env: { HOME: home, PATH: process.env.PATH, OPENSCOUT_INSTANCE: probe ? "dev" : "invalid/name" },
    });
    const [code, stdout, stderr] = await Promise.all([
      smoke.exited, smoke.stdout.text(), smoke.stderr.text(),
    ]);
    if (probe ? code !== 0 || !expected.test(stdout) : code !== 1 || !stderr.includes("Invalid OPENSCOUT_INSTANCE")) {
      throw new Error(name + " smoke failed (" + code + "): " + stdout + stderr);
    }
    console.log(name + ".aot: " + statSync(file).size + " bytes; smoke passed");
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
