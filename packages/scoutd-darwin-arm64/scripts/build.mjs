#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageScoutd } from "../../cli/scripts/stage-scoutd.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(scriptDirectory, "..");
const repoRoot = resolve(packageDirectory, "..", "..");
const cargoManifest = resolve(repoRoot, "crates", "scoutd", "Cargo.toml");
const cargoScript = resolve(repoRoot, "scripts", "cargo.sh");
const scoutdSignScript = resolve(repoRoot, "scripts", "sign-scoutd.sh");
const scoutdReleaseBinary = resolve(repoRoot, "target", "release", "scoutd");
const scoutdPackagedBinary = resolve(packageDirectory, "bin", "scoutd");

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(resolve(packageDirectory, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !pkg.version.trim()) {
    throw new Error("packages/scoutd-darwin-arm64/package.json is missing version");
  }
  return pkg.version.trim();
}

function readCargoVersion() {
  const cargoToml = readFileSync(cargoManifest, "utf8");
  const packageSection = cargoToml.slice(cargoToml.indexOf("[package]"));
  const match = /^version\s*=\s*"([^"]+)"/m.exec(packageSection);
  if (!match) {
    throw new Error(`Could not read [package].version from ${cargoManifest}`);
  }
  return match[1];
}

function gitCommit() {
  const result = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return (result.status ?? 1) === 0 ? result.stdout.trim() || null : null;
}

function describeBinary(file) {
  const result = spawnSync("file", [file], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return (result.stdout || result.stderr || "").trim();
}

const packageVersion = readPackageVersion();
const cargoVersion = readCargoVersion();
if (packageVersion !== cargoVersion) {
  console.error(
    `ERROR: @openscout/scoutd-darwin-arm64 version (${packageVersion}) must match crates/scoutd/Cargo.toml (${cargoVersion}).`,
  );
  process.exit(1);
}

console.log(`Building @openscout/scoutd-darwin-arm64@${packageVersion}…`);
const commit = gitCommit();
const build = spawnSync(
  "bash",
  [cargoScript, "build", "--release", "--manifest-path", cargoManifest],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      ...(commit ? { SCOUTD_GIT_SHA: commit } : {}),
    },
  },
);

if ((build.status ?? 1) !== 0) {
  process.exit(build.status ?? 1);
}

if (!existsSync(scoutdReleaseBinary)) {
  console.error(`ERROR: scoutd build succeeded but ${scoutdReleaseBinary} is missing.`);
  process.exit(1);
}

const description = describeBinary(scoutdReleaseBinary) || "unknown binary format";
if (!description.includes("Mach-O 64-bit executable arm64")) {
  console.error(
    `ERROR: @openscout/scoutd-darwin-arm64 requires a macOS arm64 Mach-O binary, got: ${description}`,
  );
  process.exit(1);
}

const requireSignature = process.env.OPENSCOUT_REQUIRE_SCOUTD_SIGN === "1";
const staged = stageScoutd({
  sourceBinary: scoutdReleaseBinary,
  packagedBinary: scoutdPackagedBinary,
  requireSignature,
  allowDowngrade:
    (process.env.OPENSCOUT_SCOUTD_SIGN_IDENTITY || process.env.OPENSCOUT_SIGN_IDENTITY) === "-" ||
    process.env.OPENSCOUT_SKIP_SCOUTD_SIGN === "1" ||
    process.env.SKIP_SIGN === "1",
  sign: (stagedBinary) => {
    const result = spawnSync("bash", [scoutdSignScript, scoutdReleaseBinary, stagedBinary], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    return (result.status ?? 1) === 0;
  },
});

if (!staged) {
  process.exit(1);
}

const sizeMb = (statSync(scoutdPackagedBinary).size / (1024 * 1024)).toFixed(1);
console.log(`  packaged scoutd -> ${scoutdPackagedBinary} (${sizeMb} MB, darwin-arm64)`);
