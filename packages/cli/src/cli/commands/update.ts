/**
 * `scout update` — update Scout's npm package on this machine.
 *
 * It installs `@openscout/scout` from npm and restarts the runtime service
 * from the new package. With --all, coordinate installed Desktop too. See
 * `scout desktop update`, the full web app with `scout web install`. To update
 * another machine, run `scout update` on that machine.
 */

import { parseScoutDesktopRelease, SCOUT_DESKTOP_RELEASE_FEED_URL } from "../../lib/host/app-identity.ts";
import { loadHostInventory, type HostInventory } from "../../lib/host/inventory.ts";
import { updateInstalledDesktop } from "./install.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { reportReleaseExtensionUpdates, updateReleaseManagedExtensions, type ReleaseExtensionUpdateDependencies } from "../extension-release-update.ts";
import {
  SHARED_SERVICE_LABEL,
  collectInstallAll,
  type InstallAllPartResult,
  runInstallAll,
  SCOUT_PACKAGE_NAME,
  UPDATE_AVAILABLE_EXIT_CODE,
  updateCheckExitCode,
  type InstallAllDependencies,
} from "./install-all.ts";

export { UPDATE_AVAILABLE_EXIT_CODE, updateCheckExitCode };

export type ScoutUpdateDependencies = {
  platform?: NodeJS.Platform;
  inspect?: () => Promise<HostInventory>;
  updateDesktop?: typeof updateInstalledDesktop;
  /** Moves release-managed extensions onto the core release. */
  extensions?: ReleaseExtensionUpdateDependencies;
  /** Reads the npm registry. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Package and runtime steps. */
  all?: Omit<InstallAllDependencies, "resolveTarget" | "notes">;
};

type ScoutUpdateOptions = {
  all: boolean;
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
    "  --all               Update core and already-installed Scout Desktop by owner.",
    "  --check --json      Include all host facets and the Desktop release plan.",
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
  const options: ScoutUpdateOptions = { all: false, check: false, force: false, version: null, help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      options.help = true;
    } else if (arg === "--all") {
      options.all = true;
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
  const json = context.output.mode === "json" || args.includes("--json");
  if (options.all || (options.check && json)) {
    return coordinateUpdate(context, options, dependencies, json);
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
  // The mesh bridge runs an extension; keep it on the same release as core.
  const extensions = await reportReleaseExtensionUpdates(context,
    { target: result.target, check: options.check, force: options.force }, dependencies.extensions);
  if (options.check) {
    process.exitCode = updateCheckExitCode(result) === 0 && extensions.some((entry) => entry.status === "would-change")
      ? UPDATE_AVAILABLE_EXIT_CODE : updateCheckExitCode(result);
  }
  if (extensions.some((entry) => entry.status === "failed")) {
    throw new ScoutCliError(`extensions did not reach ${result.target}: ${extensions.filter((entry) => entry.status === "failed").map((entry) => `${entry.name} (${entry.message})`).join(", ")}`);
  }
}

async function coordinateUpdate(context: ScoutCommandContext, options: ScoutUpdateOptions, deps: ScoutUpdateDependencies, json: boolean) {
  const inspect = deps.inspect ?? (() => loadHostInventory({ env: context.env }));
  const host = await inspect();
  const { cli, runtime, desktop } = host.facets;
  const request = deps.fetch ?? fetch;
  const env = deps.all?.env ?? context.env;
  const parts: InstallAllPartResult[] = [];
  let target: string | null = null;
  let backup: string | null = null;
  const checkout = cli.source === "checkout" || runtime.source === "checkout"
    || runtime.ownership.some((row) => row.path === runtime.path && row.source === "checkout" && row.presence === "installed");
  const brew = cli.source === "brew" || runtime.source === "brew";
  const npmPrefix = cli.source === "npm" ? cli.path?.match(/^(.+)\/lib\/node_modules\/@openscout\/scout\//)?.[1] : undefined;
  const hold = brew ? "Homebrew owns core; run brew upgrade scout"
    : checkout && !options.force ? "Checkout protected; use --force to move core onto a release"
    : cli.source === "npm" && !npmPrefix ? "Cannot determine npm prefix"
    : !["npm", "bun", "checkout"].includes(cli.source ?? "") || runtime.install === "unknown" ? "Core owner or service unknown"
    : host.platform === "darwin" && runtime.details.label !== SHARED_SERVICE_LABEL ? "Select the shared instance to update core"
    : host.platform === "darwin" && runtime.install === "installed" && runtime.service?.label !== SHARED_SERVICE_LABEL
      ? "Runtime launch agent Label not confirmed"
    : runtime.findings.some((f) => f.code === "runtime.label-mismatch" || f.code === "runtime.support-directory-drift")
      ? "Review the runtime service definition before updating" : null;
  if (hold) {
    for (const part of ["cli", "runtime"] as const) {
      const before = host.facets[part].version;
      parts.push({ part, before, after: before, status: "held", message: hold });
    }
  } else {
    try {
      const version = await resolveNpmPackageVersion(options.version, { env, fetch: request });
      target = version;
      const result = await collectInstallAll(context, {
        ...options, restart: true, app: false, web: false, npmPrefix, skipLaunchd: host.platform !== "darwin",
      }, { ...deps.all, env, resolveTarget: async () => version });
      parts.push(...result.parts);
      backup = result.backup;
    } catch (error) {
      parts.push({ part: "cli", before: cli.version, after: null, status: "failed", message: String(error) });
      parts.push({ part: "runtime", before: runtime.version, after: null, status: "skipped", message: "Core update failed" });
    }
  }

  const app: InstallAllPartResult & { target: string | null } = {
    part: "app", before: desktop.version, after: desktop.version, target: null, status: "skipped", message: desktop.install,
  };
  parts.push(app);
  if (host.platform === "darwin" && desktop.install !== "missing") {
    if (desktop.run === "unknown" || desktop.install !== "installed" || !desktop.path || !desktop.version || desktop.source === "checkout"
      || desktop.path.includes("/dist/") || desktop.processes.some((p) => p.fromInstalledCopy === false)) {
      app.status = "held";
      app.message = "Desktop identity incomplete or another copy is running";
    } else {
      try {
        const response = await request(SCOUT_DESKTOP_RELEASE_FEED_URL, { signal: AbortSignal.timeout(15_000) });
        const release = response.ok ? parseScoutDesktopRelease(await response.text()) : null;
        if (!release) throw new ScoutCliError("Could not read a valid Desktop release");
        app.target = release.version;
        app.message = `Desktop ${desktop.version} → ${release.version}`;
        if (!options.force && desktop.version === release.version) app.status = "up-to-date";
        else if (options.check) app.status = "would-change";
        else {
          await (deps.updateDesktop ?? updateInstalledDesktop)(context, desktop.path, release.version, options.force);
          const observed = (await inspect()).facets.desktop;
          app.after = observed.version;
          if (observed.path !== desktop.path || observed.version !== release.version) throw new ScoutCliError("Desktop verification failed");
          app.status = "updated";
        }
      } catch (error) {
        app.status = "failed";
        app.message = String(error);
      }
    }
  }
  // Extensions follow core only when core reached (or would reach) the target.
  const coreFailed = parts.some((p) => (p.part === "cli" || p.part === "runtime") && (p.status === "failed" || p.status === "held"));
  const extensions = target && !coreFailed
    ? await updateReleaseManagedExtensions(env, { target, check: options.check, force: options.force }, deps.extensions)
    : [];
  const result = { action: "install-all" as const, target, force: options.force, check: options.check, parts, extensions, backup, facets: host.facets };
  context.output.writeText(json ? JSON.stringify(result) : [
    ...parts.map((part) => `${part.part}: ${part.status} — ${part.message}`),
    ...extensions.map((entry) => `extension ${entry.name}: ${entry.status} — ${entry.message}`),
  ].join("\n"));
  process.exitCode = parts.some((p) => p.status === "failed") || extensions.some((e) => e.status === "failed") ? 1
    : options.check && (parts.some((p) => p.status === "would-change") || extensions.some((e) => e.status === "would-change")) ? UPDATE_AVAILABLE_EXIT_CODE : 0;
}
