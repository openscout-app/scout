#!/usr/bin/env node
/**
 * One-step operator entry point for hosted npm publication of Scout packages.
 *
 * Fetches canonical public main, verifies all lockstep version sources on that
 * exact commit, creates/verifies the annotated vX.Y.Z tag on origin (pushing by
 * immutable tag object ID), dispatches release-package-npm.yml for GitHub OIDC
 * provenance publication, and watches the exact dispatched workflow run.
 *
 * Never bumps versions or modifies tracked files in the working tree.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

export const CANONICAL_REPOSITORY = "https://github.com/openscout-app/scout";
export const CANONICAL_GITHUB_REPOSITORY = "openscout-app/scout";
export const RELEASE_WORKFLOW = "release-package-npm.yml";

export const PUBLIC_PACKAGES = [
  { dir: "packages/protocol", name: "@openscout/protocol" },
  { dir: "packages/agent-sessions", name: "@openscout/agent-sessions" },
  { dir: "packages/runtime", name: "@openscout/runtime" },
  { dir: "packages/pairing", name: "@openscout/pairing" },
  { dir: "packages/cli", name: "@openscout/scout" },
];

export const VERSION_MANIFESTS = [
  ".",
  "packages/agent-sessions",
  "packages/cli",
  "packages/protocol",
  "packages/runtime",
  "packages/session-trace",
  "packages/pairing",
];

const APP_VERSION_SOURCE = "packages/cli/src/lib/shared/product.ts";
const DOCS_VERSION_SOURCE = "docs.json";
const REGISTRY_SERVER_SOURCE = "packages/cli/server.json";
const LOCKFILE_SOURCE = "bun.lock";
const APP_VERSION_PATTERN =
  /export const SCOUT_APP_VERSION = (?:process\.env\.SCOUT_APP_VERSION\?\.trim\(\) \|\| )?"([^"]+)";/;

export function usage() {
  return [
    "Usage:",
    "  bun run publish:npm [version] [options]",
    "  node scripts/publish-npm.mjs [version] [options]",
    "",
    "Publishes the already-versioned tip of openscout-app/scout main to npm",
    "via the hosted release-package-npm.yml workflow (with OIDC provenance).",
    "",
    "Arguments:",
    "  version                Optional version to verify (defaults to origin/main package.json).",
    "",
    "Options:",
    "  --dry-run              Verify origin/main, tag state, and gh auth without mutating.",
    "  -y, --yes              Skip interactive confirmation prompt.",
    "  --no-watch             Return right after dispatching the GitHub Actions run.",
    "  --remote <name>        Git remote pointing at openscout-app/scout (default: origin).",
    "  --recovery-run-id <id> Optional prior failed workflow run ID for OIDC recovery.",
    "  -h, --help             Show this help text.",
    "",
  ].join("\n");
}

export function normalizeGithubRemote(remote) {
  return remote
    .trim()
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "");
}

export function resolveNpmTag(version) {
  if (/^\d+\.\d+\.\d+$/.test(version)) return "latest";
  if (/^\d+\.\d+\.\d+-dev\.(0|[1-9]\d*)$/.test(version)) return "dev";
  throw new Error(
    `Invalid release version "${version}". Expected X.Y.Z (latest) or X.Y.Z-dev.N (dev).`,
  );
}

export function assertMinimumReleaseVersion(version) {
  const [major, minor, patch] = version.split("-")[0].split(".").map(Number);
  if (major === 0 && (minor < 2 || (minor === 2 && patch < 91))) {
    throw new Error(`release-package-npm.yml publishes v0.2.91 or later, got v${version}.`);
  }
}

export function parseArgs(argv) {
  const options = {
    version: null,
    dryRun: false,
    yes: false,
    watch: true,
    remote: "origin",
    recoveryRunId: "",
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "-y" || arg === "--yes") options.yes = true;
    else if (arg === "--no-watch") options.watch = false;
    else if (arg === "--remote") {
      options.remote = argv[++index] ?? "";
    } else if (arg.startsWith("--remote=")) {
      options.remote = arg.slice("--remote=".length);
    } else if (arg === "--recovery-run-id") {
      options.recoveryRunId = argv[++index] ?? "";
    } else if (arg.startsWith("--recovery-run-id=")) {
      options.recoveryRunId = arg.slice("--recovery-run-id=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unsupported option: ${arg}`);
    } else if (options.version) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    } else {
      options.version = arg.replace(/^v/, "");
    }
  }

  if (!options.remote.trim()) {
    throw new Error("--remote requires a non-empty remote name.");
  }
  if (options.recoveryRunId && !/^[1-9]\d*$/.test(options.recoveryRunId)) {
    throw new Error(`--recovery-run-id must be a positive integer, got "${options.recoveryRunId}".`);
  }
  if (options.version) {
    resolveNpmTag(options.version);
    assertMinimumReleaseVersion(options.version);
  }
  return options;
}

function capture(command, args, cwd = repoRoot) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function spawnCapture(command, args, cwd = repoRoot) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runInherited(command, args, cwd = repoRoot) {
  const label = [command, ...args].join(" ");
  console.log(`\n$ ${label}`);
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if ((result.status ?? 1) !== 0) {
    throw new Error(`${label} exited with status ${result.status}`);
  }
}

export function assertCanonicalRemoteUrls(remote, fetchUrls, pushUrls) {
  const nonEmptyFetch = fetchUrls.map((url) => url.trim()).filter(Boolean);
  const nonEmptyPush = pushUrls.map((url) => url.trim()).filter(Boolean);
  if (nonEmptyFetch.length === 0) {
    throw new Error(`Remote "${remote}" has no configured fetch URL.`);
  }
  if (nonEmptyPush.length === 0) {
    throw new Error(`Remote "${remote}" has no configured push URL.`);
  }
  for (const url of nonEmptyFetch) {
    if (normalizeGithubRemote(url) !== CANONICAL_REPOSITORY) {
      throw new Error(
        `Remote "${remote}" fetch URL does not match canonical repository ${CANONICAL_REPOSITORY}.`,
      );
    }
  }
  for (const url of nonEmptyPush) {
    if (normalizeGithubRemote(url) !== CANONICAL_REPOSITORY) {
      throw new Error(
        `Remote "${remote}" push URL does not match canonical repository ${CANONICAL_REPOSITORY}.`,
      );
    }
  }
}

function verifyCanonicalRemote(remote, cwd) {
  const fetchUrls = capture("git", ["remote", "get-url", "--all", remote], cwd).split(/\r?\n/);
  const pushUrls = capture("git", ["remote", "get-url", "--push", "--all", remote], cwd).split(/\r?\n/);
  assertCanonicalRemoteUrls(remote, fetchUrls, pushUrls);
}

export function extractLockfileWorkspaceVersion(contents, relativePath) {
  const marker = `    "${relativePath}": {`;
  const start = contents.indexOf(marker);
  if (start < 0) throw new Error(`Could not find ${relativePath} in ${LOCKFILE_SOURCE}.`);
  const nextWorkspace = contents.indexOf('\n    "', start + marker.length);
  const block = contents.slice(start, nextWorkspace >= 0 ? nextWorkspace : contents.length);
  const version = block.match(/"version"\s*:\s*"([^"]+)"/)?.[1];
  if (!version) throw new Error(`Could not read ${relativePath} version from ${LOCKFILE_SOURCE}.`);
  return version;
}

export function verifyRefLockstep(readFileAtRef, version) {
  const readJson = (relativePath) => JSON.parse(readFileAtRef(relativePath));
  const drift = [];

  for (const relativeDir of VERSION_MANIFESTS) {
    const manifestPath = relativeDir === "." ? "package.json" : `${relativeDir}/package.json`;
    const found = readJson(manifestPath).version;
    if (found !== version) drift.push(`${manifestPath}=${found}`);
  }

  const appContents = readFileAtRef(APP_VERSION_SOURCE);
  const appMatch = APP_VERSION_PATTERN.exec(appContents);
  if (!appMatch) {
    throw new Error(`Could not read SCOUT_APP_VERSION from ${APP_VERSION_SOURCE}.`);
  }
  if (appMatch[1] !== version) drift.push(`${APP_VERSION_SOURCE}=${appMatch[1]}`);

  const docsVersion = readJson(DOCS_VERSION_SOURCE).version;
  if (docsVersion !== version) drift.push(`${DOCS_VERSION_SOURCE}=${docsVersion}`);

  const server = readJson(REGISTRY_SERVER_SOURCE);
  const scoutPkg = server.packages?.find((entry) => entry.identifier === "@openscout/scout");
  if (server.version !== version) drift.push(`${REGISTRY_SERVER_SOURCE}=${server.version}`);
  if (scoutPkg?.version !== version) {
    drift.push(`${REGISTRY_SERVER_SOURCE}:@openscout/scout=${scoutPkg?.version}`);
  }

  const lockContents = readFileAtRef(LOCKFILE_SOURCE);
  for (const relativeDir of VERSION_MANIFESTS.filter((entry) => entry !== ".")) {
    const found = extractLockfileWorkspaceVersion(lockContents, relativeDir);
    if (found !== version) drift.push(`${LOCKFILE_SOURCE}:${relativeDir}=${found}`);
  }

  if (drift.length > 0) {
    throw new Error(
      `Release sources on main are not in lockstep at ${version}: ${drift.join(", ")}`,
    );
  }

  for (const pkg of PUBLIC_PACKAGES) {
    const manifest = readJson(`${pkg.dir}/package.json`);
    if (manifest.name !== pkg.name || manifest.version !== version) {
      throw new Error(
        `Published package mismatch in ${pkg.dir}: expected ${pkg.name}@${version}, got ${manifest.name}@${manifest.version}`,
      );
    }
  }
}

export function parseLsRemoteTagCommit(stdout, tag) {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let peeled = null;
  let direct = null;
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    else if (ref === `refs/tags/${tag}`) direct = sha;
  }
  return peeled ?? direct;
}

function getLocalTagState(tag, cwd) {
  const oidRes = spawnCapture("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], cwd);
  if (oidRes.status !== 0) return null;
  const oid = oidRes.stdout.trim();
  if (!oid) return null;
  const commitRes = spawnCapture("git", ["rev-parse", "--verify", "--quiet", `${oid}^{commit}`], cwd);
  if (commitRes.status !== 0) {
    throw new Error(`Local tag ${tag} (${oid.slice(0, 8)}) does not resolve to a commit.`);
  }
  const commit = commitRes.stdout.trim();
  if (!commit) {
    throw new Error(`Local tag ${tag} (${oid.slice(0, 8)}) did not yield a commit SHA.`);
  }
  return { oid, commit };
}

function getRemoteTagCommit(remote, tag, cwd) {
  const res = spawnCapture(
    "git",
    ["ls-remote", "--tags", remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
    cwd,
  );
  if (res.status !== 0) {
    throw new Error(`Could not inspect remote tags on ${remote}: ${res.stderr.trim()}`);
  }
  return parseLsRemoteTagCommit(res.stdout, tag);
}

function assertMatchingTagState(remote, tag, targetSha, cwd) {
  const shortSha = targetSha.slice(0, 8);
  const localTag = getLocalTagState(tag, cwd);
  const remoteTagSha = getRemoteTagCommit(remote, tag, cwd);
  if (remoteTagSha && remoteTagSha !== targetSha) {
    throw new Error(
      `Remote tag ${tag} already exists on ${remote} at ${remoteTagSha.slice(0, 8)}, not ${shortSha}. Refusing to overwrite.`,
    );
  }
  if (localTag && localTag.commit !== targetSha) {
    throw new Error(
      `Local tag ${tag} already exists at ${localTag.commit.slice(0, 8)}, not ${shortSha}. Delete or inspect the local tag before publishing.`,
    );
  }
  return { localTag, remoteTagSha };
}

function fetchRemoteMainSha(remote, cwd) {
  capture("git", ["fetch", "--no-tags", remote, "refs/heads/main"], cwd);
  return capture("git", ["rev-parse", "FETCH_HEAD^{commit}"], cwd);
}

function checkGhAuth(cwd) {
  const res = spawnCapture("gh", ["auth", "status"], cwd);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(
      `GitHub CLI is not authenticated. Run "gh auth login" first.${detail ? `\n${detail}` : ""}`,
    );
  }
}

export function parseDispatchedRunUrl(output) {
  const pattern = new RegExp(
    `https://github\\.com/${CANONICAL_GITHUB_REPOSITORY}/actions/runs/(\\d+)`,
    "g",
  );
  const matches = [...output.matchAll(pattern)];
  const uniqueIds = [...new Set(matches.map((match) => match[1]))];
  if (uniqueIds.length === 0) return null;
  if (uniqueIds.length > 1) {
    throw new Error(
      `Workflow dispatch output referenced multiple run IDs (${uniqueIds.join(", ")}); refusing to guess.`,
    );
  }
  const databaseId = uniqueIds[0];
  return {
    databaseId,
    url: `https://github.com/${CANONICAL_GITHUB_REPOSITORY}/actions/runs/${databaseId}`,
  };
}

function dispatchWorkflow(dispatchArgs, cwd) {
  const label = ["gh", ...dispatchArgs].join(" ");
  console.log(`\n$ ${label}`);
  const result = spawnCapture("gh", dispatchArgs, cwd);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if ((result.status ?? 1) !== 0) {
    throw new Error(`${label} exited with status ${result.status}`);
  }
  return parseDispatchedRunUrl(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
}

async function confirmPublish(promptText) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(promptText)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export async function main(argv = process.argv.slice(2), cwd = repoRoot) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return;
  }

  verifyCanonicalRemote(options.remote, cwd);

  console.log(`Fetching ${options.remote}/main...`);
  const targetSha = fetchRemoteMainSha(options.remote, cwd);
  const shortSha = targetSha.slice(0, 8);
  const commitSubject = capture("git", ["show", "-s", "--format=%s", targetSha], cwd);

  const readFileAtRef = (relativePath) => capture("git", ["show", `${targetSha}:${relativePath}`], cwd);
  const mainVersion = JSON.parse(readFileAtRef("package.json")).version;
  const version = options.version ?? mainVersion;
  if (version !== mainVersion) {
    throw new Error(
      `Requested version ${version}, but ${options.remote}/main package.json is at ${mainVersion}. Merge the version bump PR first.`,
    );
  }

  const npmTag = resolveNpmTag(version);
  assertMinimumReleaseVersion(version);
  verifyRefLockstep(readFileAtRef, version);
  checkGhAuth(cwd);

  const tag = `v${version}`;
  const initialTags = assertMatchingTagState(options.remote, tag, targetSha, cwd);

  const tagAction = initialTags.remoteTagSha
    ? `reuse existing remote tag ${tag} at ${shortSha}`
    : initialTags.localTag
      ? `push existing local tag ${tag} (${initialTags.localTag.oid.slice(0, 8)} -> ${shortSha}) to ${options.remote}`
      : `create annotated tag ${tag} at ${shortSha} and push to ${options.remote}`;

  console.log("");
  console.log(`Scout npm publish plan`);
  console.log(`  Version:   ${version} (npm dist-tag: ${npmTag})`);
  console.log(`  Source:    ${options.remote}/main @ ${shortSha} — ${commitSubject}`);
  console.log(`  Tag:       ${tag} (${tagAction})`);
  console.log(`  Workflow:  ${RELEASE_WORKFLOW} (${CANONICAL_GITHUB_REPOSITORY}, OIDC provenance)`);
  if (options.recoveryRunId) {
    console.log(`  Recovery:  run #${options.recoveryRunId}`);
  }
  console.log(`  Packages:  ${PUBLIC_PACKAGES.map((pkg) => `${pkg.name}@${version}`).join(", ")}`);

  const dispatchArgs = [
    "workflow",
    "run",
    RELEASE_WORKFLOW,
    "--repo",
    CANONICAL_GITHUB_REPOSITORY,
    "--ref",
    "main",
    "-f",
    `tag=${tag}`,
    "-f",
    `npm_tag=${npmTag}`,
  ];
  if (options.recoveryRunId) {
    dispatchArgs.push("-f", `recovery_run_id=${options.recoveryRunId}`);
  }

  if (options.dryRun) {
    console.log("\nDry run passed (all 11 lockstep version sources verified). Commands that would run:");
    if (!initialTags.localTag) {
      console.log(`  git tag -a ${tag} ${targetSha} -m "Scout ${version}"`);
    }
    if (!initialTags.remoteTagSha) {
      const pushRef = initialTags.localTag ? `${initialTags.localTag.oid}:refs/tags/${tag}` : `<tag-oid>:refs/tags/${tag}`;
      console.log(`  git push --no-follow-tags ${options.remote} ${pushRef}`);
    }
    console.log(`  gh ${dispatchArgs.join(" ")}`);
    return;
  }

  if (!options.yes) {
    if (!process.stdin.isTTY) {
      throw new Error("Non-interactive terminal: re-run with --yes to publish, or --dry-run to preview.");
    }
    console.log("");
    const ok = await confirmPublish(`Publish Scout ${tag} to npm "${npmTag}" via GitHub Actions? [y/N] `);
    if (!ok) {
      console.log("Aborted. Nothing was tagged or dispatched.");
      return;
    }
  }

  // Re-verify remote URLs, remote main, and both local and remote tag state before any mutation.
  verifyCanonicalRemote(options.remote, cwd);
  const currentMainSha = fetchRemoteMainSha(options.remote, cwd);
  if (currentMainSha !== targetSha) {
    throw new Error(
      `${options.remote}/main moved from ${shortSha} to ${currentMainSha.slice(0, 8)} before publish. Re-run to inspect the new tip.`,
    );
  }
  const preMutationTags = assertMatchingTagState(options.remote, tag, targetSha, cwd);

  let verifiedLocalTag = preMutationTags.localTag;
  if (!verifiedLocalTag) {
    runInherited("git", ["tag", "-a", tag, targetSha, "-m", `Scout ${version}`], cwd);
    verifiedLocalTag = getLocalTagState(tag, cwd);
    if (!verifiedLocalTag || verifiedLocalTag.commit !== targetSha) {
      throw new Error(
        `Created tag ${tag} did not resolve to ${shortSha}; refusing to push.`,
      );
    }
  }

  // Push by verified immutable tag object ID so a concurrent local ref change cannot redirect the push.
  if (!preMutationTags.remoteTagSha) {
    runInherited(
      "git",
      ["push", "--no-follow-tags", options.remote, `${verifiedLocalTag.oid}:refs/tags/${tag}`],
      cwd,
    );
  }

  // Confirm remote tag and remote main still match targetSha before workflow dispatch.
  const verifiedRemoteTagSha = getRemoteTagCommit(options.remote, tag, cwd);
  if (verifiedRemoteTagSha !== targetSha) {
    throw new Error(
      `Remote tag ${tag} on ${options.remote} resolved to ${verifiedRemoteTagSha ?? "missing"} instead of ${shortSha}; refusing workflow dispatch.`,
    );
  }
  const preDispatchMainSha = fetchRemoteMainSha(options.remote, cwd);
  if (preDispatchMainSha !== targetSha) {
    throw new Error(
      `${options.remote}/main moved from ${shortSha} to ${preDispatchMainSha.slice(0, 8)} after tagging; refusing workflow dispatch.`,
    );
  }

  const actionsUrl = `https://github.com/${CANONICAL_GITHUB_REPOSITORY}/actions/workflows/${RELEASE_WORKFLOW}`;
  const run = dispatchWorkflow(dispatchArgs, cwd);
  if (!run) {
    if (options.watch) {
      throw new Error(
        `Dispatched ${RELEASE_WORKFLOW} for ${tag}, but gh did not return a workflow run URL to watch. Inspect ${actionsUrl} before retrying (do not re-dispatch if a run already started).`,
      );
    }
    console.log(`Dispatched ${RELEASE_WORKFLOW} for ${tag}. Check status at:\n  ${actionsUrl}`);
    return;
  }

  console.log(`Workflow run: ${run.url}`);
  if (!options.watch) {
    console.log(`Watch anytime with:\n  gh run watch ${run.databaseId} --repo ${CANONICAL_GITHUB_REPOSITORY}`);
    return;
  }

  runInherited(
    "gh",
    ["run", "watch", run.databaseId, "--repo", CANONICAL_GITHUB_REPOSITORY, "--exit-status"],
    cwd,
  );
  console.log(`\nPublished Scout ${tag} (${npmTag}) with OIDC provenance: ${run.url}`);
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
