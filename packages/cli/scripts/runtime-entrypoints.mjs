import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { REFLECT_METADATA_BANNER, verifyBundleStaticChecks } from "../../../scripts/bundle-core.mjs";

/**
 * Build installed runtime entrypoints together with their sibling workers.
 * Uses code-splitting + minification across the Bun daemon entrypoints so
 * all of them share one deduplicated runtime graph.
 */
export function bundleRuntimeEntrypoints(repoRoot, outputDirectory) {
  rmSync(outputDirectory, { recursive: true, force: true });
  mkdirSync(outputDirectory, { recursive: true });
  const sharedBunSources = [
    "base-daemon.ts",
    "broker-daemon.ts",
    "room-listening-daemon.ts",
    "broker-process-manager.ts",
    "mesh-discover.ts",
  ].map((file) => resolve(repoRoot, "packages", "runtime", "src", file));

  const sharedResult = spawnSync("bun", [
    "build",
    ...sharedBunSources,
    "--target=bun",
    "--format=esm",
    "--splitting",
    "--minify",
    "--external=varlock",
    "--entry-naming=[name].mjs",
    "--chunk-naming=chunk-runtime-[name]-[hash].mjs",
    "--outdir",
    outputDirectory,
    REFLECT_METADATA_BANNER,
  ], { cwd: repoRoot, stdio: "inherit" });
  if ((sharedResult.status ?? 1) !== 0) return false;

  for (const name of readdirSync(outputDirectory)) {
    if (!name.endsWith(".mjs")) continue;
    if (!verifyBundleStaticChecks(resolve(outputDirectory, name))) return false;
  }

  const standaloneWorkers = [
    // BrokerHealthResponder and SqliteWalCheckpointer resolve these sibling names from the broker bundle.
    ["health responder worker", "broker-health-responder-worker-entry.ts", "broker-health-responder-worker-entry.js"],
    ["OpenCode reader worker", "opencode-reader-worker-entry.ts", "opencode-reader-worker-entry.js"],
    ["WAL checkpointer worker", "sqlite-wal-checkpointer-worker-entry.ts", "sqlite-wal-checkpointer-worker-entry.js"],
  ];
  for (const [label, source, output] of standaloneWorkers) {
    const entryFile = resolve(repoRoot, "packages", "runtime", "src", source);
    const outputFile = resolve(outputDirectory, output);
    const result = spawnSync("bun", [
      "build", entryFile, "--target=bun", "--format=esm", "--minify", "--outfile", outputFile, REFLECT_METADATA_BANNER,
    ], { cwd: repoRoot, stdio: "inherit" });
    if ((result.status ?? 1) !== 0 || !verifyBundleStaticChecks(outputFile)) return false;
    console.log(`  bundled runtime ${label} -> ${outputFile}`);
  }

  return existsSync(resolve(outputDirectory, "broker-daemon.mjs"));
}
