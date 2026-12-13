#!/usr/bin/env node

import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  statSync,
  renameSync,
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageExtensionChannel } from "../../runtime/scripts/stage-extension-channel.mjs";
import { stageScoutd } from "./stage-scoutd.mjs";
import { bundleRuntimeEntrypoints } from "./runtime-entrypoints.mjs";

import {
  bundleScoutKnowledgeIndexChildBun,
  getOpenScoutRepoRoot,
  REFLECT_METADATA_BANNER,
  verifyBundleStaticChecks,
} from "../../../scripts/bundle-core.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(scriptDirectory, "..");
const repoRoot = getOpenScoutRepoRoot();
const entryFile = resolve(packageDirectory, "src/main.ts");
const nodeEntryFile = resolve(packageDirectory, "src/node-main.ts");
const statuslineEntryFile = resolve(packageDirectory, "src/statusline.ts");
// Build into a sibling staging directory and swap into dist/ only after every
// bundle and check succeeds so an interrupted or failing build never leaves
// the live `scout` binary or hooks missing dist/main.mjs.
const finalOutputDirectory = resolve(packageDirectory, "dist");
const outputDirectory = resolve(packageDirectory, `.dist-staging-${process.pid}`);
const backupOutputDirectory = resolve(packageDirectory, `.dist-old-${process.pid}`);
const outputFile = resolve(outputDirectory, "main.mjs");
const nodeOutputDirectory = resolve(outputDirectory, "node");
const nodeOutputFile = resolve(nodeOutputDirectory, "main.mjs");
const statuslineOutput = resolve(outputDirectory, "statusline.mjs");
const knowledgeIndexChildOutput = resolve(outputDirectory, "knowledge-index-child.mjs");
const pairingRuntimeControllerOutput = resolve(outputDirectory, "pairing-runtime-controller.mjs");
const runtimeOutputDirectory = resolve(outputDirectory, "runtime");
const buildManifestOutput = resolve(outputDirectory, "build-manifest.json");

function gitOutput(args) {
  const result = spawnSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if ((result.status ?? 1) !== 0) return null;
  return result.stdout?.trim() ?? "";
}

function gitValue(args) {
  return gitOutput(args) || null;
}

function readPackageVersion() {
  try {
    const parsed = JSON.parse(readFileSync(resolve(packageDirectory, "package.json"), "utf8"));
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

// This manifest is the artifact identity scoutd evaluates. Runtime status must
// describe the code that was actually bundled, not whichever commit happens to
// be checked out when a stale bundle is launched later.
const sourceStatus = gitOutput(["status", "--porcelain", "--untracked-files=normal"]);
const buildManifest = {
  schemaVersion: 1,
  packageName: "@openscout/scout",
  version: readPackageVersion(),
  commit: gitValue(["rev-parse", "HEAD"]),
  branch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
  sourceDirty: sourceStatus === null ? null : sourceStatus.length > 0,
  builtAt: new Date().toISOString(),
};

// The published @openscout/scout package root is what broker-process-manager's
// resolveScoutdCommand() treats as `runtimePackageDir` at runtime, and its first
// (preferred) package candidate is `<runtimePackageDir>/bin/scoutd`. Drop the
// prebuilt scoutd release artifact there so npm-installed users (no monorepo,
// no Rust toolchain) get a working broker service without falling back to
// building from source. The current package artifact is Apple Silicon macOS;
// support for other architectures should add first-class platform artifacts,
// not loosen this install path into source-build or cross-arch fallbacks.
const scoutdReleaseBinary = resolve(repoRoot, "target", "release", "scoutd");
const scoutdPackagedBinary = resolve(packageDirectory, "bin", "scoutd");
const scoutdSignScript = resolve(repoRoot, "scripts", "sign-scoutd.sh");

// Clean the staging output tree: a reused checkout must not repack stale app files,
// while any existing dist/ stays live until the atomic swap at the end.
let swappedIntoPlace = false;
process.on("exit", () => {
  if (!swappedIntoPlace) {
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});
rmSync(outputDirectory, { recursive: true, force: true });
mkdirSync(outputDirectory, { recursive: true });
stageExtensionChannel(outputDirectory, true);
rmSync(buildManifestOutput, { force: true });

// Stage canonical bundled skills into packages/cli/skills/ so published npm
// packages include the same scout and scout-computer skills as a git checkout.
for (const skillId of ["scout", "scout-computer"]) {
  const sourceSkill = resolve(repoRoot, ".agents", "skills", skillId, "SKILL.md");
  if (existsSync(sourceSkill)) {
    const destDir = resolve(packageDirectory, "skills", skillId);
    mkdirSync(destDir, { recursive: true });
    copyFileSync(sourceSkill, resolve(destDir, "SKILL.md"));
  }
}

// The Node-targeted CLI resolves the pairing package's closed dist exports.
const pairingBuild = spawnSync("bun", ["run", "--cwd", resolve(repoRoot, "packages/pairing"), "build"], {
  cwd: repoRoot, stdio: "inherit",
});
if ((pairingBuild.status ?? 1) !== 0) process.exit(pairingBuild.status ?? 1);

const chatResult = spawnSync("bun", ["build", resolve(packageDirectory, "src/chat-main.ts"), "--target=node", "--format=esm", "--outfile", resolve(outputDirectory, "chat.mjs")], { cwd: packageDirectory, stdio: "inherit" });
if ((chatResult.status ?? 1) !== 0) process.exit(chatResult.status ?? 1);

// Use --outdir with --splitting --format=esm so cold paths (--help, brief, ask,
// hook ingest) only parse their own chunk instead of the entire CLI + MCP graph.
// Keep chunks flat in dist/ so sibling relative assets (./mcp-apps/*, ./board-view.html,
// ./board-app.mjs, ./drizzle, ./mobile-read-worker-entry.js) resolve identically from any chunk.
const result = spawnSync(
  "bun",
  [
    "build",
    entryFile,
    "--target=bun",
    "--format=esm",
    "--splitting",
    "--entry-naming=[name].mjs",
    "--chunk-naming=chunk-[name]-[hash].mjs",
    "--outdir",
    outputDirectory,
    REFLECT_METADATA_BANNER,
  ],
  { cwd: packageDirectory, stdio: "inherit" },
);

if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}

// Stage the externalized Scout MCP Apps HTML assets beside dist/main.mjs so
// non-UI CLI commands and MCP startups never parse 5+ MB of inline HTML.
// Read the single canonical manifest.json so asset names and SHA-256 digests stay in lockstep.
const mcpAppsHtmlSourceDir = resolve(packageDirectory, "src", "mcp", "apps", "html");
const mcpAppsManifestPath = resolve(mcpAppsHtmlSourceDir, "manifest.json");
const mcpAppsHtmlOutputDir = resolve(outputDirectory, "mcp-apps");
if (!existsSync(mcpAppsManifestPath)) {
  console.error(`  ERROR: missing Scout MCP App manifest: ${mcpAppsManifestPath}`);
  console.error("  Run: bun packages/cli/src/mcp/apps/build-apps.ts");
  process.exit(1);
}
const mcpAppsManifest = JSON.parse(readFileSync(mcpAppsManifestPath, "utf8"));
const expectedMcpAppHtmlFiles = Object.entries(mcpAppsManifest);
if (expectedMcpAppHtmlFiles.length === 0) {
  console.error(`  ERROR: empty Scout MCP App manifest: ${mcpAppsManifestPath}`);
  process.exit(1);
}
mkdirSync(mcpAppsHtmlOutputDir, { recursive: true });
for (const [fileName, expectedSha256] of expectedMcpAppHtmlFiles) {
  const srcFile = resolve(mcpAppsHtmlSourceDir, fileName);
  if (!existsSync(srcFile) || statSync(srcFile).size === 0) {
    console.error(`  ERROR: missing or empty Scout MCP App HTML asset: ${srcFile}`);
    console.error("  Run: bun packages/cli/src/mcp/apps/build-apps.ts");
    process.exit(1);
  }
  const actualSha256 = createHash("sha256").update(readFileSync(srcFile, "utf8"), "utf8").digest("hex");
  if (actualSha256 !== expectedSha256) {
    console.error(`  ERROR: Scout MCP App HTML asset "${fileName}" digest mismatch (expected ${expectedSha256}, got ${actualSha256}).`);
    console.error("  Run: bun packages/cli/src/mcp/apps/build-apps.ts");
    process.exit(1);
  }
  copyFileSync(srcFile, resolve(mcpAppsHtmlOutputDir, fileName));
}
console.log(`  copied and verified ${expectedMcpAppHtmlFiles.length} MCP App HTML assets -> ${mcpAppsHtmlOutputDir}`);

// Like the other MCP Apps, the board resource must work from the packed CLI.
await import("../../board-app/build.mjs");
const boardHtml = resolve(repoRoot, "packages/board-app/dist/board-view.html");
copyFileSync(boardHtml, resolve(outputDirectory, "board-view.html"));
const boardBackend = resolve(outputDirectory, "board-app.mjs");
// Keep the SDK out of the CLI entrypoint: default MCP and unrelated commands
// should not parse or initialize it.
const boardResult = spawnSync("bun", [
  "build", resolve(repoRoot, "packages/board-app/lib/app-server.mjs"),
  "--target=node", "--outfile", boardBackend,
], { cwd: packageDirectory, stdio: "inherit" });
if ((boardResult.status ?? 1) !== 0) process.exit(boardResult.status ?? 1);
copyFileSync(resolve(repoRoot, "packages/board-app/LICENSE"), resolve(outputDirectory, "board-app.LICENSE"));
copyFileSync(resolve(repoRoot, "packages/board-app/src/assets/OFL.txt"), resolve(outputDirectory, "board-app-fonts.OFL.txt"));

const statuslineResult = spawnSync(
  "bun",
  ["build", statuslineEntryFile, "--target=bun", "--format=esm", "--outfile", statuslineOutput, REFLECT_METADATA_BANNER],
  { cwd: packageDirectory, stdio: "inherit" },
);

if ((statuslineResult.status ?? 1) !== 0) {
  process.exit(statuslineResult.status ?? 1);
}


rmSync(nodeOutputDirectory, { recursive: true, force: true });
mkdirSync(nodeOutputDirectory, { recursive: true });
const nodeResult = spawnSync(
  "bun",
  [
    "build",
    nodeEntryFile,
    "--target=node",
    "--format=esm",
    "--splitting",
    "--entry-naming=main.mjs",
    "--chunk-naming=chunk-[name]-[hash].mjs",
    "--outdir",
    nodeOutputDirectory,
    REFLECT_METADATA_BANNER,
  ],
  { cwd: packageDirectory, stdio: "inherit" },
);

if ((nodeResult.status ?? 1) !== 0) {
  process.exit(nodeResult.status ?? 1);
}

if (!buildAndPackageScoutd()) {
  process.exit(1);
}

// Package the standalone session-indexing worker beside the CLI.
if (!bundleScoutKnowledgeIndexChildBun(repoRoot, knowledgeIndexChildOutput)) {
  process.exit(1);
}

if (!bundleRuntimeEntrypoints(repoRoot, runtimeOutputDirectory)) {
  process.exit(1);
}

// Ship the drizzle managed-migration folder (baseline + journal) with the
// package. resolveControlPlaneDrizzleMigrationsFolder() probes ../drizzle and
// ./drizzle around each bundle, so this one dist/drizzle copy serves both
// dist/main.mjs and the dist/runtime/*.mjs daemon bundles; without it the
// packaged CLI silently skips managed migrations.
const drizzleSourceDirectory = resolve(repoRoot, "packages", "runtime", "drizzle");
const drizzleOutputDirectory = resolve(outputDirectory, "drizzle");
rmSync(drizzleOutputDirectory, { recursive: true, force: true });
cpSync(drizzleSourceDirectory, drizzleOutputDirectory, { recursive: true });
if (!existsSync(resolve(drizzleOutputDirectory, "meta", "_journal.json"))) {
  console.error("  ERROR: dist/drizzle copy is missing meta/_journal.json.");
  process.exit(1);
}
console.log(`  copied managed migrations -> ${drizzleOutputDirectory}`);

// Published npm installs receive scoutd via the platform optionalDependency
// (@openscout/scoutd-darwin-arm64), so npm pack / publish builds do not require
// compiling Rust or macOS codesigning. Local checkout builds still compile
// packages/cli/bin/scoutd when Rust is present unless OPENSCOUT_SKIP_SCOUTD=1.
function scoutdIsRequired() {
  if (process.env.OPENSCOUT_REQUIRE_SCOUTD === "1") return true;
  if (process.env.OPENSCOUT_SKIP_SCOUTD === "1") return false;
  return false;
}

function describeBinary(file) {
  const result = spawnSync("file", [file], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (result.stdout || result.stderr || "").trim();
}

function scoutdIsExpectedPackageBinary(file) {
  return describeBinary(file).includes("Mach-O 64-bit executable arm64");
}

function buildAndPackageScoutd() {
  if (process.env.OPENSCOUT_SKIP_SCOUTD === "1" && process.env.OPENSCOUT_REQUIRE_SCOUTD !== "1") {
    console.log("  skipping scoutd build (OPENSCOUT_SKIP_SCOUTD=1; shipped via @openscout/scoutd-darwin-arm64)");
    return true;
  }
  const required = scoutdIsRequired();
  const cargoScript = resolve(repoRoot, "scripts", "cargo.sh");

  console.log("  building scoutd (release)…");
  const build = spawnSync(
    "bash",
    [
      cargoScript,
      "build",
      "--release",
      "--manifest-path",
      resolve(repoRoot, "crates", "scoutd", "Cargo.toml"),
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        ...(buildManifest.commit ? { SCOUTD_GIT_SHA: buildManifest.commit } : {}),
      },
    },
  );

  if ((build.status ?? 1) !== 0) {
    // cargo.sh exits 127 when no cargo toolchain is found. A machine without
    // Rust can still package a prebuilt release binary (e.g. copied from
    // another build host); the format gate below still rejects wrong-arch
    // artifacts, so fall through to the shared validation/copy path.
    if (build.status === 127 && existsSync(scoutdReleaseBinary)) {
      console.warn("  WARN: cargo not found; packaging existing target/release/scoutd instead.");
    } else {
      const message =
        build.status === 127
          ? "cargo not found; cannot build the scoutd broker service binary"
          : `scoutd build failed (exit ${build.status ?? "unknown"})`;
      if (required) {
        console.error(`  ERROR: ${message}.`);
        console.error("  Publishing without scoutd would ship a broken broker service.");
        console.error("  Install Rust (https://rustup.rs) or set CARGO=/path/to/cargo, then retry.");
        return false;
      }
      console.warn(`  WARN: ${message}; skipping scoutd packaging (dev build).`);
      console.warn("  The broker service will not work from an npm install built this way.");
      return true;
    }
  }

  if (!existsSync(scoutdReleaseBinary)) {
    console.error(`  ERROR: scoutd build reported success but ${scoutdReleaseBinary} is missing.`);
    return !required;
  }

  if (!scoutdIsExpectedPackageBinary(scoutdReleaseBinary)) {
    const description = describeBinary(scoutdReleaseBinary) || "unknown binary format";
    const message = `scoutd package binary must be a macOS arm64 Mach-O (the current Apple Silicon release artifact), got: ${description}`;
    if (required) {
      console.error(`  ERROR: ${message}.`);
      console.error("  Publishing this binary would ship the wrong native executable for the current package.");
      return false;
    }
    console.warn(`  WARN: ${message}; skipping scoutd packaging (dev build).`);
    rmSync(scoutdPackagedBinary, { force: true });
    return true;
  }

  // NOTE/STOPGAP: we copy the host-built darwin-arm64 binary straight into the
  // package. Apple Silicon macOS is the first-class release path today. If
  // platform support expands, select first-class prebuilts per {os, cpu}
  // instead of accepting mismatched binaries or source-build fallbacks.
  // Stage, sign, then rename over the packaged path. The live supervisor runs
  // this exact file; writing or re-signing it in place rewrites the running
  // image, and the kernel SIGKILLs scoutd ("Code Signature Invalid"), taking
  // the broker, web server and every open lane down with it.
  const signatureRequired = required || process.env.OPENSCOUT_REQUIRE_SCOUTD_SIGN === "1";
  const staged = stageScoutd({
    sourceBinary: scoutdReleaseBinary,
    packagedBinary: scoutdPackagedBinary,
    requireSignature: signatureRequired,
    allowDowngrade:
      (process.env.OPENSCOUT_SCOUTD_SIGN_IDENTITY || process.env.OPENSCOUT_SIGN_IDENTITY) === "-" ||
      process.env.OPENSCOUT_SKIP_SCOUTD_SIGN === "1" ||
      process.env.SKIP_SIGN === "1",
    sign: (stagedBinary) => {
      const result = spawnSync("bash", [scoutdSignScript, scoutdReleaseBinary, stagedBinary], {
        cwd: repoRoot, stdio: "inherit",
      });
      const signed = (result.status ?? 1) === 0;
      if (!signed) {
        if (signatureRequired) console.error("  ERROR: scoutd signing failed.");
        else console.warn("  WARN: scoutd signing failed; continuing because this is a dev build.");
      }
      return signed;
    },
  });
  if (!staged) return false;
  const sizeMb = (statSync(scoutdPackagedBinary).size / (1024 * 1024)).toFixed(1);
  console.log(`  packaged scoutd -> ${scoutdPackagedBinary} (${sizeMb} MB, darwin-arm64)`);
  return true;
}

const pairingRuntimeControllerEntry = resolve(repoRoot, "packages", "pairing", "src", "pairing-runtime-controller.ts");
const pairingRuntimeControllerResult = spawnSync(
  "bun",
  ["build", pairingRuntimeControllerEntry, "--target=bun", "--format=esm", "--outfile", pairingRuntimeControllerOutput, REFLECT_METADATA_BANNER],
  { cwd: packageDirectory, stdio: "inherit" },
);

if ((pairingRuntimeControllerResult.status ?? 1) !== 0) {
  process.exit(pairingRuntimeControllerResult.status ?? 1);
}

// The mobile reader is a sibling of each bundle that can serve phone reads.
for (const directory of [outputDirectory, nodeOutputDirectory]) {
  const result = spawnSync("bun", ["build",
    resolve(repoRoot, "packages/pairing/src/db/mobile-read-worker-entry.ts"),
    "--target=bun", "--format=esm", "--outfile",
    resolve(directory, "mobile-read-worker-entry.js"), REFLECT_METADATA_BANNER,
  ], { cwd: packageDirectory, stdio: "inherit" });
  if ((result.status ?? 1) !== 0 || !verifyBundleStaticChecks(resolve(directory, "mobile-read-worker-entry.js"))) {
    process.exit(result.status || 1);
  }
}

// bun names the node entry after its source file (node-main.mjs); rename to main.mjs
const bunOutput = resolve(outputDirectory, "main.js");
if (existsSync(bunOutput) && bunOutput !== outputFile) {
  renameSync(bunOutput, outputFile);
}
const nodeBuiltOutput = existsSync(resolve(nodeOutputDirectory, "node-main.mjs"))
  ? resolve(nodeOutputDirectory, "node-main.mjs")
  : resolve(nodeOutputDirectory, "node-main.js");
if (existsSync(nodeBuiltOutput) && nodeBuiltOutput !== nodeOutputFile) {
  renameSync(nodeBuiltOutput, nodeOutputFile);
}

function normalizeBunExecutable(path) {
  const built = readFileSync(path, "utf8");
  const normalized = built
    .replace(/^#![^\n]*\n/, "")
    .replace(/^\/\/ @bun\n/, "");

  writeFileSync(path, `#!/usr/bin/env bun\n${normalized}`);
  chmodSync(path, 0o755);
}

function normalizeNodeExecutable(path) {
  const built = readFileSync(path, "utf8");
  const normalized = built
    .replace(/^#![^\n]*\n/, "")
    .replace(/^\/\/ @bun\n/, "");

  writeFileSync(path, `#!/usr/bin/env node\n${normalized}`);
  chmodSync(path, 0o755);
}

normalizeBunExecutable(outputFile);
normalizeBunExecutable(statuslineOutput);
normalizeNodeExecutable(nodeOutputFile);

const chunkBundles = [
  ...readdirSync(outputDirectory)
    .filter((name) => name.startsWith("chunk-") && name.endsWith(".mjs"))
    .map((name) => resolve(outputDirectory, name)),
  ...readdirSync(nodeOutputDirectory)
    .filter((name) => name.startsWith("chunk-") && name.endsWith(".mjs"))
    .map((name) => resolve(nodeOutputDirectory, name)),
];

for (const built of [outputFile, statuslineOutput, nodeOutputFile, pairingRuntimeControllerOutput, ...chunkBundles]) {
  if (!verifyBundleStaticChecks(built)) {
    process.exit(1);
  }
}

writeFileSync(buildManifestOutput, `${JSON.stringify(buildManifest, null, 2)}\n`);

rmSync(backupOutputDirectory, { recursive: true, force: true });
if (existsSync(finalOutputDirectory)) {
  renameSync(finalOutputDirectory, backupOutputDirectory);
}
try {
  renameSync(outputDirectory, finalOutputDirectory);
  swappedIntoPlace = true;
} catch (error) {
  if (!existsSync(finalOutputDirectory) && existsSync(backupOutputDirectory)) {
    renameSync(backupOutputDirectory, finalOutputDirectory);
  }
  throw error;
}
rmSync(backupOutputDirectory, { recursive: true, force: true });
console.log(`  wrote build identity -> ${resolve(finalOutputDirectory, "build-manifest.json")}`);
