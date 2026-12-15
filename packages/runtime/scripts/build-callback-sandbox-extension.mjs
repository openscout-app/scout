#!/usr/bin/env node
/**
 * Build an installable `scout extensions` artifact for the QuickJS WASM
 * callback sandbox worker:
 *   packages/runtime/dist/callback-sandbox-extension/
 *     extension.json
 *     bin/callback-sandbox
 *     task-callback-sandbox-worker-entry.js
 *
 * Install locally via:
 *   scout extensions install callback-sandbox packages/runtime/dist/callback-sandbox-extension
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const runtimeDir = resolve(scriptDir, "..");
const outDir = resolve(runtimeDir, "dist", "callback-sandbox-extension");
const pkg = JSON.parse(readFileSync(resolve(runtimeDir, "package.json"), "utf8"));

const entryFile = resolve(runtimeDir, "src", "task-callback-sandbox-worker-entry.ts");
const workerOutFile = resolve(outDir, "task-callback-sandbox-worker-entry.js");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(resolve(outDir, "bin"), { recursive: true });

const bunBin = process.versions.bun ? process.execPath : "bun";
const built = spawnSync(
  bunBin,
  [
    "build",
    entryFile,
    "--target=node",
    "--format=esm",
    "--minify",
    "--outfile",
    workerOutFile,
  ],
  { cwd: runtimeDir, stdio: "inherit" },
);
if (built.error) {
  console.error(`Failed to run bun build: ${built.error.message}`);
  process.exit(1);
}
if ((built.status ?? 1) !== 0 || !existsSync(workerOutFile)) {
  process.exit(built.status ?? 1);
}

const binScript = resolve(outDir, "bin", "callback-sandbox");
writeFileSync(
  binScript,
  `#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const extDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workerPath = resolve(extDir, "task-callback-sandbox-worker-entry.js");
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("scout callback-sandbox — QuickJS WASM callback sandbox worker for task callbacks and routines");
  console.log("");
  console.log("Usage:");
  console.log("  scout callback-sandbox worker  Print the installed worker path");
  process.exit(0);
}
if (args[0] === "worker") {
  console.log(workerPath);
  process.exit(0);
}
console.log("Callback sandbox extension installed at " + extDir);
console.log("Worker: " + workerPath);
console.log("Run 'scout callback-sandbox --help' for subcommands.");
`,
  "utf8",
);
chmodSync(binScript, 0o755);

writeFileSync(
  resolve(outDir, "extension.json"),
  JSON.stringify(
    {
      api: 1,
      version: pkg.version ?? "0.1.0",
      summary: "QuickJS WASM callback sandbox worker for task callbacks and routines",
      command: "bin/callback-sandbox",
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

console.log(`Built callback-sandbox extension -> ${outDir}`);
