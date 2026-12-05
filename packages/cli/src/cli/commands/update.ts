/**
 * `scout update` — update Scout on this machine.
 *
 * It updates the npm side: the `@openscout/scout` package, the runtime service
 * from that package, and the full web app when one is installed. It never
 * downloads or installs an app; `scout app update` does that. To update
 * another machine, run `scout update` on that machine.
 */

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runInstallAll, type InstallAllDependencies } from "./install-all.ts";
import {
  describeAppsBehind,
  findInstalledApps,
  resolvePublishedReleaseVersion,
  type ScoutInstallDependencies,
} from "./install.ts";

export type ScoutUpdateDependencies = {
  platform?: NodeJS.Platform;
  /** Release lookup and installed-app reads. */
  install?: ScoutInstallDependencies;
  /** Package, runtime and web steps. */
  all?: Omit<InstallAllDependencies, "resolveTarget" | "notes">;
};

type ScoutUpdateOptions = {
  check: boolean;
  force: boolean;
  restart: boolean;
  version: string | null;
  help: boolean;
};

export function renderUpdateCommandHelp(): string {
  return [
    "Usage: scout update [options]",
    "",
    "Update Scout on this machine: the @openscout/scout package (bun add -g),",
    "then the runtime service from it, then the full web app when one is installed.",
    "Desktop apps are updated with `scout app update`. To update another machine,",
    "run `scout update` there.",
    "",
    "Options:",
    "  --check, --dry-run  Show what would change; install nothing.",
    "  --force             Reinstall current parts, and move parts that run from a",
    "                      checkout onto the release.",
    "  --no-restart        Do not restart the web app after updating it.",
    "  --version <ver>     Install a published release instead of the latest",
    "                      (0.7.1 or v0.7.1).",
    "  --json              Print the result as JSON.",
    "",
    "Examples:",
    "  scout update",
    "  scout update --check",
    "  scout update --version 0.7.1",
    "  scout app update",
  ].join("\n");
}

function requireValue(flag: string, value: string | undefined): string {
  if (!value || value.startsWith("-")) {
    throw new ScoutCliError(`${flag} needs a release version, e.g. ${flag} 0.7.1`);
  }
  return value;
}

export function parseUpdateArgs(args: string[]): ScoutUpdateOptions {
  const options: ScoutUpdateOptions = { check: false, force: false, restart: true, version: null, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      options.help = true;
    } else if (arg === "--check" || arg === "--dry-run" || arg === "-n") {
      options.check = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--no-restart") {
      options.restart = false;
    } else if (arg === "--json") {
      // The global argv parser owns output mode; accept it here too.
    } else if (arg === "--version" || arg === "--tag") {
      options.version = requireValue(arg, args[index + 1]);
      index += 1;
    } else if (arg.startsWith("--version=") || arg.startsWith("--tag=")) {
      const [flag, value] = [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)];
      options.version = requireValue(flag, value);
    } else if (arg === "--candidate" || arg === "--dmg" || arg.startsWith("--candidate=") || arg.startsWith("--dmg=")) {
      throw new ScoutCliError(
        "A signed candidate is a Scout.app build. Install it with "
        + "`scout app install legacy --candidate <receipt.json> --dmg <file>`.",
      );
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
  await runInstallAll(
    context,
    { version: options.version, force: options.force, check: options.check, restart: options.restart, app: false },
    {
      ...dependencies.all,
      resolveTarget: (version) => resolvePublishedReleaseVersion(version, dependencies.install),
      notes: (target) => {
        const behind = describeAppsBehind(findInstalledApps(dependencies.install), target);
        return behind ? [behind] : [];
      },
    },
  );
}
