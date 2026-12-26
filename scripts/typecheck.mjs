#!/usr/bin/env bun
// Keep checks serialized and at utility priority on macOS. Bun checks without
// emitting; package builds and scripts using the compiler API still use TS 5.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { enforceBunVersion } from "../packages/cli/bin/bun-preflight.mjs";

enforceBunVersion();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const projectFlag = args.findIndex((arg) => arg === "-p" || arg === "--project");
const project = projectFlag >= 0 ? args[projectFlag + 1] : "tsconfig.json";
if (!project || args.length > (projectFlag >= 0 ? 2 : 0)) {
  console.error("usage: typecheck.mjs [-p tsconfig.json]");
  process.exit(2);
}

const cacheDir = join(root, "node_modules", ".cache", "scout-typecheck");
mkdirSync(cacheDir, { recursive: true });
const cacheName = `${relative(root, process.cwd()).replaceAll(/[\\/]/g, "-") || "root"}-${basename(project, ".json")}`;

const compiler = [
  // Without --no-script Bun would dispatch the package check script again.
  process.versions.bun ? process.execPath : "bun",
  "check", "--no-script", "--all", "-p", project,
  "--incremental",
  "--tsBuildInfoFile", join(cacheDir, `${cacheName}.tsbuildinfo`),
];
const command = process.platform === "darwin" ? ["taskpolicy", "-c", "utility", ...compiler] : compiler;

const env = { ...process.env };

const queued = !process.env.CI && process.platform !== "win32";
if (queued) {
  // A queued build may run this check. The typecheck slot is a separate lock.
  delete env.SCOUT_BUILD_QUEUE_ACTIVE;
  env.SCOUT_BUILD_QUEUE_DIR = process.env.SCOUT_TYPECHECK_QUEUE_DIR?.trim()
    || join(homedir(), ".cache", "scout", "typecheck-queue");
  command.unshift("python3", join(root, "scripts", "build-queue.py"), "--");
}

const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
child.on("error", (error) => {
  console.error(`[typecheck] could not run ${command[0]}: ${error.message}`);
  process.exit(1);
});
child.on("close", (code, signal) => {
  if (signal) console.error(`[typecheck] stopped by ${signal}`);
  process.exit(code ?? 1);
});
