/**
 * `scout update` — coordinate Scout updates on this machine.
 *
 * Updates `@openscout/scout` by owner, reconciles core-bundled extensions
 * (`mesh`), restarts the runtime service with pre/post continuity checks
 * (`nodeId`, `keyId`, `storePath`, `messageCount`), updates already-installed
 * Scout Desktop by default (opt out with `--cli-only`), and records an update
 * receipt under `<supportDirectory>/update-receipts/`. `--all` remains accepted
 * for compatibility. To update another machine, run `scout update` on it.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveBrokerControlUrl, resolveOpenScoutSupportPaths } from "@openscout/runtime/config";

import { parseScoutDesktopRelease, SCOUT_DESKTOP_RELEASE_FEED_URL } from "../../lib/host/app-identity.ts";
import { loadHostInventory, type HostInventory } from "../../lib/host/inventory.ts";
import {
  reconcileBundledExtensions,
  type BundledExtensionReconcileEntry,
} from "../../lib/host/reconcile.ts";
import { planLinuxUpdate } from "../linux-update.ts";
import { updateInstalledDesktop } from "./install.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  SHARED_SERVICE_LABEL,
  collectInstallAll,
  type InstallAllPartResult,
  runInstallAll,
  resolveInstallAllDependencies,
  SCOUT_PACKAGE_NAME,
  UPDATE_AVAILABLE_EXIT_CODE,
  updateCheckExitCode,
  type InstallAllDependencies,
} from "./install-all.ts";

export { UPDATE_AVAILABLE_EXIT_CODE, updateCheckExitCode };

export const SCOUT_UPDATE_RECEIPT_SCHEMA = "scout.update.receipt/v1" as const;

export type RuntimeContinuitySnapshot = {
  nodeId: string | null;
  keyId: string | null;
  storePath: string | null;
  messageCount: number | null;
  peerKeys?: string[];
};

export type RuntimeContinuityCheck = {
  ok: boolean;
  before: RuntimeContinuitySnapshot;
  after: RuntimeContinuitySnapshot;
  mismatches: string[];
};

export type ScoutUpdateReceipt = {
  schema: typeof SCOUT_UPDATE_RECEIPT_SCHEMA;
  timestamp: string;
  target: string | null;
  force: boolean;
  ok: boolean;
  parts: InstallAllPartResult[];
  extensions: BundledExtensionReconcileEntry[];
  continuity: RuntimeContinuityCheck | null;
  backup: string | null;
};

export type ScoutUpdateDependencies = {
  platform?: NodeJS.Platform;
  inspect?: () => Promise<HostInventory>;
  updateDesktop?: typeof updateInstalledDesktop;
  /** Reads the npm registry and Desktop release feed. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Package and runtime steps. */
  all?: Omit<InstallAllDependencies, "resolveTarget" | "notes">;
  /** Optional bundled extension reconciler override for tests. */
  reconcileExtensions?: (options: {
    env: NodeJS.ProcessEnv;
    dryRun: boolean;
    cliVersion?: string;
  }) => BundledExtensionReconcileEntry[];
  /** Optional runtime continuity probe override for tests. */
  readContinuity?: (host: HostInventory) => Promise<RuntimeContinuitySnapshot>;
  /** Optional durable receipt writer override for tests; returns saved path or null. */
  writeReceipt?: (receipt: ScoutUpdateReceipt) => string | null;
  /** Clock override for deterministic receipts. */
  now?: () => Date;
};

type ScoutUpdateOptions = {
  all: boolean;
  cliOnly: boolean;
  check: boolean;
  force: boolean;
  version: string | null;
  help: boolean;
};

const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

export function verifyPostRestartContinuity(
  before: RuntimeContinuitySnapshot,
  after: RuntimeContinuitySnapshot,
): RuntimeContinuityCheck {
  const mismatches: string[] = [];
  if (before.nodeId && after.nodeId && before.nodeId !== after.nodeId) {
    mismatches.push(`nodeId changed (${before.nodeId} -> ${after.nodeId})`);
  } else if (before.nodeId && !after.nodeId) {
    mismatches.push(`nodeId missing after restart (was ${before.nodeId})`);
  }
  if (before.keyId && after.keyId && before.keyId !== after.keyId) {
    mismatches.push(`keyId changed (${before.keyId} -> ${after.keyId})`);
  } else if (before.keyId && !after.keyId) {
    mismatches.push(`keyId missing after restart (was ${before.keyId})`);
  }
  if (before.storePath && after.storePath && before.storePath !== after.storePath) {
    mismatches.push(`storePath changed (${before.storePath} -> ${after.storePath})`);
  }
  if (
    typeof before.messageCount === "number"
    && typeof after.messageCount === "number"
    && after.messageCount < before.messageCount
  ) {
    mismatches.push(`messageCount regressed (${before.messageCount} -> ${after.messageCount})`);
  }
  if (before.storePath && !after.storePath) mismatches.push("storePath missing after restart");
  if (before.messageCount !== null && after.messageCount === null) mismatches.push("messageCount missing after restart");
  if (before.peerKeys?.some(key => !after.peerKeys?.includes(key))) mismatches.push("trusted mesh peers missing after restart");
  return { ok: mismatches.length === 0, before, after, mismatches };
}

function receiptStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
}

function defaultWriteUpdateReceipt(receipt: ScoutUpdateReceipt, now: Date): string | null {
  try {
    const dir = join(resolveOpenScoutSupportPaths().supportDirectory, "update-receipts");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${receiptStamp(now)}.json`);
    writeFileSync(filePath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

async function defaultReadContinuity(
  host: HostInventory,
  probeHealth: boolean,
): Promise<RuntimeContinuitySnapshot> {
  const identityDetails = host.facets.identity?.details ?? {};
  const runtimeDetails = host.facets.runtime?.details ?? {};
  let nodeId = typeof runtimeDetails.nodeId === "string" ? runtimeDetails.nodeId : null;
  const keyId = typeof identityDetails.keyId === "string" ? identityDetails.keyId : null;
  let storePath = typeof runtimeDetails.supportDirectory === "string"
    ? runtimeDetails.supportDirectory
    : host.facets.runtime?.service?.supportDirectory
      ?? (typeof runtimeDetails.expectedSupportDirectory === "string" ? runtimeDetails.expectedSupportDirectory : null);
  let messageCount: number | null = null;

  if (probeHealth) {
    try {
      const brokerUrl = resolveBrokerControlUrl();
      const response = await fetch(`${brokerUrl.replace(/\/+$/, "")}/health`, {
        signal: AbortSignal.timeout(2_500),
      });
      if (response.ok) {
        const body = (await response.json()) as {
          nodeId?: unknown;
          counts?: { messages?: unknown };
          storage?: { supportDirectory?: unknown; path?: unknown };
        };
        if (typeof body.nodeId === "string" && body.nodeId.trim()) nodeId = body.nodeId.trim();
        if (typeof body.counts?.messages === "number" && Number.isFinite(body.counts.messages)) {
          messageCount = body.counts.messages;
        }
        const storagePath = typeof body.storage?.supportDirectory === "string"
          ? body.storage.supportDirectory
          : typeof body.storage?.path === "string"
            ? body.storage.path
            : null;
        if (storagePath) storePath = storagePath;
      }
    } catch {
      // Runtime may be offline before or outside a restart; preserve what inventory observed.
    }
  }

  if (probeHealth && host.platform === "linux" && host.facets.runtime.service && host.facets.runtime.run === "running") {
    const { listMeshTrustedPeers } = await import("../../lib/core/mesh/trust-service.ts");
    const peers = await listMeshTrustedPeers(resolveBrokerControlUrl(), Object.assign(
      (url: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(5_000) }),
      { preconnect: fetch.preconnect },
    ));
    return { nodeId, keyId, storePath, messageCount, peerKeys: peers.filter(peer => !peer.revokedAt).map(peer => peer.keyId).sort() };
  }
  return { nodeId, keyId, storePath, messageCount };
}

export function renderUpdateCommandHelp(): string {
  return [
    "Usage: scout update [options]",
    "",
    `Update Scout on this machine: the ${SCOUT_PACKAGE_NAME} npm package, bundled`,
    "extensions, the runtime service (with continuity checks), and already-installed",
    "Scout Desktop. On Linux, update the package and its active systemd user service.",
    "",
    "Desktop apps: `scout desktop update`. Full web app: `scout web install`.",
    "Another machine: run `scout update` there.",
    "",
    "Options:",
    "  --all               Update core, bundled extensions, and installed Scout Desktop (default).",
    "  --cli-only          Update core CLI, bundled extensions, and runtime without Scout Desktop.",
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
    "  scout update --cli-only",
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
  const options: ScoutUpdateOptions = {
    all: false,
    cliOnly: false,
    check: false,
    force: false,
    version: null,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      options.help = true;
    } else if (arg === "--all") {
      options.all = true;
    } else if (arg === "--cli-only") {
      options.cliOnly = true;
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
  options: { env: NodeJS.ProcessEnv; fetch: (url: string, init?: RequestInit) => Promise<Response>; onBunEngine?: (range: string) => void },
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
  const body = await response.json().catch(() => null) as { "dist-tags"?: Record<string, string>; versions?: Record<string, { engines?: { bun?: string } }> } | null;
  const selected = wanted ?? body?.["dist-tags"]?.latest;
  const engine = selected && body?.versions?.[selected]?.engines?.bun;
  if (engine) options.onBunEngine?.(engine);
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
  const platform = dependencies.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new ScoutCliError("scout update supports macOS and Linux.");
  const useCoordinated = platform === "linux" || options.all
    || (options.check && json)
    || (!options.cliOnly && (dependencies.inspect !== undefined || !dependencies.all));
  if (useCoordinated) {
    return coordinateUpdate(context, options, dependencies, json);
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

async function coordinateUpdate(context: ScoutCommandContext, options: ScoutUpdateOptions, deps: ScoutUpdateDependencies, json: boolean) {
  const inspect = deps.inspect ?? (() => loadHostInventory({ env: context.env }));
  const host = await inspect();
  const { cli, runtime, desktop } = host.facets;
  const request = deps.fetch ?? fetch;
  const baseEnv = deps.all?.env ?? context.env;
  const linux = host.platform === "linux";
  const bunInstall = linux && cli.source === "bun" && cli.path?.match(/^(.+)\/install\/global\/node_modules\/@openscout\/scout\//)?.[1];
  const env = bunInstall ? { ...baseEnv, BUN_INSTALL: bunInstall } : baseEnv;
  const now = (deps.now ?? (() => new Date()))();
  const readContinuity = deps.readContinuity ?? ((h: HostInventory) => defaultReadContinuity(h, !deps.inspect));
  let beforeContinuity: RuntimeContinuitySnapshot | null = null;
  let service: ReturnType<typeof planLinuxUpdate> = null;
  const parts: InstallAllPartResult[] = [];
  let extensions: BundledExtensionReconcileEntry[] = [];
  let continuity: RuntimeContinuityCheck | null = null;
  let target: string | null = null;
  let backup: string | null = null;
  const checkout = cli.source === "checkout" || runtime.source === "checkout"
    || runtime.ownership.some((row) => row.path === runtime.path && row.source === "checkout" && row.presence === "installed");
  const brew = cli.source === "brew" || runtime.source === "brew";
  const npmPrefix = cli.source === "npm" ? cli.path?.match(/^(.+)\/lib\/node_modules\/@openscout\/scout\//)?.[1] : undefined;
  const hold = brew ? "Homebrew owns core; run brew upgrade scout"
    : checkout && !options.force ? "Checkout protected; use --force to move core onto a release"
    : linux && cli.source === "bun" && !bunInstall ? "Cannot determine Bun installation"
    : cli.source === "npm" && !npmPrefix ? "Cannot determine npm prefix"
    : !["npm", "bun", "checkout"].includes(cli.source ?? "") || runtime.install === "unknown" ? "Core owner or service unknown"
    : host.platform === "darwin" && runtime.details.label !== SHARED_SERVICE_LABEL ? "Select the shared instance to update core"
    : host.platform === "darwin" && runtime.install === "installed" && runtime.service?.label !== SHARED_SERVICE_LABEL
      ? "Runtime launch agent Label not confirmed"
    : runtime.findings.some((f) => f.code === "runtime.label-mismatch" || (!linux && f.code === "runtime.support-directory-drift"))
      ? "Review the runtime service definition before updating" : null;
  if (hold) {
    for (const part of ["cli", "runtime"] as const) {
      const before = host.facets[part].version;
      parts.push({ part, before, after: before, status: "held", message: hold });
    }
  } else {
    try {
      let engine: string | undefined;
      const version = await resolveNpmPackageVersion(options.version, { env, fetch: request, onBunEngine: range => { engine = range; } });
      target = version;
      const installDeps = { ...deps.all, env, resolveTarget: async () => version };
      if (linux) service = planLinuxUpdate(host, resolveInstallAllDependencies(installDeps), engine);
      if (!options.check) {
        beforeContinuity = await readContinuity(host);
        if (service?.active && (!beforeContinuity.nodeId || !beforeContinuity.keyId || beforeContinuity.messageCount === null)) {
          throw new Error("Cannot verify the running broker identity and message count. Run scout doctor before updating.");
        }
      }
      const result = await collectInstallAll(context, {
        ...options, restart: true, app: false, web: false, npmPrefix, skipLaunchd: host.platform !== "darwin",
      }, installDeps);
      parts.push(...result.parts);
      backup = result.backup;
    } catch (error) {
      parts.push({ part: "cli", before: cli.version, after: null, status: "failed", message: String(error) });
      parts.push({ part: "runtime", before: runtime.version, after: null, status: "skipped", message: "Core update failed" });
    }
  }

  const cliPart = parts.find((part) => part.part === "cli");
  const runtimePart = parts.find((part) => part.part === "runtime");

  if (linux && cliPart && runtimePart && cliPart.status !== "failed") {
    try {
      if (service && target && cliPart.status !== "held") await service.apply(runtimePart, cliPart, target, options.check);
      else runtimePart.message = service ? "Package held" : "No managed systemd unit. Restart any foreground broker separately.";
    } catch (error) {
      runtimePart.status = "failed";
      runtimePart.message = String(error);
      runtimePart.after = null;
    }
  }

  // Reconcile core-bundled extensions (`mesh`, etc.) when core did not fail.
  if (cliPart?.status !== "failed" && (!linux || (cliPart?.status !== "held" && runtimePart?.status !== "failed")) && (deps.reconcileExtensions || !deps.inspect)) {
    const reconcile = deps.reconcileExtensions ?? ((opts) => reconcileBundledExtensions(opts));
    try {
      extensions = reconcile({ env, dryRun: options.check, cliVersion: target ?? undefined });
    } catch (error) {
      extensions = [{
        name: "mesh",
        status: "error",
        sourceDir: null,
        expectedDigest: null,
        installedDigest: null,
        error: error instanceof Error ? error.message : String(error),
      }];
    }
  }

  // Post-restart continuity check: confirm nodeId, keyId, storePath, and messageCount survived restart.
  const runtimeRestarted = runtimePart && (runtimePart.status === "updated" || runtimePart.status === "moved");
  if (!options.check && beforeContinuity && (runtimeRestarted || deps.readContinuity)) {
    try {
      let afterHost = await inspect();
      if (service?.active && runtimeRestarted) {
        const deadline = Date.now() + 30_000;
        while (afterHost.facets.runtime.details.healthOk !== true || afterHost.facets.runtime.version !== target) {
          if (deps.inspect || Date.now() >= deadline) throw new Error(`Broker did not reach healthy version ${target}`);
          await Bun.sleep(500);
          afterHost = await inspect();
        }
        if (service.migrate && beforeContinuity.storePath === service.paths.legacySupportDir) {
          beforeContinuity = { ...beforeContinuity, storePath: service.paths.stateDir };
        }
      }
      continuity = verifyPostRestartContinuity(beforeContinuity, await readContinuity(afterHost));
    } catch (error) {
      if (!runtimePart) throw error;
      runtimePart.status = "failed";
      runtimePart.after = null;
      runtimePart.message = `Cannot verify restarted broker: ${error}`;
    }
    if (continuity && !continuity.ok && runtimePart && runtimePart.status !== "failed") {
      runtimePart.status = "failed";
      const restoreHint = backup ? ` Restore previous service plist from ${backup}.` : "";
      runtimePart.message = `Post-restart continuity check failed: ${continuity.mismatches.join("; ")}.${restoreHint}`;
    }
  }

  const app: InstallAllPartResult & { target: string | null } = {
    part: "app",
    before: desktop.version,
    after: desktop.version,
    target: null,
    status: "skipped",
    message: options.cliOnly ? "skipped (--cli-only)" : desktop.install,
  };
  parts.push(app);
  if (!options.cliOnly && host.platform === "darwin" && desktop.install !== "missing") {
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

  const extensionFailed = extensions.some((entry) => entry.status === "error");
  const failed = parts.some((p) => p.status === "failed") || extensionFailed;
  let receiptPath: string | null = null;
  if (!options.check) {
    const receipt: ScoutUpdateReceipt = {
      schema: SCOUT_UPDATE_RECEIPT_SCHEMA,
      timestamp: now.toISOString(),
      target,
      force: options.force,
      ok: !failed,
      parts,
      extensions,
      continuity,
      backup,
    };
    if (deps.writeReceipt) {
      receiptPath = deps.writeReceipt(receipt);
    } else if (!deps.inspect) {
      receiptPath = defaultWriteUpdateReceipt(receipt, now);
    }
  }

  const result = {
    action: "install-all" as const,
    target,
    force: options.force,
    check: options.check,
    parts,
    extensions,
    continuity,
    backup,
    receiptPath,
    facets: host.facets,
  };
  if (json) {
    context.output.writeText(JSON.stringify(result));
  } else {
    const lines = parts.map((part) => `${part.part}: ${part.status} — ${part.message}`);
    for (const ext of extensions) {
      if (ext.status === "installed" || ext.status === "updated" || ext.status === "error") {
        lines.push(`extension:${ext.name}: ${ext.status}${ext.error ? ` — ${ext.error}` : ""}`);
      }
    }
    if (receiptPath) lines.push(`receipt: ${receiptPath}`);
    context.output.writeText(lines.join("\n"));
  }
  process.exitCode = failed ? 1
    : options.check && parts.some((p) => p.status === "would-change") ? UPDATE_AVAILABLE_EXIT_CODE : 0;
}
