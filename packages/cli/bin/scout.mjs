#!/usr/bin/env node

import { enforceBunVersion } from "./bun-preflight.mjs";
enforceBunVersion();

import { constants, existsSync, readFileSync, accessSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { applyInstanceFlag, hasVersionDriftFlag, parseScoutArgv, preflightLifecycle, QUICK_LINKS, validateVersionArgs, VERSION_HELP } from "./lifecycle-preflight.mjs";

const binDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(binDir, "..");
const scoutBin = resolve(binDir, "scout");
if (!process.env.SCOUT_CLI_BIN && existsSync(scoutBin)) {
  process.env.SCOUT_CLI_BIN = scoutBin;
}
const bunDistEntry = resolve(binDir, "../dist/main.mjs");
const bunStatuslineEntry = resolve(binDir, "../dist/statusline.mjs");
const nodeDistEntry = resolve(binDir, "../dist/node/main.mjs");
const nodeStatuslineEntry = resolve(binDir, "../dist/node/statusline.mjs");
const packageJsonPath = resolve(binDir, "../package.json");

const packageVersion = readPackageVersion();
if (packageVersion) {
  process.env.SCOUT_APP_VERSION = packageVersion;
}

try {
  applyInstanceFlag(process);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
await main();

// Persistent transports retain their natural lifecycle. Inspection commands
// explicitly drain and exit even if a runtime import retained live handles.
async function main() {
  const command = process.argv[2];
  try {
    const help = preflightLifecycle(process.argv.slice(2));
    if (help !== null) { console.log(help); return; }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const parsed = parseScoutArgv(process.argv.slice(2));
  if (parsed.versionRequested) {
    if (parsed.helpRequested) {
      if (parsed.outputMode === "json") {
        const version = resolveFastVersion();
        const flags = [
          { name: "--help", takesValue: false },
          { name: "-h", takesValue: false },
          { name: "--drift", takesValue: false },
          { name: "--json", takesValue: false },
          { name: "--instance", takesValue: true },
        ];
        const summary = "Print the Scout CLI version";
        const usage = "scout version [options]";
        const markdown = [
          `Usage: ${usage}`,
          "",
          summary,
          "",
          "Flags:",
          ...flags.map((flag) => `  ${flag.name}${flag.takesValue ? " <value>" : ""}`),
          "",
          "Detailed usage and examples: scout version --help",
        ].join("\n");
        process.stdout.write(`${JSON.stringify({
          schemaVersion: 1,
          version,
          name: "version",
          path: ["version"],
          provider: "builtin",
          summary,
          usage,
          flags,
          subcommands: {},
          markdown,
        })}\n`);
      } else {
        console.log(VERSION_HELP);
      }
      return;
    }
    try {
      validateVersionArgs(parsed);
    } catch (error) {
      console.error(`error: ${error.message}`);
      process.exit(1);
    }
    if (!hasVersionDriftFlag(parsed)) {
      if (parsed.outputMode === "json") {
        process.stdout.write(`${JSON.stringify(buildVersionInfo())}\n`);
      } else {
        process.stdout.write(`${resolveFastVersion()}\n`);
      }
      return;
    }
  }

  // Chat is a standalone HTTP client: do not load broker/setup entrypoints.
  // `scout chat connect` registers a hosted board with the local broker.
  if (command === "chat" && parsed.args[0] !== "connect") {
    await import(pathToFileURL(resolve(binDir, "../dist/chat.mjs")).href);
    return;
  }

  const wantsHelp = !command || command === "--help" || command === "-h" || command === "help";
  const wantsStatusline = command === "statusline" && process.argv[3] === "claude";
  const preferredHost = normalizeHost(process.env.OPENSCOUT_RUNTIME_HOST);
  const bunPath = preferredHost === "node" ? null : resolveBunExecutable();
  const shouldTryNode = preferredHost === "node" || !bunPath || wantsStatusline;

  if (shouldTryNode && preferredHost !== "bun") {
    const nodeEntry = wantsStatusline && existsSync(bunStatuslineEntry)
      ? bunStatuslineEntry
      : wantsStatusline
        ? nodeStatuslineEntry
        : nodeDistEntry;
    if (existsSync(nodeEntry)) {
      try {
        if (!bunPath) {
          process.env.OPENSCOUT_RUNTIME_HOST ??= "node";
        }
        await import(pathToFileURL(nodeEntry).href);
        await finishInspectionOutput();
        return;
      } catch (error) {
        if (preferredHost !== "node" && bunPath) {
          // A dev checkout can have a stale or incomplete dist/node bundle. Prefer
          // the known-good Bun CLI unless the caller explicitly requested Node.
        } else {
          if (wantsHelp) {
            process.stdout.write(renderNodeFallbackHelp(packageVersion));
            return;
          }
          console.error(describeNodeEntrypointFailure(error));
          process.exit(1);
        }
      }
    } else if (preferredHost === "node" && wantsHelp) {
      process.stdout.write(renderNodeFallbackHelp(packageVersion));
      return;
    }
  }

  if (bunPath) {
    const bunEntry = wantsStatusline ? bunStatuslineEntry : bunDistEntry;
    if (!existsSync(bunEntry)) {
      console.error(`Scout ${wantsStatusline ? "statusline" : "CLI"} Bun entry is missing. Reinstall @openscout/scout or rebuild the package.`);
      process.exit(1);
    }

    if (isCurrentRuntimeBun()) {
      await import(pathToFileURL(bunEntry).href);
      await finishInspectionOutput();
      return;
    }

    // Inspection needs the same drain/exit boundary when Node delegates to Bun.
    // Keep other command entrypoints and persistent transport lifecycles intact.
    const childEntry = isInspectionCommand() ? fileURLToPath(import.meta.url) : bunEntry;
    const result = spawnSync(bunPath, [childEntry, ...process.argv.slice(2)], {
      env: process.env,
      stdio: "inherit",
    });
    if (result.error) {
      console.error(`Scout could not run Bun at ${bunPath}: ${result.error.message}`);
      process.exit(1);
    }
    process.exit(result.status ?? (result.signal ? 1 : 0));
  }

  if (preferredHost === "bun") {
    console.error(
      "Scout was asked to use the Bun runtime, but Bun was not found.\n" +
      "Install Bun: curl -fsSL https://bun.sh/install | bash\n" +
      "Or unset OPENSCOUT_RUNTIME_HOST to allow the Node headless onboarding CLI when dist/node/main.mjs is built.\n\n" + QUICK_LINKS,
    );
    process.exit(1);
  }

  if (wantsHelp) {
    process.stdout.write(renderNodeFallbackHelp(packageVersion));
    return;
  }

  console.error(
    "Scout could not find Bun or a built Node headless entrypoint (dist/node/main.mjs).\n" +
    "Install Bun for the full CLI: curl -fsSL https://bun.sh/install | bash\n" +
    "Or build/reinstall @openscout/scout so the Node headless onboarding commands (init, config, setup, doctor, runtimes, service status) are available.\n\n" + QUICK_LINKS,
  );
  process.exit(1);

}

function isInspectionCommand() {
  const input = parseScoutArgv(process.argv.slice(2));
  const command = input.command === "relay" ? input.args[0] : input.command;
  return command === "who" || command === "check" || command === "recent" || command === "where" || command === "locate" || command === "route";
}

async function finishInspectionOutput() {
  if (!isInspectionCommand()) return;
  // Import completion is not stdout completion: writes to pipes are async.
  // Use the CLI context's drainable streams before forcing a one-shot exit.
  // MCP/chat and main-dispatch's ask/send --tracked lifecycle stay unchanged.
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve, reject) => {
    stream.end((error) => error ? reject(error) : resolve());
  })));
  process.exit(process.exitCode ?? 0);
}

function readPackageVersion() {
  if (!existsSync(packageJsonPath)) return null;
  try {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return typeof packageJson.version === "string" && packageJson.version.trim()
      ? packageJson.version.trim()
      : null;
  } catch {
    return null;
  }
}

function readJsonFile(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRefFromPackedRefs(packedRefsPath, refName) {
  if (!existsSync(packedRefsPath)) return null;
  try {
    for (const line of readFileSync(packedRefsPath, "utf8").split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, ref] = line.trim().split(/\s+/);
      if (ref === refName && sha && /^[0-9a-f]{40}$/i.test(sha)) return sha;
    }
  } catch {
    return null;
  }
  return null;
}

function readGitHeadCommit(startDirectory) {
  let current = resolve(startDirectory);
  for (let depth = 0; depth < 6; depth += 1) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const match = /^gitdir:\s*(.+)$/.exec(readFileSync(dotGit, "utf8").trim());
          if (!match) return null;
          gitDir = resolve(current, match[1].trim());
        }
        const headText = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        if (/^[0-9a-f]{40}$/i.test(headText)) return headText;
        const refMatch = /^ref:\s*(.+)$/.exec(headText);
        if (!refMatch) return null;
        const refName = refMatch[1].trim();
        const directRef = join(gitDir, refName);
        if (existsSync(directRef)) {
          const sha = readFileSync(directRef, "utf8").trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
        const commonDirFile = join(gitDir, "commondir");
        const commonDir = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim())
          : gitDir;
        const commonRef = join(commonDir, refName);
        if (existsSync(commonRef)) {
          const sha = readFileSync(commonRef, "utf8").trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
        return readRefFromPackedRefs(join(commonDir, "packed-refs"), refName);
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveFastVersion() {
  if (packageVersion) return packageVersion;
  const manifest = readJsonFile(resolve(packageDir, "dist/build-manifest.json"));
  const manifestVersion = typeof manifest?.version === "string" && manifest.version.trim()
    ? manifest.version.trim()
    : null;
  return manifestVersion ?? "0.0.0";
}

function buildVersionInfo() {
  const manifest = readJsonFile(resolve(packageDir, "dist/build-manifest.json"));
  const manifestVersion = typeof manifest?.version === "string" && manifest.version.trim()
    ? manifest.version.trim()
    : null;
  const isCheckout = existsSync(resolve(packageDir, "src/main.ts"))
    || existsSync(resolve(packageDir, "../../.git"));
  const manifestCommit = typeof manifest?.commit === "string" && manifest.commit.trim()
    ? manifest.commit.trim()
    : null;
  const manifestBuiltAt = typeof manifest?.builtAt === "string" && manifest.builtAt.trim()
    ? manifest.builtAt.trim()
    : null;
  const version = packageVersion ?? manifestVersion ?? "0.0.0";
  const commit = isCheckout ? (readGitHeadCommit(packageDir) ?? manifestCommit) : manifestCommit;
  const build = manifest
    ? {
        version: manifestVersion,
        commit: manifestCommit,
        builtAt: manifestBuiltAt,
        stale: isCheckout && (
          (manifestVersion !== null && manifestVersion !== version)
          || (manifestCommit !== null && commit !== null && manifestCommit !== commit)
        ),
      }
    : undefined;
  return {
    ok: true,
    schema: "scout.version/v1",
    version,
    commit,
    source: isCheckout ? "checkout" : "package",
    executable: process.argv[1] ?? process.execPath,
    ...(build ? { build } : {}),
  };
}

function normalizeHost(value) {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "bun") return "bun";
  if (normalized === "node") return "node";
  return null;
}

function isCurrentRuntimeBun() {
  return typeof globalThis.Bun !== "undefined";
}

function resolveBunExecutable() {
  for (const key of ["OPENSCOUT_BUN_BIN", "SCOUT_BUN_BIN", "BUN_BIN"]) {
    const explicit = process.env[key]?.trim();
    if (!explicit) continue;
    const resolved = explicit.includes("/") || explicit.startsWith(".")
      ? resolve(expandHomePath(explicit))
      : findOnPath(explicit);
    if (isExecutable(resolved)) return resolved;
  }

  return findOnPath("bun", [
    ...(process.env.HOME ? [join(process.env.HOME, ".bun", "bin")] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]);
}

function findOnPath(name, extraDirectories = []) {
  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  for (const directory of [...pathEntries, ...extraDirectories]) {
    for (const ext of extensions) {
      const candidate = join(expandHomePath(directory), `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function expandHomePath(value) {
  if (value === "~") return process.env.HOME ?? value;
  if (value.startsWith("~/") && process.env.HOME) return join(process.env.HOME, value.slice(2));
  return value;
}

function isExecutable(candidate) {
  if (!candidate) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function describeNodeEntrypointFailure(error) {
  const reason = error instanceof Error && error.message
    ? `\nNode entrypoint failure: ${error.message}`
    : "";
  return "Scout could not start the Node headless entrypoint (dist/node/main.mjs).\n" +
    "The Node headless bundle is missing or failed to load; install Bun for the full CLI, or rebuild/reinstall @openscout/scout.\n" +
    "Install Bun: curl -fsSL https://bun.sh/install | bash" +
    reason + "\n\n" + QUICK_LINKS;
}

function renderNodeFallbackHelp(version) {
  const label = version ? `Scout ${version}` : "Scout";
  return `${label}

Usage:
  scout <command> [options]

Available without Bun:
  scout --version           Print the installed Scout package version.
  scout --help              Print this fallback help.
  scout statusline claude   Print the Claude statusline segment.

Full CLI commands:
  scout setup
  scout doctor
  scout whoami
  scout ask
  scout reply

This package includes a Node headless onboarding CLI (init, config, setup, doctor,
runtimes, service status) when dist/node/main.mjs is built. Install Bun for the full CLI:
  curl -fsSL https://bun.sh/install | bash

${QUICK_LINKS}
`;
}
