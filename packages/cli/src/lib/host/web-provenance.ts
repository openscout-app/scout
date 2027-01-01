/**
 * Which web server the runtime starts, and choosing between Scout Desktop's
 * bundled one and a checkout's.
 *
 * `legacy-app-services.json` is the one pointer. OPENSCOUT_WEB_SERVER_ENTRY in
 * the service definition overrides it, so choosing a server also removes that
 * variable. Nothing here starts, stops or restarts a process: the result names
 * the command that makes the choice take effect.
 */
import { execFile } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { planLegacyWebEntry, writeLegacyWebEntry } from "@openscout/runtime/client";
import { isProdOpenScoutInstance, resolveOpenScoutInstanceName } from "@openscout/runtime/instance";
import { resolveWebPort } from "@openscout/runtime/local-config";

import { brokerReadJson } from "../core/broker/transport.ts";
import { ScoutCliError } from "../shared/errors.ts";
import {
  createHostInventoryDeps,
  inspectHostInventory,
  webEntryKind,
  WEB_ENTRY_VARIABLE,
  type HostFinding,
  type HostInstallState,
  type HostInventory,
  type HostInventoryDeps,
  type HostProcess,
  type HostWebDetails,
  type HostWebProvenance,
} from "./inventory.ts";

const SERVER_FILE = "openscout-web-server.mjs";
const BUNDLED_SERVER = `Contents/Resources/scout-web/${SERVER_FILE}`;
/** A build comes before the source it was made from. */
const CHECKOUT_SERVERS = [`packages/web/dist/${SERVER_FILE}`, "packages/web/server/index.ts"];

export type WebControlRead = {
  running: boolean;
  starting: boolean;
  managed: boolean;
  webUrl: string;
  port: number;
  pid: number | null;
};

export type WebProvenanceDeps = {
  env: NodeJS.ProcessEnv;
  host: HostInventoryDeps;
  /** The runtime's own answers. `control` is null when it did not answer. */
  readRuntime: () => Promise<{ control: WebControlRead | null; inventory: HostInventory | null }>;
  removeLaunchAgentVariable: (plistPath: string, name: string) => Promise<void>;
};

export function createWebProvenanceDeps(env: NodeJS.ProcessEnv): WebProvenanceDeps {
  const host = createHostInventoryDeps({ env, cwd: null });
  const read = <T>(path: string, timeoutMs: number): Promise<T | null> =>
    brokerReadJson<T>(host.brokerUrl, path, AbortSignal.timeout(timeoutMs)).catch(() => null);
  return {
    env,
    host,
    readRuntime: async () => {
      const [control, inventory] = await Promise.all([
        read<WebControlRead>("/v1/web/status", 3_000),
        // A runtime from before this route answers 404.
        read<HostInventory>("/v1/host/inventory", 8_000),
      ]);
      return { control, inventory };
    },
    removeLaunchAgentVariable: async (plistPath, name) => {
      await promisify(execFile)("/usr/bin/plutil", ["-remove", `EnvironmentVariables.${name}`, plistPath], { timeout: 5_000 });
    },
  };
}

/** The command that makes the configured web server the running one. */
export type WebServerNextStep = { command: string | null; reason: string };

export type WebServerStatus = {
  state: "running" | "starting" | "stopped" | "unknown";
  observedBy: "runtime" | "process-table";
  url: string;
  port: number;
  pid: number | null;
  /** The runtime launched the web server. Null when the runtime did not answer. */
  managed: boolean | null;
  provenance: HostWebProvenance | null;
  entry: string | null;
  entryKind: HostWebDetails["entryKind"];
  config: { path: string | null; entry: string | null; error: string | null };
  /** `entry` is what the definition sets OPENSCOUT_WEB_SERVER_ENTRY to; null when it does not. */
  serviceDefinition: { path: string | null; state: HostInstallState; entry: string | null };
  findings: HostFinding[];
  next: WebServerNextStep | null;
};

type Observation = Awaited<ReturnType<typeof observe>>;

async function observe(deps: WebProvenanceDeps) {
  const [inventory, live] = await Promise.all([inspectHostInventory(deps.host), deps.readRuntime()]);
  const { runtime, desktop } = inventory.facets;
  const running = live.inventory?.facets?.web ?? null;
  // With no service definition, the environment of the runtime in the foreground decides.
  const web = !runtime.service && running ? running : inventory.facets.web;
  const details = web.details as HostWebDetails;
  /** The file changed after the process started. */
  const changedSince = (path: string | null | undefined, pid: number | null | undefined, processes: HostProcess[]) => {
    const elapsed = processes.find((candidate) => candidate.pid === pid)?.elapsedSeconds;
    const modifiedAt = path ? deps.host.fileModifiedAt(path) : null;
    return elapsed != null && modifiedAt !== null && modifiedAt > inventory.observedAt - elapsed * 1_000;
  };
  return {
    web, runtime, desktop, details,
    control: live.control,
    runtimeUp: live.control !== null || runtime.run === "running",
    /** The override the running runtime was launched with; undefined when it cannot say. */
    held: (running?.details as HostWebDetails | undefined)?.runtimeEnvironmentEntry,
    webStale: changedSince(details.configPath, live.control?.pid, web.processes),
    runtimeStale: changedSince(runtime.service?.path, runtime.service?.pid, runtime.processes),
  };
}

function nextStep(
  deps: WebProvenanceDeps,
  observed: Observation,
  input: { entry: string | null; held: string | null | undefined; entryChanged: boolean },
): WebServerNextStep | null {
  const instance = resolveOpenScoutInstanceName(deps.env);
  const scout = `scout ${isProdOpenScoutInstance(instance) ? "" : `--instance ${instance} `}`;
  // Starting the service writes its definition from the caller's environment.
  const service = `${deps.env[WEB_ENTRY_VARIABLE]?.trim() ? `env -u ${WEB_ENTRY_VARIABLE} ` : ""}${scout}service`;
  if (!observed.runtimeUp) {
    return { command: `${service} start`, reason: "The runtime is stopped. It reads the entry when it starts the web server." };
  }
  if (typeof input.held === "string" && input.held !== (input.entry ?? "")) {
    const reason = `The running runtime was launched with ${WEB_ENTRY_VARIABLE}=${input.held || "\"\""}, which wins until it restarts. A web server restart is not enough.`;
    return observed.runtime.service
      ? { command: `${service} restart`, reason }
      : { command: null, reason: `${reason} Launch the runtime again without the variable.` };
  }
  if (!input.entry) return null;
  if (input.held === undefined && observed.runtimeStale) {
    return {
      command: `${service} restart`,
      reason: `The service definition changed after the runtime started. This runtime cannot say whether it still holds ${WEB_ENTRY_VARIABLE}, which would win over the configuration.`,
    };
  }
  if (observed.control && !observed.control.running && !observed.control.starting) {
    return { command: `${scout}server start`, reason: "The web server is stopped." };
  }
  // A runtime that holds this very entry already runs it.
  if (typeof input.held === "string") return null;
  if (input.entryChanged || (observed.webStale && observed.details.environmentEntry === null)) {
    return { command: `${scout}server restart`, reason: "The running web server started from the earlier configuration." };
  }
  return null;
}

/** Reads only, and answers with the runtime stopped. */
export async function readWebServerStatus(deps: WebProvenanceDeps): Promise<WebServerStatus> {
  const observed = await observe(deps);
  const { web, runtime, details, control } = observed;
  const port = control?.port ?? resolveWebPort();
  return {
    state: !control ? (web.run === "running" ? "running" : web.run === "stopped" ? "stopped" : "unknown")
      : control.running ? "running" : control.starting ? "starting" : "stopped",
    observedBy: control ? "runtime" : "process-table",
    url: control?.webUrl ?? `http://127.0.0.1:${port}`,
    port,
    pid: control ? control.pid : web.processes.length === 1 ? web.processes[0]!.pid : null,
    managed: control?.managed ?? null,
    provenance: details.provenance,
    entry: details.entry,
    entryKind: details.entryKind,
    config: { path: details.configPath, entry: details.configEntry, error: details.configError ?? null },
    serviceDefinition: { path: runtime.path, state: runtime.install, entry: details.environmentEntry },
    findings: web.findings,
    next: nextStep(deps, observed, { entry: details.entry, held: observed.held, entryChanged: false }),
  };
}

export type WebServerChoice = { mode: "bundled" | "checkout"; path: string | null; cwd: string; dryRun: boolean };

export type WebServerUse = {
  mode: WebServerChoice["mode"];
  dryRun: boolean;
  /** Something was written, or would be without `dryRun`. */
  changed: boolean;
  before: { provenance: HostWebProvenance | null; entry: string | null };
  after: { provenance: HostWebProvenance; entry: string };
  config: { path: string; changed: boolean; before: string | null; after: string };
  /** The override removed from the service definition, or null when there is none. */
  serviceDefinition: { path: string; variable: string; before: string; after: null } | null;
  next: WebServerNextStep | null;
};

function firstFile(directory: string, names: readonly string[]): string | null {
  return names.map((name) => join(directory, name))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile()) ?? null;
}

/** A file is the entry itself; a directory is searched for `names` and nothing else. */
function entryAt(path: string, names: readonly string[]): string {
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) throw new ScoutCliError(`${path} does not exist.`);
  if (!info.isDirectory()) return path;
  const found = firstFile(path, names);
  if (found) return found;
  throw new ScoutCliError(`${path} has no web server. Looked for ${names.join(", ")}. Build the web app there, or pass the server file with --path.`);
}

function bundledEntry(choice: WebServerChoice, desktopPath: string | null): string {
  if (choice.path) return entryAt(resolve(choice.cwd, choice.path), [BUNDLED_SERVER, SERVER_FILE]);
  if (!desktopPath) {
    throw new ScoutCliError("No Scout Desktop was found, so there is no bundled web server. Install it with `scout desktop install`, or pass --path <Scout.app>.");
  }
  const entry = firstFile(desktopPath, [BUNDLED_SERVER]);
  if (entry) return entry;
  throw new ScoutCliError(`${desktopPath} has no bundled web server at ${BUNDLED_SERVER}. Update it with \`scout desktop update\`, or pass --path <Scout.app>.`);
}

function checkoutEntry(choice: WebServerChoice): string {
  if (choice.path) {
    return entryAt(resolve(choice.cwd, choice.path), [...CHECKOUT_SERVERS, `dist/${SERVER_FILE}`, "server/index.ts", SERVER_FILE]);
  }
  const start = resolve(choice.cwd);
  for (let directory = start; ; directory = dirname(directory)) {
    const entry = firstFile(directory, CHECKOUT_SERVERS);
    if (entry) return entry;
    if (directory === dirname(directory)) break;
  }
  throw new ScoutCliError(`No checkout with a web server at or above ${start}. Looked for ${CHECKOUT_SERVERS.join(" and ")}. Run this inside the checkout, or pass --path <directory or server file>.`);
}

/** The override to remove, or null when there is none. Throws when it cannot be read or safely removed. */
function plannedRemoval(deps: WebProvenanceDeps, observed: Observation): { path: string; before: string } | null {
  const { runtime, details } = observed;
  if (runtime.install === "unknown") {
    throw new ScoutCliError(`Cannot read the runtime's service definition ${runtime.path ?? ""}, so it may override the web server. Nothing was changed. See \`scout doctor --host\`.`);
  }
  if (details.environmentEntry === null || !runtime.service) return null;
  const { path, label } = runtime.service;
  if (deps.host.platform !== "darwin") {
    throw new ScoutCliError(`${path} sets ${WEB_ENTRY_VARIABLE}, which overrides the app service configuration. Remove that line, reload the unit, and run this again. Nothing was changed.`);
  }
  if (label !== deps.host.serviceLabel || !lstatSync(path).isFile()) {
    throw new ScoutCliError(`${path} is not the ${deps.host.serviceLabel} launch agent, so its ${WEB_ENTRY_VARIABLE} was left alone. Nothing was changed.`);
  }
  return { path, before: details.environmentEntry };
}

/** Removes one variable and confirms that the rest of the definition is as it was. */
async function removeOverride(deps: WebProvenanceDeps, path: string): Promise<void> {
  const before = await deps.host.readServiceDefinition(path);
  if (!before || before.label !== deps.host.serviceLabel) throw new Error("the launch agent changed while this ran");
  await deps.removeLaunchAgentVariable(path, WEB_ENTRY_VARIABLE);
  const { [WEB_ENTRY_VARIABLE]: _removed, ...environment } = before.environment;
  if (!isDeepStrictEqual(await deps.host.readServiceDefinition(path), { ...before, environment })) {
    throw new Error("the launch agent does not read back as expected");
  }
}

/**
 * Points the runtime at a web server. Everything is checked before the first
 * write, and `dryRun` stops there. The file is written before the override is
 * removed, so an interrupted run leaves the server that was already in use.
 */
export async function useWebServer(deps: WebProvenanceDeps, choice: WebServerChoice): Promise<WebServerUse> {
  const observed = await observe(deps);
  const { details, desktop } = observed;
  const entry = choice.mode === "bundled" ? bundledEntry(choice, desktop.path) : checkoutEntry(choice);
  const provenance = webEntryKind(deps.host, entry);
  if (choice.mode === "bundled" && provenance !== "bundled") {
    throw new ScoutCliError(`${entry} is not inside an installed app. Use \`scout server use checkout --path "${entry}"\`.`);
  }
  if (choice.mode === "checkout" && provenance === "bundled") {
    throw new ScoutCliError(`${entry} is an installed app's web server. Use \`scout server use bundled --path "${entry}"\`.`);
  }
  if (!details.configPath) throw new ScoutCliError("Cannot tell where the runtime keeps its app service configuration. See `scout doctor --host`.");

  const removal = plannedRemoval(deps, observed);
  let config: ReturnType<typeof planLegacyWebEntry>;
  try {
    config = planLegacyWebEntry({ ...deps.env, OPENSCOUT_SUPPORT_DIRECTORY: dirname(details.configPath) }, entry);
  } catch (error) {
    throw new ScoutCliError(`${(error as Error).message}. Nothing was changed.`);
  }

  if (!choice.dryRun) {
    writeLegacyWebEntry(config);
    if (removal) {
      try {
        await removeOverride(deps, removal.path);
      } catch (error) {
        throw new ScoutCliError(`${config.path} now names ${entry}, but ${WEB_ENTRY_VARIABLE} in ${removal.path} could not be removed and may still win: ${(error as Error).message}. Run \`scout server status\`.`);
      }
    }
  }

  return {
    mode: choice.mode,
    dryRun: choice.dryRun,
    changed: config.text !== null || removal !== null,
    before: { provenance: details.provenance, entry: details.entry },
    after: { provenance, entry },
    config: { path: config.path, changed: config.text !== null, before: config.before, after: config.after },
    serviceDefinition: removal ? { path: removal.path, variable: WEB_ENTRY_VARIABLE, before: removal.before, after: null } : null,
    next: nextStep(deps, observed, {
      entry,
      // A runtime that cannot say was launched from the definition as it was.
      held: observed.held === undefined ? removal?.before : observed.held,
      entryChanged: details.entry !== entry,
    }),
  };
}
