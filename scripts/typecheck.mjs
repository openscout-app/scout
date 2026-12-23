#!/usr/bin/env node
// Typecheck the package in the current directory without a CPU spike.
//
//   bun ../../scripts/typecheck.mjs [-p tsconfig.json]
//
// TypeScript 5 rechecks every file on each run at about 160% CPU, and several
// worktrees often check at once. This runs TypeScript 7's native compiler:
//
// - on one thread, so a run stays at or below one core;
// - with a build info cache, so an unchanged package takes about a second;
// - at utility priority on macOS, so interactive work goes first;
// - one at a time for this user, through scripts/build-queue.py. The queue has
//   its own directory, so a check never waits behind a queued build or test.
//
// It never emits. Package builds and the scripts that use the compiler API stay
// on TypeScript 5. The cache lives in node_modules/.cache, away from dist: a
// build that shared it would skip emitting files it had just deleted.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import nativeCompilerPath from "../node_modules/typescript-native/lib/getExePath.js";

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
  // Not the package's bin/tsc. That is a Node launcher, and Node closes the
  // inherited queue lock before it hands over to this program.
  nativeCompilerPath(),
  "-p", project,
  "--noEmit",
  "--singleThreaded",
  "--incremental",
  "--tsBuildInfoFile", join(cacheDir, `${cacheName}.tsbuildinfo`),
];
const command = process.platform === "darwin" ? ["taskpolicy", "-c", "utility", ...compiler] : compiler;

// The compiler is a Go program. One processor also bounds its garbage
// collector, and collecting less often costs less CPU for the same peak memory.
const env = { ...process.env, GOMAXPROCS: "1", GOGC: "400" };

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
