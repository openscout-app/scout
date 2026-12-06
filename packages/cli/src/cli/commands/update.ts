/**
 * `scout update` — update Scout's npm package on this machine.
 *
 * It installs `@openscout/scout` from npm and restarts the runtime service
 * from the new package. Nothing else: the desktop apps are updated with
 * `scout desktop update`, the full web app with `scout web install`. To update
 * another machine, run `scout update` on that machine.
 */

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  runInstallAll,
  SCOUT_PACKAGE_NAME,
  UPDATE_AVAILABLE_EXIT_CODE,
  updateCheckExitCode,
  type InstallAllDependencies,
} from "./install-all.ts";

export { UPDATE_AVAILABLE_EXIT_CODE, updateCheckExitCode };

export type ScoutUpdateDependencies = {
  platform?: NodeJS.Platform;
  /** Reads the npm registry. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Package and runtime steps. */
  all?: Omit<InstallAllDependencies, "resolveTarget" | "notes">;
};

type ScoutUpdateOptions = {
  check: boolean;
  force: boolean;
  version: string | null;
  help: boolean;
};

const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

export function renderUpdateCommandHelp(): string {
  return [
    "Usage: scout update [options]",
    "",
    `Update Scout's npm package on this machine: ${SCOUT_PACKAGE_NAME} (bun add -g),`,
    "then restart the runtime service from it.",
    "",
    "Desktop apps: `scout desktop update`. Full web app: `scout web install`.",
    "Another machine: run `scout update` there.",
    "",
    "Options:",
    "  --check, --dry-run  Show what would change; install nothing.",
    "  --force             Reinstall when current, and move parts that run from a",
    "                      checkout onto the npm package.",
    "  --version <ver>     Install this published version instead of the latest",
    "                      (0.7.1 or v0.7.1).",
    "  --json              Print the result as JSON.",
    "",
    "Exit codes (--check):",
    "  0   Up to date (nothing to apply)",
    `  ${UPDATE_AVAILABLE_EXIT_CODE}  Update available`,
    "  1   Check failed",
    "",
    "Examples:",
    "  scout update",
    "  scout update --check",
    "  scout update --version 0.7.1",
  ].join("\n");
}

function requireValue(flag: string, value: string | undefined): string {
  if (!value || value.startsWith("-")) {
    throw new ScoutCliError(`${flag} needs a version, e.g. ${flag} 0.7.1`);
  }
  return value;
}

export function parseUpdateArgs(args: string[]): ScoutUpdateOptions {
  const options: ScoutUpdateOptions = { check: false, force: false, version: null, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      options.help = true;
    } else if (arg === "--check" || arg === "--dry-run" || arg === "-n") {
      options.check = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--json") {
      // The global argv parser owns output mode; accept it here too.
    } else if (arg === "--version" || arg === "--tag") {
      options.version = requireValue(arg, args[index + 1]);
      index += 1;
    } else if (arg.startsWith("--version=") || arg.startsWith("--tag=")) {
      const [flag, value] = [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)];
      options.version = requireValue(flag, value);
    } else if (arg.startsWith("-")) {
      throw new ScoutCliError(`unknown option for update: ${arg} (try: scout update --help)`);
    } else {
      throw new ScoutCliError(
        `scout update updates this machine only. To update ${arg}, run \`scout update\` on it.`,
      );
    }
  }
  return options;
}

/** The registry `bun add` and npm use: `npm_config_registry` when set. */
export function npmRegistryUrl(env: NodeJS.ProcessEnv): string {
  const configured = (env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY)?.trim();
  return (configured || DEFAULT_NPM_REGISTRY).replace(/\/+$/, "");
}

/** The npm version to install: the `latest` dist-tag, or the one asked for if npm has it. */
export async function resolveNpmPackageVersion(
  version: string | null,
  options: { env: NodeJS.ProcessEnv; fetch: (url: string, init?: RequestInit) => Promise<Response> },
): Promise<string> {
  const wanted = version?.trim().replace(/^v(?=\d)/i, "") || null;
  const url = `${npmRegistryUrl(options.env)}/${SCOUT_PACKAGE_NAME.replace("/", "%2f")}`;
  let response: Response;
  try {
    response = await options.fetch(url, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ScoutCliError(`could not reach the npm registry at ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new ScoutCliError(`the npm registry answered HTTP ${response.status} for ${SCOUT_PACKAGE_NAME}`);
  const body = await response.json().catch(() => null) as { "dist-tags"?: Record<string, string>; versions?: Record<string, unknown> } | null;
  if (wanted) {
    if (!body?.versions?.[wanted]) throw new ScoutCliError(`${SCOUT_PACKAGE_NAME} ${wanted} is not published on npm`);
    return wanted;
  }
  const latest = body?.["dist-tags"]?.latest;
  if (!latest) throw new ScoutCliError(`the npm registry has no latest version of ${SCOUT_PACKAGE_NAME}`);
  return latest;
}

export async function runUpdateCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutUpdateDependencies = {},
): Promise<void> {
  const options = parseUpdateArgs(args);
  if (options.help) {
    context.output.writeText(renderUpdateCommandHelp());
    return;
  }
  if ((dependencies.platform ?? process.platform) !== "darwin") {
    throw new ScoutCliError("scout update is only supported on macOS.");
  }
  const result = await runInstallAll(
    context,
    { version: options.version, force: options.force, check: options.check, restart: true, app: false, web: false },
    {
      ...dependencies.all,
      resolveTarget: (version) => resolveNpmPackageVersion(version, {
        env: dependencies.all?.env ?? context.env,
        fetch: dependencies.fetch ?? fetch,
      }),
    },
  );
  if (options.check) {
    process.exitCode = updateCheckExitCode(result);
  }
}
